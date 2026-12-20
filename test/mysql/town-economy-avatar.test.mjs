import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmRegistrationStore } from '../../dist/farm-registration.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';
import { MySqlWorldStore } from '../../dist/mysql-world.js';
import { PublicAvatarStore } from '../../dist/public-avatar.js';

test('MySQL serves authoritative economy details and protects routes and public avatars', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'farm-town-backend-'));
  const pool = createMySqlPool(process.env);
  const owner = randomUUID(), viewer = randomUUID(), publicId = randomUUID();
  const worldId = randomUUID(), artifactId = randomUUID();
  const farms = new FarmStore(pool, root);
  const worlds = new MySqlWorldStore(pool, async (uid) => (await farms.load(uid)).town);
  const app = createApp({
    store: farms, farmRegistration: new FarmRegistrationStore(pool), worldStore: worlds, avatarStore: new PublicAvatarStore(pool), terrainRoot: root,
    verifyToken: async (token) => {
      if (token === 'owner') return { uid: owner };
      if (token === 'viewer') return { uid: viewer };
      throw new Error('test credential rejected');
    },
  });
  t.after(async () => {
    await app.close();
    try {
      await pool.execute('DELETE FROM world_requests WHERE player_uid = ?', [owner]);
      await pool.execute('DELETE FROM farm_leaderboard_preferences WHERE player_uid = ?', [owner]);
      await pool.execute('DELETE FROM player_profiles WHERE player_uid = ?', [owner]);
      await pool.execute('DELETE FROM starter_farms WHERE player_uid = ?', [owner]);
    } finally {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  });
  const call = (method, path, token = 'owner', payload) => app.inject({
    method, url: '/v1' + path, headers: { authorization: 'Bearer ' + token }, payload,
  });
  const read = async (path, token) => {
    const response = await call('GET', path, token);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  await pool.execute('INSERT INTO player_profiles (player_uid, display_name, farm_name) VALUES (?, ?, ?)',
    [owner, 'Test', 'Town']);
  await pool.execute('INSERT INTO farm_registrations (player_uid, farm_id) VALUES (?, ?)', [owner, owner]);
  await pool.execute('INSERT INTO farm_leaderboard_preferences (player_uid, public_id, enabled) VALUES (?, ?, TRUE)',
    [owner, publicId]);
  await pool.execute('INSERT INTO starter_farms (player_uid, coins, wheat) VALUES (?, 42, 3)', [owner]);
  await pool.execute('INSERT INTO farm_expansion_plots (player_uid) VALUES (?)', [owner]);
  await pool.execute(`INSERT INTO world_requests (player_uid, request_id, world_id, artifact_id, latitude, longitude, area_km2, status)
    VALUES (?, ?, ?, ?, 1, 1, 1, 'ready')`, [owner, randomUUID(), worldId, artifactId]);
  await pool.execute('INSERT INTO farm_world_parcels (world_id, parcel_code) VALUES (?, ?), (?, ?)',
    [worldId, '0-0', worldId, '1-0']);
  const folder = join(root, worldId, artifactId);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'manifest.json'), JSON.stringify({
    parcels: [
      { code: '0-0', westMeters: -100, northMeters: 100, sideMeters: 100, eligible: true },
      { code: '1-0', westMeters: 0, northMeters: 100, sideMeters: 100, eligible: true },
      { code: '0-1', westMeters: -100, northMeters: 0, sideMeters: 100, eligible: true },
    ],
  }));

  const farm = await read('/farm');
  const economy = farm.productionDetails;
  assert.equal(economy.version, 1);
  assert.equal(economy.valuation.total, 42 + farm.finance.inventoryValue + farm.expansion.price + farm.starterParcel.price);
  assert.deepEqual(economy.demand.wheat, { units: 4, sold: 0, remaining: 4 });

  const routed = '/world/town/routes/road';
  const points = [{ east: -30, north: 50 }, { east: 10, north: 50 }];
  const route = { worldId, expectedRevision: 0, points };
  assert.equal((await call('PUT', routed, 'viewer', route)).statusCode, 409);
  const saved = await call('PUT', routed, 'owner', route);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().revision, 1);
  const map = (await read('/world/parcels')).townGeography;
  assert.ok(map.sites.some(({ buildable }) => buildable));
  assert.deepEqual(map.networks, [{ kind: 'road', points, revision: 1 }]);
  const townCommand = async (fields) => {
    const { revision } = await read('/farm');
    return call('POST', '/farm/commands', 'owner',
      { commandId: randomUUID(), expectedRevision: revision, action: 'build_town', ...fields });
  };
  const road = await townCommand({ building: 'road' });
  assert.equal(road.statusCode, 200, road.body);
  const unowned = map.sites.find(({ site, parcelCode }) =>
    site.startsWith('residential:') && parcelCode === '0-1');
  const rejected = await townCommand({ building: 'cottage', townSite: unowned.site });
  assert.equal(rejected.statusCode, 409, rejected.body);
  const owned = map.sites.find(({ site, parcelCode }) =>
    site.startsWith('residential:') && parcelCode === '0-0');
  const built = await townCommand({ building: 'cottage', townSite: owned.site, townRotation: 90 });
  assert.equal(built.statusCode, 200, built.body);
  const footprint = (await read('/world/parcels')).townGeography.sites.find(({ site }) => site === owned.site);
  assert.equal(footprint.occupiedBy, 'cottage');
  assert.equal(footprint.rotation, 90);
  const clinic = map.sites.find(({ site, parcelCode }) =>
    site.startsWith('healthcare:') && parcelCode === '0-0');
  await pool.execute("UPDATE farm_town_buildings SET built_at = UTC_TIMESTAMP() - INTERVAL 10 MINUTE WHERE player_uid = ? AND kind = 'cottage'", [owner]);
  await pool.execute("INSERT INTO farm_town_buildings (player_uid, kind, site_code) VALUES (?, 'clinic', ?)", [owner, clinic.site]);
  const withClinic = (await read('/farm')).town;
  assert.equal(withClinic.served.health, 3);
  const covered = (await read('/world/parcels')).townGeography.coverage.find(({ kind }) => kind === 'health');
  assert.equal(covered.site, owned.site);
  assert.equal(covered.supplied, 3);
  assert.deepEqual(covered.points, footprint.points);
  assert.equal((await call('PUT', routed, 'owner', route)).json().code, 'town_route_conflict');
  const outside = await call('PUT', routed, 'owner', { ...route, expectedRevision: 1,
    points: [points[0], { east: 300, north: 50 }] });
  assert.equal(outside.json().code, 'town_route_invalid');
  assert.equal((await call('PUT', routed, 'owner', { ...route, expectedRevision: 1, points: [] })).statusCode, 200);
  assert.deepEqual((await read('/world/parcels')).townGeography.networks, []);

  const ownPath = '/profile/avatar', publicPath = '/profiles/' + publicId + '/avatar';
  const pixels = '0123456789abcdef'.repeat(16);
  assert.equal((await read(ownPath)).avatar, null);
  assert.equal((await call('PUT', ownPath, 'owner', { pixels: '<svg>', visible: true, expectedRevision: 0 })).statusCode, 400);
  assert.equal((await call('PUT', ownPath, 'owner', { pixels, visible: false, expectedRevision: 0 })).statusCode, 200);
  assert.equal((await call('GET', publicPath, 'viewer')).statusCode, 404);
  assert.equal((await call('PUT', ownPath, 'owner', { pixels, visible: true, expectedRevision: 1 })).statusCode, 200);
  assert.deepEqual(await read(publicPath, 'viewer'), { avatar: { pixels } });
  const publicRank = async () => (await read('/farm-city-rankings', 'viewer')).entries.find((entry) => entry.farmId === owner);
  assert.equal((await publicRank()).avatarPublicId, publicId);
  assert.equal((await call('PUT', ownPath, 'owner', { pixels, visible: true, expectedRevision: 1 })).statusCode, 409);
  await pool.execute('UPDATE farm_leaderboard_preferences SET enabled = FALSE WHERE player_uid = ?', [owner]);
  assert.equal((await call('GET', publicPath, 'viewer')).statusCode, 404);
  assert.equal((await read(ownPath)).avatar.revision, 2);
  assert.equal((await publicRank()).avatarPublicId, undefined);

  await pool.execute('DELETE FROM world_requests WHERE world_id = ?', [worldId]);
  await pool.execute('DELETE FROM player_profiles WHERE player_uid = ?', [owner]);
  const [[counts]] = await pool.execute(`SELECT
    (SELECT COUNT(*) FROM world_town_routes WHERE world_id = ?) AS routes,
    (SELECT COUNT(*) FROM player_avatars WHERE player_uid = ?) AS avatars`, [worldId, owner]);
  assert.deepEqual(counts, { routes: 0, avatars: 0 });
});
