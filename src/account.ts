import type { Pool } from 'pg';

export class AccountStore {
  constructor(private readonly pool: Pool,
    private readonly removeTerrain: (worldId: string) => Promise<void>,
    private readonly removeIdentity: (uid: string) => Promise<void>) {}

  async erased(uid: string) {
    const { rowCount } = await this.pool.query(
      "SELECT 1 FROM erased_player_accounts WHERE account_digest = sha256(convert_to($1, 'UTF8'))", [uid]);
    return rowCount !== 0;
  }

  async erase(uid: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 402))', [uid]);
      await client.query('SELECT 1 FROM starter_farms WHERE player_uid = $1 FOR UPDATE', [uid]);
      const { rows: [world] } = await client.query<{ world_id: string; status: string }>(
        'SELECT world_id, status FROM world_requests WHERE player_uid = $1 FOR UPDATE', [uid]);
      if (world?.status === 'generating') {
        await client.query('ROLLBACK');
        return false;
      }
      if (world) await this.removeTerrain(world.world_id);
      await client.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await client.query('DELETE FROM farm_leaderboard_preferences WHERE player_uid = $1', [uid]);
      await client.query('DELETE FROM player_profiles WHERE player_uid = $1', [uid]);
      await client.query('DELETE FROM player_email_verification WHERE player_uid = $1', [uid]);
      await client.query('DELETE FROM native_provider_sessions WHERE verified_uid = $1', [uid]);
      await client.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
      await client.query(`INSERT INTO erased_player_accounts VALUES (sha256(convert_to($1, 'UTF8')))
        ON CONFLICT DO NOTHING`, [uid]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    await this.removeIdentity(uid);
    return true;
  }
}
