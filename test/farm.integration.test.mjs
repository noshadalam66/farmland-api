import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../dist/app.js';
import { completeDueFarmTimers, processPoultryAutomation } from '../dist/farm-simulation.js';
import { FarmStore } from '../dist/farm.js';

test('farm commands preserve progress across sessions and retries', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a test database with migrations 000002 and 000005–000011.');
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const playerUid = randomUUID();
  const otherUid = randomUUID();
  const app = createApp({
    store: new FarmStore(pool),
    verifyToken: async (token) => {
      if (token === 'android' || token === 'ios' || token === 'web') return { uid: playerUid };
      if (token === 'other') return { uid: otherUid };
      throw new Error('Invalid token');
    },
  }, 'https://farm.example');
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [[playerUid, otherUid]]);
    } finally {
      await pool.end();
    }
  });

  const load = (token) => app.inject({
    method: 'GET', url: '/v1/farm', headers: { authorization: `Bearer ${token}` },
  });
  const submit = (token, payload) => app.inject({
    method: 'POST', url: '/v1/farm/commands', headers: { authorization: `Bearer ${token}` }, payload,
  });

  assert.equal((await app.inject('/healthz')).statusCode, 200);
  assert.equal((await load('invalid')).statusCode, 401);
  const preflight = await app.inject({
    method: 'OPTIONS',
    url: '/v1/farm/commands',
    headers: {
      origin: 'https://farm.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'https://farm.example');

  // This scenario exercises existing farms' previously available features.
  await pool.query('INSERT INTO starter_farms (player_uid, starter_parcel_owned) VALUES ($1, false)', [playerUid]);
  const initial = (await load('android')).json();
  assert.equal(initial.revision, 0);
  assert.equal((await submit('web', { commandId: randomUUID(), expectedRevision: 0,
    action: 'buy_bakery' })).json().code, 'bakery_requires_mill');
  const winter = [0, 1, 11].includes(new Date(initial.serverTime).getUTCMonth());
  assert.deepEqual(initial.cropGrowthMilliseconds, {
    wheat: 60_000, corn: 90_000, rice: 120_000, vegetables: 45_000, potato: 75_000,
    barley: 105_000, soybean: 135_000, cotton: winter ? 180_000 : 150_000, sugarcane: winter ? 198_000 : 165_000, fruit: 180_000,
  });
  assert.equal(initial.plot, null);
  assert.deepEqual(initial.starterParcel, { owned: false, price: 5, voucherBalance: 5 });
  const claim = { commandId: randomUUID(), expectedRevision: initial.revision, action: 'buy_starter_parcel' };
  assert.equal((await submit('android', { ...claim, action: 'plant' })).json().code, 'parcel_not_owned');
  assert.equal((await submit('android', { ...claim, action: 'buy_parcel' })).json().code, 'parcel_not_owned');
  assert.equal((await submit('android', { ...claim, crop: 'rice' })).statusCode, 400);
  const claims = await Promise.all([submit('android', claim), submit('web', claim)]);
  assert.deepEqual(claims.map((result) => result.statusCode), [200, 200]);
  const claimed = claims[0].json();
  assert.deepEqual(claims[1].json(), claimed);
  assert.deepEqual(claimed.starterParcel, { owned: true, price: 5, voucherBalance: 0 });
  assert.equal(claimed.wallet.coins, initial.wallet.coins);
  assert.equal((await submit('web', { ...claim, commandId: randomUUID(),
    expectedRevision: claimed.revision })).json().code, 'parcel_already_owned');
  const plant = { commandId: randomUUID(), expectedRevision: claimed.revision, action: 'plant' };
  assert.equal((await submit('android', { ...plant, expectedRevision: '1' })).statusCode, 400);
  const planted = await submit('android', plant);
  assert.equal(planted.statusCode, 200);
  const plantState = planted.json();
  const browserState = (await load('web')).json();
  assert.equal(browserState.revision, claimed.revision + 1);
  assert.deepEqual(browserState.plot, plantState.plot);
  assert.equal(Date.parse(browserState.plot.readyAt) - Date.parse(browserState.plot.plantedAt), initial.cropGrowthMilliseconds.wheat);
  assert.equal((await load('other')).json().revision, 0);
  assert.equal((await submit('ios', { ...plant, action: 'harvest' })).json().code, 'command_id_reused');

  const harvest = { commandId: randomUUID(), expectedRevision: browserState.revision, action: 'harvest' };
  assert.equal((await submit('ios', harvest)).json().code, 'crop_not_ready');
  // Advance the stored timer so the test can exercise harvest without waiting a minute.
  await pool.query(
    `UPDATE starter_farms SET planted_at = now() - interval '61 seconds',
     ready_at = now() - interval '1 second' WHERE player_uid = $1`,
    [playerUid],
  );

  const harvestCommands = [harvest, { ...harvest, commandId: randomUUID() }];
  const attempts = await Promise.all([
    submit('ios', harvestCommands[0]),
    submit('web', harvestCommands[1]),
  ]);
  assert.deepEqual(attempts.map((response) => response.statusCode).sort(), [200, 409]);
  const winnerIndex = attempts.findIndex((response) => response.statusCode === 200);
  assert.equal(attempts[1 - winnerIndex].json().code, 'stale_revision');
  const harvested = attempts[winnerIndex].json();
  assert.equal(harvested.inventory.wheat, 1);
  assert.equal(harvested.plot, null);
  assert.deepEqual((await submit('web', harvestCommands[winnerIndex])).json(), harvested);
  assert.deepEqual((await submit('android', plant)).json(), plantState);

  const final = (await load('android')).json();
  assert.equal(final.revision, claimed.revision + 2);
  assert.deepEqual(final.inventory, { wheat: 1, corn: 0, rice: 0, milk: 0, eggs: 0, flour: 0, bread: 0 });
  assert.equal(final.plot, null);

  let revision = final.revision;
  for (const [crop, duration] of [['corn', 90_000], ['rice', 120_000]]) {
    const plantCrop = { commandId: randomUUID(), expectedRevision: revision, action: 'plant', crop };
    const plantedCrop = await submit('android', plantCrop);
    assert.equal(plantedCrop.statusCode, 200);
    const current = plantedCrop.json();
    assert.equal(current.plot.crop, crop);
    assert.equal(Date.parse(current.plot.readyAt) - Date.parse(current.plot.plantedAt), duration);
    assert.deepEqual((await load('web')).json().plot, current.plot);

    const reused = await submit('web', { ...plantCrop, crop: 'wheat' });
    assert.equal(reused.statusCode, 409);
    assert.equal(reused.json().code, 'command_id_reused');

    const harvestCrop = { commandId: randomUUID(), expectedRevision: current.revision, action: 'harvest' };
    assert.equal((await submit('ios', { ...harvestCrop, crop })).statusCode, 400);
    assert.equal((await submit('ios', harvestCrop)).json().code, 'crop_not_ready');
    await pool.query(
      `UPDATE starter_farms SET planted_at = now() - interval '2 seconds',
       ready_at = now() - interval '1 second' WHERE player_uid = $1`,
      [playerUid],
    );
    const collected = await submit('ios', harvestCrop);
    assert.equal(collected.statusCode, 200);
    assert.equal(collected.json().inventory[crop], 1);
    assert.deepEqual((await submit('android', harvestCrop)).json(), collected.json());
    revision = collected.json().revision;
  }
  assert.deepEqual((await load('android')).json().inventory, { wheat: 1, corn: 1, rice: 1, milk: 0, eggs: 0, flour: 0, bread: 0 });

  const legacyReceipt = { ...plantState, starterParcel: undefined, inventory: { wheat: 0 },
    plot: { plantedAt: plantState.plot.plantedAt, readyAt: plantState.plot.readyAt } };
  await pool.query(
    'UPDATE starter_farm_commands SET crop = NULL, response = $3 WHERE player_uid = $1 AND command_id = $2',
    [playerUid, plant.commandId, legacyReceipt],
  );
  const legacyReplay = await submit('web', { ...plant, crop: 'wheat' });
  assert.equal(legacyReplay.statusCode, 200);
  assert.equal(legacyReplay.json().plot.crop, 'wheat');
  assert.deepEqual(legacyReplay.json().inventory, { wheat: 0, corn: 0, rice: 0, milk: 0, eggs: 0, flour: 0, bread: 0 });

  const newPlant = await submit('android', {
    commandId: randomUUID(), expectedRevision: revision, action: 'plant', crop: 'rice',
  });
  assert.equal(newPlant.statusCode, 200);
  const stocked = newPlant.json();
  const sale = { commandId: randomUUID(), expectedRevision: stocked.revision, action: 'sell', crop: 'corn' };
  assert.equal((await submit('android', { ...sale, crop: undefined })).statusCode, 400);
  assert.equal((await submit('android', { ...sale, price: 1000 })).statusCode, 400);

  const saleAttempt = await Promise.all([submit('android', sale), submit('web', sale)]);
  for (const response of saleAttempt) assert.equal(response.statusCode, 200);
  const sold = saleAttempt[0].json();
  assert.deepEqual(sold, saleAttempt[1].json());
  assert.equal(sold.wallet.coins, stocked.market.nextSalePrices.corn);
  assert.equal(sold.inventory.corn, 0);
  assert.deepEqual(sold.plot, stocked.plot);

  const rejectedSale = await submit('web', { ...sale, commandId: randomUUID(), expectedRevision: sold.revision });
  assert.equal(rejectedSale.statusCode, 409);
  assert.equal(rejectedSale.json().code, 'insufficient_crop');
  assert.deepEqual((await load('ios')).json().wallet, sold.wallet);
  const ledger = await pool.query('SELECT coin_delta, balance_after, reason FROM farm_wallet_entries WHERE player_uid = $1', [playerUid]);
  assert.deepEqual(ledger.rows, [{ coin_delta: sold.wallet.coins, balance_after: sold.wallet.coins, reason: 'crop_sale' }]);

  const buy = { commandId: randomUUID(), expectedRevision: sold.revision, action: 'buy_parcel' };
  assert.equal((await submit('android', buy)).json().code, 'insufficient_coins');
  const expandedPlant = { commandId: randomUUID(), expectedRevision: sold.revision,
    action: 'plant', crop: 'corn', plotId: 'expansion' };
  assert.equal((await submit('web', expandedPlant)).json().code, 'parcel_not_owned');

  const riceSale = await submit('web', { ...sale, commandId: randomUUID(), expectedRevision: sold.revision, crop: 'rice' });
  const savings = riceSale.json();
  const purchase = { ...buy, expectedRevision: savings.revision };
  const purchases = await Promise.all([submit('android', purchase), submit('ios', purchase)]);
  assert.deepEqual(purchases.map((response) => response.statusCode), [200, 200]);
  const expanded = purchases[0].json();
  assert.deepEqual(expanded, purchases[1].json());
  assert.equal(expanded.expansion.owned, true);
  assert.equal(expanded.expansion.plot, null);
  assert.equal(expanded.wallet.coins, savings.wallet.coins - expanded.expansion.price);
  assert.equal((await submit('web', {
    ...purchase, commandId: randomUUID(), expectedRevision: expanded.revision,
  })).json().code, 'parcel_already_owned');
  const debits = await pool.query(
    "SELECT coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason = 'parcel_purchase'", [playerUid],
  );
  assert.deepEqual(debits.rows, [{ coin_delta: -expanded.expansion.price }]);

  const plantExpansion = { ...expandedPlant, expectedRevision: expanded.revision };
  const expandedCrop = await submit('ios', plantExpansion);
  assert.equal(expandedCrop.statusCode, 200);
  assert.equal(expandedCrop.json().expansion.plot.crop, 'corn');
  assert.deepEqual(expandedCrop.json().plot, expanded.plot);
  assert.equal((await submit('web', { ...plantExpansion, plotId: 'starter' })).json().code, 'command_id_reused');

  await pool.query(
    `UPDATE farm_expansion_plots SET planted_at = now() - interval '2 seconds',
     ready_at = now() - interval '1 second' WHERE player_uid = $1`, [playerUid],
  );
  const harvestExpansion = await submit('web', { commandId: randomUUID(), expectedRevision: expandedCrop.json().revision,
    action: 'harvest', plotId: 'expansion' });
  assert.equal(harvestExpansion.statusCode, 200);
  assert.equal(harvestExpansion.json().inventory.corn, 1);
  assert.equal(harvestExpansion.json().expansion.plot, null);
  assert.deepEqual(harvestExpansion.json().plot, expanded.plot);


  const postHarvest = harvestExpansion.json();
  const buyChicken = { commandId: randomUUID(), expectedRevision: postHarvest.revision,
    action: 'buy_animal', species: 'chicken' };
  assert.equal((await submit('android', { ...buyChicken, species: 'horse' })).statusCode, 400);
  assert.equal((await submit('android', { ...buyChicken, price: 0 })).statusCode, 400);
  const soldCorn = await submit('android', { commandId: randomUUID(), expectedRevision: postHarvest.revision,
    action: 'sell', crop: 'corn' });
  const available = soldCorn.json();
  const purchaseAnimal = { ...buyChicken, expectedRevision: available.revision };
  const livestockPurchase = await Promise.all([submit('android', purchaseAnimal), submit('web', purchaseAnimal)]);
  assert.deepEqual(livestockPurchase.map((response) => response.statusCode), [200, 200]);
  const animalState = livestockPurchase[0].json();
  assert.deepEqual(livestockPurchase[1].json(), animalState);
  assert.equal(animalState.livestock.animals.length, 1);
  assert.equal(animalState.livestock.animals[0].species, 'chicken');
  assert.equal(animalState.wallet.coins, available.wallet.coins - available.livestock.prices.chicken);
  assert.deepEqual((await load('ios')).json().livestock, animalState.livestock);
  assert.deepEqual((await load('other')).json().livestock.animals, []);

  const goat = { commandId: randomUUID(), expectedRevision: animalState.revision, action: 'buy_animal', species: 'goat' };
  assert.equal((await submit('ios', goat)).json().code, 'insufficient_coins');
  await pool.query('UPDATE starter_farms SET coins = $2 WHERE player_uid = $1', [playerUid, animalState.livestock.prices.goat]);
  const goats = await submit('ios', goat);
  assert.equal(goats.statusCode, 200);
  assert.deepEqual(goats.json().livestock.animals.map((animal) => animal.species), ['chicken', 'goat']);

  const animalDebits = await pool.query(
    "SELECT coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason = 'animal_purchase' ORDER BY coin_delta",
    [playerUid],
  );
  assert.deepEqual(animalDebits.rows, [{ coin_delta: -12 }, { coin_delta: -6 }]);

  const roster = goats.json();
  const chickenId = roster.livestock.animals[0].animalId;
  const goatId = roster.livestock.animals[1].animalId;
  const feed = { commandId: randomUUID(), expectedRevision: roster.revision, action: 'feed_animal', animalId: chickenId };
  assert.equal((await submit('web', { ...feed, animalId: randomUUID() })).json().code, 'animal_not_owned');
  assert.equal((await submit('web', { ...feed, animalId: 'invalid' })).statusCode, 400);
  const water = { ...feed, commandId: randomUUID(), action: 'water_animal' };
  assert.equal((await submit('ios', water)).json().code, 'animal_not_fed');
  const fedChicken = await submit('android', feed);
  assert.equal(fedChicken.statusCode, 200);
  const feeding = fedChicken.json();
  assert.equal(feeding.inventory.wheat, roster.inventory.wheat - 1);
  assert.equal(Date.parse(feeding.livestock.animals[0].productReadyAt) - Date.parse(feeding.serverTime), 60_000);
  assert.deepEqual((await submit('web', feed)).json(), feeding);
  assert.deepEqual((await load('ios')).json().livestock, feeding.livestock);
  water.expectedRevision = feeding.revision;
  const watered = (await submit('web', water)).json();
  assert.equal(watered.livestock.animals[0].watered, true);
  assert.equal(watered.livestock.animals[0].productReadyAt, feeding.livestock.animals[0].productReadyAt);
  assert.deepEqual((await submit('android', water)).json(), watered);
  assert.deepEqual((await load('ios')).json().livestock, watered.livestock);
  assert.equal((await submit('ios', { ...water, commandId: randomUUID(), expectedRevision: watered.revision })).json().code,
    'animal_already_watered');
  const collect = { ...feed, commandId: randomUUID(), expectedRevision: watered.revision, action: 'collect_animal' };
  assert.equal((await submit('ios', collect)).json().code, 'product_not_ready');
  assert.equal((await submit('ios', { ...feed, commandId: randomUUID(), expectedRevision: watered.revision })).json().code,
    'animal_already_fed');

  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE animal_id = $1", [chickenId]);
  const eggs = await submit('ios', collect);
  assert.equal(eggs.statusCode, 200);
  assert.equal(eggs.json().inventory.eggs, 2);
  assert.equal(eggs.json().livestock.animals[0].watered, undefined);
  assert.equal(eggs.json().livestock.animals[0].productReadyAt, null);
  assert.deepEqual((await submit('android', collect)).json(), eggs.json());

  const feedGoat = { ...feed, commandId: randomUUID(), expectedRevision: eggs.json().revision, animalId: goatId };
  assert.equal((await submit('web', feedGoat)).json().code, 'insufficient_crop');
  await pool.query('UPDATE starter_farms SET wheat = 1 WHERE player_uid = $1', [playerUid]);
  const fedGoat = await submit('web', feedGoat);
  assert.equal(fedGoat.statusCode, 200);
  assert.equal(Date.parse(fedGoat.json().livestock.animals[1].productReadyAt) - Date.parse(fedGoat.json().serverTime), 90_000);
  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE animal_id = $1", [goatId]);
  const milk = await submit('android', { ...collect, commandId: randomUUID(), expectedRevision: fedGoat.json().revision, animalId: goatId });
  assert.equal(milk.statusCode, 200);
  assert.equal(milk.json().inventory.milk, 1);
  assert.equal(milk.json().inventory.eggs, 2);

  const milkState = milk.json();
  await pool.query('UPDATE starter_farms SET coins = 6 WHERE player_uid = $1', [playerUid]);
  const secondChicken = await submit('web', { ...buyChicken, commandId: randomUUID(), expectedRevision: milkState.revision });
  assert.equal(secondChicken.statusCode, 200);
  const pair = secondChicken.json();
  const father = pair.livestock.animals[2];
  assert.equal(father.sex, 'male');
  assert.equal(pair.livestock.animals[0].sex, 'female');

  const breed = { commandId: randomUUID(), expectedRevision: pair.revision, action: 'start_breeding',
    animalId: chickenId, partnerId: father.animalId };
  assert.equal((await submit('ios', { ...breed, partnerId: goatId })).json().code, 'invalid_breeding_pair');
  assert.equal((await submit('ios', { ...breed, partnerId: chickenId })).json().code, 'invalid_breeding_pair');
  await pool.query('UPDATE starter_farms SET eggs = 0 WHERE player_uid = $1', [playerUid]);
  assert.equal((await submit('ios', breed)).json().code, 'insufficient_animal_product');
  await pool.query('UPDATE starter_farms SET eggs = 2 WHERE player_uid = $1', [playerUid]);
  await pool.query('UPDATE farm_animals SET production_trait = 3 WHERE animal_id IN ($1, $2)', [chickenId, father.animalId]);
  const breeding = await submit('ios', breed);
  assert.equal(breeding.statusCode, 200);
  assert.equal(breeding.json().inventory.eggs, 1);
  assert.deepEqual((await submit('android', breed)).json(), breeding.json());
  const pendingBreeding = breeding.json().livestock.breeding;
  assert.equal(pendingBreeding.motherId, chickenId);
  assert.equal(pendingBreeding.fatherId, father.animalId);
  assert.equal(Date.parse(pendingBreeding.readyAt) - Date.parse(breeding.json().serverTime), 180_000);
  assert.deepEqual((await load('web')).json().livestock.breeding, pendingBreeding);

  const collectOffspring = { commandId: randomUUID(), expectedRevision: breeding.json().revision, action: 'collect_offspring' };
  assert.equal((await submit('web', collectOffspring)).json().code, 'offspring_not_ready');
  await pool.query("UPDATE farm_breeding SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [playerUid]);
  const births = await Promise.all([submit('web', collectOffspring), submit('android', collectOffspring)]);
  assert.equal(births[0].statusCode, 200);
  assert.equal(births[1].statusCode, 200);
  const birth = births[0].json();
  assert.deepEqual(births[1].json(), birth);
  assert.equal(birth.livestock.animals.length, 4);
  assert.equal(birth.livestock.breeding, null);
  const chick = birth.livestock.animals[3];
  assert.ok(chick.productionTrait >= 2 && chick.productionTrait <= 4);
  assert.equal(chick.motherId, chickenId);
  assert.equal(chick.fatherId, father.animalId);
  assert.equal(Date.parse(chick.matureAt) - Date.parse(birth.serverTime), 120_000 - (chick.traits?.growth ?? 0) * 6_000);
  assert.deepEqual((await load('ios')).json().livestock, birth.livestock);
  const feedChick = { ...feed, commandId: randomUUID(), expectedRevision: birth.revision, animalId: chick.animalId };
  assert.equal((await submit('web', feedChick)).json().code, 'animal_not_mature');
  const relatedPair = { ...breed, commandId: randomUUID(), expectedRevision: birth.revision,
    animalId: chick.animalId, partnerId: chick.sex === 'female' ? father.animalId : chickenId };
  assert.equal((await submit('web', relatedPair)).json().code, 'invalid_breeding_pair');
  await pool.query("UPDATE farm_animals SET mature_at = now() - interval '1 second' WHERE animal_id = $1", [chick.animalId]);
  assert.equal((await submit('web', relatedPair)).json().code, 'invalid_breeding_pair');

  const mill = { commandId: randomUUID(), expectedRevision: birth.revision, action: 'buy_mill' };
  assert.equal((await submit('web', mill)).json().code, 'insufficient_coins');
  assert.equal((await submit('ios', { ...mill, action: 'start_milling' })).json().code, 'mill_not_owned');
  const millPrice = birth.mill.price;
  await pool.query('UPDATE starter_farms SET coins = $2, wheat = 2 WHERE player_uid = $1', [playerUid, millPrice]);
  const boughtMill = await submit('web', mill);
  assert.equal(boughtMill.statusCode, 200);
  assert.equal(boughtMill.json().wallet.coins, 0);
  assert.equal(boughtMill.json().mill.owned, true);
  assert.deepEqual((await submit('android', mill)).json(), boughtMill.json());

  const startMilling = { commandId: randomUUID(), expectedRevision: boughtMill.json().revision, action: 'start_milling' };
  const started = await submit('web', startMilling);
  assert.equal(started.statusCode, 200);
  assert.equal(started.json().inventory.wheat, 0);
  assert.equal(Date.parse(started.json().mill.readyAt) - Date.parse(started.json().serverTime), 60_000);
  assert.deepEqual((await load('android')).json().mill, started.json().mill);
  assert.equal((await submit('ios', { ...startMilling, commandId: randomUUID(),
    expectedRevision: started.json().revision })).json().code, 'mill_busy');

  const collectFlour = { commandId: randomUUID(), expectedRevision: started.json().revision, action: 'collect_flour' };
  assert.equal((await submit('ios', collectFlour)).json().code, 'flour_not_ready');
  await pool.query("UPDATE farm_grain_mills SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [playerUid]);
  const milled = await submit('ios', collectFlour);
  assert.equal(milled.statusCode, 200);
  assert.equal(milled.json().inventory.flour, 1);
  assert.equal(milled.json().mill.readyAt, null);
  assert.deepEqual((await submit('web', collectFlour)).json(), milled.json());

  const soldFlour = await submit('web', { commandId: randomUUID(), expectedRevision: milled.json().revision, action: 'sell_flour' });
  assert.equal(soldFlour.statusCode, 200);
  assert.equal(soldFlour.json().inventory.flour, 0);
  assert.equal(soldFlour.json().wallet.coins, milled.json().mill.flourPrice);
  const factoryLedger = await pool.query(
    "SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason IN ('mill_purchase', 'flour_sale') ORDER BY coin_delta",
    [playerUid],
  );
  assert.deepEqual(factoryLedger.rows, [{ reason: 'mill_purchase', coin_delta: -millPrice },
    { reason: 'flour_sale', coin_delta: milled.json().mill.flourPrice }]);

  let marketState = soldFlour.json();
  for (const product of ['eggs', 'milk']) {
    const sale = { commandId: randomUUID(), expectedRevision: marketState.revision, action: 'sell_' + product };
    assert.equal((await submit('web', { ...sale, crop: 'wheat' })).statusCode, 400);

    const attempts = await Promise.all([submit('web', sale), submit('ios', sale)]);
    assert.deepEqual(attempts.map((result) => result.statusCode), [200, 200]);
    const sold = attempts[0].json();
    assert.deepEqual(attempts[1].json(), sold);
    assert.equal(sold.inventory[product], 0);
    assert.equal(sold.wallet.coins - marketState.wallet.coins, marketState.livestock.productPrices[product]);
    assert.equal((await submit('ios', { ...sale, commandId: randomUUID(),
      expectedRevision: sold.revision })).json().code, 'insufficient_animal_product');
    marketState = sold;
  }
  const livestockLedger = await pool.query(
    "SELECT coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason = 'livestock_sale' ORDER BY coin_delta",
    [playerUid],
  );
  assert.deepEqual(livestockLedger.rows.map(({ coin_delta }) => coin_delta),
    [marketState.livestock.productPrices.eggs, marketState.livestock.productPrices.milk]);
  const reopened = (await load('android')).json();
  assert.deepEqual(reopened.inventory, marketState.inventory);
  assert.deepEqual(reopened.wallet, marketState.wallet);
  assert.deepEqual(reopened.livestock, marketState.livestock);

  await pool.query('UPDATE starter_farms SET coins = $2 WHERE player_uid = $1', [playerUid, reopened.bakery.price]);
  const buyBakery = { commandId: randomUUID(), expectedRevision: reopened.revision, action: 'buy_bakery' };
  const purchased = await submit('web', buyBakery);
  assert.equal(purchased.statusCode, 200);
  const bakery = purchased.json();
  assert.equal(bakery.bakery.owned, true);
  assert.equal(bakery.wallet.coins, 0);
  assert.deepEqual((await submit('android', buyBakery)).json(), bakery);

  const bake = { commandId: randomUUID(), expectedRevision: bakery.revision, action: 'start_baking' };
  assert.equal((await submit('ios', bake)).json().code, 'bakery_ingredients');
  await pool.query('UPDATE starter_farms SET flour = 1, milk = 1, eggs = 1 WHERE player_uid = $1', [playerUid]);
  const baking = (await submit('ios', bake)).json();
  assert.equal(baking.inventory.flour, 0);
  assert.equal(baking.inventory.milk, 0);
  assert.equal(baking.inventory.eggs, 0);
  assert.equal(Date.parse(baking.bakery.readyAt) - Date.parse(baking.serverTime), 90_000);
  assert.deepEqual((await load('web')).json().bakery, baking.bakery);
  const collectBread = { commandId: randomUUID(), expectedRevision: baking.revision, action: 'collect_bread' };
  assert.equal((await submit('web', collectBread)).json().code, 'bread_not_ready');
  await pool.query("UPDATE farm_bakeries SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [playerUid]);
  const bread = (await submit('android', collectBread)).json();
  assert.equal(bread.inventory.bread, 1);
  assert.equal(bread.bakery.readyAt, null);
  assert.deepEqual((await submit('ios', collectBread)).json(), bread);
  const sellBread = { commandId: randomUUID(), expectedRevision: bread.revision, action: 'sell_bread' };
  const breadSale = (await submit('ios', sellBread)).json();
  assert.equal(breadSale.inventory.bread, 0);
  assert.equal(breadSale.wallet.coins, bakery.bakery.breadPrice);
  assert.deepEqual((await submit('web', sellBread)).json(), breadSale);
  const bakeryLedger = await pool.query(
    "SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason IN ('bakery_purchase', 'bread_sale') ORDER BY coin_delta",
    [playerUid],
  );
  assert.deepEqual(bakeryLedger.rows, [
    { reason: 'bakery_purchase', coin_delta: -bakery.bakery.price },
    { reason: 'bread_sale', coin_delta: bakery.bakery.breadPrice },
  ]);

  await pool.query('UPDATE starter_farms SET bread = $2, flour = 1, milk = 1, eggs = 1 WHERE player_uid = $1',
    [playerUid, breadSale.bakery.breadCapacity]);
  const blockedBatch = (await submit('web', { ...bake, commandId: randomUUID(),
    expectedRevision: breadSale.revision })).json();
  await pool.query("UPDATE farm_bakeries SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [playerUid]);
  const nextLoaf = { ...collectBread, commandId: randomUUID(), expectedRevision: blockedBatch.revision };
  assert.equal((await submit('ios', nextLoaf)).json().code, 'bread_storage_full');
  assert.notEqual((await load('web')).json().bakery.readyAt, null);

  const upgrade = { commandId: randomUUID(), expectedRevision: blockedBatch.revision, action: 'upgrade_bakery_storage' };
  const upgraded = (await submit('web', upgrade)).json();
  assert.equal(upgraded.bakery.storageUpgraded, true);
  assert.equal(upgraded.wallet.coins, breadSale.wallet.coins - breadSale.bakery.storagePrice);
  assert.ok(upgraded.bakery.breadCapacity > breadSale.bakery.breadCapacity);
  assert.deepEqual((await submit('ios', upgrade)).json(), upgraded);
  const stored = (await submit('android', { ...nextLoaf, expectedRevision: upgraded.revision })).json();
  assert.equal(stored.inventory.bread, breadSale.bakery.breadCapacity + 1);
  assert.equal(stored.bakery.readyAt, null);

  await pool.query('UPDATE starter_farms SET wheat = 1 WHERE player_uid = $1', [playerUid]);
  const fedOffspring = (await submit('web', { ...feedChick, expectedRevision: stored.revision })).json();
  const producingChick = fedOffspring.livestock.animals.find((animal) => animal.animalId === chick.animalId);
  assert.equal(Date.parse(producingChick.productReadyAt) - Date.parse(fedOffspring.serverTime),
    60_000 * (40 - chick.productionTrait) / 40);
  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE animal_id = $1",
    [chick.animalId]);
  const lateWater = await submit('android', { ...water, commandId: randomUUID(),
    expectedRevision: fedOffspring.revision, animalId: chick.animalId });
  assert.equal(lateWater.json().code, 'animal_product_ready');

  await pool.query('UPDATE starter_farms SET flour = 3, milk = 3, eggs = 3 WHERE player_uid = $1', [playerUid]);
  const firstBatch = (await submit('web', { ...bake, commandId: randomUUID(),
    expectedRevision: fedOffspring.revision })).json();
  const enqueue = { commandId: randomUUID(), expectedRevision: firstBatch.revision, action: 'queue_baking' };
  const queued = (await submit('android', enqueue)).json();
  assert.equal(Date.parse(queued.bakery.queuedReadyAt) - Date.parse(firstBatch.bakery.readyAt), 90_000);
  assert.equal(queued.inventory.flour, firstBatch.inventory.flour - 1);
  assert.equal(queued.inventory.milk, firstBatch.inventory.milk - 1);
  assert.equal(queued.inventory.eggs, firstBatch.inventory.eggs - 1);
  assert.deepEqual((await submit('web', enqueue)).json(), queued);
  assert.deepEqual((await load('ios')).json().bakery, queued.bakery);
  assert.equal((await submit('ios', { ...enqueue, commandId: randomUUID(), expectedRevision: queued.revision })).json().code,
    'bakery_queue_full');
  await pool.query("UPDATE farm_bakeries SET ready_at = now() - interval '2 minutes', queued_ready_at = now() - interval '30 seconds' WHERE player_uid = $1", [playerUid]);
  const ready = (await load('ios')).json();
  assert.equal(ready.returnSummary.breadBatches, 2);
  assert.equal(ready.returnSummary.breadStorageFull, false);
  assert.equal(ready.returnSummary.animalProducts, 1);
  assert.deepEqual((await load('web')).json().returnSummary, ready.returnSummary);
  const firstLoaf = (await submit('ios', { ...collectBread, commandId: randomUUID(), expectedRevision: ready.revision })).json();
  assert.equal(firstLoaf.bakery.readyAt, ready.bakery.queuedReadyAt);
  assert.equal(firstLoaf.bakery.queuedReadyAt, null);
  const secondLoaf = (await submit('web', { ...collectBread, commandId: randomUUID(), expectedRevision: firstLoaf.revision })).json();
  assert.equal(secondLoaf.inventory.bread, ready.inventory.bread + 2);
  assert.equal(secondLoaf.bakery.readyAt, null);


  const fieldCommand = (revision, action, extra = {}) =>
    ({ commandId: randomUUID(), expectedRevision: revision, action, ...extra });
  const sendField = async (action, revision, extra = {}, expectedStatus = 200) => {
    const response = await submit('ios', fieldCommand(revision, action, extra));
    assert.equal(response.statusCode, expectedStatus, response.body);
    return response.json();
  };
  await pool.query(`UPDATE starter_farms SET planted_crop = NULL, planted_at = NULL,
    ready_at = NULL, seed_batch_id = NULL, queued_crop = NULL, queued_seed_batch_id = NULL, reserved_seed_coins = 0,
    watered = false, fertilized = false WHERE player_uid = $1`, [playerUid]);
  await pool.query(`UPDATE farm_expansion_plots SET planted_crop = NULL, planted_at = NULL,
    ready_at = NULL, seed_batch_id = NULL, queued_crop = NULL, queued_seed_batch_id = NULL, reserved_seed_coins = 0,
    watered = false, fertilized = false WHERE player_uid = $1`, [playerUid]);
  const freshFields = (await load('web')).json();
  assert.equal((await sendField('queue_crop', freshFields.revision, { crop: 'rice' }, 409)).code, 'plot_empty');
  const plantedField = await sendField('plant', freshFields.revision, { crop: 'wheat' });
  const queuedField = fieldCommand(plantedField.revision, 'queue_crop', { crop: 'rice' });
  const [webQueue, androidQueue] = await Promise.all([submit('web', queuedField), submit('android', queuedField)]);
  assert.equal(webQueue.statusCode, 200, webQueue.body);
  assert.deepEqual(webQueue.json(), androidQueue.json());
  const nextCrop = webQueue.json();
  assert.equal(nextCrop.plot.queuedCrop, 'rice');
  assert.equal(nextCrop.plot.readyAt, plantedField.plot.readyAt);
  assert.deepEqual((await load('ios')).json().plot, nextCrop.plot);
  assert.equal((await submit('ios', { ...queuedField, crop: 'corn' })).json().code, 'command_id_reused');

  const expansionPlanted = await sendField('plant', nextCrop.revision, { plotId: 'expansion', crop: 'corn' });
  const expansionQueued = await sendField('queue_crop', expansionPlanted.revision, { plotId: 'expansion', crop: 'rice' });
  assert.equal(expansionQueued.expansion.plot.queuedCrop, 'rice');
  const expansionCleared = await sendField('clear_crop_queue', expansionQueued.revision, { plotId: 'expansion' });
  assert.equal(expansionCleared.expansion.plot.queuedCrop, undefined);
  assert.equal(expansionCleared.plot.queuedCrop, 'rice');

  await pool.query(`UPDATE starter_farms SET planted_at = now() - interval '2 minutes',
    ready_at = now() - interval '1 minute' WHERE player_uid = $1`, [playerUid]);
  const beforeReturn = (await load('android')).json();
  assert.equal(beforeReturn.returnSummary.crops, 1);
  assert.deepEqual(beforeReturn.inventory, expansionCleared.inventory);
  assert.equal(beforeReturn.revision, expansionCleared.revision);
  const queueHarvest = fieldCommand(expansionCleared.revision, 'harvest');
  const [harvestFirst, harvestReplay] = await Promise.all([submit('ios', queueHarvest), submit('web', queueHarvest)]);
  assert.equal(harvestFirst.statusCode, 200, harvestFirst.body);
  const replanted = harvestFirst.json();
  assert.deepEqual(replanted, harvestReplay.json());
  assert.equal(replanted.inventory.wheat, expansionCleared.inventory.wheat + 1);
  assert.equal(replanted.plot.crop, 'rice');
  assert.equal(replanted.plot.queuedCrop, undefined);
  assert.equal(Date.parse(replanted.plot.readyAt) - Date.parse(replanted.plot.plantedAt), 120_000);
  assert.deepEqual((await load('android')).json().plot, replanted.plot);


  assert.equal((await sendField('harvest_both', replanted.revision, {}, 409)).code, 'crop_not_ready');
  assert.equal((await sendField('plant_both', replanted.revision, { crop: 'corn' }, 409)).code, 'plot_occupied');
  const secondQueue = await sendField('queue_crop', replanted.revision, { plotId: 'expansion', crop: 'wheat' });
  const remainingStock = secondQueue.inventory;
  for (const table of ['starter_farms', 'farm_expansion_plots']) {
    await pool.query(`UPDATE ${table} SET planted_at = now() - interval '3 minutes',
      ready_at = now() - interval '1 second' WHERE player_uid = $1`, [playerUid]);
  }
  const bulkHarvest = fieldCommand(secondQueue.revision, 'harvest_both');
  const [firstBulk, repeatedBulk] = await Promise.all([submit('web', bulkHarvest), submit('android', bulkHarvest)]);
  assert.equal(firstBulk.statusCode, 200, firstBulk.body);
  const bulk = firstBulk.json();
  assert.deepEqual(bulk, repeatedBulk.json());
  assert.equal(bulk.revision, secondQueue.revision + 1);
  assert.equal(bulk.plot, null);
  assert.equal(bulk.expansion.plot.crop, 'wheat');
  assert.equal(bulk.expansion.plot.queuedCrop, undefined);
  assert.equal(bulk.inventory.corn, remainingStock.corn + 1);
  assert.equal(bulk.inventory.rice, remainingStock.rice + 1);
  assert.deepEqual((await load('ios')).json().expansion.plot, bulk.expansion.plot);

  await pool.query(`UPDATE farm_expansion_plots SET planted_crop = NULL, planted_at = NULL, ready_at = NULL, seed_batch_id = NULL, rotated = false
    WHERE player_uid = $1`, [playerUid]);
  const bulkPlant = await sendField('plant_both', bulk.revision, { crop: 'corn' });
  assert.equal(bulkPlant.revision, bulk.revision + 1);
  assert.equal(bulkPlant.plot.crop, 'corn');
  assert.equal(bulkPlant.expansion.plot.crop, 'corn');
  assert.equal(bulkPlant.plot.readyAt, bulkPlant.expansion.plot.readyAt);

  await pool.query('UPDATE starter_farms SET coins = 20 WHERE player_uid = $1', [playerUid]);
  const irrigation = fieldCommand(bulkPlant.revision, 'install_irrigation', { plotId: 'expansion' });
  const installedResponse = await submit('web', irrigation);
  assert.equal(installedResponse.statusCode, 200, installedResponse.body);
  const irrigated = installedResponse.json();
  assert.equal(irrigated.irrigation.expansion, true);
  assert.equal(irrigated.expansion.plot.watered, true);
  assert.equal(irrigated.plot.watered, undefined);
  assert.equal(irrigated.wallet.coins, 20 - irrigated.irrigation.price);
  assert.deepEqual((await submit('android', irrigation)).json(), irrigated);

  const fruitQueue = await sendField('queue_crop', irrigated.revision, { plotId: 'expansion', crop: 'fruit' });
  assert.equal(fruitQueue.expansion.plot.reservedSeedCoins, fruitQueue.cropSeedPrices.fruit);
  assert.equal(fruitQueue.wallet.coins, irrigated.wallet.coins - fruitQueue.cropSeedPrices.fruit);
  const cheaperQueue = await sendField('queue_crop', fruitQueue.revision, { plotId: 'expansion', crop: 'potato' });
  assert.equal(cheaperQueue.wallet.coins, irrigated.wallet.coins - cheaperQueue.cropSeedPrices.potato);
  const refund = await sendField('clear_crop_queue', cheaperQueue.revision, { plotId: 'expansion' });
  assert.equal(refund.wallet.coins, irrigated.wallet.coins);
  const prepaid = fieldCommand(refund.revision, 'queue_crop', { plotId: 'expansion', crop: 'fruit' });
  const reservation = await submit('web', prepaid);
  assert.equal(reservation.statusCode, 200, reservation.body);
  assert.deepEqual((await submit('ios', prepaid)).json(), reservation.json());
  await pool.query('UPDATE starter_farms SET coins = 0 WHERE player_uid = $1', [playerUid]);
  await pool.query(`UPDATE farm_expansion_plots SET planted_at = now() - interval '3 minutes',
    ready_at = now() - interval '1 second' WHERE player_uid = $1`, [playerUid]);
  const fruit = await sendField('harvest', reservation.json().revision, { plotId: 'expansion' });
  assert.equal(fruit.expansion.plot.crop, 'fruit');
  assert.equal(fruit.expansion.plot.rotated, true);
  assert.equal(fruit.expansion.plot.seedBatchId, prepaid.commandId);
  assert.equal(fruit.wallet.coins, 0);
  assert.equal(fruit.expansion.plot.watered, true);
  const productive = await sendField('fertilize', fruit.revision, { plotId: 'expansion' });
  assert.equal(productive.expansion.plot.expectedYield, 3);
  await pool.query(`UPDATE farm_expansion_plots SET planted_at = '2024-01-01T00:00:00Z', soil_nutrients = 75,
    ready_at = now() - interval '1 second' WHERE player_uid = $1`, [playerUid]);
  const fruitStock = await sendField('harvest', productive.revision, { plotId: 'expansion' });
  assert.equal(fruitStock.inventory.fruit, 3);
  assert.equal(fruitStock.expansion.plot.seedBatchId, prepaid.commandId);
  assert.equal(fruitStock.expansion.plot.crop, 'fruit');
  assert.equal(Date.parse(fruitStock.expansion.plot.readyAt) - Date.parse(fruitStock.expansion.plot.plantedAt), 90_000);
  assert.equal((await load('web')).json().inventory.fruit, 3);
  const soldFruit = await sendField('sell', fruitStock.revision, { crop: 'fruit' });
  assert.equal(soldFruit.inventory.fruit, 2);
  assert.equal(fruitStock.market.nextSalePrices.fruit, fruitStock.market.sellPrices.fruit + 1);
  assert.equal(soldFruit.wallet.coins, fruitStock.wallet.coins + fruitStock.market.nextSalePrices.fruit);

  const hire = fieldCommand(soldFruit.revision, 'hire_farmhand', { plotId: 'expansion' });
  const hiredResponse = await submit('web', hire);
  assert.equal(hiredResponse.statusCode, 200, hiredResponse.body);
  const hired = hiredResponse.json();
  assert.equal(hired.expansion.plot.farmhandUsed, true);
  assert.equal(hired.wallet.coins, soldFruit.wallet.coins - hired.farmhand.price);
  assert.equal(Date.parse(soldFruit.expansion.plot.readyAt) - Date.parse(hired.expansion.plot.readyAt), 30_000);
  assert.deepEqual((await submit('ios', hire)).json(), hired);
  assert.deepEqual((await load('android')).json().expansion.plot, hired.expansion.plot);
  assert.equal((await sendField('hire_farmhand', hired.revision, { plotId: 'expansion' }, 409)).code, 'farmhand_used');

  await pool.query(`UPDATE farm_expansion_plots SET planted_at = '2024-07-01T00:00:00Z',
    ready_at = now() + interval '60 seconds', soil_nutrients = 60 WHERE player_uid = $1`, [playerUid]);
  const infested = (await load('android')).json();
  assert.equal(infested.expansion.plot.condition.season, 'summer');
  assert.equal(infested.expansion.plot.condition.pestActive, true);
  assert.equal(infested.returnSummary.treatablePlots, 1);
  assert.equal(infested.returnSummary.offlineExpenses, 0);
  const treat = fieldCommand(infested.revision, 'treat_pests', { plotId: 'expansion' });
  const treatedResponse = await submit('ios', treat);
  assert.equal(treatedResponse.statusCode, 200, treatedResponse.body);
  const treated = treatedResponse.json();
  assert.equal(treated.expansion.plot.condition.pestActive, false);
  assert.equal(treated.expansion.plot.condition.health, infested.expansion.plot.condition.health + 25);
  assert.deepEqual((await submit('android', treat)).json(), treated);
  assert.deepEqual((await load('web')).json().expansion.plot.condition, treated.expansion.plot.condition);
  assert.equal((await sendField('treat_pests', treated.revision, { plotId: 'expansion' }, 409)).code, 'no_active_pests');

  await pool.query('UPDATE starter_farms SET coins = 25 WHERE player_uid = $1', [playerUid]);
  const tractorPurchase = fieldCommand(treated.revision, 'buy_tractor');
  const tractorResponse = await submit('web', tractorPurchase);
  assert.equal(tractorResponse.statusCode, 200, tractorResponse.body);
  const equipped = tractorResponse.json();
  assert.equal(equipped.tractor.owned, true);
  assert.equal(equipped.wallet.coins, 25 - equipped.tractor.price);
  assert.equal(equipped.expansion.plot.readyAt, treated.expansion.plot.readyAt);
  assert.deepEqual((await submit('ios', tractorPurchase)).json(), equipped);
  await pool.query(`UPDATE farm_expansion_plots SET ready_at = now() - interval '1 second' WHERE player_uid = $1`, [playerUid]);
  const regrowth = await sendField('harvest', equipped.revision, { plotId: 'expansion' });
  assert.equal(Date.parse(regrowth.expansion.plot.readyAt) - Date.parse(regrowth.expansion.plot.plantedAt), 72_000);
  assert.equal((await load('android')).json().tractor.owned, true);

  await pool.query(`UPDATE farm_expansion_plots SET planted_at = now() - interval '90 days',
    ready_at = now() - interval '89 days' WHERE player_uid = $1`, [playerUid]);
  const longAbsence = (await load('ios')).json();
  assert.deepEqual(longAbsence.inventory, regrowth.inventory);
  assert.equal(longAbsence.wallet.coins, regrowth.wallet.coins);
  const harvestAfterAbsence = await sendField('harvest', longAbsence.revision, { plotId: 'expansion' });
  assert.equal(harvestAfterAbsence.inventory.fruit - longAbsence.inventory.fruit,
    longAbsence.expansion.plot.expectedYield ?? 1);
  assert.equal((await sendField('harvest', harvestAfterAbsence.revision, { plotId: 'expansion' }, 409)).code,
    'crop_not_ready');

  await pool.query('UPDATE starter_farms SET fruit = fruit + 1 WHERE player_uid = $1', [playerUid]);
  const legacyFruit = (await load('android')).json();
  assert.equal(legacyFruit.market.nextSalePrices.fruit, legacyFruit.market.sellPrices.fruit);
  const legacySold = await sendField('sell', legacyFruit.revision, { crop: 'fruit' });
  assert.equal(legacySold.wallet.coins - legacyFruit.wallet.coins, legacyFruit.market.sellPrices.fruit);
  assert.equal(legacySold.market.nextSalePrices.fruit, legacyFruit.market.sellPrices.fruit + 1);

  await pool.query(`UPDATE farm_expansion_plots SET planted_at = now() - interval '90 days',
    ready_at = now() - interval '89 days' WHERE player_uid = $1`, [playerUid]);
  const beforeWorker = (await load('web')).json();
  assert.ok(await completeDueFarmTimers(pool, 1) <= 1);
  await Promise.all([completeDueFarmTimers(pool), completeDueFarmTimers(pool)]);
  const { rows: [timer] } = await pool.query(`SELECT completed_at = next_due_at AS completed, simulation_version
    FROM farm_simulation_timers WHERE player_uid = $1 AND activity = 'expansion_crop'`, [playerUid]);
  assert.deepEqual(timer, { completed: true, simulation_version: 1 });
  const afterWorker = (await load('ios')).json();
  assert.deepEqual(afterWorker.inventory, beforeWorker.inventory);
  assert.deepEqual(afterWorker.wallet, beforeWorker.wallet);
  assert.equal(afterWorker.revision, beforeWorker.revision);
  await sendField('harvest', afterWorker.revision, { plotId: 'expansion' });
  await completeDueFarmTimers(pool);
  const { rows: [nextTimer] } = await pool.query(`SELECT completed_at
    FROM farm_simulation_timers WHERE player_uid = $1 AND activity = 'expansion_crop'`, [playerUid]);
  assert.equal(nextTimer.completed_at, null);
});

test('expanded livestock and wool work across farm revisions', async (t) => {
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
  await pool.query('INSERT INTO starter_farms (player_uid, coins, wheat) VALUES ($1, 150, 5)', [uid]);

  const command = (action, expectedRevision, fields = {}) => ({ action, expectedRevision, commandId: randomUUID(), ...fields });
  async function apply(action, revision, fields) {
    const result = await store.execute(uid, command(action, revision, fields));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.state;
  }

  const locked = await store.execute(uid, command('buy_animal', 0, { species: 'sheep' }));
  assert.equal(locked.code, 'animal_facility_required');
  let state = await apply('buy_parcel', 0);
  for (const species of ['cow', 'sheep', 'duck', 'buffalo']) {
    state = await apply('buy_animal', state.revision, { species });
  }

  const sheep = state.livestock.animals.find((animal) => animal.species === 'sheep');
  const cow = state.livestock.animals.find((animal) => animal.species === 'cow');
  state = await apply('feed_animal', state.revision, { animalId: cow.animalId });
  assert.equal(state.inventory.wheat, 3);
  state = await apply('feed_animal', state.revision, { animalId: sheep.animalId });
  assert.equal(state.inventory.wheat, 2);
  state = await apply('water_animal', state.revision, { animalId: sheep.animalId });
  await pool.query('UPDATE farm_animals SET product_ready_at = now() - interval \'1 second\' WHERE animal_id = $1', [sheep.animalId]);
  state = await apply('collect_animal', state.revision, { animalId: sheep.animalId });
  assert.equal(state.inventory.wool, 2);
  assert.equal(state.livestock.animals.find((animal) => animal.animalId === sheep.animalId).producedUnits, 2);
  const sale = command('sell_wool', state.revision);
  const sold = await store.execute(uid, sale);
  assert.equal(sold.ok, true);
  assert.equal(sold.state.inventory.wool, 1);
  assert.equal(sold.state.wallet.coins, state.wallet.coins + state.livestock.productPrices.wool);
  assert.deepEqual(await store.execute(uid, sale), sold);
  assert.equal((await store.load(uid)).inventory.wool, 1);
  await pool.query('UPDATE farm_animals SET health = 40 WHERE animal_id = $1', [sheep.animalId]);
  const treat = command('treat_animal', sold.state.revision, { animalId: sheep.animalId });
  const treated = await store.execute(uid, treat);
  assert.equal(treated.ok, true);
  assert.equal(treated.state.wallet.coins, sold.state.wallet.coins - sold.state.livestock.treatmentPrice);
  assert.equal(treated.state.livestock.animals.find((animal) => animal.animalId === sheep.animalId).health, 80);
  assert.deepEqual(await store.execute(uid, treat), treated);
  const duplicate = await store.execute(uid, command('treat_animal', treated.state.revision, { animalId: sheep.animalId }));
  assert.equal(duplicate.code, 'animal_treatment_unneeded');

  const duck = treated.state.livestock.animals.find((animal) => animal.species === 'duck');
  assert.equal(duck.purchasePrice, treated.state.livestock.prices.duck);
  const prerequisite = await store.execute(uid, command('queue_poultry_feed', treated.state.revision));
  assert.equal(prerequisite.code, 'hatchery_required');
  const built = await apply('build_hatchery', treated.state.revision);
  await pool.query('UPDATE starter_farms SET corn = 1, barley = 1, soybean = 1 WHERE player_uid = $1', [uid]);
  const queued = await apply('queue_poultry_feed', built.revision);
  assert.equal(queued.livestock.hatchery.feed, 2);
  assert.equal(queued.inventory.corn, 0);

  await Promise.all([processPoultryAutomation(pool), processPoultryAutomation(pool)]);
  let automatic = await store.load(uid);
  assert.equal(automatic.livestock.hatchery.feed, 1);
  assert.equal(automatic.livestock.animals.find((animal) => animal.animalId === duck.animalId).automatedCycle, true);
  assert.equal(automatic.inventory.eggs, 0);
  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE animal_id = $1", [duck.animalId]);
  await processPoultryAutomation(pool);
  automatic = await store.load(uid);
  assert.equal(automatic.inventory.eggs, 1);
  assert.equal(automatic.livestock.hatchery.feed, 1);
  assert.equal(automatic.livestock.animals.find((animal) => animal.animalId === duck.animalId).producedUnits, 1);
  await processPoultryAutomation(pool);
  automatic = await store.load(uid);
  assert.equal(automatic.livestock.hatchery.feed, 0);
  await pool.query("UPDATE farm_animals SET product_ready_at = now() - interval '1 second' WHERE animal_id = $1", [duck.animalId]);
  await Promise.all([processPoultryAutomation(pool), processPoultryAutomation(pool)]);
  automatic = await store.load(uid);
  assert.equal(automatic.inventory.eggs, 2);
  assert.equal(automatic.livestock.animals.find((animal) => animal.animalId === duck.animalId).productReadyAt, null);
  assert.equal(await processPoultryAutomation(pool), 0);

  const pair = await apply('buy_animal', automatic.revision, { species: 'duck' });
  const mate = pair.livestock.animals.find((animal) => animal.species === 'duck' && animal.animalId !== duck.animalId);
  const lockedProcessor = await store.execute(uid, command('process_animal', pair.revision, { animalId: duck.animalId }));
  assert.equal(lockedProcessor.code, 'processor_required');
  const processor = await apply('build_meat_processor', pair.revision);
  await pool.query('UPDATE farm_animals SET yield_trait = 4, growth_trait = 4, resistance_trait = 4, temperament_trait = 4 WHERE animal_id = ANY($1)',
    [[duck.animalId, mate.animalId]]);
  const incubating = await apply('start_breeding', processor.revision, { animalId: duck.animalId, partnerId: mate.animalId });
  const busyParent = await store.execute(uid, command('process_animal', incubating.revision, { animalId: duck.animalId }));
  assert.equal(busyParent.code, 'animal_processing_busy');
  assert.equal(incubating.inventory.eggs, 1);
  assert.equal(Date.parse(incubating.livestock.breeding.readyAt) - Date.parse(incubating.livestock.breeding.startedAt), 120_000);
  await pool.query("UPDATE farm_breeding SET ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  const hatched = await apply('collect_offspring', incubating.revision);
  const duckling = hatched.livestock.animals.find((animal) => animal.motherId === duck.animalId);
  assert.equal(duckling.fatherId, mate.animalId);
  assert.equal(duckling.bornAt, hatched.serverTime);
  assert.equal(duckling.purchasePrice, 0);
  assert.equal((await store.load(uid)).livestock.animals.find((animal) => animal.animalId === duckling.animalId).bornAt, duckling.bornAt);
  for (const trait of Object.values(duckling.traits)) assert.ok(trait >= 3 && trait <= 4);
  assert.equal(Date.parse(duckling.matureAt) - Date.parse(duckling.bornAt), 120_000 - duckling.traits.growth * 6_000);
  const immature = await store.execute(uid, command('process_animal', hatched.revision, { animalId: duckling.animalId }));
  assert.equal(immature.code, 'animal_not_mature');
  const conversion = command('process_animal', hatched.revision, { animalId: duck.animalId });
  const converted = await store.execute(uid, conversion);
  assert.equal(converted.ok, true);
  assert.equal(converted.state.inventory.meat, converted.state.livestock.processor.yields.duck);
  assert.deepEqual(await store.execute(uid, conversion), converted);
  const reopened = await store.load(uid);
  assert.deepEqual(reopened.livestock.processedAnimals, converted.state.livestock.processedAnimals);
  assert.equal(reopened.livestock.animals.some((animal) => animal.animalId === duck.animalId), false);
  const { rows: [lineage] } = await pool.query(`SELECT EXISTS (
    SELECT 1 FROM farm_animal_ancestors WHERE player_uid = $1 AND animal_id = $2 AND ancestor_id = $3) AS linked`,
    [uid, duckling.animalId, duck.animalId]);
  assert.equal(lineage.linked, true);
  const meatSale = await apply('sell_meat', reopened.revision);
  assert.equal(meatSale.inventory.meat ?? 0, 0);
  assert.equal(meatSale.wallet.coins - reopened.wallet.coins, reopened.livestock.productPrices.meat);
});
