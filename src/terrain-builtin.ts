import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoundaryPoint } from './world-boundary.js';

/**
 * A terrain generator that needs no elevation dataset, Python or GDAL, for hosts
 * that cannot run the terrain worker. It writes the same manifest, height and
 * water chunks, parcels and starter site as workers/terrain/export.py, from
 * hills, a river and lakes generated from the location: the same place always
 * gives the same land, and neighbouring selections line up.
 */

export const builtinSourceId = 'farmland-generated-v1';
export const builtinWaterSourceId = 'farmland-generated-water-v1';

const cellsPerChunk = 32;
const chunkMeters = 1000;

export type BuiltinArea = {
  latitude: number;
  longitude: number;
  areaKm2: number;
  sideMeters?: number | null;
  boundary?: BoundaryPoint[] | null;
};

type Grid = { heights: Float64Array; water: Uint8Array; axis: number; spacing: number; extent: number };
type Overview = { minElevationMeters: number; maxElevationMeters: number; steepLandPercent: number | null; waterPercent: number };
type Site = { eastMeters: number; northMeters: number; elevationMeters: number; footprintMeters: number };

const round = (value: number, places: number) => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

// Hash-based value noise: smooth, repeatable and independent of the platform.
function hash(x: number, y: number, seed: number) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function noise(x: number, y: number, seed: number) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const top = hash(x0, y0, seed) + (hash(x0 + 1, y0, seed) - hash(x0, y0, seed)) * sx;
  const bottom = hash(x0, y0 + 1, seed) + (hash(x0 + 1, y0 + 1, seed) - hash(x0, y0 + 1, seed)) * sx;
  return top + (bottom - top) * sy;
}

function fbm(x: number, y: number, seed: number, octaves = 4) {
  let total = 0, amplitude = .5, frequency = 1, weight = 0;
  for (let octave = 0; octave < octaves; octave++) {
    total += amplitude * noise(x * frequency, y * frequency, seed + octave * 101);
    weight += amplitude;
    amplitude *= .5;
    frequency *= 2;
  }
  return total / weight;
}

const smoothstep = (from: number, to: number, value: number) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** Elevation in metres and whether there is water, at a point given in metres on the globe. */
function sample(x: number, y: number) {
  const base = 40 + 260 * fbm(x / 24000, y / 24000, 11, 3);
  const hills = 28 * fbm(x / 1800, y / 1800, 23, 4);
  const detail = 3 * fbm(x / 260, y / 260, 37, 2);
  // A river follows a meandering line where a warped noise field crosses one half.
  const warp = 900 * (fbm(x / 5000, y / 5000, 53, 2) - .5);
  const river = Math.abs(fbm((x + warp) / 7000, (y - warp) / 7000, 61, 3) - .5);
  const riverWater = river < .012;
  const banks = 1 - smoothstep(.012, .05, river);
  // Occasional lakes in low ground.
  const lake = fbm(x / 3200, y / 3200, 79, 3);
  const lakeWater = lake > .74;
  const height = base + hills + detail - 6 * banks - (lakeWater ? 4 : 0);
  return { height, water: riverWater || lakeWater };
}

/** The sampled height and water grid for an area, flattened at its centre for the starter farm. */
export function generateGrid(area: BuiltinArea): Grid {
  const chunks = Math.round(Math.sqrt(area.areaKm2));
  const extent = area.sideMeters ?? chunks * chunkMeters;
  const axis = chunks * cellsPerChunk + 1;
  const spacing = extent / (chunks * cellsPerChunk);
  // Metres on the globe, so the same place gives the same land in any selection.
  const metresPerDegreeLatitude = 110574;
  const metresPerDegreeLongitude = 111320 * Math.cos(area.latitude * Math.PI / 180);
  const originX = area.longitude * metresPerDegreeLongitude;
  const originY = area.latitude * metresPerDegreeLatitude;
  const heights = new Float64Array(axis * axis);
  const water = new Uint8Array(axis * axis);
  const centre = sample(originX, originY).height;
  for (let row = 0; row < axis; row++) {
    for (let col = 0; col < axis; col++) {
      const east = col * spacing - extent / 2, north = extent / 2 - row * spacing;
      const point = sample(originX + east, originY + north);
      // Keep the middle dry and gently sloped so a starter farm always fits there.
      const distance = Math.hypot(east, north);
      const flat = 1 - smoothstep(140, 420, distance);
      heights[row * axis + col] = point.height * (1 - flat) + centre * flat;
      water[row * axis + col] = point.water && distance > 300 ? 1 : 0;
    }
  }
  return { heights, water, axis, spacing, extent };
}

