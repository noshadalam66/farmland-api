import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import Fastify from 'fastify';
import { registerNativeAuth } from '../dist/native-auth.js';

test('native auth checks provider, pairing code and app verifier before one-time redemption', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const minted = [];
  registerNativeAuth(app, pool, {
    apiKey: 'public_test_key', authDomain: 'game.example',
    verify: async (token) => ({ uid: 'test-farm', auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: token } }),
    mint: async (uid) => { minted.push(uid); return 'minted-token'; },
  });
  const post = (path, payload, token) => app.inject({ method: 'POST', url: '/v1/native-auth/' + path, payload,
    headers: token ? { authorization: 'Bearer ' + token } : {} });
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const { session, pairingCode } = (await post('start', { challenge, provider: 'apple.com' })).json();
  t.after(async () => {
    await app.close();
    await pool.query('DELETE FROM native_provider_sessions WHERE session_id = $1', [session]);
    await pool.end();
  });
  assert.equal((await post('redeem', { session, verifier })).statusCode, 202);
  assert.equal((await post('authorize', { session, pairingCode }, 'google.com')).statusCode, 409);
  const wrongCode = (pairingCode[0] === '0' ? '1' : '0') + pairingCode.slice(1);
  assert.equal((await post('authorize', { session, pairingCode: wrongCode }, 'apple.com')).statusCode, 409);
  assert.equal((await post('authorize', { session, pairingCode }, 'apple.com')).statusCode, 204);
  assert.equal((await post('redeem', { session, verifier: randomBytes(32).toString('hex') })).statusCode, 404);
  const attempts = await Promise.all([post('redeem', { session, verifier }), post('redeem', { session, verifier })]);
  assert.deepEqual(attempts.map(({ statusCode }) => statusCode).sort(), [200, 404]);
  assert.deepEqual(attempts.find((response) => response.statusCode === 200).json(), { token: 'minted-token' });
  assert.deepEqual(minted, ['test-farm']);
  const page = await app.inject('/v1/native-auth/browser');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['cache-control'], 'no-store');
});
