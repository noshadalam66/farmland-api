import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { FarmStore } from '../dist/farm.js';
import { regionalAdaptation, regionalForecast } from '../dist/regional.js';
import { localCropPrices } from '../dist/economy.js';

test('regional adaptations remove only weather delays and specialties extend bounded demand', () => {
  const offer = regionalAdaptation('Arid', ['greenhouse'], true);
  assert.equal(offer.owned, true);
  assert.equal(regionalAdaptation('River valley', ['greenhouse'], true).owned, false);
  const days = Array.from({ length: 7 }, (_, day) => new Date(Date.UTC(2026, 0, day + 1)));
  const heat = days.find((day) => regionalForecast('Arid', day).condition === 'heatwave');
  assert.equal(regionalForecast('Arid', heat).growthPercent, 120);
  assert.deepEqual(regionalForecast('Arid', heat, true), { ...regionalForecast('Arid', heat), growthPercent: 100 });
  const base = { vegetables: 2, wheat: 3 };
  const prices = localCropPrices(base, base, { sold: { vegetables: 4, wheat: 4 } },
    { residents: 0, served: { jobs: 0 }, wellbeing: 0 }, { vegetables: 0, wheat: 0 }, heat, offer.crops);
  assert.deepEqual(prices, { vegetables: 2, wheat: 2 });
});

test('regional farm runs a crop-to-livestock-to-dairy-to-town trade loop on one ledger', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  t.after(async () => {
    try {
      await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned) VALUES ($1, 180, true)', [uid]);
  await pool.query(`INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, status, artifact_id)
    VALUES ($1, gen_random_uuid(), 32.2, -110.9, 1, 'ready', gen_random_uuid())`, [uid]);
  const source = { source: '/unused', sourceId: 'fixture', geography: { biome: 'Arid' } };
  const store = new FarmStore(pool, undefined, source);
  const otherSession = new FarmStore(pool, undefined, source);
  let state = await store.load(uid);
  const command = (action, fields = {}) => ({ action, expectedRevision: state.revision, commandId: randomUUID(), ...fields });
  const apply = async (action, fields) => {
    const result = await store.execute(uid, command(action, fields));
    assert.equal(result.ok, true, JSON.stringify(result));
    state = result.state;
  };

  assert.equal((await store.execute(uid, command('buy_regional_adaptation'))).code, 'regional_adaptation_unavailable');
  await apply('buy_parcel');
  await apply('plant', { crop: 'wheat' });
  const timer = state.plot.readyAt;
  const purchase = command('buy_regional_adaptation');
  const [purchased, replay] = await Promise.all([store.execute(uid, purchase), otherSession.execute(uid, purchase)]);
  assert.equal(purchased.ok, true);
  assert.deepEqual(replay, purchased);
  state = purchased.state;
  assert.equal(state.regionalAdaptation.owned, true);
  assert.equal(state.plot.readyAt, timer);
  assert.equal((await otherSession.load(uid)).regionalAdaptation.owned, true);
  assert.equal((await store.execute(uid, command('buy_regional_adaptation'))).code, 'regional_adaptation_owned');

  await pool.query("UPDATE starter_farms SET planted_at = now() - interval '2 minutes', ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  await apply('harvest');
  await apply('buy_animal', { species: 'goat' });
  const animalId = state.livestock.animals[0].animalId;
  await apply('feed_animal', { animalId });
  await apply('water_animal', { animalId });
  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  await apply('collect_animal', { animalId });
  assert.ok(state.inventory.milk >= 2);

  await apply('build_factory_service', { industryCode: 'cold_storage' });
  await apply('build_factory', { industryCode: 'dairy' });
  await apply('queue_factory_batch', { industryCode: 'make_yogurt' });
  await pool.query("UPDATE farm_factory_batches SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  await apply('collect_factory_batch', { industryCode: 'dairy' });
  assert.equal(state.industry.stock.yogurt, 2);
  assert.equal((await store.execute(uid, command('fulfil_town_order', {
    orderKey: 'retail_yogurt', orderDate: state.townOrders.date,
  }))).code, 'town_order_locked');

  await apply('build_town', { building: 'road' });
  await apply('build_town', { building: 'cottage' });
  await apply('build_town', { building: 'cottage' });
  await apply('build_town', { building: 'workshop' });
  await pool.query("UPDATE farm_town_buildings SET built_at = now() - interval '1 day' WHERE player_uid = $1", [uid]);
  state = await otherSession.load(uid);
  assert.equal(state.town.residents, 6);
  const before = state.wallet.coins;
  const offer = state.townOrders.offers.find((entry) => entry.key === 'retail_yogurt');
  await apply('fulfil_town_order', { orderKey: offer.key, orderDate: state.townOrders.date });
  assert.equal(state.wallet.coins, before + offer.reward);
  assert.equal(state.industry.stock.yogurt ?? 0, 0);
  assert.equal(state.finance.revenue, offer.reward);
  assert.equal((await otherSession.load(uid)).wallet.coins, state.wallet.coins);
});
