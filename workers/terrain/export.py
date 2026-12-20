"""Export a bounded elevation raster into one-kilometer game terrain chunks."""

import argparse
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil

import numpy as np
from osgeo import gdal, ogr, osr

CELLS_PER_CHUNK = 32
CHUNK_METERS = 1000


class TerrainCoverageError(ValueError):
    """The selected area extends beyond available elevation data."""


def rasterize_water(source, elevation_grid):
    vector = gdal.OpenEx(str(source), gdal.OF_VECTOR)
    if vector.GetLayerCount() != 1:
        raise ValueError("Supply a single layer of water polygons.")
    layer = vector.GetLayer()
    if layer.GetSpatialRef() is None or layer.GetGeomType() not in (ogr.wkbPolygon, ogr.wkbMultiPolygon):
        raise ValueError("Water polygons must have a defined coordinate reference system.")

    reprojected = gdal.VectorTranslate(
        "", vector, format="Memory", dstSRS=elevation_grid.GetProjection()
    )
    mask = gdal.GetDriverByName("MEM").Create(
        "", elevation_grid.RasterXSize, elevation_grid.RasterYSize, 1, gdal.GDT_Byte
    )
    mask.SetProjection(elevation_grid.GetProjection())
    mask.SetGeoTransform(elevation_grid.GetGeoTransform())
    mask.GetRasterBand(1).Fill(0)
    if gdal.RasterizeLayer(mask, [1], reprojected.GetLayer(), burn_values=[1]) != gdal.CE_None:
        raise RuntimeError("Could not rasterize water polygons.")
    return mask.GetRasterBand(1).ReadAsArray()


def terrain_overview(heights, spacing, water):
    north_grade, east_grade = np.gradient(heights.astype(np.float64), spacing)
    steep = np.hypot(north_grade, east_grade) >= 0.15
    land = np.ones_like(steep) if water is None else water == 0
    return {
        "minElevationMeters": round(float(heights.min()), 2),
        "maxElevationMeters": round(float(heights.max()), 2),
        "steepLandPercent": round(float(steep[land].mean()) * 100, 2) if land.any() else None,
        "waterPercent": round(float((water != 0).mean()) * 100, 2) if water is not None else None,
    }


def boundary_polygon(vertices, extent):
    if vertices is None:
        return None
    ring = ogr.Geometry(ogr.wkbLinearRing)
    if not 3 <= len(vertices) <= 24:
        raise ValueError("Invalid world polygon vertex count.")
    for point in vertices:
        east, north = point["east"], point["north"]
        if abs(east) > extent / 2 or abs(north) > extent / 2:
            raise ValueError("World polygon extends beyond the terrain grid.")
        ring.AddPoint_2D(east, north)
    ring.CloseRings()
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    if not polygon.IsValid() or polygon.GetArea() < 62500:
        raise ValueError("World polygon must be simple and cover at least 62500 square metres.")
    return polygon


def contains_square(boundary, west, north, side):
    if boundary is None:
        return True
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((west, north), (west + side, north), (west + side, north - side), (west, north - side)):
        ring.AddPoint_2D(x, y)
    ring.CloseRings()
    square = ogr.Geometry(ogr.wkbPolygon)
    square.AddGeometry(ring)
    return bool(boundary.Contains(square))


def find_starter_site(heights, spacing, water, boundary=None, occupied=None):
    if water is None:
        return None

    # Test four-cell squares, including their perimeter, on the sampled terrain.
    window = 5
    margin = window // 2
    samples = np.lib.stride_tricks.sliding_window_view(heights, (window, window))
    wet = np.lib.stride_tricks.sliding_window_view(water, (window, window))
    low = samples.min(axis=(-2, -1))
    high = samples.max(axis=(-2, -1))
    grade_north, grade_east = np.gradient(heights.astype(np.float64), spacing)
    steep = np.lib.stride_tricks.sliding_window_view(
        np.hypot(grade_north, grade_east) > 0.12, (window, window)
    )
    footprint = (window - 1) * spacing
    suitable = ~wet.any(axis=(-2, -1)) & ~steep.any(axis=(-2, -1)) & ((high - low) <= footprint * 0.12)
    rows, columns = np.where(suitable)
    if rows.size == 0:
        return None

    center_row = (heights.shape[0] - 1) / 2
    center_column = (heights.shape[1] - 1) / 2
    target_east = occupied["eastMeters"] if occupied else 0
    target_north = occupied["northMeters"] if occupied else 0
    east_offsets = (columns + margin - center_column) * spacing - target_east
    north_offsets = (center_row - rows - margin) * spacing - target_north
    if occupied:
        clearance = (occupied["footprintMeters"] + footprint) / 2 + spacing
        suitable = (np.abs(east_offsets) >= clearance) | (np.abs(north_offsets) >= clearance)
        rows, columns = rows[suitable], columns[suitable]
        east_offsets, north_offsets = east_offsets[suitable], north_offsets[suitable]
    for index in np.argsort(east_offsets ** 2 + north_offsets ** 2, kind="stable"):
        row, column = rows[index], columns[index]
        east = float((column + margin - center_column) * spacing)
        north = float((center_row - row - margin) * spacing)
        if contains_square(boundary, east - footprint / 2, north + footprint / 2, footprint):
            return {"eastMeters": east, "northMeters": north,
                    "elevationMeters": float(high[row, column]), "footprintMeters": footprint}
    return None


