import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { ProfileStore } from '../dist/profile.js';

test('profile names sync privately and revisions protect newer edits', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL with migration 000021 applied.');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const app = createApp({
    store: new FarmStore(pool),
    profileStore: new ProfileStore(pool),
    verifyToken: async (token) => {
      if (token === 'first' || token === 'second') return { uid };
      if (token === 'other') return { uid: other };
      throw new Error('Invalid session');
    },
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM player_profiles WHERE player_uid = ANY($1)', [[uid, other]]);
    } finally {
      await pool.end();
    }
  });
  const request = (token, payload) => app.inject({
    method: payload ? 'PUT' : 'GET',
    url: '/v1/profile',
    headers: { authorization: `Bearer ${token}` },
    payload,
  });

  assert.equal((await request('invalid')).statusCode, 401);
  const unconfigured = { displayName: '', farmName: '', revision: 0 };
  assert.deepEqual((await request('first')).json(), unconfigured);
  const update = { displayName: ' Amina ', farmName: ' Orchard Farm ', expectedRevision: 0 };
  for (const invalid of [{ playerUid: other }, { displayName: 'x'.repeat(33) }, { farmName: 'a\u0000b' }]) {
    assert.equal((await request('first', { ...update, ...invalid })).statusCode, 400);
  }

  const firstSaves = await Promise.all([request('first', update), request('second', update)]);
  assert.deepEqual(firstSaves.map((response) => response.statusCode).sort(), [200, 409]);
  const saved = { displayName: 'Amina', farmName: 'Orchard Farm', revision: 1 };
  for (const response of firstSaves) assert.deepEqual(response.json(), saved);
  const synced = await request('second');
  assert.deepEqual(synced.json(), saved);
  assert.equal(synced.headers['cache-control'], 'no-store');
  assert.deepEqual((await request('other')).json(), unconfigured);

  const edits = await Promise.all([
    request('first', { ...update, farmName: 'Meadow Farm', expectedRevision: 1 }),
    request('second', { ...update, farmName: 'Hill Farm', expectedRevision: 1 }),
  ]);
  assert.deepEqual(edits.map((response) => response.statusCode).sort(), [200, 409]);
  const newest = edits.find((response) => response.statusCode === 200).json();
  assert.equal(newest.revision, 2);
  assert.deepEqual(edits.find((response) => response.statusCode === 409).json(), newest);
  assert.deepEqual((await request('second')).json(), newest);
});
