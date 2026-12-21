import { constants } from 'node:fs';
import { access } from 'node:fs/promises';

export async function checkReadiness(query: (sql: string) => Promise<unknown>, options: {
  mysql?: boolean;
  emailVerification?: boolean;
  rewardedAds?: boolean;
  terrainRoot?: string;
}) {
  async function check(name: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      throw new Error(typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
        ? `${name}: ${code}` : name);
    }
  }
  const tables = ['farm_simulation_timers'];
  if (options.mysql) tables.push('player_profiles', 'account_write_locks', 'farm_registrations',
    'player_avatars', 'world_town_routes', 'farm_production_stock', 'farm_queued_seed_stock',
    'farm_supply_purchase_details');
  if (options.emailVerification) tables.push('player_email_verification');
  if (options.rewardedAds) tables.push('farm_reward_offers');
  for (const table of tables) await check(table, () => query(`SELECT 1 FROM ${table} LIMIT 1`));
  if (options.mysql) {
    await check('world_requests.generation_stage', () => query('SELECT generation_stage FROM world_requests LIMIT 1'));
    await check('farm_progression_event', () => query("SELECT farm_progression_event('harvest')"));
  }
  if (options.terrainRoot) {
    const root = options.terrainRoot;
    await check('TERRAIN_ROOT', () => access(root, constants.R_OK | constants.X_OK));
  }
}
