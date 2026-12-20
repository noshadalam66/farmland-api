from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from osgeo import gdal, ogr, osr

from export import export, find_starter_site, terrain_overview
from upgrade_geography import upgrade

gdal.UseExceptions()


class TerrainExportTest(unittest.TestCase):
    def test_overview_uses_grade_and_excludes_water_from_steep_land(self):
        heights = np.array([[0, 3, 6], [0, 3, 6], [0, 3, 6]], dtype=np.float32)
        water = np.array([[0, 0, 1], [0, 0, 1], [0, 0, 1]], dtype=np.uint8)
        self.assertEqual(terrain_overview(heights, 10, water), {
            "minElevationMeters": 0,
            "maxElevationMeters": 6,
            "steepLandPercent": 100,
            "waterPercent": 33.33,
        })
        self.assertIsNone(terrain_overview(heights, 10, None)["waterPercent"])
        self.assertIsNone(terrain_overview(heights, 10, np.ones_like(water))["steepLandPercent"])
        self.assertEqual(terrain_overview(np.zeros_like(heights), 10, None)["steepLandPercent"], 0)

    def test_starter_site_avoids_water_and_steep_terrain(self):
        flat = np.full((11, 11), 12, dtype=np.float32)
        dry = np.zeros_like(flat, dtype=np.uint8)
        self.assertEqual(find_starter_site(flat, 10, dry), {
            "eastMeters": 0.0, "northMeters": 0.0, "elevationMeters": 12.0, "footprintMeters": 40,
        })
        dry[:, :6] = 1
        self.assertEqual(find_starter_site(flat, 10, dry)["eastMeters"], 30)
        steep = flat + np.arange(11) * 5
        self.assertIsNone(find_starter_site(steep, 10, dry))
        self.assertIsNone(find_starter_site(flat, 10, np.ones_like(dry)))
        self.assertIsNone(find_starter_site(flat, 10, None))

    def test_geographic_expansion_and_roads_upgrade_existing_artifact(self):
        with TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            crs = osr.SpatialReference()
            crs.ImportFromProj4("+proj=aeqd +lat_0=25 +lon_0=51 +datum=WGS84 +units=m +no_defs")
            src = root / "source.tif"
            grid = gdal.GetDriverByName("GTiff").Create(str(src), 64, 64, 1, gdal.GDT_Float32)
            grid.SetProjection(crs.ExportToWkt())
            grid.SetGeoTransform((-800, 25, 0, 800, 0, -25))
            grid.GetRasterBand(1).Fill(20)
            grid = None

            water = root / "water.gpkg"
            vector = ogr.GetDriverByName("GPKG").CreateDataSource(str(water))
            vector.CreateLayer("water", crs, ogr.wkbPolygon)
            vector = None

            roads = root / "roads.gpkg"
            vector = ogr.GetDriverByName("GPKG").CreateDataSource(str(roads))
            layer = vector.CreateLayer("roads", crs, ogr.wkbMultiLineString)
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetGeometry(ogr.CreateGeometryFromWkt(
                "MULTILINESTRING ((-700 200, 700 200), (-700 -410,700 -410))"
            ))
            self.assertEqual(layer.CreateFeature(feature), ogr.OGRERR_NONE)
            vector = None

            output = root / "world"
            boundary = [{"east": east, "north": north} for east, north in
                        [(-400, 350), (400, 350), (400, -350), (-400, -350)]]
            export(src, "dem", 25, 51, 1, output, water, "water",
                   road_source=roads, road_source_id="roads", boundary=boundary)
            path = output / "manifest.json"
            fresh = json.loads(path.read_text())
            self.assertEqual(len(fresh["roads"]["paths"]), 1)
            for east, north in fresh["roads"]["paths"][0]:
                self.assertAlmostEqual(abs(east), 400)
                self.assertAlmostEqual(north, 200)
            starter, expansion = fresh["starterSite"], fresh["expansionSite"]
            self.assertGreater(max(abs(starter[key] - expansion[key])
                                   for key in ("eastMeters", "northMeters")), starter["footprintMeters"])

            legacy = {key: value for key, value in fresh.items() if key not in ("roads", "expansionSite")}
            path.write_text(json.dumps(legacy))
            upgrade(output, roads, "roads")
            self.assertEqual(json.loads(path.read_text()), fresh)
            upgrade(output, roads, "roads")
            self.assertEqual(json.loads(path.read_text()), fresh)

    def test_chunks_share_edges_and_reject_missing_coverage(self):
        with TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            src = root / "source.tif"
            grid = gdal.GetDriverByName("GTiff").Create(str(src), 128, 128, 1, gdal.GDT_Float32)
            crs = osr.SpatialReference()
            crs.ImportFromProj4("+proj=aeqd +lat_0=25 +lon_0=51 +datum=WGS84 +units=m +no_defs")
            grid.SetProjection(crs.ExportToWkt())
            grid.SetGeoTransform((-1600, 25, 0, 1600, 0, -25))
            row, col = np.indices((128, 128))
            grid.GetRasterBand(1).WriteArray(row + 2 * col)
            grid = None

            output = root / "world"
            progress = StringIO()
            with patch.dict(os.environ, {"FARMLAND_TERRAIN_PROGRESS": "1"}), redirect_stdout(progress):
                export(src, "test-dem/1", 25, 51, 4, output)
            self.assertEqual(progress.getvalue().splitlines(), [
                "FARMLAND_STAGE fetching_datasets",
                "FARMLAND_STAGE generating_heightmap",
                "FARMLAND_STAGE building_chunks",
                "FARMLAND_STAGE placing_starter_farm",
            ])
            manifest = json.loads((output / "manifest.json").read_text())
            self.assertEqual(len(manifest["chunks"]), 4)
            self.assertEqual(manifest["samplesPerChunkAxis"], 33)
            self.assertEqual(manifest["sampleSpacingMeters"], 31.25)
            self.assertIsNone(manifest["overview"]["waterPercent"])

            def heights(x, y):
                return np.fromfile(output / f"height-{x}-{y}.f32", dtype="<f4").reshape(33, 33)

            northwest = heights(0, 0)
            self.assertLess(northwest[0, 0], northwest[-1, -1])
            np.testing.assert_array_equal(northwest[:, -1], heights(1, 0)[:, 0])
            np.testing.assert_array_equal(northwest[-1, :], heights(0, 1)[0, :])

            water_source = root / "water.gpkg"
            vector = ogr.GetDriverByName("GPKG").CreateDataSource(str(water_source))
            layer = vector.CreateLayer("water", crs, ogr.wkbPolygon)
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetGeometry(ogr.CreateGeometryFromWkt(
                "POLYGON ((-1600 -1600,250 -1600,250 1600,-1600 1600,-1600 -1600))"
            ))
            self.assertEqual(layer.CreateFeature(feature), ogr.OGRERR_NONE)
            vector = None

            masked = root / "masked"
            export(src, "test-dem/1", 25, 51, 4, masked, water_source, "test-water/1")
            masked_manifest = json.loads((masked / "manifest.json").read_text())
            self.assertEqual(masked_manifest["waterMask"]["sourceId"], "test-water/1")
            self.assertEqual(masked_manifest["chunks"][0]["waterFile"], "water-0-0.u8")
            west = np.fromfile(masked / "water-0-0.u8", dtype=np.uint8).reshape(33, 33)
            east = np.fromfile(masked / "water-1-0.u8", dtype=np.uint8).reshape(33, 33)
            self.assertTrue(np.all(west == 1))
            self.assertTrue(np.all(east[:, -1] == 0))
            np.testing.assert_array_equal(west[:, -1], east[:, 0])

            missing = root / "missing"
            with self.assertRaisesRegex(ValueError, "does not cover"):
                export(src, "test-dem/1", 26, 51, 4, missing)
            self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
