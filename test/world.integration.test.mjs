import { createTerrainLinks } from '../dist/terrain-links.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { WorldStore } from '../dist/world.js';
import { createTerrainPreview } from '../dist/terrain-preview.js';
import { readTerrainSourceConfig, terrainRegionOptions } from '../dist/terrain-sources.js';
import { processTerrainJob } from '../dist/terrain-job.js';

test('world selection is private, bounded, and safe to retry', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a test database with migrations 000002 through 000004.');
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const playerUid = randomUUID();
  const otherUid = randomUUID();
  const app = createApp({
    store: new FarmStore(pool),
    worldStore: new WorldStore(pool),
    verifyToken: async (token) => {
      if (token === 'same-account') return { uid: playerUid };
      if (token === 'other-account') return { uid: otherUid };
      throw new Error('Invalid token');
    },
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM world_requests WHERE player_uid = ANY($1)', [[playerUid, otherUid]]);
    } finally {
      await pool.end();
    }
  });

  const request = (token, payload) => app.inject({
    method: payload ? 'POST' : 'GET',
    url: '/v1/world',
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  assert.equal((await request('invalid')).statusCode, 401);
  assert.equal((await request('same-account')).statusCode, 404);

  const selection = { requestId: randomUUID(), latitude: 25.29, longitude: 51.53, areaKm2: 4 };
  for (const invalid of [
    { latitude: 81 },
    { longitude: 180 },
    { areaKm2: 2 },
    { sideMeters: 499 },
    { sideMeters: 2500 },
    { latitude: '25.29' },
    { worldId: randomUUID() },
  ]) {
    assert.equal((await request('same-account', { ...selection, ...invalid })).statusCode, 400);
  }

  const firstAttempts = await Promise.all([
    request('same-account', selection),
    request('same-account', selection),
  ]);
  assert.deepEqual(firstAttempts.map((response) => response.statusCode).sort(), [200, 201]);
  const world = firstAttempts[0].json();
  assert.equal(world.status, 'queued');
  assert.equal(world.areaKm2, 4);
  assert.match(world.worldId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(firstAttempts[1].json(), world);
  assert.deepEqual((await request('same-account')).json(), world);
  assert.equal((await request('other-account')).statusCode, 404);

  const reused = await request('same-account', { ...selection, areaKm2: 9 });
  assert.equal(reused.statusCode, 409);
  assert.equal(reused.json().code, 'request_id_reused');
  assert.equal((await request('same-account', { ...selection, sideMeters: 1800 })).json().code,
    'request_id_reused');
  const secondWorld = await request('same-account', { ...selection, requestId: randomUUID() });
  assert.equal(secondWorld.statusCode, 409);
  assert.equal(secondWorld.json().code, 'world_already_exists');

  const replacement = {
    ...selection, requestId: randomUUID(), replaceFailedRequestId: selection.requestId,
    latitude: 37.77, longitude: -122.42, sideMeters: 1750,
  };
  assert.equal((await request('same-account', replacement)).statusCode, 409);
  assert.equal((await request('other-account', replacement)).statusCode, 409);
  await pool.query(
    "UPDATE world_requests SET status = 'failed', failure_code = 'terrain_export_failed' WHERE player_uid = $1",
    [playerUid],
  );
  assert.equal((await request('same-account', {
    ...replacement, replaceFailedRequestId: randomUUID(),
  })).statusCode, 409);

  const retries = await Promise.all([
    request('same-account', replacement),
    request('same-account', replacement),
  ]);
  assert.deepEqual(retries.map((response) => response.statusCode).sort(), [200, 201]);
  const recovered = retries[0].json();
  assert.deepEqual(retries[1].json(), recovered);
  assert.equal(recovered.worldId, world.worldId);
  assert.equal(recovered.requestId, replacement.requestId);
  assert.equal(recovered.latitude, replacement.latitude);
  assert.equal(recovered.sideMeters, 1750);
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.failureCode, null);
  assert.equal((await request('same-account', selection)).statusCode, 409);

  const cancel = (token, requestId) => app.inject({
    method: 'POST', url: '/v1/world/cancel',
    headers: { authorization: `Bearer ${token}` },
    payload: { requestId },
  });
  assert.equal((await cancel('other-account', replacement.requestId)).statusCode, 404);
  assert.equal((await cancel('same-account', selection.requestId)).statusCode, 409);
  const { rows: [lease] } = await pool.query(
    `UPDATE world_requests SET status = 'generating', lease_id = gen_random_uuid(),
       lease_expires_at = statement_timestamp() + interval '5 minutes'
     WHERE player_uid = $1 RETURNING lease_id`, [playerUid],
  );
  const cancelled = await Promise.all([
    cancel('same-account', replacement.requestId),
    cancel('same-account', replacement.requestId),
  ]);
  for (const response of cancelled) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().failureCode, 'terrain_cancelled');
  }
  assert.deepEqual(cancelled[0].json(), cancelled[1].json());
  assert.equal((await pool.query('SELECT 1 FROM world_requests WHERE lease_id = $1', [lease.lease_id])).rowCount, 0);
  const fresh = await request('same-account', {
    ...selection, requestId: randomUUID(), replaceFailedRequestId: replacement.requestId,
  });
  assert.equal(fresh.statusCode, 201);
  assert.equal(fresh.json().worldId, world.worldId);
  assert.equal((await cancel('same-account', replacement.requestId)).statusCode, 409);

});

