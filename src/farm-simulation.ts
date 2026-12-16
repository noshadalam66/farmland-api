import type { Pool } from 'pg';

const batchSize = 100;
const intervalMs = 5_000;
const backlogCheckIntervalMs = 60_000;
const oldestTimerWarningSeconds = 120;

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

export async function processPoultryAutomation(pool: Pool): Promise<number> {
  const result = await pool.query(
    `WITH eligible AS MATERIALIZED (
       SELECT farm.player_uid, choice.animal_id, choice.collect, choice.egg_count, choice.health, choice.watered
       FROM starter_farms AS farm
       CROSS JOIN LATERAL (
         SELECT animal_id, automated_cycle AS collect, health, watered,
           1 + CASE WHEN watered AND health >= 50 THEN 1 ELSE 0 END
             + CASE WHEN yield_trait >= 3 THEN 1 ELSE 0 END AS egg_count
         FROM farm_animals
         WHERE player_uid = farm.player_uid AND processed_at IS NULL AND species IN ('chicken', 'duck')
           AND ((automated_cycle AND product_ready_at <= statement_timestamp())
             OR (farm.poultry_feed > 0 AND product_ready_at IS NULL
               AND (mature_at IS NULL OR mature_at <= statement_timestamp())))
         ORDER BY automated_cycle DESC, product_ready_at, animal_id
         LIMIT 1
       ) AS choice
       WHERE farm.hatchery_owned
         AND (farm.poultry_feed > 0 OR farm.player_uid IN (
           SELECT player_uid FROM farm_animals
           WHERE automated_cycle AND product_ready_at <= statement_timestamp()
         ))
       ORDER BY farm.player_uid
       LIMIT $1 FOR UPDATE OF farm SKIP LOCKED
     ), changed AS (
       UPDATE farm_animals AS animal
       SET product_ready_at = CASE WHEN candidate.collect THEN NULL ELSE statement_timestamp()
           + make_interval(secs => (CASE animal.species WHEN 'duck' THEN 75 ELSE 60 END)
             * (40 - animal.production_trait) / 40.0) END,
           automated_cycle = NOT candidate.collect,
           watered = false,
           health = CASE WHEN NOT candidate.collect THEN animal.health
             WHEN animal.watered THEN LEAST(100, animal.health + 5) ELSE GREATEST(0, animal.health - 10 + animal.resistance_trait) END,
           produced_units = animal.produced_units + CASE WHEN candidate.collect THEN candidate.egg_count ELSE 0 END
       FROM eligible AS candidate
       WHERE animal.processed_at IS NULL AND animal.animal_id = candidate.animal_id AND animal.player_uid = candidate.player_uid
         AND animal.health = candidate.health AND animal.watered = candidate.watered
         AND ((candidate.collect AND animal.automated_cycle AND animal.product_ready_at <= statement_timestamp())
           OR (NOT candidate.collect AND animal.product_ready_at IS NULL))
       RETURNING animal.player_uid, candidate.collect,
         candidate.egg_count
     )
     UPDATE starter_farms AS farm
     SET revision = revision + 1,
         eggs = eggs + CASE WHEN changed.collect THEN changed.egg_count ELSE 0 END,
         poultry_feed = poultry_feed - CASE WHEN changed.collect THEN 0 ELSE 1 END
     FROM changed
     WHERE farm.player_uid = changed.player_uid`,
    [batchSize],
  );
  return result.rowCount ?? 0;
}

export async function oldestDueFarmTimerSeconds(pool: Pool): Promise<number> {
  const { rows: [timer] } = await pool.query<{ age_seconds: number }>(
    `SELECT floor(EXTRACT(EPOCH FROM statement_timestamp() - next_due_at))::integer AS age_seconds
     FROM farm_simulation_timers
     WHERE completed_at IS NULL AND next_due_at <= statement_timestamp()
     ORDER BY next_due_at LIMIT 1`,
  );
  return timer?.age_seconds ?? 0;
}

export function startFarmSimulation(pool: Pool, reportError: (error: unknown) => void,
  reportBacklog: (oldestSeconds: number) => void) {
  return scheduleFarmSimulation({
    completeTimers: () => completeDueFarmTimers(pool),
    processPoultry: () => processPoultryAutomation(pool),
    oldestTimer: () => oldestDueFarmTimerSeconds(pool),
  }, reportError, reportBacklog);
}

export function scheduleFarmSimulation(
  jobs: { completeTimers(): Promise<number>; processPoultry(): Promise<number>; oldestTimer(): Promise<number> },
  reportError: (error: unknown) => void,
  reportBacklog: (oldestSeconds: number) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let nextBacklogCheck = 0;
  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = jobs.completeTimers()
        .then(() => jobs.processPoultry())
        .then(async () => {
          if (Date.now() < nextBacklogCheck) return;
          nextBacklogCheck = Date.now() + backlogCheckIntervalMs;
          const oldestSeconds = await jobs.oldestTimer();
          if (oldestSeconds >= oldestTimerWarningSeconds) reportBacklog(oldestSeconds);
        })
        .catch(reportError)
        .finally(schedule);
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
