import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

const providers = ['google.com', 'apple.com'] as const;
type Provider = typeof providers[number];
type NativeAuthConfig = {
  apiKey: string;
  authDomain: string;
  verify: (token: string) => Promise<{ uid: string; auth_time: number; firebase: { sign_in_provider: string } }>;
  mint: (uid: string) => Promise<string>;
};

const secret = { type: 'string', pattern: '^[0-9a-f]{64}$' } as const;
const body = (properties: object, required: string[]) => ({
  body: { type: 'object', additionalProperties: false, properties, required },
});

export type NativeAuthSessions = {
  create(session: string, challenge: string, provider: Provider, pairingCode: string): Promise<void>;
  authorize(session: string, uid: string, provider: string, pairingCode: string): Promise<boolean>;
  redeem(session: string, challenge: string, mint: NativeAuthConfig['mint']): Promise<{ status: 202 | 404 } | { token: string }>;
};

export function registerNativeAuth(app: FastifyInstance, pool: Pool, config: NativeAuthConfig) {
  registerNativeAuthRoutes(app, {
    async create(session, challenge, provider, pairingCode) {
      await pool.query('DELETE FROM native_provider_sessions WHERE expires_at <= statement_timestamp()');
      await pool.query('INSERT INTO native_provider_sessions (session_id, challenge, provider, pairing_code) VALUES ($1, $2, $3, $4)',
        [session, challenge, provider, pairingCode]);
    },
    async authorize(session, uid, provider, pairingCode) {
      const result = await pool.query<{ verified_uid: string | null }>(`UPDATE native_provider_sessions
        SET attempts = attempts + 1, verified_uid = CASE WHEN pairing_code = $4 THEN $2 ELSE NULL END
        WHERE session_id = $1 AND provider = $3 AND attempts < 5 AND verified_uid IS NULL AND expires_at > statement_timestamp()
        AND NOT EXISTS (SELECT 1 FROM erased_player_accounts WHERE account_digest = sha256(convert_to($2, 'UTF8'))) RETURNING verified_uid`,
      [session, uid, provider, pairingCode]);
      return Boolean(result.rows[0]?.verified_uid);
    },
    async redeem(session, challenge, mint) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [record] } = await client.query<{ verified_uid: string | null }>(
          `SELECT verified_uid FROM native_provider_sessions WHERE session_id = $1 AND challenge = $2
             AND expires_at > statement_timestamp() FOR UPDATE`, [session, challenge]);
        if (!record?.verified_uid) {
          await client.query('COMMIT');
          return { status: record ? 202 : 404 };
        }
        const token = await mint(record.verified_uid);
        await client.query('DELETE FROM native_provider_sessions WHERE session_id = $1', [session]);
        await client.query('COMMIT');
        return { token };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  }, config);
}

export function registerNativeAuthRoutes(app: FastifyInstance, sessions: NativeAuthSessions, config: NativeAuthConfig) {
  if (!/^[A-Za-z0-9_-]+$/.test(config.apiKey) || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/i.test(config.authDomain))
    throw new Error('Invalid native Firebase authentication configuration.');

  app.register(async (routes) => {
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    });
    routes.post<{ Body: { challenge: string; provider: Provider } }>('/start', {
      schema: body({ challenge: secret, provider: { type: 'string', enum: providers } }, ['challenge', 'provider']),
    }, async (request) => {
      const session = randomBytes(32).toString('hex');
      const pairingCode = randomBytes(4).toString('hex');
      await sessions.create(session, request.body.challenge, request.body.provider, pairingCode);
      return { session, pairingCode };
    });

    routes.get('/browser', async (_request, reply) => {
      const nonce = randomBytes(18).toString('base64');
      return reply.header('Content-Security-Policy', [
        "default-src 'none'", `script-src 'nonce-${nonce}' https://www.gstatic.com https://apis.google.com`,
        `frame-src https://${config.authDomain}`, "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
        "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
      ].join('; ')).type('text/html; charset=utf-8').send(browserPage(config, nonce));
    });

    routes.post<{ Body: { session: string; pairingCode: string } }>('/authorize', {
      schema: body({ session: secret, pairingCode: { type: 'string', pattern: '^[a-f0-9]{8}$' } }, ['session', 'pairingCode']),
    }, async (request, reply) => {
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!token) return reply.code(401).send();
      let identity: Awaited<ReturnType<NativeAuthConfig['verify']>>;
      try { identity = await config.verify(token); } catch { return reply.code(401).send(); }
      if (Date.now() / 1000 - identity.auth_time > 300) return reply.code(401).send();
      const authorized = await sessions.authorize(request.body.session, identity.uid,
        identity.firebase.sign_in_provider, request.body.pairingCode);
      return reply.code(authorized ? 204 : 409).send();
    });

    routes.post<{ Body: { session: string; verifier: string } }>('/redeem', {
      schema: body({ session: secret, verifier: secret }, ['session', 'verifier']),
    }, async (request, reply) => {
      const { session, verifier } = request.body;
      const challenge = createHash('sha256').update(verifier).digest('hex');
      const result = await sessions.redeem(session, challenge, config.mint);
      return 'status' in result ? reply.code(result.status).send() : result;
    });
  }, { prefix: '/v1/native-auth' });
}

function browserPage(config: NativeAuthConfig, nonce: string) {
  const firebaseConfig = JSON.stringify({ apiKey: config.apiKey, authDomain: config.authDomain });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to FarmLand Empire</title>
<h1>Sign in to FarmLand Empire</h1><p id="status" role="status">Loading sign-in…</p><label>Code shown in your game <input id="pairing-code" maxlength="8" autocomplete="off"></label><button id="sign-in" disabled>Continue</button>
<script nonce="${nonce}" src="https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js"></script>
<script nonce="${nonce}" src="https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js"></script>
<script nonce="${nonce}">
(async function () {
  const status = document.getElementById('status'), button = document.getElementById('sign-in');
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  const session = params.get('session'), providerId = params.get('provider');
  try {
    if (!/^[a-f0-9]{64}$/.test(session || '') || !['google.com', 'apple.com'].includes(providerId))
      throw new Error('Invalid session');
    const auth = firebase.initializeApp(${firebaseConfig}).auth();
    await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
    button.textContent = providerId === 'google.com' ? 'Continue with Google' : 'Continue with Apple';
    status.textContent = 'Finish sign-in here, then return to the app.';
    button.disabled = false;
    button.onclick = async function () {
      const pairingCode = document.getElementById('pairing-code').value.trim().toLowerCase();
      if (!/^[a-f0-9]{8}$/.test(pairingCode)) {
        status.textContent = 'Enter the eight-character code shown in the game you opened.';
        return;
      }
      button.disabled = true;
      try {
        const provider = providerId === 'google.com' ? new firebase.auth.GoogleAuthProvider()
          : new firebase.auth.OAuthProvider('apple.com');
        const credential = await auth.signInWithPopup(provider);
        const token = await credential.user.getIdToken();
        const response = await fetch('/v1/native-auth/authorize', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ session, pairingCode })
        });
        await auth.signOut();
        if (!response.ok) throw new Error('Session expired');
        status.textContent = 'Signed in. Return to the FarmLand Empire app.';
      } catch (_) {
        status.textContent = 'Sign-in could not finish. Try again here or start a new sign-in in the app.';
        button.disabled = false;
      }
    };
  } catch (_) {
    status.textContent = 'Sign-in unavailable. Return to the app and start again.';
  }
})();
</script></html>`;
}
