import type { Pool } from 'pg';

const batchSize = 100;
const intervalMs = 5_000;

export async function completeDueFarmTimers(pool: Pool, limit = batchSize): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > batchSize) {
    throw new RangeError(`Farm simulation batch limit must be between 1 and ${batchSize}`);
  }
  const result = await pool.query(
    `WITH due AS MATERIALIZED (
       SELECT player_uid, activity, subject
       FROM farm_simulation_timers
       WHERE completed_at IS NULL AND next_due_at <= statement_timestamp()
       ORDER BY next_due_at, player_uid, activity, subject
       LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     UPDATE farm_simulation_timers AS timer
     SET completed_at = timer.next_due_at
     FROM due
     WHERE (timer.player_uid, timer.activity, timer.subject) = (due.player_uid, due.activity, due.subject)`,
    [limit],
  );
  return result.rowCount ?? 0;
}

export function startFarmSimulation(pool: Pool, reportError: (error: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = completeDueFarmTimers(pool).then(() => {}, reportError).finally(schedule);
    }, intervalMs);
    timer.unref();
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