test('the terrain worker recovers an expired lease and serves the completed artifact to its owner', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const directory = await mkdtemp(join(tmpdir(), 'farmland-terrain-'));
  const terrainRoot = join(directory, 'terrain');
  const exporter = join(directory, 'exporter.mjs');
  const playerUid = randomUUID();
  const otherUid = randomUUID();
  const store = new WorldStore(pool);
  let failRemoteDeletion = true;
  const remoteDeletions = [];
  const app = createApp({
    store: new FarmStore(pool),
    worldStore: store,
    terrainRoot,
    terrainStorage: {
      links: async () => null,
      removeWorld: async (id) => {
        if (failRemoteDeletion) throw new Error('Storage unavailable');
        remoteDeletions.push(id);
      },
    },
    verifyToken: async (uid) => ({ uid }),
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM world_requests WHERE player_uid = ANY($1)', [[playerUid, otherUid]]);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  await writeFile(exporter, `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const path = process.argv[3];
    await mkdir(path);
    await writeFile(join(path, 'manifest.json'), '{"version":1}');
    await writeFile(join(path, 'height-0-0.f32'), Buffer.alloc(33 * 33 * 4));
    if (process.argv.includes('--water-source')) {
      await writeFile(join(path, 'water-0-0.u8'), Buffer.alloc(33 * 33, 1));
    }
  `);
  await store.queue(playerUid, { requestId: randomUUID(), latitude: 25, longitude: 51, areaKm2: 1 });
  await pool.query(
    `UPDATE world_requests SET status = 'generating', lease_id = gen_random_uuid(),
     lease_expires_at = statement_timestamp() - interval '1 second' WHERE player_uid = $1`,
    [playerUid],
  );

  const config = { root: terrainRoot, source: 'fixture', sourceId: 'fixture/1', python: process.execPath, exporter,
    water: { source: 'water-fixture', sourceId: 'water-fixture/1' } };
  const results = await Promise.all([processTerrainJob(pool, config), processTerrainJob(pool, config)]);
  assert.deepEqual(results.sort(), ['idle', 'ready']);

  const get = (uid, path) => app.inject({ url: path, headers: { authorization: `Bearer ${uid}` } });
  assert.equal((await get(playerUid, '/v1/world')).json().status, 'ready');
  assert.deepEqual((await get(playerUid, '/v1/world/terrain/manifest.json')).json(), { version: 1 });
  const chunk = await get(playerUid, '/v1/world/terrain/height-0-0.f32');
  assert.equal(chunk.statusCode, 200);
  assert.equal(chunk.rawPayload.length, 33 * 33 * 4);
  assert.equal((await get(playerUid, '/v1/world/terrain/height-0-1.f32')).statusCode, 404);
  assert.equal((await get(otherUid, '/v1/world/terrain/manifest.json')).statusCode, 404);
  const water = await get(playerUid, '/v1/world/terrain/water-0-0.u8');
  assert.equal(water.statusCode, 200);
  assert.deepEqual(water.rawPayload, Buffer.alloc(33 * 33, 1));
  assert.equal((await get(otherUid, '/v1/world/terrain/water-0-0.u8')).statusCode, 404);

  const { worldId } = (await get(playerUid, '/v1/world')).json();
  const remove = (uid, id = worldId) => app.inject({
    method: 'POST', url: '/v1/world/delete',
    headers: { authorization: `Bearer ${uid}` }, payload: { worldId: id },
  });
  await pool.query("INSERT INTO farm_world_parcels (world_id, parcel_code) VALUES ($1, '0-0')", [worldId]);
  assert.equal((await remove(otherUid)).statusCode, 204);
  assert.equal((await get(playerUid, '/v1/world')).json().status, 'ready');
  assert.equal((await remove(playerUid)).statusCode, 503);
  assert.equal((await get(playerUid, '/v1/world/terrain/manifest.json')).statusCode, 200);
  failRemoteDeletion = false;
  assert.equal((await remove(playerUid)).statusCode, 204);
  assert.equal((await remove(playerUid)).statusCode, 204);
  assert.equal((await get(playerUid, '/v1/world')).statusCode, 404);
  assert.equal((await get(playerUid, '/v1/world/terrain/manifest.json')).statusCode, 404);
  assert.deepEqual(remoteDeletions, [worldId]);
  assert.equal((await pool.query('SELECT 1 FROM farm_world_parcels WHERE world_id = $1', [worldId])).rowCount, 0);
  await assert.rejects(readdir(join(terrainRoot, worldId)), { code: 'ENOENT' });
  const next = await store.queue(playerUid, { requestId: randomUUID(), latitude: 0, longitude: 0, areaKm2: 1 });
  assert.equal(next.created, true);
  assert.equal((await remove(playerUid, next.world.worldId)).statusCode, 409);
  assert.equal((await remove(playerUid)).statusCode, 204);
  assert.equal((await get(playerUid, '/v1/world')).json().worldId, next.world.worldId);
  await store.cancel(playerUid, next.world.requestId);

  await store.queue(otherUid, { requestId: randomUUID(), latitude: 0, longitude: 0, areaKm2: 1 });
  assert.equal(await processTerrainJob(pool, { ...config, exporter: join(directory, 'missing.mjs') }), 'failed');
  const failed = (await get(otherUid, '/v1/world')).json();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureCode, 'terrain_export_failed');
});

const realSource = process.env.TEST_TERRAIN_SOURCE;
const realWater = process.env.TEST_TERRAIN_WATER_SOURCE;
test('a selected world serves real terrain to a second session of the same account', {
  skip: !realSource || !realWater,
}, async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const root = await mkdtemp(join(tmpdir(), 'farmland-real-terrain-'));
  const uid = randomUUID();
  const catalog = join(root, 'regions.json');
  const { regions: [sfExample, lakeExample, riverExample, tucsonExample, truckeeExample, hiloExample] } = JSON.parse(await readFile(
    new URL('../deploy/terrain-regions.example.json', import.meta.url), 'utf8',
  ));
  const geography = sfExample.geography;
  const readLandCover = (source) => source ? { source, sourceId: 'ESA-WorldCover-2021-v200' } : undefined;
  const readSoils = (source) => source ? { source, sourceId: 'USDA-NRCS-SSURGO/test-cutout' } : undefined;
  const readRoads = (source) => source ? { source, sourceId: 'Census-TIGER-2024-roads' } : undefined;
  const west = {
    id: 'west', center: sfExample.center, bounds: { south: 37.74, west: -122.53, north: 37.78, east: -122.493 },
    source: realSource, sourceId: 'USGS-3DEP', geography,
    roads: readRoads(process.env.TEST_TERRAIN_ROADS_SOURCE),
    parcelSoil: readSoils(process.env.TEST_TERRAIN_PARCEL_SOIL),
    landCover: readLandCover(process.env.TEST_TERRAIN_LAND_COVER),
    water: { source: realWater, sourceId: 'Census-TIGER-2024' },
  };
  const lake = process.env.TEST_TERRAIN_SECOND_SOURCE && process.env.TEST_TERRAIN_SECOND_WATER_SOURCE
    ? {
        roads: readRoads(process.env.TEST_TERRAIN_SECOND_ROADS_SOURCE),
        parcelSoil: readSoils(process.env.TEST_TERRAIN_SECOND_PARCEL_SOIL),
        landCover: readLandCover(process.env.TEST_TERRAIN_SECOND_LAND_COVER),
        center: lakeExample.center, id: 'lake-natoma', bounds: { south: 38.62, west: -121.19, north: 38.66, east: -121.15 },
        geography: lakeExample.geography,
        source: process.env.TEST_TERRAIN_SECOND_SOURCE,
        sourceId: 'USGS-3DEP/USGS_13_n39w122_20250520',
        water: { source: process.env.TEST_TERRAIN_SECOND_WATER_SOURCE, sourceId: 'TIGER2024/tl_2024_06067_areawater' },
      } : null;
  const east = {
    ...west, id: 'east', center: { latitude: 37.7598, longitude: -122.487 }, sourceId: 'USGS-3DEP/east-fixture',
    bounds: { ...west.bounds, west: -122.493, east: -122.47 },
  };
  const riverRoot = process.env.TEST_TERRAIN_RIVER_ROOT;
  const river = riverRoot ? {
    ...riverExample,
    source: join(riverRoot, 'elevation.tif'),
    water: { ...riverExample.water, source: join(riverRoot, 'water.gpkg') },
    landCover: { ...riverExample.landCover, source: join(riverRoot, 'land-cover.tif') },
    parcelSoil: { ...riverExample.parcelSoil, source: join(riverRoot, 'soil.geojson') },
  } : null;
  const exampleWithRoot = (example, root) => root ? {
    ...example,
    source: join(root, 'elevation.tif'),
    water: { ...example.water, source: join(root, 'water', example.water.source.split('/').at(-1)) },
    landCover: { ...example.landCover, source: join(root, 'land-cover.tif') },
    parcelSoil: { ...example.parcelSoil, source: join(root, 'soil.geojson') },
  } : null;
  const tucson = exampleWithRoot(tucsonExample, process.env.TEST_TERRAIN_TUCSON_ROOT);
  const truckee = exampleWithRoot(truckeeExample, process.env.TEST_TERRAIN_TRUCKEE_ROOT);
  const hilo = exampleWithRoot(hiloExample, process.env.TEST_TERRAIN_HILO_ROOT);
  await writeFile(catalog, JSON.stringify({ version: 1, regions: [west, east, lake, river, tucson, truckee, hilo].filter(Boolean) }));
  const config = { root, ...await readTerrainSourceConfig({
    TERRAIN_REGION_CATALOG: catalog, TERRAIN_PYTHON: process.env.TERRAIN_PYTHON,
  }) };
  let now = Date.now();
  const app = createApp({
    store: new FarmStore(pool, root),
    worldStore: new WorldStore(pool),
    terrainRoot: root,
    terrainLinks: createTerrainLinks(Buffer.alloc(32, 5), () => now),
    terrainPreview: createTerrainPreview(config),
    terrainRegions: terrainRegionOptions(config),
    verifyToken: async (token) => ({ uid: token === 'other-account' ? randomUUID() : uid }),
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  const post = (payload) => app.inject({
    method: 'POST', url: '/v1/world', payload,
    headers: { authorization: 'Bearer first-session' },
  });
  const get = (url, token = 'second-session') =>
    app.inject({ url, headers: { authorization: `Bearer ${token}` } });
  const terrain = (name, token) => get('/v1/world/terrain/' + name, token);

  const preview = (payload, token = 'first-session') => app.inject({
    method: 'POST', url: '/v1/world/preview', payload,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const pilot = process.env.TEST_TERRAIN_PILOT ?? 'san-francisco';
  const expectedRegion = { 'san-francisco': west, 'lake-natoma': lake, 'sacramento-river': river, 'tucson-desert': tucson, 'truckee-highland': truckee, 'hilo-tropical': hilo }[pilot];
  assert.ok(expectedRegion, 'Configure datasets for the selected pilot.');
  const supported = { ...expectedRegion.center, areaKm2: 9, sideMeters: 2500 };
  const regions = (await get('/v1/world/regions')).json().regions;
  assert.deepEqual(regions.find((entry) => entry.id === expectedRegion.id), {
    id: expectedRegion.id, label: expectedRegion.geography.label, center: expectedRegion.center,
    biome: expectedRegion.geography.biome,
  });
  assert.equal((await preview(supported, null)).statusCode, 401);
  assert.equal((await preview({ ...supported, areaKm2: 2 })).statusCode, 400);
  const boundary = [{ east: -1250, north: -1250 }, { east: 1250, north: -1250 },
    { east: 1250, north: 1250 }, { east: -1000, north: 1250 }, { east: -1250, north: 1000 }];
  assert.equal((await preview({ ...supported, boundary: [boundary[0], boundary[2], boundary[1], boundary[4]] })).statusCode, 400);
  const previewed = await preview({ ...supported, boundary });
  assert.equal(previewed.statusCode, 200);
  assert.equal(previewed.json().sourceId, expectedRegion.sourceId);
  assert.equal(previewed.json().waterSourceId, expectedRegion.water.sourceId);
  const easternPreview = await preview({ latitude: 37.7598, longitude: -122.487, areaKm2: 1 });
  assert.equal(easternPreview.statusCode, 200);
  assert.equal(easternPreview.json().sourceId, east.sourceId);
  assert.equal((await get('/v1/world')).statusCode, 404);
  assert.equal((await preview({ ...supported, latitude: 0, longitude: 0 })).statusCode, 422);

  const outside = { requestId: randomUUID(), latitude: 0, longitude: 0, areaKm2: 9 };
  assert.equal((await post(outside)).statusCode, 201);
  assert.equal(await processTerrainJob(pool, config), 'failed');
  assert.equal((await get('/v1/world')).json().failureCode, 'terrain_outside_coverage');

  const selection = {
    requestId: randomUUID(), ...supported, boundary,
    replaceFailedRequestId: outside.requestId,
  };
  const submitted = await post(selection);
  assert.equal(submitted.statusCode, 201);
  assert.equal(submitted.json().status, 'queued');
  assert.equal(await processTerrainJob(pool, config), 'ready');

  const ready = (await get('/v1/world')).json();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.sideMeters, 2500);
  assert.deepEqual(ready.boundary, boundary);
  assert.equal(ready.worldId, submitted.json().worldId);
  const response = await terrain('manifest.json');
  assert.equal(response.statusCode, 200);
  const manifest = response.json();
  assert.deepEqual(manifest.boundary, boundary);
  assert.equal(manifest.parcels.find((parcel) => parcel.code === '0-0').insideBoundary, false);
  assert.ok(manifest.parcels.filter((parcel) => parcel.eligible).every((parcel) => parcel.insideBoundary));
  const issue = await get('/v1/world/terrain-links');
  assert.equal(issue.statusCode, 200);
  assert.equal((await get('/v1/world/terrain-links', 'other-account')).statusCode, 404);
  const { assets, expiresInSeconds } = issue.json();
  const signedManifest = await app.inject({ url: assets['manifest.json'] });
  assert.equal(signedManifest.statusCode, 200);
  assert.equal(signedManifest.headers['cache-control'], 'no-store');
  assert.deepEqual(signedManifest.rawPayload, response.rawPayload);
  const ticket = assets['manifest.json'];
  const tampered = ticket.slice(0, -1) + (ticket.endsWith('A') ? 'B' : 'A');
  assert.equal((await app.inject({ url: tampered })).statusCode, 404);
  now += expiresInSeconds * 1000;
  assert.equal((await app.inject({ url: ticket })).statusCode, 404);
  assert.equal((await terrain('manifest.json')).statusCode, 200);

  assert.deepEqual(manifest.center, { latitude: selection.latitude, longitude: selection.longitude });
  assert.equal(manifest.chunks.length, 9);
  for (const tile of manifest.chunks) {
    assert.ok(tile.overview.minElevationMeters >= manifest.overview.minElevationMeters);
    assert.ok(tile.overview.maxElevationMeters <= manifest.overview.maxElevationMeters);
    assert.ok(tile.overview.waterPercent >= 0 && tile.overview.waterPercent <= 100);
  }
  if (manifest.overview.waterPercent > 0)
    assert.ok(new Set(manifest.chunks.map((tile) => tile.overview.waterPercent)).size > 1);
  assert.equal(manifest.sideMeters, 2500);
  assert.equal(manifest.sampleSpacingMeters, 2500 / 96);
  assert.deepEqual(manifest.northwestMeters, { east: -1250, north: 1250 });
  assert.deepEqual(manifest.overview, previewed.json().overview);
  assert.deepEqual(previewed.json().geography, { ...expectedRegion.geography, regionId: expectedRegion.id });
  assert.deepEqual(manifest.geography, previewed.json().geography);
  assert.deepEqual(manifest.landCover, previewed.json().landCover);
  if (expectedRegion.landCover) {
    assert.equal(manifest.landCover.sourceId, expectedRegion.landCover.sourceId);
    assert.ok(manifest.landCover.coveragePercent > 0 && manifest.landCover.coveragePercent <= 100);
    assert.ok(manifest.landCover.classes.length > 1);
    const total = manifest.landCover.classes.reduce((sum, entry) => sum + entry.percent, 0);
    assert.ok(Math.abs(total - manifest.landCover.coveragePercent) < 0.1);
  } else {
    assert.equal(manifest.landCover, undefined);
  }

  const grid = previewed.json().previewGrid;
  assert.equal(grid.axis, 9);
  assert.equal(grid.heightsMeters.length, 81);
  assert.equal(grid.water.length, 81);
  assert.ok(grid.heightsMeters.every(Number.isFinite));
  assert.ok(grid.water.every((sample) => sample === 0 || sample === 1));

  assert.ok(manifest.starterSite);
  assert.deepEqual(manifest.starterSite, previewed.json().starterSite);
  assert.equal(manifest.sourceId, expectedRegion.sourceId);
  assert.equal(manifest.waterMask.sourceId, expectedRegion.water.sourceId);

  const heights = new Set();
  const waterValues = new Set();
  for (const { file, waterFile, sha256, waterSha256 } of manifest.chunks) {
    const [height, water] = await Promise.all([terrain(file), terrain(waterFile)]);
    assert.equal(height.statusCode, 200);
    assert.equal(water.statusCode, 200);
    assert.equal(height.rawPayload.length, 33 * 33 * 4);
    assert.equal(water.rawPayload.length, 33 * 33);
    assert.equal(createHash('sha256').update(height.rawPayload).digest('hex'), sha256);
    assert.equal(createHash('sha256').update(water.rawPayload).digest('hex'), waterSha256);
    for (let i = 0; i < height.rawPayload.length; i += 4) {
      const value = height.rawPayload.readFloatLE(i);
      assert.ok(Number.isFinite(value));
      heights.add(value);
    }
    for (const value of water.rawPayload) waterValues.add(value);
  }
  assert.ok(heights.size > 1);
  assert.deepEqual(waterValues, new Set(manifest.overview.waterPercent > 0 ? [0, 1] : [0]));
  assert.equal((await terrain('manifest.json', 'other-account')).statusCode, 404);

  assert.equal((await get('/v1/world/parcels', 'other-account')).statusCode, 404);
  const land = (await get('/v1/world/parcels')).json();
  assert.equal(land.parcels.length, 16);
  assert.equal(new Set(land.parcels.map((parcel) => parcel.code)).size, 16);
  if (expectedRegion.roads) {
    assert.deepEqual(manifest.roads, { sourceId: expectedRegion.roads.sourceId, searchMeters: 1000 });
    const distances = land.parcels.map((parcel) => parcel.nearestRoadMeters);
    assert.ok(distances.some(Number.isFinite));
    assert.ok(distances.every((distance) => distance === null || (distance >= 0 && distance <= 1000)));
  } else {
    assert.equal(manifest.roads, undefined);
    assert.ok(land.parcels.every((parcel) => parcel.nearestRoadMeters === undefined));
  }
  const waterDistances = land.parcels.map((parcel) => parcel.nearestWaterSampleMeters);
  if (manifest.overview.waterPercent > 0) {
    assert.ok(waterDistances.every((distance) => Number.isFinite(distance) && distance >= 0));
    assert.ok(new Set(waterDistances).size > 1);
  } else {
    assert.ok(waterDistances.every((distance) => distance === null));
  }
  if (expectedRegion.parcelSoil) {
    const mapped = land.parcels.filter(({ soil }) => soil);
    assert.ok(mapped.length > 0);
    assert.ok(new Set(mapped.map(({ soil }) => soil.mapUnitId)).size > 1);
    assert.ok(mapped.every(({ soil }) => soil.sourceId === expectedRegion.parcelSoil.sourceId && soil.mapUnitName));
    assert.deepEqual(land.parcels.map(({ soil }) => soil), manifest.parcels.map(({ soil }) => soil));
  } else {
    assert.ok(land.parcels.every(({ soil }) => soil === undefined));
  }
  const available = land.parcels.find((parcel) => parcel.available);
  assert.ok(available, 'Pilot world should have a dry expansion parcel.');
  const command = (revision, action, parcelCode) =>
    ({ expectedRevision: revision, commandId: randomUUID(), action, ...(parcelCode ? { parcelCode } : {}) });
  const submit = (payload, token = 'first-session') => app.inject({
    method: 'POST', url: '/v1/farm/commands', payload, headers: { authorization: `Bearer ${token}` },
  });
  assert.equal((await submit(command(0, 'buy_world_parcel', available.code))).json().code, 'world_parcel_unavailable');
  assert.equal((await submit(command(0, 'buy_starter_parcel'))).statusCode, 200);
  await pool.query('UPDATE starter_farms SET coins = 20 WHERE player_uid = $1', [uid]);
  const expansion = (await submit(command(1, 'buy_parcel'))).json();
  const blocked = land.parcels.find((parcel) => !parcel.eligible);
  assert.equal((await submit(command(expansion.revision, 'buy_world_parcel', blocked.code))).json().code,
    'world_parcel_unavailable');
  const disconnected = land.parcels.find((parcel) => parcel.eligible && !parcel.available);
  if (disconnected) {
    assert.equal((await submit(command(expansion.revision, 'buy_world_parcel', disconnected.code))).json().code,
      'world_parcel_disconnected');
  }
  const purchase = command(expansion.revision, 'buy_world_parcel', available.code);
  const attempts = await Promise.all([submit(purchase), submit(purchase, 'second-session')]);
  assert.ok(attempts.every((reply) => reply.statusCode === 200));
  assert.deepEqual(attempts[0].json(), attempts[1].json());
  assert.equal(attempts[0].json().wallet.coins, expansion.wallet.coins - available.price);
  assert.equal((await submit({ ...purchase, parcelCode: blocked.code })).json().code, 'command_id_reused');
  const owned = (await get('/v1/world/parcels', 'second-session')).json();
  const acquired = owned.parcels.find((parcel) => parcel.code === available.code);
  assert.equal(acquired.owned, true);
  assert.equal(acquired.available, false);
  const [x, y] = available.code.split('-').map(Number);
  const adjacent = new Set([`${x - 1}-${y}`, `${x + 1}-${y}`, `${x}-${y - 1}`, `${x}-${y + 1}`]);
  assert.ok(owned.parcels.filter((parcel) => parcel.eligible && !parcel.owned && adjacent.has(parcel.code))
    .every((parcel) => parcel.available));

});
