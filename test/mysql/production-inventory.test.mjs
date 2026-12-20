import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('supply purchases, queue reservations and construction are atomic and replay-safe', async (t) => {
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
  await pool.execute('INSERT INTO starter_farms (player_uid, coins, progression_gates) VALUES (?, 100, FALSE)', [uid]);
  await pool.execute('INSERT INTO farm_expansion_plots (player_uid) VALUES (?)', [uid]);
  const headers = { authorization: 'Bearer supplies-test' };
  const load = async () => {
    const result = await app.inject({ url: '/v1/farm', headers });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  const submit = (payload) => app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
  const command = async (action, parameters = {}, expected = 200) => {
    const { revision } = await load();
    const result = await submit({ action, expectedRevision: revision, commandId: randomUUID(), ...parameters });
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  };
  const forceReady = async (table) => {
    await pool.execute(`UPDATE ${table} SET planted_at = UTC_TIMESTAMP(6) - INTERVAL 2 MINUTE,
      ready_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE player_uid = ?`, [uid]);
  };

  const start = await load();
  assert.deepEqual(start.productionDetails.seeds, {});
  assert.equal((await command('buy_supply', { supplyCode: 'potato', quantity: 100 }, 400)).statusCode, 400);
  const purchase = { action: 'buy_supply', expectedRevision: start.revision,
    commandId: randomUUID(), supplyCode: 'vegetables', quantity: 1 };
  const alternative = { ...purchase, commandId: randomUUID() };
  const [one, two] = await Promise.all([submit(purchase), submit(alternative)]);
  assert.deepEqual([one.statusCode, two.statusCode].sort(), [200, 409]);
  const [acceptedRequest, accepted] = one.statusCode === 200 ? [purchase, one] : [alternative, two];
  assert.deepEqual((await submit(acceptedRequest)).json(), accepted.json());
  assert.equal((await submit({ ...acceptedRequest, quantity: 2 })).json().code, 'command_id_reused');
  assert.equal((await load()).productionDetails.seeds.vegetables, 1);
  assert.equal((await load()).wallet.coins, 99);

  const planted = await command('plant', { crop: 'vegetables' });
  assert.equal(planted.wallet.coins, 99);
  assert.deepEqual(planted.productionDetails.seeds, {});
  await command('buy_supply', { supplyCode: 'potato', quantity: 1 });
  const queued = await command('queue_crop', { crop: 'potato' });
  assert.equal(queued.wallet.coins, 98);
  assert.equal(queued.productionDetails.reservedSeeds.starter, 'potato');
  assert.deepEqual(queued.productionDetails.seeds, {});
  const cleared = await command('clear_crop_queue');
  assert.equal(cleared.wallet.coins, 98);
  assert.equal(cleared.productionDetails.seeds.potato, 1);
  assert.deepEqual(cleared.productionDetails.reservedSeeds, {});
  await command('queue_crop', { crop: 'potato' });
  await forceReady('starter_farms');
  const harvested = await command('harvest');
  assert.equal(harvested.plot.crop, 'potato');
  assert.deepEqual(harvested.productionDetails.reservedSeeds, {});
  assert.deepEqual(harvested.productionDetails.seeds, {});
  assert.equal(harvested.wallet.coins, 98);

  await command('buy_supply', { supplyCode: 'vegetables', quantity: 1 });
  await forceReady('starter_farms');
  await command('harvest');
  const bulk = await command('plant_both', { crop: 'vegetables' });
  assert.equal(bulk.wallet.coins, 96);
  assert.deepEqual(bulk.productionDetails.seeds, {});
  assert.equal(bulk.expansion.plot.crop, 'vegetables');
  const cashQueued = await command('queue_crop', { crop: 'potato', plotId: 'expansion' });
  assert.equal(cashQueued.wallet.coins, 95);
  assert.equal(cashQueued.expansion.plot.reservedSeedCoins, 1);
  const cashRefunded = await command('clear_crop_queue', { plotId: 'expansion' });
  assert.equal(cashRefunded.wallet.coins, 96);
  assert.deepEqual(cashRefunded.productionDetails.seeds, {});

  const stocked = await command('buy_supply', { supplyCode: 'stone', quantity: 3 });
  assert.equal(stocked.productionDetails.materials.stone, 3);
  assert.equal(stocked.productionDetails.construction.road.coins, 2);
  assert.equal(stocked.wallet.coins, 90);
  await command('buy_supply', { supplyCode: 'timber', quantity: 1 });
  await command('build_town', { building: 'cottage' }, 409);
  assert.equal((await load()).productionDetails.materials.timber, 1);
  const road = await command('build_town', { building: 'road' });
  assert.equal(road.wallet.coins, 86);
  assert.equal(road.productionDetails.materials.stone, 1);
  const cottage = await command('build_town', { building: 'cottage' });
  assert.equal(cottage.wallet.coins, 76);
  assert.equal(cottage.productionDetails.materials.timber, undefined);
  assert.equal(cottage.productionDetails.materials.stone, 1);
});
