import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { completeDueFarmTimers, oldestDueFarmTimerSeconds } from '../dist/farm-simulation.js';

const connectionString = process.env.FARMLAND_TIMER_DRILL_DATABASE_URL;
if (!connectionString || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) {
  throw new Error('Set FARMLAND_TIMER_DRILL_DATABASE_URL to a migrated local fixture database.');
}

const schema = 'timer_drill_' + randomBytes(8).toString('hex');
const admin = new Pool({ connectionString });
let created = false;
let workers;
try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  created = true;
  await admin.query(`CREATE TABLE ${schema}.farm_simulation_timers
    (LIKE public.farm_simulation_timers INCLUDING ALL)`);
  const workerUrl = new URL(connectionString);
  workerUrl.searchParams.set('options', `-c search_path=${schema}`);
  workers = new Pool({ connectionString: workerUrl.href, max: 2 });
  await workers.query(`
    INSERT INTO farm_simulation_timers (player_uid, activity, subject, next_due_at)
    SELECT 'fixture', 'starter_crop', n::text,
      statement_timestamp() + CASE WHEN n <= 250 THEN interval '-3 minutes' ELSE interval '1 hour' END
    FROM generate_series(1, 251) AS n
  `);

  const oldestSeconds = await oldestDueFarmTimerSeconds(workers);
  assert.ok(oldestSeconds >= 180, 'The backlog must be visible before recovery');
  const startedAt = performance.now();
  const firstBatches = await Promise.all([
    completeDueFarmTimers(workers),
    completeDueFarmTimers(workers),
  ]);
  assert.deepEqual(firstBatches, [100, 100]);
  assert.equal(await completeDueFarmTimers(workers), 50);
  assert.equal(await completeDueFarmTimers(workers), 0);
  const drainMs = Math.round(performance.now() - startedAt);

  const { rows: [result] } = await workers.query(`
    SELECT count(*) FILTER (WHERE subject <> '251' AND completed_at = next_due_at)::int AS recovered,
           count(*) FILTER (WHERE subject = '251' AND completed_at IS NULL)::int AS future_pending
    FROM farm_simulation_timers
  `);
  assert.deepEqual(result, { recovered: 250, future_pending: 1 });
  assert.equal(await oldestDueFarmTimerSeconds(workers), 0);
  console.log(JSON.stringify({ ...result, oldestSeconds, drainMs }));
} finally {
  try {
    if (workers) await workers.end();
    if (created) await admin.query(`DROP TABLE IF EXISTS ${schema}.farm_simulation_timers`);
    if (created) await admin.query(`DROP SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
}
