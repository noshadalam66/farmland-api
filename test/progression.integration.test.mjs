import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { FarmStore } from '../dist/farm.js';

test('receipts award progression once and repeat actions reach a daily XP cap', async (t) => {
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
  const command = (action, revision, fields = {}) => ({ action, expectedRevision: revision, commandId: randomUUID(), ...fields });
  const opening = await store.load(uid);
  assert.equal(opening.progression.level, 1);
  assert.equal(opening.progression.xp, 0);
  let result = await store.execute(uid, command('buy_starter_parcel', opening.revision));
  assert.equal(result.ok, true);
  assert.equal(result.state.progression.xp, 4);
  for (let count = 1; count <= 11; count++) {
    const planted = await store.execute(uid, command('plant', result.state.revision, { crop: 'wheat' }));
    assert.equal(planted.ok, true);
    await pool.query(`UPDATE starter_farms SET planted_at = now() - interval '2 minutes',
      ready_at = now() - interval '1 second' WHERE player_uid = $1`, [uid]);
    const harvest = command('harvest', planted.state.revision);
    const [first, replay] = await Promise.all([store.execute(uid, harvest), store.execute(uid, harvest)]);
    assert.equal(first.ok, true);
    assert.deepEqual(replay, first);
    const expected = 4 + Math.min(count, 5) * 4 + Math.min(5, Math.max(0, count - 5));
    assert.equal(first.state.progression.xp, expected);
    result = first;
  }
  assert.equal(result.state.progression.level, 2);
  assert.equal(result.state.progression.daily.goals.find((goal) => goal.key === 'daily_harvest').completed, true);
  assert.equal(result.state.progression.weekly.goals.find((goal) => goal.key === 'weekly_harvest').progress, 11);
  assert.ok(result.state.progression.weekly.end >= result.state.progression.daily.end);
  assert.equal(result.state.progression.achievements.find((goal) => goal.key === 'field_work').completed, true);
  assert.deepEqual((await store.load(uid)).progression, result.state.progression);
});

