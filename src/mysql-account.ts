import { createHash } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';

type WorldRow = RowDataPacket & { world_id: string; status: string };

const accountDigest = (uid: string) => createHash('sha256').update(uid, 'utf8').digest();

export class MySqlAccountStore {
  constructor(
    private readonly pool: Pool,
    private readonly removeTerrain: (worldId: string) => Promise<void>,
    private readonly removeIdentity: (uid: string) => Promise<void>,
  ) {}

  async erased(uid: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT 1 FROM erased_player_accounts WHERE account_digest = ?', [accountDigest(uid)],
    );
    return rows.length > 0;
  }

  async erase(uid: string) {
    const client = await this.pool.getConnection();
    const digest = accountDigest(uid);
    try {
      await client.beginTransaction();
      await client.execute(
        'INSERT INTO account_write_locks VALUES (?) ON DUPLICATE KEY UPDATE account_digest = ?',
        [digest, digest],
      );
      await client.execute('SELECT 1 FROM starter_farms WHERE player_uid = ? FOR UPDATE', [uid]);
      const [[world]] = await client.execute<WorldRow[]>(
        'SELECT world_id, status FROM world_requests WHERE player_uid = ? FOR UPDATE', [uid],
      );
      if (world?.status === 'generating') {
        await client.rollback();
        return false;
      }
      if (world) await this.removeTerrain(world.world_id);
      await client.execute('DELETE FROM world_requests WHERE player_uid = ?', [uid]);
      await client.execute('DELETE FROM farm_leaderboard_preferences WHERE player_uid = ?', [uid]);
      await client.execute('DELETE FROM player_profiles WHERE player_uid = ?', [uid]);
      await client.execute('DELETE FROM player_email_verification WHERE player_uid = ?', [uid]);
      await client.execute('DELETE FROM native_provider_sessions WHERE verified_uid = ?', [uid]);
      // InnoDB checks livestock's self-referencing constraints during cascades.
      await client.execute('DELETE FROM farm_breeding WHERE player_uid = ?', [uid]);
      await client.execute('UPDATE farm_animals SET mother_id = NULL, father_id = NULL WHERE player_uid = ?', [uid]);
      await client.execute('DELETE FROM starter_farms WHERE player_uid = ?', [uid]);
      await client.execute(
        'INSERT INTO erased_player_accounts VALUES (?) ON DUPLICATE KEY UPDATE account_digest = ?',
        [digest, digest],
      );
      await client.commit();
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
    await this.removeIdentity(uid);
    return true;
  }
}
