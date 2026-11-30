import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

from export import TerrainCoverageError, export


raster = os.environ.get("TEST_TERRAIN_SOURCE")
water_source = os.environ.get("TEST_TERRAIN_WATER_SOURCE")


@unittest.skipUnless(raster and water_source, "Set both real pilot dataset paths.")
class PilotTerrainTest(unittest.TestCase):
    def test_real_pilot_presets_and_coverage(self):
        center = (37.7598, -122.499)
        elevation_id = "USGS-3DEP/USGS_13_n38w123_20220810"
        water_id = "TIGER2024/tl_2024_06075_areawater"
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            for axis, side_meters in ((1, None), (2, None), (3, None), (3, 2500)):
                with self.subTest(area=axis * axis, side_meters=side_meters):
                    target = root / f"{axis}-{side_meters}"
                    export(Path(raster), elevation_id, *center, axis * axis, target,
                           Path(water_source), water_id, side_meters)
                    manifest = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
                    self.assertEqual(manifest["sourceId"], elevation_id)
                    self.assertEqual(manifest["waterMask"]["sourceId"], water_id)
                    self.assertEqual(manifest["areaKm2"], axis * axis)
                    self.assertEqual(manifest.get("sideMeters"), side_meters)
                    expected_spacing = (side_meters or axis * 1000) / (axis * 32)
                    self.assertEqual(manifest["sampleSpacingMeters"], expected_spacing)
                    overview = manifest["overview"]
                    self.assertLess(overview["minElevationMeters"], overview["maxElevationMeters"])
                    self.assertTrue(0 <= overview["steepLandPercent"] <= 100)
                    self.assertTrue(0 <= overview["waterPercent"] <= 100)
                    self.assertEqual(len(manifest["chunks"]), axis * axis)
                    tiles = {}
                    for chunk in manifest["chunks"]:
                        x, y = chunk["x"], chunk["y"]
                        heights = np.fromfile(target / chunk["file"], dtype="<f4").reshape(33, 33)
                        water = np.fromfile(target / chunk["waterFile"], dtype=np.uint8).reshape(33, 33)
                        self.assertTrue(np.isfinite(heights).all())
                        self.assertTrue(np.isin(water, (0, 1)).all())
                        tiles[x, y] = (heights, water)

                    self.assertEqual(set(tiles), {(x, y) for x in range(axis) for y in range(axis)})
                    for (x, y), layers in tiles.items():
                        for layer_index, layer in enumerate(layers):
                            if x > 0:
                                np.testing.assert_array_equal(layer[:, 0], tiles[x - 1, y][layer_index][:, -1])
                            if y > 0:
                                np.testing.assert_array_equal(layer[0, :], tiles[x, y - 1][layer_index][-1, :])

                    site = manifest["starterSite"]
                    self.assertIsNotNone(site)
                    half_width = (side_meters or axis * 1000) / 2
                    site_column = round((half_width + site["eastMeters"]) / expected_spacing)
                    site_row = round((half_width - site["northMeters"]) / expected_spacing)
                    footprint_heights = []
                    for row in range(site_row - 2, site_row + 3):
                        for column in range(site_column - 2, site_column + 3):
                            tile_x = min(column // 32, axis - 1)
                            tile_y = min(row // 32, axis - 1)
                            local_row, local_col = row - tile_y * 32, column - tile_x * 32
                            heights, water = tiles[tile_x, tile_y]
                            self.assertEqual(water[local_row, local_col], 0)
                            footprint_heights.append(heights[local_row, local_col])
                    self.assertEqual(site["elevationMeters"], max(footprint_heights))
                    self.assertLessEqual(max(footprint_heights) - min(footprint_heights),
                                         0.12 * site["footprintMeters"])

                    if axis == 3:
                        masks = np.concatenate([water.ravel() for _, water in tiles.values()])
                        self.assertEqual(set(masks), {0, 1})

            missing = root / "uncovered"
            with self.assertRaises(TerrainCoverageError):
                export(Path(raster), elevation_id, 0, 0, 1, missing, Path(water_source), water_id)
            self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
