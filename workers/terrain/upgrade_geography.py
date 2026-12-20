"""Add geographic overlays to an existing, locally published terrain artifact."""

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
from osgeo import osr

from export import ROAD_SEARCH_METERS, add_road_distances, find_starter_site, boundary_polygon


def assemble(directory, manifest, file_key, digest_key, dtype):
    chunks = math.isqrt(manifest["areaKm2"])
    samples = manifest["samplesPerChunkAxis"]
    stride = samples - 1
    axis = stride * chunks + 1
    grid = np.empty((axis, axis), dtype=dtype)
    seen = set()
    for tile in manifest["chunks"]:
        x, y = tile["x"], tile["y"]
        if not (0 <= x < chunks and 0 <= y < chunks) or (x, y) in seen:
            raise ValueError("Invalid terrain chunk location.")
        seen.add((x, y))
        filename = tile[file_key]
        if Path(filename).name != filename:
            raise ValueError("Invalid terrain chunk filename.")
        content = (directory / filename).read_bytes()
        if digest_key in tile and sha256(content).hexdigest() != tile[digest_key]:
            raise ValueError("Terrain chunk digest mismatch.")
        values = np.frombuffer(content, dtype=dtype).reshape(samples, samples)
        grid[y * stride:y * stride + samples, x * stride:x * stride + samples] = values
    if len(seen) != chunks * chunks or not np.isfinite(grid).all():
        raise ValueError("Terrain chunks are incomplete or invalid.")
    return grid


def upgrade(directory, road_source=None, road_source_id=None):
    if (road_source is None) != (road_source_id is None):
        raise ValueError("Supply both a road dataset and its identifier.")
    path = directory / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if manifest["version"] != 1 or manifest["encoding"] != "float32-le":
        raise ValueError("Unsupported terrain manifest.")
    spacing = manifest["sampleSpacingMeters"]
    extent = spacing * (manifest["samplesPerChunkAxis"] - 1) * math.isqrt(manifest["areaKm2"])
    polygon = boundary_polygon(manifest.get("boundary"), extent)
    starter = manifest.get("starterSite")
    if "expansionSite" not in manifest:
        site = None
        if starter and manifest.get("waterMask"):
            heights = assemble(directory, manifest, "file", "sha256", "<f4")
            water = assemble(directory, manifest, "waterFile", "waterSha256", "u1")
            site = find_starter_site(heights, spacing, water, polygon, occupied=starter)
        manifest["expansionSite"] = site
    if road_source is not None:
        local = osr.SpatialReference()
        local.ImportFromWkt(manifest["crsWkt"])
        paths = add_road_distances(manifest.get("parcels", []), road_source, local, extent, polygon)
        manifest["roads"] = {"sourceId": road_source_id, "searchMeters": ROAD_SEARCH_METERS, "paths": paths}
    pending = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as handle:
            pending = Path(handle.name)
            json.dump(manifest, handle, indent=2)
            handle.write("\n")
        pending.chmod(path.stat().st_mode & 0o777)
        pending.replace(path)
    finally:
        if pending is not None:
            pending.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--road-source", type=Path)
    parser.add_argument("--road-source-id")
    args = parser.parse_args()
    upgrade(args.directory, args.road_source, args.road_source_id)