def parcel_grid(heights, spacing, water, starter_site, boundary=None):
    parcels = []
    cells = heights.shape[0] - 1
    width = cells // 4
    extent = cells * spacing
    wet_rows, wet_columns = np.nonzero(water) if water is not None else (None, None)
    for y in range(4):
        for x in range(4):
            row, col = y * width, x * width
            window = np.s_[row:row + width + 1, col:col + width + 1]
            overview = terrain_overview(heights[window], spacing, water[window] if water is not None else None)
            west = col * spacing - extent / 2
            north = extent / 2 - row * spacing
            side = width * spacing
            reserved = False
            if starter_site is not None:
                east_offset = abs(west + side / 2 - starter_site["eastMeters"])
                north_offset = abs(north - side / 2 - starter_site["northMeters"])
                radius = (side + starter_site["footprintMeters"]) / 2
                reserved = east_offset <= radius and north_offset <= radius
            inside_boundary = contains_square(boundary, west, north, side)
            eligible = (inside_boundary and not reserved and starter_site is not None and overview["waterPercent"] == 0
                        and overview["steepLandPercent"] is not None and overview["steepLandPercent"] <= 20)
            parcel = {"code": f"{x}-{y}", "westMeters": west, "northMeters": north,
                      "sideMeters": side, "reserved": reserved, "eligible": eligible, "overview": overview}
            if boundary is not None:
                parcel["insideBoundary"] = inside_boundary
            if wet_rows is not None:
                distances = np.hypot(wet_rows - (row + width / 2), wet_columns - (col + width / 2))
                parcel["nearestWaterSampleMeters"] = round(float(distances.min()) * spacing, 1) if distances.size else None
            parcels.append(parcel)
    return parcels


ROAD_SEARCH_METERS = 1000


def road_lines(geometry):
    if geometry.IsEmpty():
        return
    kind = ogr.GT_Flatten(geometry.GetGeometryType())
    if kind == ogr.wkbLineString:
        yield geometry
    elif kind in (ogr.wkbMultiLineString, ogr.wkbGeometryCollection):
        for index in range(geometry.GetGeometryCount()):
            yield from road_lines(geometry.GetGeometryRef(index))


