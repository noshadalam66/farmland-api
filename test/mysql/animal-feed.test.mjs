import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('animals can be fed with harvested wheat or with bought feed', async (t) => {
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
  await pool.execute('INSERT INTO starter_farms (player_uid, coins, wheat, progression_gates) VALUES (?, 40, 2, FALSE)', [uid]);
  await pool.execute('INSERT INTO farm_expansion_plots (player_uid) VALUES (?)', [uid]);
  const headers = { authorization: 'Bearer feed-test' };
  const load = async () => (await app.inject({ url: '/v1/farm', headers })).json();
  const submit = (payload) => app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
  const command = async (action, parameters = {}, expected = 200) => {
    const { revision } = await load();
    const result = await submit({ action, expectedRevision: revision, commandId: randomUUID(), ...parameters });
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  };

  const start = await load();
  assert.equal(start.livestock.feedPrice, 3);
  assert.equal((await command('water', { buyFeed: true }, 400)).statusCode, 400);
  let state = await command('buy_animal', { species: 'cow' });
  state = await command('buy_animal', { species: 'goat' });
  const cow = state.livestock.animals.find((animal) => animal.species === 'cow');
  const goat = state.livestock.animals.find((animal) => animal.species === 'goat');
  const coins = state.wallet.coins;

  // The cow eats the two harvested wheat.
  state = await command('feed_animal', { animalId: cow.animalId });
  assert.equal(state.inventory.wheat, 0);
  assert.equal(state.wallet.coins, coins);
  assert.ok(Date.parse(state.livestock.animals.find((a) => a.animalId === cow.animalId).productReadyAt) > Date.now());

  // With no wheat left the goat needs bought feed: one unit for 3 coins.
  assert.equal((await command('feed_animal', { animalId: goat.animalId }, 409)).code, 'insufficient_crop');
  const bought = { action: 'feed_animal', expectedRevision: (await load()).revision, commandId: randomUUID(),
    animalId: goat.animalId, buyFeed: true };
  const first = await submit(bought);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual((await submit(bought)).json(), first.json());
  state = await load();
  assert.equal(state.wallet.coins, coins - 3);
  assert.equal(state.inventory.wheat, 0);
  const [[entry]] = await pool.execute(
    'SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = ? AND command_id = ?', [uid, bought.commandId]);
  assert.deepEqual({ ...entry }, { reason: 'animal_feed_purchase', coin_delta: -3 });

  // Feed is refused when the farm cannot pay for it.
  await pool.execute('UPDATE farm_animals SET product_ready_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE player_uid = ?', [uid]);
  state = await command('collect_animal', { animalId: goat.animalId });
  assert.equal(state.inventory.milk, 1);
  await pool.execute('UPDATE starter_farms SET coins = 2 WHERE player_uid = ?', [uid]);
  assert.equal((await command('feed_animal', { animalId: goat.animalId, buyFeed: true }, 409)).code, 'insufficient_coins');
});