type View = { values: Float64Array; water: Uint8Array; rows: number; cols: number; spacing: number };

function window(grid: Grid, row: number, col: number, rows: number, cols: number): View {
  const values = new Float64Array(rows * cols), water = new Uint8Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      values[r * cols + c] = grid.heights[(row + r) * grid.axis + col + c];
      water[r * cols + c] = grid.water[(row + r) * grid.axis + col + c];
    }
  }
  return { values, water, rows, cols, spacing: grid.spacing };
}

/** Slope magnitude at each sample, as numpy.gradient computes it: central inside, one-sided at the edges. */
function slopes(view: View) {
  const { values, rows, cols, spacing } = view;
  const at = (r: number, c: number) => values[r * cols + c];
  const result = new Float64Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const north = rows < 2 ? 0 : r === 0 ? (at(1, c) - at(0, c)) / spacing
        : r === rows - 1 ? (at(r, c) - at(r - 1, c)) / spacing : (at(r + 1, c) - at(r - 1, c)) / (2 * spacing);
      const east = cols < 2 ? 0 : c === 0 ? (at(r, 1) - at(r, 0)) / spacing
        : c === cols - 1 ? (at(r, c) - at(r, c - 1)) / spacing : (at(r, c + 1) - at(r, c - 1)) / (2 * spacing);
      result[r * cols + c] = Math.hypot(north, east);
    }
  }
  return result;
}

export function terrainOverview(view: View): Overview {
  const grade = slopes(view);
  let min = Infinity, max = -Infinity, land = 0, steep = 0, wet = 0;
  for (let index = 0; index < view.values.length; index++) {
    min = Math.min(min, view.values[index]);
    max = Math.max(max, view.values[index]);
    if (view.water[index]) wet++;
    else {
      land++;
      if (grade[index] >= .15) steep++;
    }
  }
  return {
    minElevationMeters: round(min, 2),
    maxElevationMeters: round(max, 2),
    steepLandPercent: land ? round(steep / land * 100, 2) : null,
    waterPercent: round(wet / view.values.length * 100, 2),
  };
}

// Point and square tests against the player's drawn boundary, in local metres.
function insidePolygon(points: BoundaryPoint[], east: number, north: number) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a.north > north) !== (b.north > north) &&
        east < (b.east - a.east) * (north - a.north) / (b.north - a.north) + a.east) inside = !inside;
  }
  return inside;
}

function onSegment(east: number, north: number, a: BoundaryPoint, b: BoundaryPoint) {
  const cross = (b.east - a.east) * (north - a.north) - (b.north - a.north) * (east - a.east);
  return Math.abs(cross) < 1e-6 && east >= Math.min(a.east, b.east) - 1e-6 && east <= Math.max(a.east, b.east) + 1e-6 &&
    north >= Math.min(a.north, b.north) - 1e-6 && north <= Math.max(a.north, b.north) + 1e-6;
}

function crosses(p: BoundaryPoint, q: BoundaryPoint, a: BoundaryPoint, b: BoundaryPoint) {
  const side = (o: BoundaryPoint, s: BoundaryPoint, t: BoundaryPoint) =>
    Math.sign((s.east - o.east) * (t.north - o.north) - (s.north - o.north) * (t.east - o.east));
  return side(p, q, a) * side(p, q, b) < 0 && side(a, b, p) * side(a, b, q) < 0;
}

