import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';
import { regionalForecast } from '../dist/regional.js';

test('regional hazards followed by clear weather use UTC days', () => {
  for (const biome of ['coastal', 'river valley', 'arid', 'temperate countryside', 'mountain and highland', 'tropical']) {
    const days = Array.from({ length: 7 }, (_, day) =>
      regionalForecast(biome, new Date(Date.UTC(2026, 0, day + 1, 23, 59))));
    assert.equal(days.filter((forecast) => forecast.growthPercent > 100).length, 1, biome);
    assert.equal(days[0].changesAt, '2026-01-02T00:00:00.000Z');
  }
  assert.equal(regionalForecast('unsupported', new Date()), undefined);
});

test('coastal commands persist across sessions and pay a harvest once', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  t.after(async () => {
    try {
      await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned) VALUES ($1, 100, true)', [uid]);
  await pool.query(`INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, status, artifact_id)
    VALUES ($1, gen_random_uuid(), 37.6125, -122.4925, 1, 'ready', gen_random_uuid())`, [uid]);
  const config = { source: '/unused', sourceId: 'fixture', geography: { biome: 'Coastal' } };
  const store = new FarmStore(pool, undefined, config);
  const nextSession = new FarmStore(pool, undefined, config);
  const inland = new FarmStore(pool);
  const command = (action, state) => ({ commandId: randomUUID(), expectedRevision: state.revision, action });
  let state = await store.load(uid);
  assert.equal((await inland.execute(uid, command('fish_coast', state))).code, 'coast_required');
  const fish = command('fish_coast', state);
  const catchResult = await store.execute(uid, fish);
  if (state.coastal.storm) {
    assert.equal(catchResult.code, 'coastal_storm');
  } else {
    assert.equal(catchResult.ok, true);
    state = catchResult.state;
    assert.equal(state.wallet.coins, 105);
    assert.equal((await nextSession.execute(uid, fish)).state.wallet.coins, 105);
    assert.equal((await nextSession.execute(uid, command('fish_coast', state))).code, 'fishing_limit');
  }

  const app = createApp({ store, verifyToken: async () => ({ uid }) });
  t.after(() => app.close());
  const build = await app.inject({
    method: 'POST', url: '/v1/farm/commands', headers: { authorization: 'Bearer fixture' },
    payload: command('build_shellfish_farm', state),
  });
  assert.equal(build.statusCode, 200, build.body);
  state = await nextSession.load(uid);
  assert.equal(state.coastal.shellfishOwned, true);
  assert.equal(state.wallet.coins, build.json().wallet.coins);
  const seed = await nextSession.execute(uid, command('seed_shellfish', state));
  if (state.coastal.storm) {
    assert.equal(seed.code, 'coastal_storm');
  } else {
    assert.equal(seed.ok, true);
    state = await store.load(uid);
    assert.ok(state.coastal.shellfishReadyAt);
    assert.equal((await store.execute(uid, command('harvest_shellfish', state))).code, 'shellfish_not_ready');
  }
  await pool.query("UPDATE starter_farms SET shellfish_ready_at = now() - interval '1 second' WHERE player_uid = $1", [uid]);
  const rejoined = await app.inject({ url: '/v1/farm', headers: { authorization: 'Bearer fixture' } });
  assert.equal(rejoined.json().returnSummary.shellfish, true);
  const harvest = command('harvest_shellfish', state);
  const sold = await nextSession.execute(uid, harvest);
  assert.equal(sold.ok, true);
  assert.equal(sold.state.wallet.coins, state.wallet.coins + 10);
  assert.equal((await store.execute(uid, harvest)).state.wallet.coins, sold.state.wallet.coins);
  assert.equal((await store.load(uid)).coastal.shellfishReadyAt, null);
  assert.equal((await store.execute(uid, command('harvest_shellfish', sold.state))).code, 'shellfish_not_ready');
});
