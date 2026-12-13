import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { AdMobVerifier, RewardedAds } from '../dist/rewarded-ads.js';

const units = { android: 'ca-app-pub-1234567890123456/1234567890', ios: 'ca-app-pub-1234567890123456/9876543210' };

test('an eligible purchase requires signed-view receipts and can only be redeemed once', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const store = new FarmStore(pool);
  const rewards = new RewardedAds(pool, store, units);
  const app = createApp({ store, rewardedAds: rewards, verifyToken: async (token) => ({ uid: token === 'other' ? other : uid }) });
  t.after(async () => {
    await app.close();
    await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [[uid, other]]);
    await pool.end();
  });

  await pool.query('INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned) VALUES ($1, 0, true), ($2, 0, true)', [uid, other]);
  const request = (method, suffix, payload, token = 'android') => app.inject({
    method, url: '/v1/farm/rewards' + suffix, headers: { authorization: 'Bearer ' + token }, payload,
  });
  const command = { commandId: randomUUID(), action: 'buy_parcel', expectedRevision: 0 };
  const ordinary = await store.execute(uid, command);
  assert.equal(ordinary.code, 'insufficient_coins');
  const started = await request('POST', '', { purchase: command });
  assert.equal(started.statusCode, 200, started.body);
  const { offer } = started.json();
  assert.equal(offer.required, 3);
  assert.equal((await store.load(uid)).expansion.owned, false);
  assert.equal((await request('GET', '', undefined, 'other')).json().offer, null);
  assert.equal((await request('POST', `/${offer.id}/claim`)).statusCode, 409);
  const callbacks = new Set();
  for (const platform of ['android', 'ios', 'android']) {
    const watched = await request('POST', `/${offer.id}/watch`, { platform });
    assert.equal(watched.statusCode, 200, watched.body);
    const { view, unit } = watched.json();
    const transaction = randomUUID();
    const unitId = unit.split('/')[1];
    if (!callbacks.size) {
      const unsigned = await app.inject({ method: 'GET', url: `/v1/ads/admob/callback?custom_data=${view}&transaction_id=${transaction}` });
      assert.equal(unsigned.statusCode, 403);
      await rewards.record(view, transaction, '1111111111');
      assert.equal((await rewards.status(uid)).completed, 0);
    } else {
      await rewards.record(view, [...callbacks][0], unitId);
      assert.equal((await rewards.status(uid)).completed, callbacks.size);
    }
    await Promise.all([rewards.record(view, transaction, unitId), rewards.record(view, transaction, unitId)]);
    callbacks.add(transaction);
    assert.equal((await request('GET', '', undefined, 'web')).json().offer.completed, callbacks.size);
    await pool.query("UPDATE farm_reward_views SET issued_at = now() - interval '11 seconds' WHERE id = $1", [view]);
  }

  const claims = await Promise.all([request('POST', `/${offer.id}/claim`), request('POST', `/${offer.id}/claim`, undefined, 'ios')]);
  assert.deepEqual(claims.map((claim) => claim.statusCode), [204, 204]);
  const acquired = await store.load(uid);
  assert.equal(acquired.expansion.owned, true);
  assert.equal(acquired.wallet.coins, 0);
  assert.equal(acquired.revision, 1);
  assert.equal(acquired.finance.expenses, 0);

  const mill = await rewards.start(uid, { commandId: randomUUID(), expectedRevision: 1, action: 'buy_mill' });
  assert.equal(mill.required, 4);
  await rewards.cancel(uid, mill.id);
  const town = await rewards.start(uid, { commandId: randomUUID(), expectedRevision: 1, action: 'build_town', building: 'road' });
  assert.equal(town.required, 5);
  await rewards.cancel(uid, town.id);

  const coin = await rewards.start(uid, null);
  assert.equal(coin.coins, 25);
  for (let i = 0; i < coin.required; i++) {
    const ticket = await rewards.watch(uid, coin.id, 'android');
    await rewards.record(ticket.view, randomUUID(), ticket.unit.split('/')[1]);
    await pool.query("UPDATE farm_reward_views SET issued_at = now() - interval '11 seconds' WHERE id = $1", [ticket.view]);
  }
  assert.equal(await rewards.claim(uid, coin.id), true);
  assert.equal(await rewards.claim(uid, coin.id), true);
  assert.equal((await store.load(uid)).wallet.coins, 25);
});

test('AdMob verification authenticates the raw callback query', async (t) => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = pair.publicKey.export({ type: 'spki', format: 'pem' });
  const fetchKeys = t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [{ keyId: 123, pem }] }));
  const verifier = new AdMobVerifier();
  const query = 'ad_unit=1234567890&custom_data=example&reward_amount=1&transaction_id=transaction';
  const signature = createSign('SHA256').update(query).sign(pair.privateKey).toString('base64url');
  const suffix = `&signature=${signature}&key_id=123`;
  assert.deepEqual(await verifier.verify('/callback?' + query + suffix), {
    view: 'example', unit: '1234567890', transaction: 'transaction',
  });
  assert.equal(await verifier.verify('/callback?' + query.replace('example', 'different') + suffix), null);
  assert.equal(fetchKeys.mock.callCount(), 1);
});
