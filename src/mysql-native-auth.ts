import { createHash } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { NativeAuthSessions } from './native-auth.js';

async function transaction<T>(pool: Pool, work: (client: PoolConnection) => Promise<T>) {
  const client = await pool.getConnection();
  try {
    await client.beginTransaction();
    const result = await work(client);
    await client.commit();
    return result;
  } catch (error) {
    await client.rollback();
    throw error;
  } finally {
    client.release();
  }
}

export function createMySqlNativeAuthSessions(pool: Pool): NativeAuthSessions {
  return {
    async create(session, challenge, provider, pairingCode) {
      await pool.execute('DELETE FROM native_provider_sessions WHERE expires_at <= UTC_TIMESTAMP(6)');
      await pool.execute(
        'INSERT INTO native_provider_sessions (session_id, challenge, provider, pairing_code) VALUES (?, ?, ?, ?)',
        [session, challenge, provider, pairingCode]);
    },
    async authorize(session, uid, provider, pairingCode) {
      return transaction(pool, async (client) => {
        const digest = createHash('sha256').update(uid).digest();
        await client.execute(
          'INSERT INTO account_write_locks VALUES (?) ON DUPLICATE KEY UPDATE account_digest = ?', [digest, digest]);
        const [erased] = await client.execute<RowDataPacket[]>(
          'SELECT 1 FROM erased_player_accounts WHERE account_digest = ? FOR UPDATE', [digest]);
        if (erased.length) return false;
        const [updated] = await client.execute<ResultSetHeader>(
          `UPDATE native_provider_sessions SET attempts = attempts + 1,
             verified_uid = IF(pairing_code = ?, ?, NULL)
           WHERE session_id = ? AND provider = ? AND attempts < 5 AND verified_uid IS NULL
             AND expires_at > UTC_TIMESTAMP(6)`, [pairingCode, uid, session, provider]);
        if (!updated.affectedRows) return false;
        const [[row]] = await client.execute<(RowDataPacket & { verified_uid: string | null })[]>(
          'SELECT verified_uid FROM native_provider_sessions WHERE session_id = ?', [session]);
        return row.verified_uid === uid;
      });
    },
    async redeem(session, challenge, mint) {
      return transaction(pool, async (client): Promise<{ status: 202 | 404 } | { token: string }> => {
        const [[row]] = await client.execute<(RowDataPacket & { verified_uid: string | null })[]>(
          `SELECT verified_uid FROM native_provider_sessions WHERE session_id = ? AND challenge = ?
           AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [session, challenge]);
        if (!row?.verified_uid) return { status: row ? 202 : 404 };
        const token = await mint(row.verified_uid);
        await client.execute('DELETE FROM native_provider_sessions WHERE session_id = ?', [session]);
        return { token };
      });
    },
  };
}
