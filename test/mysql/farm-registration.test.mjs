import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmRegistrationStore } from '../../dist/farm-registration.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('farm IDs are reserved once, owned by the session, and ranked by structures', async (t) => {
  const pool = createMySqlPool(process.env);
  const first = randomUUID();
  const second = randomUUID();
  const store = new FarmRegistrationStore(pool);
  const app = createApp({ store: {}, farmRegistration: store, verifyToken: async (uid) => ({ uid }) });
  t.after(async () => {
    await app.close();
    try {
      await pool.execute('DELETE FROM starter_farms WHERE player_uid IN (?, ?)', [first, second]);
      await pool.execute('DELETE FROM player_profiles WHERE player_uid IN (?, ?)', [first, second]);
    } finally {
      await pool.end();
    }
  });
  const request = (uid, path, payload) => app.inject({
    method: payload ? 'POST' : 'GET', url: '/v1/' + path,
    headers: { authorization: 'Bearer ' + uid }, payload,
  });
  const name = 'Tom Cruise & Co. ' + first.slice(0, 8);
  const farmId = name.replaceAll(' ', '-');
  assert.equal((await app.inject('/v1/farm-registration')).statusCode, 401);
  assert.deepEqual((await request(first, 'farm-registration')).json(), { registered: false });
  const response = await request(first, 'farm-registration', { farmName: name });
  assert.deepEqual(response.json(), { registered: true, farmId, farmName: name });
  assert.deepEqual((await request(first, 'farm-registration', { farmName: name })).json(), response.json());
  const duplicate = await request(second, 'farm-registration', { farmName: name });
  assert.equal(duplicate.statusCode, 409);
  assert.deepEqual(duplicate.json(), { code: 'farm_id_taken' });
  assert.deepEqual((await request(second, 'farm-registration')).json(), { registered: false });
  assert.equal((await request(second, 'farm-registration', { farmName: 'Second Farm ' + second.slice(0, 8) })).statusCode, 200);
  await pool.execute('INSERT INTO starter_farms (player_uid) VALUES (?), (?)', [first, second]);
  await pool.execute(
    "INSERT INTO farm_town_buildings (player_uid, kind) VALUES (?, 'cottage'), (?, 'hospital'), (?, 'park')",
    [second, second, second]);
  const board = (await request(first, 'farm-city-rankings')).json();
  assert.equal(board.playerCount, 2);
  assert.equal(board.yourRank.rank, 2);
  assert.equal(board.entries[0].rank, 1);
  assert.equal(board.entries[0].homes, 1);
  assert.equal(board.entries[0].hospitals, 1);
  assert.equal(board.entries[0].parks, 1);
  assert.equal('playerUid' in board.entries[0], false);
});
