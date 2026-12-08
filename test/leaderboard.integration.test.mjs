import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { LeaderboardStore, parseLeaderboardWeights } from '../dist/leaderboard.js';

test('harvest ranking uses committed actions and reveals only opted-in aliases', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a test database with migration 000012.');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const players = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [leader, tied, privateFarm, lower] = players;
  const app = createApp({
    store: new FarmStore(pool),
    leaderboard: new LeaderboardStore(pool),
    verifyToken: async (uid) => {
      if (!players.includes(uid)) throw new Error('Unknown account');
      return { uid };
    },
  }, 'https://farm.example');
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM world_requests WHERE player_uid = ANY($1)', [players]);
      await pool.query('DELETE FROM farm_leaderboard_preferences WHERE player_uid = ANY($1)', [players]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [players]);
    } finally {
      await pool.end();
    }
  });

  const read = (uid) => app.inject({ url: '/v1/leaderboard/harvests', headers: { authorization: `Bearer ${uid}` } });
  const preference = (uid, enabled, extra = {}) => app.inject({
    method: 'PUT',
    url: '/v1/leaderboard/preferences',
    headers: { authorization: `Bearer ${uid}` },
    payload: { enabled, ...extra },
  });

  await pool.query('INSERT INTO starter_farms (player_uid) SELECT unnest($1::text[])', [players]);
  for (const [uid, count] of [[leader, 3], [tied, 3], [privateFarm, 20], [lower, 1]]) {
    await pool.query(
      `INSERT INTO starter_farm_commands (player_uid, command_id, action, expected_revision, response)
       SELECT $1, gen_random_uuid(), 'harvest', n, '{}' FROM generate_series(1, $2::int) n`,
      [uid, count],
    );
  }

  const preflight = await app.inject({
    method: 'OPTIONS', url: '/v1/leaderboard/preferences',
    headers: {
      origin: 'https://farm.example',
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.statusCode, 204);
  assert.match(preflight.headers['access-control-allow-methods'], /\bPUT\b/);
  assert.equal((await read('invalid')).statusCode, 401);
  assert.equal((await read(privateFarm)).json().enabled, false);
  assert.equal((await preference(leader, true, { score: 999 })).statusCode, 400);
  assert.equal((await preference(leader, 'true')).statusCode, 400);
  for (const uid of [leader, tied, lower]) assert.equal((await preference(uid, true)).statusCode, 204);

  const ranked = await read(leader);
  assert.equal(ranked.statusCode, 200);
  const data = ranked.json();
  assert.equal(data.category, 'harvests');
  assert.equal(data.enabled, true);
  assert.deepEqual(data.entries.map(({ rank, harvests }) => [rank, harvests]), [[1, 3], [1, 3], [3, 1]]);
  assert.equal(data.entries.filter((entry) => entry.isYou).length, 1);
  assert.deepEqual(data.yourRank, data.entries.find((entry) => entry.isYou));
  assert.match(data.yourRank.name, /^Farm [a-f0-9]{12}$/);
  for (const uid of players) assert.ok(!ranked.body.includes(uid));
  assert.equal((await read(privateFarm)).json().yourRank, null);

  const report = (publicId) => app.inject({ method: 'POST', url: '/v1/leaderboard/reports',
    headers: { authorization: `Bearer ${leader}` }, payload: { publicId, category: 'harvests' } });
  const target = data.entries.find((entry) => !entry.isYou);
  assert.equal((await report(data.yourRank.publicId)).statusCode, 404);
  assert.equal((await report(randomUUID())).statusCode, 404);
  assert.equal((await report(target.publicId)).statusCode, 204);
  assert.equal((await report(target.publicId)).statusCode, 204);
  const reports = await pool.query('SELECT category FROM farm_leaderboard_reports WHERE reporter_uid = $1', [leader]);
  assert.deepEqual(reports.rows, [{ category: 'harvests' }]);

  assert.equal((await preference(leader, false)).statusCode, 204);
  assert.equal((await read(leader)).json().yourRank, null);
  assert.equal((await read(tied)).json().entries.length, 2);
  await preference(leader, true);
  assert.equal((await read(leader)).json().yourRank.name, data.yourRank.name);
});

