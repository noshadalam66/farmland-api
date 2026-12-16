import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';
import { completeMySqlFarmTimers } from '../../dist/mysql-farm-simulation.js';
import { MySqlRewardedAds } from '../../dist/mysql-rewarded-ads.js';

test('MySQL farm HTTP gameplay, industry and rewarded item purchase', async (t) => {
  const pool = createMySqlPool(process.env);
  const uid = randomUUID();
  const farms = new FarmStore(pool);
  const rewards = new MySqlRewardedAds(pool, farms, { android: 'test/12345', ios: 'test/67890' });
  const app = createApp({ store: farms, rewardedAds: rewards, verifyToken: async () => ({ uid }) });
  t.after(async () => {
    await app.close();
    try {
      await pool.execute('DELETE FROM starter_farms WHERE player_uid = ?', [uid]);
    } finally {
      await pool.end();
    }
  });
  const headers = { authorization: 'Bearer test-player' };
  const load = async () => {
    const result = await app.inject({ url: '/v1/farm', headers });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  const submit = (payload) => app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
  const command = async (action, fields = {}) => {
    const { revision } = await load();
    const result = await submit({ expectedRevision: revision, commandId: randomUUID(), action, ...fields });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };

  assert.equal((await load()).starterParcel.owned, false);
  assert.equal((await command('buy_starter_parcel')).starterParcel.owned, true);
  const planted = await command('plant');
  assert.equal(planted.plot.crop, 'wheat');
  await pool.execute(
    `UPDATE starter_farms SET planted_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND,
       ready_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE player_uid = ?`, [uid]);
  assert.ok(await completeMySqlFarmTimers(pool) >= 1);
  const harvest = { expectedRevision: planted.revision, commandId: randomUUID(), action: 'harvest' };
  const harvested = await submit(harvest);
  assert.equal(harvested.statusCode, 200, harvested.body);
  assert.equal(harvested.json().inventory.wheat, 1);
  assert.deepEqual((await submit(harvest)).json(), harvested.json());
  assert.ok((await command('sell', { crop: 'wheat' })).wallet.coins > 0);

  await pool.execute('UPDATE starter_farms SET coins = 100, rice = 3, progression_gates = FALSE WHERE player_uid = ?', [uid]);
  await command('buy_parcel');
  await command('build_factory', { industryCode: 'rice_mill' });
  await command('queue_factory_batch', { industryCode: 'package_rice' });
  await pool.execute('UPDATE farm_factory_batches SET ready_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE player_uid = ?', [uid]);
  const collected = await command('collect_factory_batch', { industryCode: 'rice_mill' });
  assert.equal(collected.industry.stock.packaged_rice, 2);

  await pool.execute('UPDATE starter_farms SET coins = 0 WHERE player_uid = ?', [uid]);
  const state = await load();
  const offer = await rewards.start(uid, { commandId: randomUUID(), expectedRevision: state.revision, action: 'buy_tractor' });
  assert.equal(offer.required, 4);
  assert.equal(await rewards.claim(uid, offer.id), false);
  for (let index = 0; index < offer.required; index++) {
    const ticket = await rewards.watch(uid, offer.id, 'android');
    await rewards.record(ticket.view, randomUUID(), '12345');
    await pool.execute('UPDATE farm_reward_views SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 11 SECOND WHERE id = ?', [ticket.view]);
  }
  assert.deepEqual(await Promise.all([rewards.claim(uid, offer.id), rewards.claim(uid, offer.id)]), [true, true]);
  const [[farm]] = await pool.execute('SELECT tractor_owned, coins, revision FROM starter_farms WHERE player_uid = ?', [uid]);
  assert.deepEqual(farm, { tractor_owned: 1, coins: 0, revision: state.revision + 1 });
});
