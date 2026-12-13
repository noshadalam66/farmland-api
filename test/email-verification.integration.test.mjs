import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { EmailVerification } from '../dist/email-verification.js';

test('password verification delivers a throttled six-digit challenge and gates gameplay', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const second = randomUUID();
  const sent = [];
  const service = new EmailVerification(pool, Buffer.alloc(32, 7), async (email, code) => sent.push({ email, code }));
  const account = { uid, email: 'first@example.test', firebase: { sign_in_provider: 'password' } };
  const identities = {
    first: account,
    second: { ...account, uid: second, email: 'second@example.test' },
    changed: { ...account, email: 'changed@example.test' },
    provider: { uid: second, firebase: { sign_in_provider: 'google.com' } },
  };
  const app = createApp({
    emailVerification: service, store: { load: async () => ({ expansion: {}, livestock: { animals: [] }, bakery: {}, mill: {}, inventory: {} }) },
    verifyToken: async (token) => identities[token],
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM player_email_verification WHERE player_uid = ANY($1)', [[uid, second]]);
    } finally {
      await pool.end();
    }
  });
  const request = (method, path, account = 'first', payload) => app.inject({
    method, url: '/v1' + path, headers: { authorization: 'Bearer ' + account }, payload,
  });
  const route = '/account/email-verification';
  assert.equal((await request('GET', '/farm')).json().code, 'email_verification_required');
  assert.equal((await request('GET', route)).statusCode, 409);
  assert.equal((await request('GET', route, 'provider')).statusCode, 204);
  const sends = await Promise.all([request('POST', route + '/send'), request('POST', route + '/send')]);
  assert.deepEqual(sends.map((reply) => reply.statusCode).sort(), [202, 429]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].email, account.email);
  assert.match(sent[0].code, /^[0-9]{6}$/);
  assert.equal((await request('POST', route + '/confirm', 'second', { code: sent[0].code })).statusCode, 409);
  assert.equal((await request('POST', route + '/confirm', 'first', { code: 'bad' })).statusCode, 400);
  const wrong = sent[0].code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++)
    assert.equal((await request('POST', route + '/confirm', 'first', { code: wrong })).statusCode, 409);
  assert.equal((await request('POST', route + '/confirm', 'first', { code: sent[0].code })).statusCode, 409);
  await pool.query("UPDATE player_email_verification SET resent_after = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  assert.equal((await request('POST', route + '/send')).statusCode, 202);
  await pool.query("UPDATE player_email_verification SET expires_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  assert.equal((await request('POST', route + '/confirm', 'first', { code: sent[1].code })).statusCode, 409);
  await pool.query("UPDATE player_email_verification SET expires_at = now() + interval '1 minute' WHERE player_uid = $1", [uid]);
  assert.equal((await request('POST', route + '/confirm', 'first', { code: sent[1].code })).statusCode, 204);
  assert.equal((await request('GET', route)).statusCode, 204);
  assert.equal((await request('GET', route, 'changed')).statusCode, 409);
  assert.equal((await request('GET', '/farm')).statusCode, 200);
});