test('empire boards rank current server assets without exposing opted-out farms', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const players = [randomUUID(), randomUUID(), randomUUID()];
  const [first, second, hidden] = players;
  const board = new LeaderboardStore(pool, undefined, [
    { id: 'west', bounds: { south: 20, north: 50, west: -125, east: -110 } },
    { id: 'east', bounds: { south: 20, north: 50, west: -90, east: -65 } },
  ]);
  const app = createApp({ store: new FarmStore(pool), leaderboard: board, verifyToken: async (uid) => ({ uid }) });
  t.after(async () => {
    try {
      await app.close();
      await pool.query(`DELETE FROM farm_leaderboard_publications
        WHERE day = (statement_timestamp() AT TIME ZONE 'UTC')::date OR day = '2025-03-03'`);
      await pool.query('DELETE FROM world_requests WHERE player_uid = ANY($1)', [players]);
      await pool.query('DELETE FROM farm_leaderboard_preferences WHERE player_uid = ANY($1)', [players]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [players]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, wheat) VALUES ($1, 10, 10), ($2, 30, 0), ($3, 3000, 0)', players);
  await pool.query(`INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, status, artifact_id)
    VALUES ($1, gen_random_uuid(), 35, -120, 1, 'ready', gen_random_uuid()),
           ($2, gen_random_uuid(), 35, -75, 1, 'ready', gen_random_uuid())`, [first, second]);
  await board.setEnabled(first, true);
  await board.setEnabled(second, true);
  const read = (category, uid = first) => app.inject({
    url: `/v1/leaderboard/empires/${category}`, headers: { authorization: `Bearer ${uid}` },
  });
  const response = await read('wealth');
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().entries.map(({ score, isYou }) => ({ score, isYou })), [
    { score: 40, isYou: true }, { score: 30, isYou: false },
  ]);
  assert.equal(response.json().yourRank.rank, 1);
  assert.ok(response.json().entries.every((entry) => /^Farm [0-9a-f]{12}$/.test(entry.name)));
  assert.ok(players.every((uid) => !response.body.includes(uid)));
  assert.equal((await read('wealth', hidden)).json().yourRank, null);
  assert.equal((await read('not-a-category')).statusCode, 400);
  for (const category of ['empire', 'farming', 'livestock', 'industry', 'city', 'sustainability']) {
    const result = await read(category);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().category, category);
  }
  const custom = new LeaderboardStore(pool, parseLeaderboardWeights('100,0,0,0,0'));
  assert.throws(() => parseLeaderboardWeights('80,0,0,0,0'));
  assert.equal((await custom.readEmpire(first, 'empire')).yourRank.score, (await custom.readEmpire(first, 'farming')).yourRank.score);
  const regional = (await read('wealth?scope=region')).json();
  assert.equal(regional.regionId, 'west');
  assert.deepEqual(regional.entries.map((entry) => entry.score), [40]);
  assert.deepEqual((await read('wealth?scope=region', hidden)).json().entries, []);
  await board.publishToday();
  for (const query of ['empire', 'empire?period=weekly']) {
    const result = (await read(query)).json();
    assert.equal(result.breakdown.length, 5);
    assert.equal(result.breakdown.reduce((total, component) => total + component.weight, 0), 100);
    assert.equal(Math.floor(result.breakdown.reduce((total, component) =>
      total + component.score * component.weight, 0) / 100), result.yourRank.score);
    assert.equal((await read(query, hidden)).json().breakdown, null);
  }
  const historicalRegion = (await read('wealth?scope=region&period=weekly')).json();
  assert.equal(historicalRegion.regionId, 'west');
  assert.deepEqual(historicalRegion.entries.map((entry) => entry.score), [40]);
  await pool.query('UPDATE starter_farms SET coins = 100 WHERE player_uid = $1', [second]);
  await board.publishToday();
  assert.deepEqual((await read('wealth')).json().entries.map((entry) => entry.score), [100, 40]);

  for (const period of ['weekly', 'monthly', 'seasonal']) {
    const published = await read(`wealth?period=${period}`);
    assert.equal(published.statusCode, 200, published.body);
    assert.equal(published.json().period, period);
    assert.ok(published.json().snapshotDay);
    assert.deepEqual(published.json().entries.map((entry) => entry.score), [40, 30]);
  }
  assert.equal((await read('wealth?period=monthly&date=2025-02-30')).statusCode, 400);
  await pool.query("INSERT INTO farm_leaderboard_publications(day, weights) VALUES ('2025-03-03', ARRAY[20,20,20,20,20])");
  await pool.query("INSERT INTO farm_leaderboard_scores VALUES ('2025-03-03', 'wealth', $1, 9)", [first]);
  assert.deepEqual((await read('wealth?period=weekly&date=2025-03-07')).json().entries.map((entry) => entry.score), [9]);
  assert.equal((await read('wealth?period=weekly&date=2025-03-10')).json().snapshotDay, null);

  await pool.query("INSERT INTO farm_leaderboard_holds (player_uid, reason) VALUES ($1, 'manual review')", [first]);
  assert.deepEqual((await read('wealth?period=weekly')).json().entries.map((entry) => entry.score), [30]);
  await pool.query("DELETE FROM farm_leaderboard_holds WHERE player_uid = $1", [first]);
  await pool.query("INSERT INTO farm_progression_tracks VALUES ($1, 'farming', 5001, 25)", [second]);
  await pool.query(`INSERT INTO farm_progression_days VALUES (
    $1, 'farming', (statement_timestamp() AT TIME ZONE 'UTC')::date, 5001)`, [second]);
  assert.deepEqual((await read('wealth')).json().entries.map((entry) => entry.score), [40]);
  await board.setEnabled(first, false);
  assert.deepEqual((await read('wealth')).json().entries.map((entry) => entry.score), []);
});
