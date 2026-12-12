import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { FarmStore } from '../dist/farm.js';
import { localCropPrices } from '../dist/economy.js';

test('simulated harvest and glut stay inside the price band', () => {
  const now = new Date('2026-07-12T12:00:00Z');
  const town = { residents: 0, served: { jobs: 0 }, wellbeing: 50 };
  const base = { wheat: 3, fruit: 11 };
  const prices = (units) => localCropPrices(base, base, {
    periodStart: '', periodEnd: '', revenue: 0, expenses: 0, refunds: 0,
    sold: { wheat: units, fruit: units }, history: [],
  }, town, { wheat: 0, fruit: 0 }, now);
  assert.deepEqual(prices(0), { wheat: 3, fruit: 11 });
  assert.deepEqual(prices(4), { wheat: 2, fruit: 10 });
  assert.deepEqual(prices(8), { wheat: 2, fruit: 9 });
  assert.deepEqual(prices(100), { wheat: 2, fruit: 8 });
});

test('market prices respond to established town demand within the per-crop band', () => {
  const base = { wheat: 3, fruit: 11 };
  const town = { residents: 12, served: { jobs: 8 }, wellbeing: 70 };
  const metrics = { sold: { wheat: 0 } };
  const date = new Date('2026-07-01T00:00:00Z');
  const prices = localCropPrices(base, { wheat: 4, fruit: 11 }, metrics, town, { wheat: 1, fruit: 1 }, date);
  assert.deepEqual(prices, { wheat: 4, fruit: 12 });
  const surplus = localCropPrices(base, base, metrics, town, { wheat: 50, fruit: 50 }, date);
  assert.deepEqual(surplus, base);
});

test('daily crop saturation and seven-day finances share the transaction and replay', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a migrated test database.');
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
  await pool.query('INSERT INTO starter_farms (player_uid, coins, wheat) VALUES ($1, 20, 5)', [uid]);
  const command = (action, expectedRevision, fields = {}) =>
    ({ action, expectedRevision, commandId: randomUUID(), ...fields });
  async function apply(action, revision, fields) {
    const result = await store.execute(uid, command(action, revision, fields));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.state;
  }
  let state = await apply('buy_parcel', 0);
  assert.equal(state.finance.expenses, state.expansion.price);
  assert.equal(state.finance.inventoryValue, 15);
  for (let count = 0; count < 4; count++) {
    assert.equal(state.market.nextSalePrices.wheat, 3);
    state = await apply('sell', state.revision, { crop: 'wheat' });
  }
  assert.equal(state.market.nextSalePrices.wheat, 2);
  const sale = command('sell', state.revision, { crop: 'wheat' });
  const [sold, replay] = await Promise.all([store.execute(uid, sale), store.execute(uid, sale)]);
  assert.equal(sold.ok, true);
  assert.deepEqual(sold, replay);
  assert.equal(sold.state.finance.revenue, 14);
  assert.deepEqual(sold.state.market.history, [{ day: sold.state.serverTime.slice(0, 10), crop: 'wheat', units: 5, revenue: 14 }]);
  assert.equal(sold.state.finance.cashFlow, 7);
  assert.equal(sold.state.finance.inventoryValue, 0);
  state = await apply('plant', sold.state.revision, { crop: 'corn' });
  state = await apply('queue_crop', state.revision, { crop: 'fruit' });
  const refunded = await apply('clear_crop_queue', state.revision);
  assert.equal(refunded.finance.refunds, refunded.cropSeedPrices.fruit);
  assert.equal(refunded.finance.expenses, sold.state.finance.expenses + refunded.cropSeedPrices.fruit);
  assert.equal(refunded.finance.revenue, sold.state.finance.revenue);
  assert.equal(refunded.finance.netProfit, sold.state.finance.netProfit);
  assert.deepEqual((await store.load(uid)).finance, refunded.finance);
});

test('retail, wholesale and export contracts require local capacity and sell only fresh goods', async (t) => {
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
  await pool.query('INSERT INTO starter_farms (player_uid, coins) VALUES ($1, 100)', [uid]);
  await pool.query("INSERT INTO farm_factory_stock VALUES ($1, 'yogurt', 4), ($1, 'packaged_rice', 4), ($1, 'clothing', 2)", [uid]);
  await pool.query(`INSERT INTO farm_factory_fresh_lots (player_uid, product_code, quantity, expires_at)
    VALUES ($1, 'yogurt', 2, now() - interval '1 second'), ($1, 'yogurt', 2, now() + interval '6 hours')`, [uid]);
  const order = (state, orderKey) => ({ action: 'fulfil_town_order', commandId: randomUUID(),
    expectedRevision: state.revision, orderDate: state.townOrders.date, orderKey });
  const initial = await store.load(uid);
  assert.equal(initial.industry.stock.yogurt, 2);
  assert.equal((await store.execute(uid, order(initial, 'wholesale_rice'))).code, 'town_order_locked');
  await pool.query(`INSERT INTO farm_town_buildings (player_uid, kind, built_at)
    SELECT $1, kind, now() - interval '1 day' FROM unnest(ARRAY[
      'road','road_extension','cottage','cottage','cottage','workshop'
    ]) AS kind`, [uid]);
  let state = await store.load(uid);
  for (const [key, channel, product] of [['retail_yogurt', 'retail', 'yogurt'],
    ['wholesale_rice', 'wholesale', 'packaged_rice'], ['export_clothing', 'export', 'clothing']]) {
    const offer = state.townOrders.offers.find((row) => row.key === key);
    assert.equal(offer.channel, channel);
    assert.equal(offer.unlocked, true);
    const cmd = order(state, key);
    const [fulfilled, replay] = await Promise.all([store.execute(uid, cmd), store.execute(uid, cmd)]);
    assert.equal(fulfilled.ok, true, JSON.stringify(fulfilled));
    assert.deepEqual(replay, fulfilled);
    assert.equal(fulfilled.state.wallet.coins - state.wallet.coins, offer.reward);
    assert.equal(fulfilled.state.industry.stock[product], undefined);
    state = fulfilled.state;
    assert.equal((await store.execute(uid, order(state, key))).code, 'town_order_fulfilled');
  }
  assert.equal((await store.load(uid)).finance.revenue, state.wallet.coins - 100);
  assert.deepEqual((await store.load(uid)).industry.freshness, {});
});
