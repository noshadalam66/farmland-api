import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('the kitchen turns farm goods into products and the order board pays for them', async (t) => {
  const pool = createMySqlPool(process.env);
  const uid = randomUUID();
  const app = createApp({ store: new FarmStore(pool), verifyToken: async () => ({ uid }) });
  t.after(async () => {
    await app.close();
    try {
      await pool.execute('DELETE FROM starter_farms WHERE player_uid = ?', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.execute(
    `INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned, progression_gates, wheat, milk, eggs, wool)
     VALUES (?, 100, TRUE, TRUE, 5, 4, 3, 2)`, [uid]);
  for (const species of ['cow', 'chicken', 'sheep']) {
    await pool.execute(
      `INSERT INTO farm_animals (animal_id, player_uid, species, acquired_at, sex, watered, production_trait, produced_units,
         health, purchase_price, automated_cycle, yield_trait, growth_trait, resistance_trait, temperament_trait)
       VALUES (?, ?, ?, UTC_TIMESTAMP(6), 'female', FALSE, 0, 0, 80, 10, FALSE, 0, 0, 0, 0)`, [randomUUID(), uid, species]);
  }
  const headers = { authorization: 'Bearer kitchen-test' };
  const load = async () => (await app.inject({ url: '/v1/farm', headers })).json();
  const submit = (payload) => app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
  const command = async (action, parameters = {}, expected = 200) => {
    const { revision } = await load();
    const result = await submit({ action, expectedRevision: revision, commandId: randomUUID(), ...parameters });
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  };
  const wallet = async (commandId) => {
    const [[entry]] = await pool.execute(
      'SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = ? AND command_id = ?', [uid, commandId]);
    return entry ? { ...entry } : null;
  };

  // A new farm sees a full board of orders that stay the same between loads.
  let state = await load();
  assert.equal(state.kitchen.owned, false);
  assert.deepEqual(state.kitchen.recipes.cake.inputs, { wheat: 1, milk: 1, eggs: 1 });
  assert.equal(state.orders.orders.length, state.orders.slots);
  assert.ok(state.orders.orders.every((order) => Object.keys(order.items).length > 0 && order.coins > 0));
  assert.deepEqual((await load()).orders, state.orders);
  assert.deepEqual(state.layout.places.kitchen, { x: 520, y: 500 });

  // The kitchen opens at level 2; without level gates it can be bought now.
  assert.equal((await command('buy_kitchen', {}, 409)).code, 'progression_locked');
  await pool.execute('UPDATE starter_farms SET progression_gates = FALSE WHERE player_uid = ?', [uid]);
  const buy = { action: 'buy_kitchen', expectedRevision: (await load()).revision, commandId: randomUUID() };
  assert.equal((await submit(buy)).statusCode, 200);
  assert.deepEqual(await wallet(buy.commandId), { reason: 'kitchen_purchase', coin_delta: -30 });
  assert.equal((await command('buy_kitchen', {}, 409)).code, 'kitchen_owned');

  // Cake takes wheat, milk and an egg; thread takes wool. Three dishes fit at once.
  state = await command('cook', { kitchenRecipe: 'cake' });
  assert.deepEqual([state.inventory.wheat, state.inventory.milk, state.inventory.eggs], [4, 3, 2]);
  state = await command('cook', { kitchenRecipe: 'thread' });
  assert.equal(state.inventory.wool, 1);
  state = await command('cook', { kitchenRecipe: 'yogurt' });
  assert.deepEqual(state.kitchen.batches.map((batch) => batch.recipe), ['cake', 'thread', 'yogurt']);
  // Dishes cook one after another.
  assert.ok(Date.parse(state.kitchen.batches[1].readyAt) > Date.parse(state.kitchen.batches[0].readyAt));
  assert.equal((await command('cook', { kitchenRecipe: 'cheese' }, 409)).code, 'kitchen_full');
  assert.equal((await command('cook', {}, 400)).statusCode, 400);
  assert.equal((await command('collect_kitchen', {}, 409)).code, 'kitchen_nothing_ready');

  // Once cooked, collecting puts every finished dish in the kitchen's stock.
  const [[saved]] = await pool.execute('SELECT farm_kitchen FROM starter_farms WHERE player_uid = ?', [uid]);
  const kitchen = typeof saved.farm_kitchen === 'string' ? JSON.parse(saved.farm_kitchen) : saved.farm_kitchen;
  kitchen.batches = kitchen.batches.map((batch) => ({ ...batch, readyAt: new Date(Date.now() - 1000).toISOString() }));
  await pool.execute('UPDATE starter_farms SET farm_kitchen = ? WHERE player_uid = ?', [JSON.stringify(kitchen), uid]);
  state = await command('collect_kitchen');
  assert.deepEqual(state.kitchen.stock, { cake: 1, thread: 1, yogurt: 1 });
  assert.deepEqual(state.kitchen.batches, []);
  await pool.execute('UPDATE starter_farms SET wool = 0 WHERE player_uid = ?', [uid]);
  assert.equal((await command('cook', { kitchenRecipe: 'thread' }, 409)).code, 'kitchen_ingredients');

  // An order is delivered from the farm's goods and the kitchen's stock.
  await pool.execute('UPDATE starter_farms SET farm_orders = ? WHERE player_uid = ?', [JSON.stringify({ next: 10, orders: [
    { id: 1, items: { cake: 1, milk: 1 }, coins: 30, arrivesAt: null },
    { id: 2, items: { thread: 5 }, coins: 50, arrivesAt: null },
    { id: 3, items: { wheat: 2 }, coins: 6, arrivesAt: null },
  ] }), uid]);
  assert.equal((await command('deliver_order', { orderId: 2 }, 409)).code, 'order_stock');
  assert.equal((await command('deliver_order', { orderId: 99 }, 409)).code, 'order_not_found');
  assert.equal((await command('deliver_order', {}, 400)).statusCode, 400);
  const coinsBefore = (await load()).wallet.coins;
  const deliver = { action: 'deliver_order', expectedRevision: (await load()).revision, commandId: randomUUID(), orderId: 1 };
  const delivered = await submit(deliver);
  assert.equal(delivered.statusCode, 200, delivered.body);
  assert.deepEqual((await submit(deliver)).json(), delivered.json());
  assert.equal((await submit({ ...deliver, orderId: 3 })).json().code, 'command_id_reused');
  state = await load();
  assert.equal(state.wallet.coins, coinsBefore + 30);
  assert.equal(state.inventory.milk, 1);
  assert.deepEqual(state.kitchen.stock, { thread: 1, yogurt: 1 });
  assert.deepEqual(await wallet(deliver.commandId), { reason: 'farm_order', coin_delta: 30 });
  const [tracks] = await pool.execute(
    "SELECT track, xp FROM farm_progression_tracks WHERE player_uid = ? AND track IN ('industry', 'trade') ORDER BY track", [uid]);
  assert.deepEqual(tracks.map((row) => row.track), ['industry', 'trade']);
  assert.ok(tracks.every((row) => row.xp > 0));
  // A new order takes the delivered one's place after a short wait.
  const replacement = state.orders.orders[0];
  assert.equal(replacement.id, 10);
  assert.ok(Date.parse(replacement.arrivesAt) > Date.now());
  assert.equal((await command('deliver_order', { orderId: 10 }, 409)).code, 'order_not_arrived');

  // Discarding an order pays nothing and brings a new one later.
  state = await command('discard_order', { orderId: 2 });
  assert.equal(state.orders.orders[1].id, 11);
  assert.equal(state.wallet.coins, coinsBefore + 30);
});
