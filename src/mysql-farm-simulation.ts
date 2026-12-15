import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { scheduleFarmSimulation } from './farm-simulation.js';

const batchSize = 100;
type Timer = RowDataPacket & { player_uid: string; activity: string; subject: string };
type Farm = RowDataPacket & { player_uid: string; poultry_feed: number };
type Animal = RowDataPacket & { animal_id: string; automated_cycle: number; egg_count: number };

async function withinTransaction(pool: Pool, work: (connection: PoolConnection) => Promise<number>) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const count = await work(connection);
    await connection.commit();
    return count;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function completeMySqlFarmTimers(pool: Pool, limit = batchSize) {
  if (!Number.isInteger(limit) || limit < 1 || limit > batchSize) {
    throw new RangeError(`Farm simulation batch limit must be between 1 and ${batchSize}`);
  }
  return withinTransaction(pool, async (connection) => {
    const [timers] = await connection.execute<Timer[]>(
      `SELECT player_uid, activity, subject FROM farm_simulation_timers
       WHERE completed_at IS NULL AND next_due_at <= UTC_TIMESTAMP(6)
       ORDER BY next_due_at, player_uid, activity, subject LIMIT ? FOR UPDATE SKIP LOCKED`, [limit]);
    if (!timers.length) return 0;
    const keys = timers.map(() => '(?, ?, ?)').join(', ');
    await connection.execute(
      `UPDATE farm_simulation_timers SET completed_at = next_due_at
       WHERE (player_uid, activity, subject) IN (${keys})`,
      timers.flatMap(({ player_uid, activity, subject }) => [player_uid, activity, subject]),
    );
    return timers.length;
  });
}

export async function processMySqlPoultryAutomation(pool: Pool) {
  return withinTransaction(pool, async (connection) => {
    const [farms] = await connection.execute<Farm[]>(
      `SELECT farm.player_uid, farm.poultry_feed FROM starter_farms AS farm
       WHERE farm.hatchery_owned AND EXISTS (
         SELECT 1 FROM farm_animals AS animal
         WHERE animal.player_uid = farm.player_uid AND animal.processed_at IS NULL
           AND animal.species IN ('chicken', 'duck')
           AND ((animal.automated_cycle AND animal.product_ready_at <= UTC_TIMESTAMP(6))
             OR (farm.poultry_feed > 0 AND animal.product_ready_at IS NULL
               AND (animal.mature_at IS NULL OR animal.mature_at <= UTC_TIMESTAMP(6))))
       )
       ORDER BY farm.player_uid LIMIT ? FOR UPDATE SKIP LOCKED`, [batchSize]);
    let changed = 0;
    for (const farm of farms) {
      const [[animal]] = await connection.execute<Animal[]>(
        `SELECT animal_id, automated_cycle,
           1 + (watered AND health >= 50) + (yield_trait >= 3) AS egg_count
         FROM farm_animals
         WHERE player_uid = ? AND processed_at IS NULL AND species IN ('chicken', 'duck')
           AND ((automated_cycle AND product_ready_at <= UTC_TIMESTAMP(6))
             OR (? > 0 AND product_ready_at IS NULL AND (mature_at IS NULL OR mature_at <= UTC_TIMESTAMP(6))))
         ORDER BY automated_cycle DESC, product_ready_at, animal_id LIMIT 1 FOR UPDATE`,
        [farm.player_uid, farm.poultry_feed],
      );
      if (!animal) continue;
      const collect = Boolean(animal.automated_cycle);
      const eggs = collect ? animal.egg_count : 0;
      await connection.execute(
        `UPDATE farm_animals
         SET product_ready_at = IF(?, NULL, TIMESTAMPADD(MICROSECOND,
           (CASE species WHEN 'duck' THEN 75 ELSE 60 END) * (40 - production_trait) * 25000,
           UTC_TIMESTAMP(6))),
           automated_cycle = ?,
           health = IF(?, IF(watered, LEAST(100, health + 5), GREATEST(0, health - 10 + resistance_trait)), health),
           watered = FALSE, produced_units = produced_units + ?
         WHERE player_uid = ? AND animal_id = ?`,
        [collect, !collect, collect, eggs, farm.player_uid, animal.animal_id],
      );
      await connection.execute(
        'UPDATE starter_farms SET revision = revision + 1, eggs = eggs + ?, poultry_feed = poultry_feed - ? WHERE player_uid = ?',
        [eggs, collect ? 0 : 1, farm.player_uid],
      );
      changed++;
    }
    return changed;
  });
}

export async function oldestMySqlFarmTimerSeconds(pool: Pool) {
  const [[timer]] = await pool.execute<(RowDataPacket & { age_seconds: number })[]>(
    `SELECT TIMESTAMPDIFF(SECOND, next_due_at, UTC_TIMESTAMP(6)) AS age_seconds
     FROM farm_simulation_timers WHERE completed_at IS NULL AND next_due_at <= UTC_TIMESTAMP(6)
     ORDER BY next_due_at LIMIT 1`,
  );
  return timer?.age_seconds ?? 0;
}

export function startMySqlFarmSimulation(pool: Pool, reportError: (error: unknown) => void,
  reportBacklog: (oldestSeconds: number) => void) {
  return scheduleFarmSimulation({
    completeTimers: () => completeMySqlFarmTimers(pool),
    processPoultry: () => processMySqlPoultryAutomation(pool),
    oldestTimer: () => oldestMySqlFarmTimerSeconds(pool),
  }, reportError, reportBacklog);
}
