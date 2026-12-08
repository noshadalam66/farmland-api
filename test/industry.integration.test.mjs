import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { completeDueFarmTimers } from '../dist/farm-simulation.js';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';

test('factory queues, warehouse limits and sales persist across sessions without duplicate charges', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a migrated test database.');
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const app = createApp({ store: new FarmStore(pool), verifyToken: async (token) => ({ uid: token === 'other' ? other : uid }) });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [[uid, other]]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, rice) VALUES ($1, 250, 8)', [uid]);
  const command = (action, revision, industryCode) => ({ commandId: randomUUID(), expectedRevision: revision, action, industryCode });
  const send = (body, session = 'android') => app.inject({
    method: body ? 'POST' : 'GET', url: body ? '/v1/farm/commands' : '/v1/farm',
    headers: { authorization: `Bearer ${session}` }, payload: body,
  });
  async function apply(action, revision, code) {
    const result = await send(command(action, revision, code));
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  }

  assert.equal((await send(command('build_factory', 0, 'rice_mill'))).json().code, 'factory_requires_expansion');
  const expansion = await apply('buy_parcel', 0);
  const built = await apply('build_factory', expansion.revision, 'rice_mill');
  const order = command('queue_factory_batch', built.revision, 'package_rice');
  const [first, replay] = await Promise.all([send(order), send(order, 'web')]);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(replay.json(), first.json());
  const started = first.json();
  assert.equal(started.inventory.rice, 6);
  assert.equal(started.wallet.coins, built.wallet.coins - 1);
  assert.equal((await send({ ...order, industryCode: 'make_cheese' })).json().code, 'command_id_reused');
  const queued = await apply('queue_factory_batch', started.revision, 'package_rice');
  assert.equal(Date.parse(queued.industry.batches[1].readyAt) - Date.parse(queued.industry.batches[0].readyAt), 60_000);
  assert.equal((await send(command('queue_factory_batch', queued.revision, 'package_rice'))).json().code, 'factory_queue_full');
  assert.equal((await send(command('collect_factory_batch', queued.revision, 'rice_mill'))).json().code, 'factory_batch_not_ready');
  assert.deepEqual((await send(null, 'other')).json().industry.owned, []);

  await pool.query('UPDATE farm_factory_batches SET ready_at = now() - interval \'1 second\' WHERE player_uid = $1', [uid]);
  assert.equal((await send(null, 'ios')).json().returnSummary.factoryBatches, 2);
  await completeDueFarmTimers(pool);
  const { rows: [timers] } = await pool.query(`SELECT count(*)::int AS completed FROM farm_simulation_timers
    WHERE player_uid = $1 AND activity = 'factory_batch' AND completed_at IS NOT NULL`, [uid]);
  assert.equal(timers.completed, 2);
  await pool.query("INSERT INTO farm_factory_stock VALUES ($1, 'husk', 39)", [uid]);
  const blocked = await send(command('collect_factory_batch', queued.revision, 'rice_mill'));
  assert.equal(blocked.json().code, 'factory_storage_full');
  await pool.query("DELETE FROM farm_factory_stock WHERE player_uid = $1", [uid]);
  const collected = await apply('collect_factory_batch', queued.revision, 'rice_mill');
  assert.deepEqual(collected.industry.stock, { packaged_rice: 2, husk: 1 });
  assert.equal(collected.industry.batches.length, 1);
  const { rows: [remaining] } = await pool.query(`SELECT count(*)::int AS total FROM farm_simulation_timers
    WHERE player_uid = $1 AND activity = 'factory_batch'`, [uid]);
  assert.equal(remaining.total, 1);
  const sold = await apply('sell_factory_product', collected.revision, 'packaged_rice');
  assert.equal(sold.wallet.coins, collected.wallet.coins + sold.industry.prices.packaged_rice);
  assert.equal(sold.industry.stock.packaged_rice, 1);
  assert.deepEqual((await send(null, 'web')).json().industry, sold.industry);

  const missingStorage = await send(command('build_factory', sold.revision, 'dairy'));
  assert.equal(missingStorage.json().code, 'factory_dependency_required');
  const service = await apply('build_factory_service', sold.revision, 'cold_storage');
  const dairy = await apply('build_factory', service.revision, 'dairy');
  assert.equal(dairy.industry.status.dairy.tier, 1);
  const expandedWarehouse = await apply('build_factory_service', dairy.revision, 'warehouse_upgrade');
  assert.equal(expandedWarehouse.industry.stockLimit, 80);
  const upgrade = command('upgrade_factory', expandedWarehouse.revision, 'rice_mill');
  const upgradedResponse = await send(upgrade);
  assert.equal(upgradedResponse.statusCode, 200, upgradedResponse.body);
  const upgraded = upgradedResponse.json();
  assert.equal(upgraded.industry.status.rice_mill.tier, 2);
  assert.deepEqual((await send(upgrade, 'web')).json(), upgraded);
  assert.equal(upgraded.wallet.coins, expandedWarehouse.wallet.coins - upgraded.industry.upgradePrice);
  const fast = await apply('queue_factory_batch', upgraded.revision, 'package_rice');
  const fastTimer = fast.industry.batches.at(-1);
  assert.equal(fastTimer.quality, 'premium');
  assert.equal(Date.parse(fastTimer.readyAt) - Date.parse(fast.serverTime), 48_000);
  await pool.query("UPDATE farm_factories SET wear = 6 WHERE player_uid = $1 AND factory_code = 'rice_mill'", [uid]);
  assert.equal((await send(command('queue_factory_batch', fast.revision, 'package_rice'))).json().code, 'factory_needs_maintenance');
  const serviced = await apply('service_factory', fast.revision, 'rice_mill');
  assert.equal(serviced.industry.status.rice_mill.wear, 0);
  assert.equal(serviced.industry.batches.at(-1).readyAt, fastTimer.readyAt);
  assert.equal(serviced.wallet.coins, fast.wallet.coins - serviced.industry.maintenancePrice);
  const third = await apply('queue_factory_batch', serviced.revision, 'package_rice');
  assert.equal(third.industry.batches.filter((batch) => batch.factory === 'rice_mill').length, 3);
  const { rows: riceBatches } = await pool.query(`SELECT outputs FROM farm_factory_batches
    WHERE player_uid = $1 AND factory_code = 'rice_mill' ORDER BY batch_id`, [uid]);
  assert.deepEqual(riceBatches.map((batch) => batch.outputs.packaged_rice), [2, 3, 3]);

  await pool.query('UPDATE starter_farms SET cotton = 2, corn = 1, barley = 1, soybean = 1 WHERE player_uid = $1', [uid]);
  const textile = await apply('build_factory', third.revision, 'textile_mill');
  assert.equal((await send(command('queue_factory_batch', textile.revision, 'make_clothing'))).json().code, 'insufficient_crop');
  const fabric = await apply('queue_factory_batch', textile.revision, 'weave_fabric');
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '1 second' WHERE player_uid = $1 AND factory_code = 'textile_mill'", [uid]);
  const woven = await apply('collect_factory_batch', fabric.revision, 'textile_mill');
  const tailoring = await apply('queue_factory_batch', woven.revision, 'make_clothing');
  assert.equal(tailoring.industry.stock.fabric, undefined);
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '1 second' WHERE player_uid = $1 AND factory_code = 'textile_mill'", [uid]);
  const clothing = await apply('collect_factory_batch', tailoring.revision, 'textile_mill');
  assert.equal(clothing.industry.stock.clothing, 1);

  const hatchery = await apply('build_hatchery', clothing.revision);
  const mill = await apply('build_factory', hatchery.revision, 'feed_mill');
  const blend = await apply('queue_factory_batch', mill.revision, 'blend_feed');
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '1 second' WHERE player_uid = $1 AND factory_code = 'feed_mill'", [uid]);
  const manufactured = await apply('collect_factory_batch', blend.revision, 'feed_mill');
  const rations = await apply('queue_poultry_feed', manufactured.revision);
  assert.equal(rations.livestock.hatchery.feed, 2);
  assert.equal(rations.industry.stock.animal_feed, 2);
});

