import { createHmac, randomInt } from 'node:crypto';
import type { Pool } from 'pg';

export type EmailIdentity = {
  uid: string;
  email?: string;
  email_verified?: boolean;
  firebase?: { sign_in_provider: string };
};

export class EmailVerification {
  constructor(private readonly pool: Pool, private readonly secret: Buffer,
    private readonly send: (email: string, code: string) => Promise<void>) {
    if (secret.length < 32) throw new Error('Email verification requires at least 32 bytes of secret material.');
  }

  requiresCode(player: EmailIdentity): player is EmailIdentity & { email: string } {
    return player.firebase?.sign_in_provider === 'password' && player.email_verified !== true && Boolean(player.email);
  }

  private digest(...parts: string[]) {
    return createHmac('sha256', this.secret).update(JSON.stringify(parts)).digest();
  }

  async verified(player: EmailIdentity) {
    if (!this.requiresCode(player)) return true;
    const result = await this.pool.query(
      'SELECT 1 FROM player_email_verification WHERE player_uid = $1 AND verified_digest = $2',
      [player.uid, this.digest('recipient', player.email)]);
    return result.rowCount === 1;
  }

  async request(player: EmailIdentity) {
    if (!this.requiresCode(player) || await this.verified(player)) return 204;
    const code = randomInt(1_000_000).toString().padStart(6, '0');
    const recipient = this.digest('recipient', player.email);
    const codeDigest = this.digest('code', player.uid, player.email, code);
    const client = await this.pool.connect();
    let issued = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 402))', [player.uid]);
      const result = await client.query(
        `INSERT INTO player_email_verification
          (player_uid, recipient_digest, code_digest, expires_at, resent_after, send_day, sends)
         SELECT $1, $2, $3, now() + interval '10 minutes', now() + interval '60 seconds',
                (now() AT TIME ZONE 'UTC')::date, 1
         WHERE NOT EXISTS (SELECT 1 FROM erased_player_accounts
           WHERE account_digest = sha256(convert_to($1, 'UTF8')))
         ON CONFLICT (player_uid) DO UPDATE SET recipient_digest = EXCLUDED.recipient_digest,
           code_digest = EXCLUDED.code_digest, expires_at = EXCLUDED.expires_at,
           resent_after = EXCLUDED.resent_after, attempts = 0, send_day = EXCLUDED.send_day,
           sends = CASE WHEN player_email_verification.send_day = EXCLUDED.send_day
             THEN player_email_verification.sends + 1 ELSE 1 END
         WHERE player_email_verification.resent_after <= now()
           AND (player_email_verification.send_day <> EXCLUDED.send_day OR player_email_verification.sends < 5)
           AND player_email_verification.verified_digest IS DISTINCT FROM EXCLUDED.recipient_digest
         RETURNING player_uid`, [player.uid, recipient, codeDigest]);
      issued = Boolean(result.rowCount);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (!issued) return 429;
    try {
      await this.send(player.email, code);
      return 202;
    } catch {
      return 503;
    }
  }

  async confirm(player: EmailIdentity, code: string) {
    if (!this.requiresCode(player) || await this.verified(player)) return true;
    const { rows: [row] } = await this.pool.query<{ matched: boolean }>(
      `UPDATE player_email_verification
       SET attempts = attempts + 1,
           verified_digest = CASE WHEN code_digest = $3 THEN recipient_digest ELSE verified_digest END,
           code_digest = CASE WHEN code_digest = $3 OR attempts = 4 THEN NULL ELSE code_digest END
       WHERE player_uid = $1 AND recipient_digest = $2 AND code_digest IS NOT NULL
         AND expires_at > now() AND attempts < 5
       RETURNING verified_digest = $2 AS matched`,
      [player.uid, this.digest('recipient', player.email), this.digest('code', player.uid, player.email, code)]);
    return row?.matched === true || await this.verified(player);
  }
}

export function resendEmailSender(apiKey: string, from: string) {
  return async (email: string, code: string) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from, to: [email], subject: 'FarmLand Empire sign-in code',
        text: `Your FarmLand Empire verification code is ${code}. It expires in 10 minutes.`,
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Email provider failed to accept the message.');
  };
}
