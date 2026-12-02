"""Prepare a cropped USDA Soil Data Access map-unit layer for the terrain exporter."""
import argparse
import json
from pathlib import Path
from urllib.request import Request, urlopen

from osgeo import ogr


def fetch_soil(bounds):
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90
            and east - west <= 1 and north - south <= 1):
        raise ValueError("Supply west south east north bounds spanning at most one degree.")
    area = f"POLYGON (({west} {south}, {east} {south}, {east} {north}, {west} {north}, {west} {south}))"
    query = f"""
SELECT p.mukey, mu.muname,
       p.mupolygongeo.STIntersection(geometry::STGeomFromText('{area}', 4326)).STAsText() AS wkt
FROM SDA_Get_Mupolygonkey_from_intersection_with_WktWgs84('{area}') AS hits
JOIN mupolygon AS p ON p.mupolygonkey = hits.mupolygonkey
JOIN mapunit AS mu ON mu.mukey = p.mukey
"""
    request = Request("https://sdmdataaccess.sc.egov.usda.gov/Tabular/post.rest",
                      json.dumps({"format": "JSON+COLUMNNAME", "query": query}).encode(),
                      {"Content-Type": "application/json"})
    with urlopen(request, timeout=60) as response:
        contents = response.read(32 * 1024 * 1024 + 1)
    if len(contents) > 32 * 1024 * 1024:
        raise ValueError("Soil response exceeds the size limit. Use smaller bounds.")
    return json.loads(contents)["Table"]


def to_geojson(table):
    if not table or table[0] != ["mukey", "muname", "wkt"]:
        raise ValueError("Unexpected Soil Data Access response.")
    features = []
    for key, name, wkt in table[1:]:
        shape = ogr.CreateGeometryFromWkt(wkt)
        if shape is None or shape.IsEmpty():
            continue
        if ogr.GT_Flatten(shape.GetGeometryType()) not in (ogr.wkbPolygon, ogr.wkbMultiPolygon):
            continue
        features.append({"type": "Feature", "properties": {"mukey": str(key), "muname": name},
                         "geometry": json.loads(ogr.ForceToMultiPolygon(shape).ExportToJson())})
    if not features:
        raise ValueError("The requested area has no soil polygons.")
    return {"type": "FeatureCollection", "features": features}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("bounds", type=float, nargs=4, metavar=("WEST", "SOUTH", "EAST", "NORTH"))
    args = parser.parse_args()
    result = to_geojson(fetch_soil(args.bounds))
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(result, output)