test('dairy expiration starts at batch readiness and oldest fresh lots sell first', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const store = new FarmStore(pool);
  t.after(async () => {
    try {
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, milk) VALUES ($1, 100, 6)', [uid]);
  const apply = async (state, action, industryCode) => {
    const result = await store.execute(uid, { action, commandId: randomUUID(), expectedRevision: state.revision, industryCode });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.state;
  };
  let state = await apply({ revision: 0 }, 'buy_parcel');
  state = await apply(state, 'build_factory_service', 'cold_storage');
  state = await apply(state, 'build_factory', 'dairy');
  state = await apply(state, 'queue_factory_batch', 'make_yogurt');
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '2 days' WHERE player_uid = $1", [uid]);
  state = await apply(state, 'collect_factory_batch', 'dairy');
  assert.deepEqual(state.industry.stock, {});
  assert.deepEqual(state.industry.batches, []);

  state = await apply(state, 'queue_factory_batch', 'make_yogurt');
  const { rows: [first] } = await pool.query(`UPDATE farm_factory_batches
    SET ready_at = date_trunc('milliseconds', now() - interval '1 hour')
    WHERE player_uid = $1 RETURNING ready_at`, [uid]);
  state = await apply(state, 'collect_factory_batch', 'dairy');
  assert.equal(Date.parse(state.industry.freshness.yogurt), first.ready_at.getTime() + 86_400_000);
  state = await apply(state, 'queue_factory_batch', 'make_yogurt');
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  state = await apply(state, 'collect_factory_batch', 'dairy');
  state = await apply(state, 'sell_factory_product', 'yogurt');
  assert.equal(state.industry.stock.yogurt, 3);
  assert.equal(Date.parse(state.industry.freshness.yogurt), first.ready_at.getTime() + 86_400_000);
  state = await apply(state, 'sell_factory_product', 'yogurt');
  assert.equal(state.industry.stock.yogurt, 2);
  assert.ok(Date.parse(state.industry.freshness.yogurt) > first.ready_at.getTime() + 86_400_000);
});

test('cancelling a waiting batch restores reserved grades and the fee once', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const store = new FarmStore(pool);
  t.after(async () => {
    try { await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]); }
    finally { await pool.end(); }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, rice) VALUES ($1, 100, 4)', [uid]);
  await pool.query("INSERT INTO farm_crop_lots (player_uid, crop, quantity, quality) VALUES ($1, 'rice', 2, 'high')", [uid]);
  const command = (action, expectedRevision, industryCode) =>
    ({ action, expectedRevision, commandId: randomUUID(), industryCode });
  async function apply(action, revision, code) {
    const result = await store.execute(uid, command(action, revision, code));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.state;
  }
  const expansion = await apply('buy_parcel', 0);
  const built = await apply('build_factory', expansion.revision, 'rice_mill');
  const active = await apply('queue_factory_batch', built.revision, 'package_rice');
  const cannotCancel = await store.execute(uid, command('cancel_factory_batch', active.revision, 'rice_mill'));
  assert.equal(cannotCancel.code, 'factory_batch_not_cancellable');
  const waiting = await apply('queue_factory_batch', active.revision, 'package_rice');
  assert.equal(waiting.inventory.rice, 0);
  const cancel = command('cancel_factory_batch', waiting.revision, 'rice_mill');
  const [refunded, replay] = await Promise.all([store.execute(uid, cancel), store.execute(uid, cancel)]);
  assert.equal(refunded.ok, true, JSON.stringify(refunded));
  assert.deepEqual(refunded, replay);
  assert.equal(refunded.state.wallet.coins, active.wallet.coins);
  assert.equal(refunded.state.finance.refunds, 1);
  assert.equal(refunded.state.inventory.rice, 2);
  assert.equal(refunded.state.market.nextSalePrices.rice, active.market.nextSalePrices.rice);
  assert.deepEqual(refunded.state.industry.batches, active.industry.batches);
  assert.equal(refunded.state.industry.status.rice_mill.wear, active.industry.status.rice_mill.wear);
  const requeued = await apply('queue_factory_batch', refunded.state.revision, 'package_rice');
  const boosted = await apply('boost_factory', requeued.revision, 'rice_mill');
  assert.equal(boosted.wallet.coins, requeued.wallet.coins - 3);
  assert.equal(boosted.industry.batches[0].boosted, true);
  assert.equal(Date.parse(boosted.industry.batches[1].startsAt), Date.parse(boosted.industry.batches[0].readyAt));
  assert.equal((await store.execute(uid, command('boost_factory', boosted.revision, 'rice_mill'))).code, 'factory_batch_already_boosted');
  const paused = await apply('pause_factory', boosted.revision, 'rice_mill');
  assert.ok(paused.industry.batches.every((batch) => batch.pausedAt));
  const { rows: [timers] } = await pool.query(`SELECT count(*)::int AS count FROM farm_simulation_timers
    WHERE player_uid = $1 AND activity = 'factory_batch'`, [uid]);
  assert.equal(timers.count, 0);
  assert.equal((await store.execute(uid, command('collect_factory_batch', paused.revision, 'rice_mill'))).code, 'factory_queue_paused');
  await pool.query("UPDATE farm_factory_batches SET paused_at = paused_at - interval '10 seconds' WHERE player_uid = $1", [uid]);
  const resumed = await apply('resume_factory', paused.revision, 'rice_mill');
  assert.ok(resumed.industry.batches.every((batch) => !batch.pausedAt));
  assert.ok(Date.parse(resumed.industry.batches[0].readyAt) >= Date.parse(boosted.industry.batches[0].readyAt) + 10_000);

});