def add_road_distances(parcels, source, local, extent, boundary=None):
    dataset = gdal.OpenEx(str(source), gdal.OF_VECTOR)
    if dataset is None or dataset.GetLayerCount() != 1:
        raise ValueError("Supply a single road line layer.")
    layer = dataset.GetLayer()
    source_crs = layer.GetSpatialRef()
    if source_crs is None or ogr.GT_Flatten(layer.GetGeomType()) not in (ogr.wkbLineString, ogr.wkbMultiLineString):
        raise ValueError("Road data must contain georeferenced lines.")
    source_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_source = osr.CoordinateTransformation(local, source_crs)
    to_local = osr.CoordinateTransformation(source_crs, local)
    buffer = extent / 2 + ROAD_SEARCH_METERS
    bounds = to_source.TransformBounds(-buffer, -buffer, buffer, buffer, 21)
    layer.SetSpatialFilterRect(*bounds)

    points = []
    for parcel in parcels:
        point = ogr.Geometry(ogr.wkbPoint)
        point.AddPoint_2D(parcel["westMeters"] + parcel["sideMeters"] / 2,
                          parcel["northMeters"] - parcel["sideMeters"] / 2)
        points.append(point)
        parcel["nearestRoadMeters"] = None

    edge = extent / 2
    clip = boundary if boundary is not None else ogr.CreateGeometryFromWkt(
        f"POLYGON (({-edge} {edge}, {edge} {edge}, {edge} {-edge}, {-edge} {-edge}, {-edge} {edge}))")
    paths = []
    for feature in layer:
        geometry = feature.GetGeometryRef()
        if geometry is None or geometry.IsEmpty():
            continue
        if geometry.Transform(to_local) != ogr.OGRERR_NONE:
            raise ValueError("Could not reproject road data.")
        clipped = geometry.Simplify(2).Intersection(clip)
        if clipped is None:
            raise ValueError("Could not clip road data.")
        for line in road_lines(clipped):
            coordinates = [list(point[:2]) for point in line.GetPoints()]
            if len(coordinates) >= 2:
                paths.append((line.Length(), coordinates))
        for parcel, point in zip(parcels, points):
            distance = geometry.Distance(point)
            if distance < 0:
                raise ValueError("Could not measure road distance.")
            nearest = parcel["nearestRoadMeters"]
            if distance <= ROAD_SEARCH_METERS and (nearest is None or distance < nearest):
                parcel["nearestRoadMeters"] = round(distance, 1)

    # Keep payload size bounded in dense city grids. Prefer longer linework.
    paths.sort(key=lambda path: (-path[0], path[1]))
    result, remaining = [], 8192
    for _, coordinates in paths:
        if len(coordinates) <= remaining:
            result.append(coordinates)
            remaining -= len(coordinates)
    return result


WORLDCOVER_CLASSES = {
    10: "Tree cover", 20: "Shrubland", 30: "Grassland", 40: "Cropland",
    50: "Built-up", 60: "Bare or sparse vegetation", 70: "Snow and ice",
    80: "Permanent water", 90: "Herbaceous wetland", 95: "Mangroves", 100: "Moss and lichen",
}


def summarize_land_cover(source, source_id, local, edge, samples):
    raster = gdal.Open(str(source))
    if raster.RasterCount != 1 or raster.GetSpatialRef() is None:
        raise ValueError("Supply a georeferenced ESA WorldCover raster.")
    grid = gdal.Warp(
        "", raster, format="MEM", dstSRS=local.ExportToWkt(),
        outputBounds=(-edge, -edge, edge, edge), width=samples, height=samples,
        outputType=gdal.GDT_Int32, dstNodata=0, resampleAlg="near",
    )
    cells = grid.GetRasterBand(1).ReadAsArray()
    values, counts = np.unique(cells, return_counts=True)
    known = [(int(code), int(count)) for code, count in zip(values, counts) if code in WORLDCOVER_CLASSES]
    known.sort(key=lambda entry: (-entry[1], entry[0]))
    return {
        "sourceId": source_id,
        "coveragePercent": round(100 * sum(count for _, count in known) / cells.size, 2),
        "classes": [
            {"code": code, "label": WORLDCOVER_CLASSES[code], "percent": round(100 * count / cells.size, 2)}
            for code, count in known
        ],
    }


def add_parcel_soils(parcels, source, source_id, local):
    dataset = gdal.OpenEx(str(source), gdal.OF_VECTOR)
    if dataset is None or dataset.GetLayerCount() != 1:
        raise ValueError("Supply a single soil polygon layer.")
    layer = dataset.GetLayer()
    source_crs = layer.GetSpatialRef()
    if source_crs is None or ogr.GT_Flatten(layer.GetGeomType()) not in (ogr.wkbPolygon, ogr.wkbMultiPolygon):
        raise ValueError("Soil data must contain georeferenced polygons.")
    if any(layer.GetLayerDefn().GetFieldIndex(name) < 0 for name in ("mukey", "muname")):
        raise ValueError("Soil data must provide mukey and muname.")
    source_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_source = osr.CoordinateTransformation(local, source_crs)

    for parcel in parcels:
        point = ogr.Geometry(ogr.wkbPoint)
        point.AddPoint_2D(parcel["westMeters"] + parcel["sideMeters"] / 2,
                          parcel["northMeters"] - parcel["sideMeters"] / 2)
        if point.Transform(to_source) != ogr.OGRERR_NONE:
            raise ValueError("Could not reproject parcel centers to the soil layer.")
        layer.SetSpatialFilter(point)
        matching = set()
        for feature in layer:
            shape = feature.GetGeometryRef()
            if shape is not None and shape.Intersects(point):
                key, name = feature.GetField("mukey"), feature.GetField("muname")
                if key is not None and name:
                    matching.add((str(key), str(name)))

        parcel["soil"] = None
        if len(matching) == 1:
            key, name = next(iter(matching))
            parcel["soil"] = {"sourceId": source_id, "mapUnitId": key, "mapUnitName": name}