test('new farms enforce unlocks and seasonal and prestige claims replay once', async (t) => {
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
  const command = (action, expectedRevision, fields = {}) => ({ action, expectedRevision, commandId: randomUUID(), ...fields });
  const opened = await store.execute(uid, command('buy_starter_parcel', 0));
  assert.equal(opened.ok, true);
  assert.equal(opened.state.progression.gated, true);
  const early = await store.execute(uid, command('buy_animal', opened.state.revision, { species: 'chicken' }));
  assert.equal(early.code, 'progression_locked');
  assert.equal((await store.execute(uid, command('claim_daily_quest', opened.state.revision))).code, 'quest_not_ready');
  assert.equal((await store.execute(uid, command('claim_season', opened.state.revision))).code, 'season_not_ready');
  assert.equal((await store.execute(uid, command('claim_prestige', opened.state.revision))).code, 'prestige_not_ready');
  await pool.query('UPDATE farm_progression_tracks SET xp = 500 WHERE player_uid = $1', [uid]);
  await pool.query(`INSERT INTO farm_progression_tracks (player_uid, track, events, xp)
    VALUES ($1, 'farming', 12, 0), ($1, 'livestock', 6, 0), ($1, 'industry', 5, 0)`, [uid]);
  await pool.query(`INSERT INTO farm_progression_days (player_uid, track, day, events)
    SELECT player_uid, track, date_trunc('quarter', statement_timestamp() AT TIME ZONE 'UTC')::date - 1, events
    FROM farm_progression_tracks WHERE player_uid = $1`, [uid]);
  assert.equal((await store.load(uid)).progression.season.canClaim, false);
  await pool.query(`UPDATE farm_progression_days SET day = day + 1 WHERE player_uid = $1`, [uid]);
  const eligible = await store.load(uid);
  assert.equal(eligible.progression.season.canClaim, true);
  assert.equal(eligible.progression.level, 10);
  assert.ok(eligible.progression.unlocks.every((entry) => entry.unlocked));
  const reward = command('claim_season', eligible.revision);
  const [claimed, replay] = await Promise.all([store.execute(uid, reward), store.execute(uid, reward)]);
  assert.equal(claimed.ok, true);
  assert.deepEqual(replay, claimed);
  assert.equal(claimed.state.wallet.coins - eligible.wallet.coins, eligible.progression.season.reward);
  assert.equal(claimed.state.progression.season.claimed, true);
  assert.equal((await store.execute(uid, command('claim_season', claimed.state.revision))).code, 'season_already_claimed');
  const prestige = command('claim_prestige', claimed.state.revision);
  const promoted = await store.execute(uid, prestige);
  assert.equal(promoted.ok, true);
  assert.equal(promoted.state.progression.prestige, 1);
  assert.equal(promoted.state.progression.xp, 500);
  assert.deepEqual(await store.execute(uid, prestige), promoted);
  assert.deepEqual((await store.load(uid)).progression, promoted.state.progression);
  await pool.query(`INSERT INTO farm_progression_days (player_uid, track, day, events)
    SELECT $1, track, (statement_timestamp() AT TIME ZONE 'UTC')::date, events
    FROM (VALUES ('farming', 16), ('livestock', 4), ('industry', 4)) AS progress(track, events)
    ON CONFLICT (player_uid, track, day) DO UPDATE SET events = EXCLUDED.events`, [uid]);
  let current = await store.load(uid);
  for (const [period, action] of [['daily', 'claim_daily_quest'], ['weekly', 'claim_weekly_quest']]) {
    const claim = command(action, current.revision);
    const [result, retry] = await Promise.all([store.execute(uid, claim), store.execute(uid, claim)]);
    assert.equal(result.ok, true);
    assert.deepEqual(result, retry);
    assert.equal(result.state.wallet.coins - current.wallet.coins, current.progression[period].reward);
    assert.equal(result.state.progression[period].claimed, true);
    assert.equal((await store.execute(uid, command(action, result.state.revision))).code, 'quest_already_claimed');
    current = result.state;
  }
  assert.deepEqual((await store.load(uid)).progression, current.progression);
});


test('recognized biomes affect new crop timers and estimates across sessions', async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const store = new FarmStore(pool, undefined, { regions: [{
    bounds: { south: 20, north: 30, west: 40, east: 60 }, geography: { biome: 'River valley' },
  }] });
  t.after(async () => {
    try {
      await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
      await pool.query('DELETE FROM starter_farms WHERE player_uid = $1', [uid]);
    } finally {
      await pool.end();
    }
  });
  const base = await store.load(uid);
  await pool.query('INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned) VALUES ($1, 100, true)', [uid]);
  await pool.query(`INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, status, artifact_id)
    VALUES ($1, gen_random_uuid(), 25, 51, 1, 'ready', gen_random_uuid())`, [uid]);
  const state = await store.load(uid);
  assert.equal(state.cropBiome, 'River valley');
  assert.equal(state.cropBiomeGrowthPercent.rice, 85);
  assert.equal(state.cropGrowthMilliseconds.rice, Math.round(base.cropGrowthMilliseconds.rice * 0.85));
  assert.equal(state.cropGrowthMilliseconds.wheat, base.cropGrowthMilliseconds.wheat);
  const planted = await store.execute(uid, {
    action: 'plant', crop: 'rice', commandId: randomUUID(), expectedRevision: state.revision,
  });
  assert.equal(planted.ok, true, planted.code);
  const { rows: [timer] } = await pool.query('SELECT planted_at, ready_at FROM starter_farms WHERE player_uid = $1', [uid]);
  assert.equal(timer.ready_at - timer.planted_at, state.cropGrowthMilliseconds.rice);
  await pool.query('DELETE FROM world_requests WHERE player_uid = $1', [uid]);
  const afterDeletion = await store.load(uid);
  assert.equal(afterDeletion.cropGrowthMilliseconds.rice, base.cropGrowthMilliseconds.rice);
  assert.equal(Date.parse(afterDeletion.plot.readyAt), timer.ready_at.getTime());
});
