import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { townNetworkState } from '../dist/town-networks.js';
import { orderState } from '../dist/town-orders.js';

test('district distribution reserves supply once and reports road and utility bottlenecks', () => {
  const coverage = { west: { demand: 6, residents: 4 }, east: { demand: 5, residents: 5 } };
  const capacity = { water: 8, power: 11, wastewater: 2, jobs: 5, education: 6, health: 9 };
  const [west, east] = townNetworkState({ 'east:power': false }, true, true, coverage, capacity).districts;
  assert.equal(west.utilities.water.supplied, 6);
  assert.equal(east.utilities.water.supplied, 2);
  assert.equal(east.utilities.water.shortfall, 3);
  assert.equal(east.utilities.power.connected, false);
  assert.equal(east.services.education.supplied, 2);
  const blocked = townNetworkState({ 'west:road': false }, true, true, coverage, capacity);
  assert.ok(blocked.districts.every((district) => !district.road.connected));
  const offers = orderState(new Date(), { residents: 9, served: { jobs: 9 }, networks: blocked }, []).offers;
  assert.equal(offers.find((offer) => offer.key === 'wholesale_rice').unlocked, false);
  assert.equal(offers.find((offer) => offer.key === 'wheat_supply').unlocked, true);
});

test('district link edits are owner-scoped, replayable, and committed with the farm revision', async (t) => {
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const store = new FarmStore(db);
  const app = createApp({ store, verifyToken: async (token) => ({ uid: token === 'other' ? other : uid }) });
  t.after(async () => {
    try {
      await app.close();
      await db.query('DELETE FROM starter_farms WHERE player_uid = ANY($1::text[])', [[uid, other]]);
    } finally {
      await db.end();
    }
  });
  await db.query('INSERT INTO starter_farms (player_uid, coins) VALUES ($1, 100)', [uid]);
  await db.query('INSERT INTO farm_expansion_plots (player_uid) VALUES ($1)', [uid]);
  await db.query("INSERT INTO farm_town_buildings (player_uid, kind) VALUES ($1, 'road')", [uid]);

  const send = (body, token = 'owner') => app.inject({
    method: 'POST', url: '/v1/farm/commands', headers: { authorization: `Bearer ${token}` }, payload: body,
  });
  const payload = {
    action: 'set_town_network', expectedRevision: 0, commandId: randomUUID(),
    townNetworkKey: 'west:road', townNetworkOpen: false,
  };
  assert.equal((await send({ ...payload, townNetworkKey: 'north:road' })).statusCode, 400);
  assert.equal((await send(payload, 'other')).json().code, 'town_requires_expansion');
  const closed = await send(payload);
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(closed.json().revision, 1);
  assert.equal(closed.json().town.networks.districts[0].road.connected, false);
  assert.equal((await store.load(uid)).town.networks.settings['west:road'], false);
  assert.equal((await send({
    action: 'build_town', expectedRevision: 1, commandId: randomUUID(), building: 'cottage', townSite: 'residential:1',
  })).json().code, 'town_site_disconnected');
  assert.deepEqual((await send(payload)).json(), closed.json());
  assert.equal((await send({ ...payload, townNetworkOpen: true })).json().code, 'command_id_reused');
  const reopened = await send({ ...payload, expectedRevision: 1, commandId: randomUUID(), townNetworkOpen: true });
  assert.equal(reopened.statusCode, 200, reopened.body);
  assert.equal(reopened.json().town.networks.districts[0].road.connected, true);
});
