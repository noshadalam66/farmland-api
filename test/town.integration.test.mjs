import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';

import { orderState, planTownOrder } from '../dist/town-orders.js';

test('contract rewards follow UTC demand bands and honor the displayed day', () => {
  const friday = new Date('2026-11-27T23:59:59Z');
  const saturday = new Date('2026-11-28T00:00:00Z');
  const weekday = orderState(friday, { residents: 5 }, []);
  const weekend = orderState(saturday, { residents: 5 }, []);
  const bread = (state) => state.offers.find((offer) => offer.key === 'bread_supply');
  assert.equal(bread(weekday).reward, 30);
  assert.equal(bread(weekend).reward, 36);
  const inventory = { wheat: 0, flour: 0, milk: 0, bread: 1 };
  assert.equal(planTownOrder('bread_supply', weekday.date, saturday, { residents: 5 }, [], inventory, {}), 'town_order_expired');
  assert.equal(planTownOrder('bread_supply', weekend.date, saturday, { residents: 5 }, [], inventory, {}).reward, bread(weekend).reward);
});

test('town buildings charge once and residents arrive from server time', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a test database with migrations 000013–000015.');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const app = createApp({
    store: new FarmStore(pool),
    verifyToken: async (token) => ({ uid: token === 'other' ? other : uid }),
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [[uid, other]]);
    } finally {
      await pool.end();
    }
  });

  const send = (command, token = 'first') => app.inject({
    method: 'POST', url: '/v1/farm/commands',
    headers: { authorization: `Bearer ${token}` }, payload: command,
  });
  const load = (token) => app.inject({ url: '/v1/farm', headers: { authorization: `Bearer ${token}` } });
  const command = (expectedRevision, action, building) => ({
    commandId: randomUUID(), expectedRevision, action, ...(building ? { building } : {}),
  });

  await pool.query('INSERT INTO starter_farms (player_uid, starter_parcel_owned) VALUES ($1, false)', [uid]);
  assert.equal((await send(command(0, 'build_town', 'road'))).json().code, 'town_requires_expansion');
  await pool.query('UPDATE starter_farms SET coins = 60, starter_parcel_owned = true WHERE player_uid = $1', [uid]);
  const expansion = (await send(command(0, 'buy_parcel'))).json();
  assert.equal(expansion.expansion.owned, true);
  assert.equal((await send(command(expansion.revision, 'build_town', 'cottage'))).json().code, 'town_requires_road');
  assert.equal((await send(command(expansion.revision, 'build_town', 'castle'))).statusCode, 400);
  assert.equal((await send({ ...command(expansion.revision, 'build_town', 'road'), price: 0 })).statusCode, 400);

  assert.equal((await send(command(expansion.revision, 'build_town', 'water_tower'))).json().code, 'town_requires_road');
  const road = await send(command(expansion.revision, 'build_town', 'road'));
  assert.equal(road.statusCode, 200);
  const connected = road.json();
  assert.equal(connected.town.buildings[0].kind, 'road');
  assert.equal((await send(command(connected.revision, 'build_town', 'road'))).json().code, 'town_building_limit');

  assert.equal((await send(command(connected.revision, 'build_town', 'park'))).json().code, 'town_requires_road_extension');
  assert.equal((await send(command(connected.revision, 'build_town', 'hospital'))).json().code, 'town_requires_clinic');
  assert.equal((await send(command(connected.revision, 'build_town', 'workshop'))).json().code, 'town_requires_cottage');
  const buy = command(connected.revision, 'build_town', 'cottage');
  const attempts = await Promise.all([send(buy), send(buy, 'second')]);
  assert.ok(attempts.every((response) => response.statusCode === 200));
  const built = attempts[0].json();
  assert.deepEqual(attempts[1].json(), built);
  assert.equal(built.wallet.coins, connected.wallet.coins - connected.town.catalog.cottage.price);
  assert.equal(built.town.housingCapacity, 3);
  assert.equal(built.town.residents, 0);
  assert.equal(Date.parse(built.town.nextResidentAt) - Date.parse(built.serverTime), 60_000);
  assert.equal(built.town.buildings.length, 2);
  assert.equal((await send({ ...buy, building: 'road' })).json().code, 'command_id_reused');

  await pool.query("UPDATE farm_town_buildings SET built_at = now() - interval '125 seconds' WHERE player_uid = $1 AND kind = 'cottage'", [uid]);
  assert.equal((await load('second')).json().town.residents, 2);
  assert.equal((await load('other')).json().town.buildings.length, 0);
  await pool.query("UPDATE farm_town_buildings SET built_at = now() - interval '24 hours' WHERE player_uid = $1 AND kind = 'cottage'", [uid]);
  assert.equal((await load('first')).json().town.residents, 3);
  const ledger = await pool.query(
    "SELECT coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason = 'town_construction' ORDER BY coin_delta",
    [uid],
  );
  assert.deepEqual(ledger.rows, [{ coin_delta: -12 }, { coin_delta: -6 }]);
  await pool.query('UPDATE starter_farms SET coins = 100 WHERE player_uid = $1', [uid]);
  let current = (await load('first')).json();
  for (const kind of ['cottage', 'water_tower', 'workshop', 'school', 'clinic']) {
    const response = await send(command(current.revision, 'build_town', kind));
    assert.equal(response.statusCode, 200, kind);
    current = response.json();
  }
  assert.equal(current.town.housingCapacity, 6);
  assert.equal(current.town.catalog.water_tower.limit, 2);
  await pool.query("UPDATE farm_town_buildings SET built_at = now() - interval '24 hours' WHERE player_uid = $1 AND kind = 'cottage'", [uid]);
  const grown = (await load('second')).json();
  assert.equal(grown.town.residents, 6);
  assert.deepEqual(grown.town.capacities, { water: 12, power: 0, wastewater: 0, jobs: 4, education: 6, health: 8, recreation: 0, safety: 0, retail: 0 });
  assert.deepEqual(grown.town.served, { water: 6, power: 0, wastewater: 0, jobs: 4, education: 6, health: 6, recreation: 0, safety: 0, retail: 0 });
  assert.equal(grown.town.wellbeing, 77);
  assert.deepEqual((await load('other')).json().town.served, { water: 0, power: 0, wastewater: 0, jobs: 0, education: 0, health: 0, recreation: 0, safety: 0, retail: 0 });

  const weekend = [0, 6].includes(new Date(grown.serverTime).getUTCDay());
  const demandReward = (base) => weekend ? base + Math.floor(base / 5) : base;
  const order = { commandId: randomUUID(), expectedRevision: grown.revision, action: 'fulfil_town_order',
    orderKey: 'wheat_supply', orderDate: grown.townOrders.date };
  assert.equal((await send({ ...order, orderDate: '2000-01-01' })).json().code, 'town_order_expired');
  assert.equal((await send({ ...order, reward: 1000 })).statusCode, 400);
  assert.equal((await send({ ...order, expectedRevision: 0 }, 'other')).json().code, 'town_order_locked');
  assert.equal((await send(order)).json().code, 'town_order_stock');

  await pool.query('UPDATE starter_farms SET wheat = 4, milk = 1, flour = 1, bread = 1 WHERE player_uid = $1', [uid]);
  const results = await Promise.all([send(order), send(order, 'second')]);
  assert.deepEqual(results.map((response) => response.statusCode), [200, 200]);
  assert.deepEqual(results[0].json(), results[1].json());
  const fulfilled = results[0].json();
  assert.equal(fulfilled.wallet.coins, grown.wallet.coins + demandReward(8));
  assert.equal(fulfilled.inventory.wheat, 2);
  assert.equal(fulfilled.townOrders.offers[0].fulfilled, true);
  assert.equal((await send({ ...order, commandId: randomUUID(), expectedRevision: fulfilled.revision })).json().code,
    'town_order_fulfilled');
  assert.equal((await load('second')).json().townOrders.offers[0].fulfilled, true);
  assert.equal((await load('other')).json().townOrders.offers[0].fulfilled, false);

  let next = fulfilled;
  for (const [orderKey, item, reward] of [['flour_supply', 'flour', 12], ['milk_supply', 'milk', 10], ['bread_supply', 'bread', 30]]) {
    const response = await send({ ...order, orderKey, commandId: randomUUID(), expectedRevision: next.revision });
    assert.equal(response.statusCode, 200);
    const state = response.json();
    assert.equal(state.inventory[item], 0);
    assert.equal(state.wallet.coins, next.wallet.coins + demandReward(reward));
    next = state;
  }
  const cancel = { ...order, action: 'cancel_town_order', orderKey: 'retail_yogurt',
    commandId: randomUUID(), expectedRevision: next.revision };
  const cancelledResponse = await send(cancel);
  assert.equal(cancelledResponse.statusCode, 200, cancelledResponse.body);
  const cancelled = cancelledResponse.json();
  assert.deepEqual(cancelled.wallet, next.wallet);
  assert.deepEqual(cancelled.inventory, next.inventory);
  assert.equal(cancelled.revision, next.revision + 1);
  assert.deepEqual((await send(cancel, 'second')).json(), cancelled);
  const offers = (await load('second')).json().townOrders.offers;
  assert.equal(offers.find((offer) => offer.key === cancel.orderKey).cancelled, true);
  assert.equal((await send({ ...cancel, action: 'fulfil_town_order', commandId: randomUUID(),
    expectedRevision: cancelled.revision })).json().code, 'town_order_cancelled');
  assert.equal((await send({ ...cancel, orderKey: order.orderKey, commandId: randomUUID(),
    expectedRevision: cancelled.revision })).json().code, 'town_order_fulfilled');

  const orderCredits = await pool.query(
    "SELECT coin_delta FROM farm_wallet_entries WHERE player_uid = $1 AND reason = 'town_order' ORDER BY coin_delta", [uid],
  );
  assert.deepEqual(orderCredits.rows, [8, 10, 12, 30].map((base) => ({ coin_delta: demandReward(base) })));

  await pool.query('UPDATE starter_farms SET coins = 200 WHERE player_uid = $1', [uid]);
  next = (await load('first')).json();
  assert.equal((await send(command(next.revision, 'build_town', 'rowhouse'))).json().code, 'town_requires_road_extension');

  const build = async (kind) => {
    const response = await send(command(next.revision, 'build_town', kind));
    assert.equal(response.statusCode, 200, response.body);
    next = response.json();
  };
  await build('road_extension');
  assert.equal((await send(command(next.revision, 'build_town', 'rowhouse'))).json().code, 'town_requires_utilities');
  await build('power_station');
  assert.equal((await send(command(next.revision, 'build_town', 'rowhouse'))).json().code, 'town_requires_utilities');
  await build('water_treatment');
  assert.equal(next.town.utilityHousingCapacity, 12);
  assert.equal(next.town.served.power, 6);
  assert.equal(next.town.served.wastewater, 6);
  assert.equal(next.town.wellbeing, 97);

  await pool.query("DELETE FROM farm_town_buildings WHERE player_uid = $1 AND kind = 'school'", [uid]);
  const rowhouse = command(next.revision, 'build_town', 'rowhouse');
  const secondTown = await Promise.all([send(rowhouse), send(rowhouse, 'second')]);
  assert.ok(secondTown.every((response) => response.statusCode === 200));
  next = secondTown[0].json();
  assert.deepEqual(secondTown[1].json(), next);
  assert.equal(next.town.housingCapacity, 12);
  assert.equal(next.town.residents, 6);
  assert.equal((await send(command(next.revision, 'build_town', 'cottage'))).json().code, 'town_requires_utilities');
  assert.equal((await send(command(next.revision, 'build_town', 'rowhouse'))).json().code, 'town_requires_utilities');

  for (const kind of ['water_tower', 'power_station', 'water_treatment']) await build(kind);
  assert.equal(next.town.utilityHousingCapacity, 24);
  assert.equal((await send(command(next.revision, 'build_town', 'water_tower'))).json().code, 'town_building_limit');
  await build('rowhouse');
  assert.equal(next.town.housingCapacity, 18);
  assert.equal(next.town.waitingHousingCapacity, 12);
  assert.deepEqual(next.town.missingMoveInServices, ['education']);
  await pool.query("UPDATE farm_town_buildings SET built_at = now() - interval '24 hours' WHERE player_uid = $1 AND kind = 'rowhouse'", [uid]);
  const waiting = (await load('second')).json();
  assert.equal(waiting.town.residents, 6);
  assert.equal(waiting.town.nextResidentAt, null);

  await build('school');
  assert.equal(next.town.waitingHousingCapacity, 0);
  assert.deepEqual(next.town.cohorts, { cottage: 6, rowhouse: 0, apartment: 0 });
  assert.equal(Date.parse(next.town.nextResidentAt) - Date.parse(next.serverTime), 60_000);
  assert.ok(next.town.buildings.filter((building) => building.kind === 'rowhouse')
    .every((building) => building.moveInAt === next.serverTime));
  await pool.query("UPDATE farm_town_buildings SET move_in_at = now() - interval '1 hour' WHERE player_uid = $1 AND kind = 'rowhouse'", [uid]);
  const resumed = (await load('second')).json();
  assert.equal(resumed.town.residents, 18);
  assert.deepEqual(resumed.town.cohorts, { cottage: 6, rowhouse: 12, apartment: 0 });
  assert.equal(resumed.town.nextResidentAt, null);
  assert.equal(resumed.town.served.power, 18);
  assert.equal(resumed.town.served.wastewater, 18);

  await pool.query('UPDATE starter_farms SET coins = 100 WHERE player_uid = $1', [uid]);
  next = (await load('first')).json();
  await build('hospital');
  assert.equal(next.town.served.health, 18);
  assert.equal((await send(command(next.revision, 'build_town', 'hospital'))).json().code, 'town_building_limit');

  const wellbeingBeforePark = next.town.wellbeing;
  const park = command(next.revision, 'build_town', 'park');
  const parkResults = await Promise.all([send(park), send(park, 'second')]);
  assert.deepEqual(parkResults.map((result) => result.statusCode), [200, 200]);
  next = parkResults[0].json();
  assert.deepEqual(parkResults[1].json(), next);
  assert.equal(next.town.served.recreation, 6);
  assert.ok(next.town.wellbeing > wellbeingBeforePark);
  assert.ok(next.town.wellbeing <= 100);
  assert.deepEqual((await load('second')).json().town, next.town);

});

