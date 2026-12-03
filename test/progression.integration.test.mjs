import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { FarmStore } from '../dist/farm.js';

test('receipts award progression once and repeat actions reach a daily XP cap', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const store = new FarmStore(pool);
  t.after(async () => {
    try {
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  const command = (action, revision, fields = {}) => ({ action, expectedRevision: revision, commandId: randomUUID(), ...fields });
  const opening = await store.load(uid);
  assert.equal(opening.progression.level, 1);
  assert.equal(opening.progression.xp, 0);
  let result = await store.execute(uid, command('buy_starter_parcel', opening.revision));
  assert.equal(result.ok, true);
  assert.equal(result.state.progression.xp, 4);
  for (let count = 1; count <= 11; count++) {
    const planted = await store.execute(uid, command('plant', result.state.revision, { crop: 'wheat' }));
    assert.equal(planted.ok, true);
    await pool.query(`UPDATE starter_farms SET planted_at = now() - interval '2 minutes',
      ready_at = now() - interval '1 second' WHERE player_uid = $1`, [uid]);
    const harvest = command('harvest', planted.state.revision);
    const [first, replay] = await Promise.all([store.execute(uid, harvest), store.execute(uid, harvest)]);
    assert.equal(first.ok, true);
    assert.deepEqual(replay, first);
    const expected = 4 + Math.min(count, 5) * 4 + Math.min(5, Math.max(0, count - 5));
    assert.equal(first.state.progression.xp, expected);
    result = first;
  }
  assert.equal(result.state.progression.level, 2);
  assert.equal(result.state.progression.achievements.find((goal) => goal.key === 'field_work').completed, true);
  assert.deepEqual((await store.load(uid)).progression, result.state.progression);
});