export function containsSquare(boundary: BoundaryPoint[] | null | undefined, west: number, north: number, side: number) {
  if (!boundary) return true;
  const corners = [
    { east: west, north }, { east: west + side, north },
    { east: west + side, north: north - side }, { east: west, north: north - side },
  ];
  const edges = boundary.map((point, index) => [point, boundary[(index + 1) % boundary.length]] as const);
  for (const corner of corners) {
    if (!insidePolygon(boundary, corner.east, corner.north) &&
        !edges.some(([a, b]) => onSegment(corner.east, corner.north, a, b))) return false;
  }
  for (let index = 0; index < 4; index++) {
    const p = corners[index], q = corners[(index + 1) % 4];
    if (edges.some(([a, b]) => crosses(p, q, a, b))) return false;
  }
  // A boundary vertex strictly inside the square means the boundary cuts into it.
  return !boundary.some((point) => point.east > west + 1e-6 && point.east < west + side - 1e-6 &&
    point.north < north - 1e-6 && point.north > north - side + 1e-6);
}

/** The nearest flat, dry four-cell square to the centre (or clear of [occupied]), as export.py places it. */
export function findStarterSite(grid: Grid, boundary?: BoundaryPoint[] | null, occupied?: Site | null): Site | null {
  const size = 5, margin = 2;
  const { axis, spacing } = grid;
  const steep = slopes(window(grid, 0, 0, axis, axis));
  const footprint = (size - 1) * spacing;
  const centre = (axis - 1) / 2;
  const candidates: { row: number; col: number; high: number; east: number; north: number }[] = [];
  for (let row = 0; row + size <= axis; row++) {
    for (let col = 0; col + size <= axis; col++) {
      let low = Infinity, high = -Infinity, ok = true;
      for (let r = row; r < row + size && ok; r++) {
        for (let c = col; c < col + size; c++) {
          const index = r * axis + c;
          if (grid.water[index] || steep[index] > .12) { ok = false; break; }
          low = Math.min(low, grid.heights[index]);
          high = Math.max(high, grid.heights[index]);
        }
      }
      if (!ok || high - low > footprint * .12) continue;
      const east = (col + margin - centre) * spacing - (occupied?.eastMeters ?? 0);
      const north = (centre - row - margin) * spacing - (occupied?.northMeters ?? 0);
      if (occupied) {
        const clearance = (occupied.footprintMeters + footprint) / 2 + spacing;
        if (Math.abs(east) < clearance && Math.abs(north) < clearance) continue;
      }
      candidates.push({ row, col, high, east, north });
    }
  }
  candidates.sort((a, b) => (a.east ** 2 + a.north ** 2) - (b.east ** 2 + b.north ** 2));
  for (const { row, col, high } of candidates) {
    const east = (col + margin - centre) * spacing;
    const north = (centre - row - margin) * spacing;
    if (containsSquare(boundary, east - footprint / 2, north + footprint / 2, footprint))
      return { eastMeters: east, northMeters: north, elevationMeters: high, footprintMeters: footprint };
  }
  return null;
}

/** The 4 × 4 parcels of the world, with their land and whether the player may buy them. */
export function parcelGrid(grid: Grid, starter: Site | null, boundary?: BoundaryPoint[] | null) {
  const cells = grid.axis - 1;
  const width = Math.floor(cells / 4);
  const extent = cells * grid.spacing;
  const wet: [number, number][] = [];
  for (let index = 0; index < grid.water.length; index++) {
    if (grid.water[index]) wet.push([Math.floor(index / grid.axis), index % grid.axis]);
  }
  const parcels = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const row = y * width, col = x * width;
      const overview = terrainOverview(window(grid, row, col, width + 1, width + 1));
      const west = col * grid.spacing - extent / 2;
      const north = extent / 2 - row * grid.spacing;
      const side = width * grid.spacing;
      let reserved = false;
      if (starter) {
        const radius = (side + starter.footprintMeters) / 2;
        reserved = Math.abs(west + side / 2 - starter.eastMeters) <= radius &&
          Math.abs(north - side / 2 - starter.northMeters) <= radius;
      }
      const insideBoundary = containsSquare(boundary, west, north, side);
      const eligible = insideBoundary && !reserved && starter !== null && overview.waterPercent === 0 &&
        overview.steepLandPercent !== null && overview.steepLandPercent <= 20;
      let nearest: number | null = null;
      for (const [wetRow, wetCol] of wet) {
        const distance = Math.hypot(wetRow - (row + width / 2), wetCol - (col + width / 2));
        if (nearest === null || distance < nearest) nearest = distance;
      }
      parcels.push({
        code: `${x}-${y}`, westMeters: west, northMeters: north, sideMeters: side, reserved, eligible, overview,
        ...(boundary ? { insideBoundary } : {}),
        nearestWaterSampleMeters: nearest === null ? null : round(nearest * grid.spacing, 1),
      });
    }
  }
  return parcels;
}