test('city apartments wait for staffing, safety and utilities before residents arrive', async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const store = new FarmStore(pool);
  t.after(async () => {
    try {
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins) VALUES ($1, 500)', [uid]);
  const action = (name, revision, building, townSite) =>
    ({ action: name, expectedRevision: revision, building, townSite, commandId: randomUUID() });
  const expansion = await store.execute(uid, action('buy_parcel', 0));
  assert.equal(expansion.ok, true);
  await pool.query(`INSERT INTO farm_town_buildings (player_uid, kind, built_at)
    SELECT $1, kind, now() - interval '1 day'
    FROM unnest(ARRAY['road','road_extension','cottage','cottage','cottage','water_tower',
      'water_tower','water_treatment','water_treatment','power_station','power_station']) AS kind`, [uid]);
  const city = await store.load(uid);
  const noSite = await store.execute(uid, action('build_town', city.revision, 'apartment'));
  assert.equal(noSite.code, 'town_site_required');
  const blocked = await store.execute(uid, action('build_town', city.revision, 'apartment', 'residential:10'));
  assert.equal(blocked.code, 'town_site_disconnected');
  const wrongZone = await store.execute(uid, action('build_town', city.revision, 'apartment', 'commercial:1'));
  assert.equal(wrongZone.code, 'town_site_invalid');
  const bridge = await store.execute(uid, action('build_town', city.revision, 'bridge', 'infrastructure:8'));
  assert.equal(bridge.ok, true);
  assert.equal(bridge.state.town.sites.find((site) => site.site === 'residential:10').connected, true);
  const hub = await store.execute(uid, action('build_town', bridge.state.revision, 'utility_hub', 'infrastructure:9'));
  assert.equal(hub.ok, true);
  assert.equal(hub.state.town.capacities.water, 40);
  const waste = await store.execute(uid, action('build_town', hub.state.revision, 'waste_center', 'infrastructure:10'));
  assert.equal(waste.ok, true);
  assert.equal(waste.state.town.utilityHousingCapacity, 40);
  const apartment = action('build_town', waste.state.revision, 'apartment', 'residential:10');
  const [built, replay] = await Promise.all([store.execute(uid, apartment), store.execute(uid, apartment)]);
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.deepEqual(replay, built);
  assert.equal(built.state.town.waitingHousingCapacity, 8);
  assert.deepEqual(built.state.town.missingCityServices, ['jobs', 'education', 'health', 'safety']);
  assert.equal(built.state.town.cohorts.apartment, 0);
  const reuse = await store.execute(uid, { ...apartment, townSite: 'residential:9' });
  assert.equal(reuse.code, 'command_id_reused');
  const duplicateSite = await store.execute(uid, action('build_town', built.state.revision, 'apartment', 'residential:10'));
  assert.equal(duplicateSite.code, 'town_site_occupied');
  const locked = await store.execute(uid, action('build_town', built.state.revision, 'restaurant', 'commercial:2'));
  assert.equal(locked.code, 'town_requires_building');

  let state = built.state;
  for (const [kind, site] of [['grocery', 'commercial:1'], ['restaurant', 'commercial:2'],
    ['logistics_yard', 'industrial:1'], ['clinic'], ['school'], ['college', 'education:1'], ['fire_station', 'infrastructure:1']]) {
    const result = await store.execute(uid, action('build_town', state.revision, kind, site));
    assert.equal(result.ok, true, JSON.stringify(result));
    state = result.state;
  }
  assert.equal(state.town.waitingHousingCapacity, 8);
  assert.equal(state.town.waitingForCityBudget, true);
  assert.deepEqual(state.town.missingCityServices, []);
  const bill = state.town.budget.due;
  const spending = state.finance.expenses;
  const payment = action('pay_city_services', state.revision);
  const paid = await store.execute(uid, payment);
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(await store.execute(uid, payment), paid);
  assert.equal(paid.state.finance.expenses, spending + bill);
  assert.equal(paid.state.wallet.coins, state.wallet.coins - bill);
  assert.equal(paid.state.town.budget.paid, true);
  assert.equal(paid.state.town.waitingForCityBudget, false);
  assert.equal((await store.execute(uid, action('pay_city_services', paid.state.revision))).code, 'city_budget_already_paid');
  state = paid.state;
  assert.equal(state.town.waitingHousingCapacity, 0);
  assert.equal(state.town.cohorts.apartment, 0);
  assert.equal(state.town.served.retail, 9);
  assert.equal(state.town.served.safety, 9);
  assert.ok(state.town.nextResidentAt);
  await pool.query(`UPDATE farm_town_buildings SET built_at = now() - interval '1 day', move_in_at = now() - interval '2 minutes 5 seconds'
    WHERE player_uid = $1 AND kind = 'apartment'`, [uid]);
  const reopened = await store.load(uid);
  assert.equal(reopened.town.cohorts.apartment, 2);
  assert.equal(reopened.town.residents, 11);
  assert.equal(reopened.town.budget.paid, true);
  const school = reopened.town.buildings.find((building) => building.kind === 'school');
  const upgrade = { ...action('upgrade_town_service', reopened.revision), townBuildingId: school.buildingId };
  const result = await store.execute(uid, upgrade);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state.wallet.coins, reopened.wallet.coins - school.upgradePrice);
  assert.equal(result.state.town.capacities.education, reopened.town.capacities.education + 3);
  assert.equal(result.state.town.buildings.find((building) => building.buildingId === school.buildingId).tier, 2);
  assert.deepEqual(await store.execute(uid, upgrade), result);
  assert.equal((await store.execute(uid, { ...upgrade, townBuildingId: randomUUID() })).code, 'command_id_reused');
  assert.equal((await store.execute(uid, { ...upgrade, commandId: randomUUID(), expectedRevision: result.state.revision })).code,
    'town_service_max_tier');
  assert.deepEqual((await store.load(uid)).town.buildings, result.state.town.buildings);
  const assign = { ...action('assign_town_staff', result.state.revision), townBuildingId: school.buildingId };
  const assigned = await store.execute(uid, assign);
  assert.equal(assigned.ok, true, JSON.stringify(assigned));
  assert.deepEqual(await store.execute(uid, assign), assigned);
  assert.equal(assigned.state.town.availableStaff, result.state.town.availableStaff - 1);
  assert.equal(assigned.state.town.capacities.education, result.state.town.capacities.education + 2);
  const afterReload = await store.load(uid);
  assert.equal(afterReload.town.buildings.find((entry) => entry.buildingId === school.buildingId).assignedStaff, 1);
  const released = await store.execute(uid, {
    ...action('release_town_staff', afterReload.revision), townBuildingId: school.buildingId,
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.state.town.availableStaff, result.state.town.availableStaff);
  assert.equal(released.state.town.capacities.education, result.state.town.capacities.education);
});
