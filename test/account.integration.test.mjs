import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { AccountStore } from '../dist/account.js';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';

test('account deletion requires recent authentication and can retry identity removal', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const removed = [];
  let identityAvailable = false;
  const account = new AccountStore(pool, async (id) => { removed.push(id); }, async (id) => {
    assert.equal(id, uid);
    if (!identityAvailable) throw new Error('Identity service unavailable');
  });
  const app = createApp({ store: new FarmStore(pool), accountStore: account, verifyToken: async (token) =>
    ({ uid, auth_time: Math.floor(Date.now() / 1000) - (token === 'old' ? 900 : 0) }) });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM farm_leaderboard_preferences WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM player_profiles WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
      await pool.query("DELETE FROM erased_player_accounts WHERE account_digest = sha256(convert_to($1, 'UTF8'))", [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid) VALUES ($1)', [uid]);
  await pool.query("INSERT INTO player_profiles (player_uid, display_name, farm_name) VALUES ($1, 'Test', 'Test farm')", [uid]);
  await pool.query('INSERT INTO farm_leaderboard_preferences (player_uid, enabled) VALUES ($1, true)', [uid]);
  const worldId = randomUUID();
  await pool.query(`INSERT INTO world_requests (player_uid, world_id, request_id, latitude, longitude, area_km2)
    VALUES ($1, $2, gen_random_uuid(), 20, 20, 1)`, [uid, worldId]);
  const remove = (token, confirm = true) => app.inject({ method: 'POST', url: '/v1/account/delete',
    headers: { authorization: `Bearer ${token}` }, payload: { confirm } });
  assert.equal((await remove('old')).statusCode, 403);
  assert.equal((await remove('recent', false)).statusCode, 400);
  assert.equal((await remove('recent')).statusCode, 503);
  assert.deepEqual(removed, [worldId]);
  for (const table of ['starter_farms', 'player_profiles', 'world_requests', 'farm_leaderboard_preferences'])
    assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE player_uid = $1`, [uid])).rowCount, 0);
  const stale = await app.inject({ url: '/v1/farm', headers: { authorization: 'Bearer old' } });
  assert.equal(stale.statusCode, 401);
  await assert.rejects(pool.query('INSERT INTO starter_farms (player_uid) VALUES ($1)', [uid]), { code: '23514' });
  identityAvailable = true;
  assert.equal((await remove('recent')).statusCode, 204);
  assert.deepEqual(removed, [worldId]);
});
