import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { builtinPreview, containsSquare, writeBuiltinTerrain } from '../dist/terrain-builtin.js';
import { processTerrainQueue } from '../dist/terrain-job.js';

const karachi = { latitude: 24.87194, longitude: 66.98806, areaKm2: 4 };

test('the built-in preview is the same every time and always has a starter site', () => {
  const preview = builtinPreview(karachi);
  assert.deepEqual(builtinPreview(karachi), preview);
  assert.equal(preview.sourceId, 'farmland-generated-v1');
  assert.equal(preview.previewGrid.axis, 9);
  assert.equal(preview.previewGrid.heightsMeters.length, 81);
  assert.equal(preview.previewGrid.water.length, 81);
  for (const place of [[51.5, -0.12, 1], [-33.9, 18.4, 9], [64.1, -21.9, 4], [-79.9, 179.9, 1]]) {
    const [latitude, longitude, areaKm2] = place;
    const { starterSite, overview } = builtinPreview({ latitude, longitude, areaKm2 });
    assert.ok(starterSite, `starter site at ${place}`);
    assert.ok(overview.minElevationMeters <= overview.maxElevationMeters);
  }
});

test('a drawn boundary keeps the starter site inside it', () => {
  const boundary = [{ east: 100, north: 600 }, { east: 700, north: 600 }, { east: 700, north: 0 }, { east: 100, north: 0 }];
  const { starterSite } = builtinPreview({ ...karachi, sideMeters: 2000, boundary });
  const half = starterSite.footprintMeters / 2;
  assert.ok(containsSquare(boundary, starterSite.eastMeters - half, starterSite.northMeters + half, starterSite.footprintMeters));
  assert.equal(containsSquare(boundary, -100, 100, 300), false);
});

test('a written world has the chunks, parcels and manifest the app reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terrain-builtin-'));
  try {
    const output = join(root, 'world');
    await writeBuiltinTerrain({ ...karachi, areaKm2: 9 }, output);
    const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.encoding, 'float32-le');
    assert.equal(manifest.samplesPerChunkAxis, 33);
    assert.equal(manifest.chunks.length, 9);
    assert.equal(manifest.parcels.length, 16);
    assert.deepEqual(manifest.northwestMeters, { east: -1500, north: 1500 });
    assert.ok(manifest.starterSite && manifest.expansionSite);
    assert.ok(manifest.parcels.some((parcel) => parcel.reserved));
    const files = await readdir(output);
    for (const chunk of manifest.chunks) {
      assert.equal((await readFile(join(output, chunk.file))).length, 33 * 33 * 4);
      assert.equal((await readFile(join(output, chunk.waterFile))).length, 33 * 33);
    }
    assert.ok(!files.includes('manifest.tmp'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('queued worlds are built and marked ready without the Python worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terrain-builtin-'));
  const stages = [];
  let result;
  let job = { worldId: 'world-1', leaseId: 'lease-1', ...karachi, sideMeters: null, boundary: null };
  const queue = {
    async claim() { const next = job; job = undefined; return next; },
    async advance(_job, stage) { stages.push(stage); },
    async complete(_job, outcome, publish) { await publish(); result = outcome; return true; },
  };
  try {
    assert.equal(await processTerrainQueue(queue, { builtin: true, root }), 'ready');
    assert.deepEqual(result, { failureCode: null });
    assert.deepEqual(stages, ['generating_heightmap', 'building_chunks', 'placing_starter_farm']);
    assert.ok((await readdir(join(root, 'world-1', 'lease-1'))).includes('manifest.json'));
    assert.equal(await processTerrainQueue(queue, { builtin: true, root }), 'idle');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
