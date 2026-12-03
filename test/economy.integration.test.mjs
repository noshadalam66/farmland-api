import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { FarmStore } from '../dist/farm.js';
import { localCropPrices } from '../dist/economy.js';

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