/** What the preview step shows before the player commits to a place, as `export.py --preview` reports it. */
export function builtinPreview(area: BuiltinArea) {
  const grid = generateGrid(area);
  const cells = 8;
  const step = (grid.axis - 1) / cells;
  const heightsMeters: number[] = [], water: number[] = [];
  for (let row = 0; row <= cells; row++) {
    for (let col = 0; col <= cells; col++) {
      const index = row * step * grid.axis + col * step;
      heightsMeters.push(round(grid.heights[index], 2));
      water.push(grid.water[index]);
    }
  }
  return {
    sourceId: builtinSourceId,
    waterSourceId: builtinWaterSourceId,
    overview: terrainOverview(window(grid, 0, 0, grid.axis, grid.axis)),
    starterSite: findStarterSite(grid, area.boundary),
    previewGrid: { axis: cells + 1, heightsMeters, water },
  };
}

const localCrs = (latitude: number, longitude: number) =>
  `PROJCS["FarmLand local",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],` +
  `PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Azimuthal_Equidistant"],` +
  `PARAMETER["latitude_of_center",${latitude}],PARAMETER["longitude_of_center",${longitude}],` +
  `PARAMETER["false_easting",0],PARAMETER["false_northing",0],UNIT["metre",1]]`;

/** Writes the world's chunks and manifest into [output], which must not exist yet. */
export async function writeBuiltinTerrain(area: BuiltinArea, output: string, stage?: (name: 'building_chunks' | 'placing_starter_farm') => Promise<void>) {
  const grid = generateGrid(area);
  const chunks = Math.round(Math.sqrt(area.areaKm2));
  await mkdir(output);
  try {
    await stage?.('building_chunks');
    const files = [];
    for (let northToSouth = 0; northToSouth < chunks; northToSouth++) {
      for (let westToEast = 0; westToEast < chunks; westToEast++) {
        const tile = window(grid, northToSouth * cellsPerChunk, westToEast * cellsPerChunk, cellsPerChunk + 1, cellsPerChunk + 1);
        const heights = Buffer.alloc(tile.values.length * 4);
        tile.values.forEach((value, index) => heights.writeFloatLE(value, index * 4));
        const water = Buffer.from(tile.water);
        const file = `height-${westToEast}-${northToSouth}.f32`, waterFile = `water-${westToEast}-${northToSouth}.u8`;
        await writeFile(join(output, file), heights);
        await writeFile(join(output, waterFile), water);
        files.push({
          x: westToEast, y: northToSouth, file, sha256: createHash('sha256').update(heights).digest('hex'),
          overview: terrainOverview(tile), waterFile, waterSha256: createHash('sha256').update(water).digest('hex'),
        });
      }
    }
    await stage?.('placing_starter_farm');
    const starterSite = findStarterSite(grid, area.boundary);
    const manifest = {
      version: 1,
      sourceId: builtinSourceId,
      center: { latitude: area.latitude, longitude: area.longitude },
      areaKm2: area.areaKm2,
      crsWkt: localCrs(area.latitude, area.longitude),
      northwestMeters: { east: -grid.extent / 2, north: grid.extent / 2 },
      samplesPerChunkAxis: cellsPerChunk + 1,
      sampleSpacingMeters: grid.spacing,
      encoding: 'float32-le',
      chunks: files,
      parcels: parcelGrid(grid, starterSite, area.boundary),
      overview: terrainOverview(window(grid, 0, 0, grid.axis, grid.axis)),
      starterSite,
      expansionSite: starterSite ? findStarterSite(grid, area.boundary, starterSite) : null,
      ...(area.boundary ? { boundary: area.boundary } : {}),
      ...(area.sideMeters ? { sideMeters: area.sideMeters } : {}),
      waterMask: { sourceId: builtinWaterSourceId, encoding: 'uint8', waterValue: 1 },
    };
    await writeFile(join(output, 'manifest.tmp'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await rename(join(output, 'manifest.tmp'), join(output, 'manifest.json'));
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}
