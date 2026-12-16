import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { MySqlAccountStore } from '../../dist/mysql-account.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';
import { MySqlProfileStore } from '../../dist/mysql-profile.js';

test('profile revisions and erasure retain the existing HTTP contract with MySQL', async (t) => {
  const pool = createMySqlPool(process.env);
  const uid = randomUUID();
  const app = createApp({
    store: {},
    profileStore: new MySqlProfileStore(pool),
    accountStore: new MySqlAccountStore(pool, async () => {}, async () => {}),
    verifyToken: async (token) => {
      if (token !== 'test-session') throw new Error('Invalid session');
      return { uid, auth_time: Math.floor(Date.now() / 1000) };
    },
    checkReady: async () => {
      await pool.query('SELECT 1 FROM player_profiles LIMIT 1');
    },
  });
  t.after(async () => {
    try {
      await app.close();
    } finally {
      await pool.end();
    }
  });

  assert.equal((await app.inject('/readyz')).statusCode, 200);
  const headers = { authorization: 'Bearer test-session' };
  const url = '/v1/profile';
  const update = { displayName: 'Farmer', farmName: 'Orchard', expectedRevision: 0 };
  const saves = await Promise.all([
    app.inject({ method: 'PUT', url, headers, payload: update }),
    app.inject({ method: 'PUT', url, headers, payload: update }),
  ]);
  assert.deepEqual(saves.map((response) => response.statusCode).sort(), [200, 409]);
  const current = await app.inject({ url, headers });
  assert.deepEqual(current.json(), { displayName: 'Farmer', farmName: 'Orchard', revision: 1 });
  await pool.execute('INSERT INTO starter_farms (player_uid) VALUES (?)', [uid]);
  const mother = randomUUID();
  const father = randomUUID();
  await pool.execute(
    `INSERT INTO farm_animals (animal_id, player_uid, species, sex) VALUES (?, ?, 'chicken', 'female'), (?, ?, 'chicken', 'male')`,
    [mother, uid, father, uid]);
  await pool.execute(
    `INSERT INTO farm_animals (animal_id, player_uid, species, sex, mother_id, father_id)
     VALUES (?, ?, 'chicken', 'female', ?, ?)`, [randomUUID(), uid, mother, father]);
  const deleted = await app.inject({
    method: 'POST', url: '/v1/account/delete', headers, payload: { confirm: true },
  });
  assert.equal(deleted.statusCode, 204);
  const [[animals]] = await pool.execute('SELECT COUNT(*) AS total FROM farm_animals WHERE player_uid = ?', [uid]);
  assert.equal(Number(animals.total), 0);
  assert.equal((await app.inject({ url, headers })).statusCode, 401);
});
