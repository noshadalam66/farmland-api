import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

type Profile = { displayName: string; farmName: string; revision: number };
type ProfileUpdate = Omit<Profile, 'revision'> & { expectedRevision: number };
type ProfileRow = RowDataPacket & Profile;

export class MySqlProfileStore {
  constructor(private readonly pool: Pool) {}

  async load(uid: string): Promise<Profile> {
    const [rows] = await this.pool.execute<ProfileRow[]>(
      'SELECT display_name AS displayName, farm_name AS farmName, revision FROM player_profiles WHERE player_uid = ?',
      [uid],
    );
    return rows[0] ?? { displayName: '', farmName: '', revision: 0 };
  }

  async save(uid: string, update: ProfileUpdate): Promise<Profile | undefined> {
    const { displayName, farmName, expectedRevision } = update;
    if (expectedRevision === 0) {
      try {
        await this.pool.execute<ResultSetHeader>(
          'INSERT INTO player_profiles (player_uid, display_name, farm_name) VALUES (?, ?, ?)',
          [uid, displayName, farmName],
        );
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return undefined;
        throw error;
      }
      return { displayName, farmName, revision: 1 };
    }
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE player_profiles
       SET display_name = ?, farm_name = ?, revision = revision + 1, updated_at = UTC_TIMESTAMP(6)
       WHERE player_uid = ? AND revision = ?`,
      [displayName, farmName, uid, expectedRevision],
    );
    if (result.affectedRows === 0) return undefined;
    return { displayName, farmName, revision: expectedRevision + 1 };
  }
}
