import { createHash, createHmac, randomInt } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { EmailIdentity } from './email-verification.js';

type Challenge = RowDataPacket & { verified_digest: Buffer | null; can_send: number };

export class MySqlEmailVerification {
  constructor(private readonly pool: Pool, private readonly secret: Buffer,
    private readonly send: (email: string, code: string) => Promise<void>) {
    if (secret.length < 32) throw new Error('Email verification requires at least 32 bytes of secret material.');
  }

  private requiresCode(player: EmailIdentity): player is EmailIdentity & { email: string } {
    return player.firebase?.sign_in_provider === 'password' && player.email_verified !== true && Boolean(player.email);
  }

  private digest(...parts: string[]) {
    return createHmac('sha256', this.secret).update(JSON.stringify(parts)).digest();
  }

  async verified(player: EmailIdentity) {
    if (!this.requiresCode(player)) return true;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT 1 FROM player_email_verification WHERE player_uid = ? AND verified_digest = ?',
      [player.uid, this.digest('recipient', player.email)]);
    return rows.length === 1;
  }

  async request(player: EmailIdentity) {
    if (!this.requiresCode(player) || await this.verified(player)) return 204;
    const code = randomInt(1_000_000).toString().padStart(6, '0');
    const recipient = this.digest('recipient', player.email);
    const codeDigest = this.digest('code', player.uid, player.email, code);
    const accountDigest = createHash('sha256').update(player.uid).digest();
    const client = await this.pool.getConnection();
    try {
      await client.beginTransaction();
      await client.execute(
        'INSERT INTO account_write_locks VALUES (?) ON DUPLICATE KEY UPDATE account_digest = ?', [accountDigest, accountDigest]);
      const [erased] = await client.execute<RowDataPacket[]>(
        'SELECT 1 FROM erased_player_accounts WHERE account_digest = ? FOR UPDATE', [accountDigest]);
      const [[challenge]] = await client.execute<Challenge[]>(
        `SELECT verified_digest, resent_after <= UTC_TIMESTAMP(6)
         AND (send_day <> UTC_DATE() OR sends < 5) AS can_send
         FROM player_email_verification WHERE player_uid = ? FOR UPDATE`, [player.uid]);
      if (erased.length || (challenge && (!challenge.can_send || challenge.verified_digest?.equals(recipient)))) {
        await client.rollback();
        return 429;
      }
      await client.execute(
        `INSERT INTO player_email_verification
          (player_uid, recipient_digest, code_digest, expires_at, resent_after, send_day, sends)
         VALUES (?, ?, ?, UTC_TIMESTAMP(6) + INTERVAL 10 MINUTE, UTC_TIMESTAMP(6) + INTERVAL 60 SECOND, UTC_DATE(), 1)
         ON DUPLICATE KEY UPDATE recipient_digest = ?, code_digest = ?,
           expires_at = UTC_TIMESTAMP(6) + INTERVAL 10 MINUTE,
           resent_after = UTC_TIMESTAMP(6) + INTERVAL 60 SECOND, attempts = 0,
           sends = IF(send_day = UTC_DATE(), sends + 1, 1), send_day = UTC_DATE()`,
        [player.uid, recipient, codeDigest, recipient, codeDigest]);
      await client.commit();
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
    try {
      await this.send(player.email, code);
      return 202;
    } catch {
      return 503;
    }
  }

  async confirm(player: EmailIdentity, code: string) {
    if (!this.requiresCode(player) || await this.verified(player)) return true;
    const codeDigest = this.digest('code', player.uid, player.email, code);
    await this.pool.execute(
      `UPDATE player_email_verification
       SET verified_digest = IF(code_digest = ?, recipient_digest, verified_digest),
           code_digest = IF(code_digest = ? OR attempts = 4, NULL, code_digest),
           attempts = attempts + 1
       WHERE player_uid = ? AND recipient_digest = ? AND code_digest IS NOT NULL
         AND expires_at > UTC_TIMESTAMP(6) AND attempts < 5`,
      [codeDigest, codeDigest, player.uid, this.digest('recipient', player.email)]);
    return this.verified(player);
  }
}