def export(source, source_id, latitude, longitude, area_km2, output, water_source=None, water_source_id=None, side_meters=None, geography=None, road_source=None, road_source_id=None, land_cover_source=None, land_cover_source_id=None, parcel_soil_source=None, parcel_soil_source_id=None, boundary=None):
    if area_km2 not in (1, 4, 9) or not (-80 <= latitude <= 80 and -180 <= longitude < 180):
        raise ValueError("Selection is outside the supported coordinate range or area presets.")
    if not source_id.strip():
        raise ValueError("A versioned elevation source identifier is required.")

    if (water_source is None) != (water_source_id is None) or (water_source_id is not None and not water_source_id.strip()):
        raise ValueError("Supply both a water polygon dataset and its versioned identifier.")

    report_progress = output is not None and os.environ.get("FARMLAND_TERRAIN_PROGRESS") == "1"

    def stage(name):
        if report_progress:
            print("FARMLAND_STAGE " + name, flush=True)

    chunks_per_axis = math.isqrt(area_km2)
    if side_meters is not None and (not isinstance(side_meters, int) or not 500 <= side_meters <= 3000
                                    or (side_meters + CHUNK_METERS - 1) // CHUNK_METERS != chunks_per_axis):
        raise ValueError("Custom boundary width does not match the tile layout.")
    extent = side_meters if side_meters is not None else chunks_per_axis * CHUNK_METERS
    polygon = boundary_polygon(boundary, extent)
    stage("fetching_datasets")
    gdal.UseExceptions()
    raster = gdal.Open(str(source))
    if raster.RasterCount != 1 or raster.GetSpatialRef() is None:
        raise ValueError("Supply a georeferenced, single-band elevation raster in meters.")

    # Build the local grid in a metric projection centered on the selected location.
    local = osr.SpatialReference()
    local.ImportFromProj4(f"+proj=aeqd +lat_0={latitude} +lon_0={longitude} +datum=WGS84 +units=m +no_defs")

    spacing = extent / (chunks_per_axis * CELLS_PER_CHUNK)
    samples = chunks_per_axis * CELLS_PER_CHUNK + 1
    # GDAL bounds describe pixel edges. Extend half a cell to sample the mesh boundary.
    edge = (extent + spacing) / 2
    stage("generating_heightmap")
    grid = gdal.Warp(
        "", raster, format="MEM", dstSRS=local.ExportToWkt(),
        outputBounds=(-edge, -edge, edge, edge), width=samples, height=samples,
        outputType=gdal.GDT_Float32, dstNodata=float("nan"), resampleAlg="bilinear",
    )
    heights = grid.GetRasterBand(1).ReadAsArray()
    if not np.isfinite(heights).all():
        raise TerrainCoverageError("Elevation source does not cover the requested area.")

    if (road_source is None) != (road_source_id is None):
        raise ValueError("Supply both a road dataset and its identifier.")
    water = rasterize_water(water_source, grid) if water_source is not None else None
    if (land_cover_source is None) != (land_cover_source_id is None):
        raise ValueError("Supply both a land-cover dataset and its identifier.")
    land_cover = summarize_land_cover(land_cover_source, land_cover_source_id, local, edge, samples) \
        if land_cover_source is not None else None
    overview = terrain_overview(heights, spacing, water)
    if output is None:
        starter_site = find_starter_site(heights, spacing, water, polygon)
        preview_cells = 8
        step = (heights.shape[0] - 1) // preview_cells
        preview_grid = {
            "axis": preview_cells + 1,
            "heightsMeters": np.round(heights[::step, ::step].astype(np.float64), 2).ravel().tolist(),
            "water": water[::step, ::step].ravel().tolist() if water is not None else None,
        }
        return {"sourceId": source_id, "waterSourceId": water_source_id, "overview": overview,
                "starterSite": starter_site, "previewGrid": preview_grid, **({"landCover": land_cover} if land_cover is not None else {}), **({"geography": geography} if geography is not None else {})}

    stage("building_chunks")
    chunks = []
    output.mkdir()
    try:
        for north_to_south in range(chunks_per_axis):
            row = north_to_south * CELLS_PER_CHUNK
            for west_to_east in range(chunks_per_axis):
                col = west_to_east * CELLS_PER_CHUNK
                filename = f"height-{west_to_east}-{north_to_south}.f32"
                window = np.s_[row:row + CELLS_PER_CHUNK + 1, col:col + CELLS_PER_CHUNK + 1]
                height_bytes = heights[window].astype("<f4").tobytes()
                (output / filename).write_bytes(height_bytes)
                tile_water = water[window] if water is not None else None
                chunk = {"x": west_to_east, "y": north_to_south, "file": filename,
                         "sha256": sha256(height_bytes).hexdigest(),
                         "overview": terrain_overview(heights[window], spacing, tile_water)}
                if tile_water is not None:
                    water_filename = f"water-{west_to_east}-{north_to_south}.u8"
                    water_bytes = tile_water.tobytes()
                    (output / water_filename).write_bytes(water_bytes)
                    chunk["waterFile"] = water_filename
                    chunk["waterSha256"] = sha256(water_bytes).hexdigest()
                chunks.append(chunk)

        stage("placing_starter_farm")
        starter_site = find_starter_site(heights, spacing, water, polygon)
        parcels = parcel_grid(heights, spacing, water, starter_site, polygon)
        if (parcel_soil_source is None) != (parcel_soil_source_id is None):
            raise ValueError("Supply both a parcel soil layer and its identifier.")
        if parcel_soil_source is not None:
            add_parcel_soils(parcels, parcel_soil_source, parcel_soil_source_id, local)
        expansion_site = find_starter_site(heights, spacing, water, polygon, occupied=starter_site) if starter_site else None
        road_paths = add_road_distances(parcels, road_source, local, extent, polygon) if road_source is not None else []

        manifest = {
            "version": 1,
            "sourceId": source_id,
            "center": {"latitude": latitude, "longitude": longitude},
            "areaKm2": area_km2,
            "crsWkt": local.ExportToWkt(),
            "northwestMeters": {"east": -extent / 2, "north": extent / 2},
            "samplesPerChunkAxis": CELLS_PER_CHUNK + 1,
            "sampleSpacingMeters": spacing,
            "encoding": "float32-le",
            "chunks": chunks,
            "parcels": parcels,
            "overview": overview,
            "starterSite": starter_site,
            "expansionSite": expansion_site,
        }
        if land_cover is not None:
            manifest["landCover"] = land_cover
        if road_source_id is not None:
            manifest["roads"] = {"sourceId": road_source_id, "searchMeters": ROAD_SEARCH_METERS, "paths": road_paths}
        if geography is not None:
            manifest["geography"] = geography
        if boundary is not None:
            manifest["boundary"] = boundary
        if side_meters is not None:
            manifest["sideMeters"] = side_meters
        if water is not None:
            manifest["waterMask"] = {"sourceId": water_source_id, "encoding": "uint8", "waterValue": 1}
        pending_manifest = output / "manifest.tmp"
        pending_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        pending_manifest.rename(output / "manifest.json")
    except (OSError, ValueError):
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--source-id", required=True)
    parser.add_argument("--latitude", type=float, required=True)
    parser.add_argument("--longitude", type=float, required=True)
    parser.add_argument("--area-km2", type=int, choices=(1, 4, 9), required=True)
    parser.add_argument("--side-meters", type=int)
    parser.add_argument("--boundary-json", type=json.loads)
    parser.add_argument("--water-source", type=Path)
    parser.add_argument("--water-source-id")
    parser.add_argument("--geography-json", type=json.loads)
    parser.add_argument("--road-source", type=Path)
    parser.add_argument("--road-source-id")
    parser.add_argument("--land-cover-source", type=Path)
    parser.add_argument("--land-cover-source-id")
    parser.add_argument("--parcel-soil-source", type=Path)
    parser.add_argument("--parcel-soil-source-id")
    args = parser.parse_args()
    if args.preview == (args.output is not None):
        parser.error("Supply either an output directory or --preview.")
    try:
        result = export(
            args.source, args.source_id, args.latitude, args.longitude, args.area_km2,
            args.output, args.water_source, args.water_source_id, args.side_meters, args.geography_json,
            args.road_source, args.road_source_id, args.land_cover_source, args.land_cover_source_id,
            args.parcel_soil_source, args.parcel_soil_source_id, args.boundary_json,
        )
        if args.preview:
            print(json.dumps(result))
    except TerrainCoverageError as error:
        parser.exit(3, f"{error}\n")
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
