import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { dailyRewardState } from '../../dist/daily-reward.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('the daily reward streak counts consecutive UTC days and starts over after a missed day', () => {
  const now = new Date('2026-12-24T15:00:00Z');
  assert.deepEqual(dailyRewardState([], now), {
    day: 1, streak: 0, claimedToday: false, coins: 10, rewards: [10, 15, 20, 25, 35, 45, 75],
    today: '2026-12-24', nextAt: '2026-12-25T00:00:00.000Z',
  });
  assert.equal(dailyRewardState(['2026-12-23', '2026-12-22'], now).day, 3);
  assert.equal(dailyRewardState(['2026-12-24', '2026-12-23', '2026-12-22'], now).day, 3);
  assert.equal(dailyRewardState(['2026-12-24', '2026-12-23', '2026-12-22'], now).claimedToday, true);
  assert.equal(dailyRewardState(['2026-12-22', '2026-12-21'], now).day, 1);
  const week = Array.from({ length: 7 }, (_, index) => new Date(Date.UTC(2026, 11, 23 - index)).toISOString().slice(0, 10));
  assert.deepEqual([dailyRewardState(week, now).day, dailyRewardState(week, now).streak], [1, 7]);
  assert.equal(dailyRewardState(week.slice(0, 6), now).coins, 75);
});

test('a player claims the daily reward once a day and a streak pays more', async (t) => {
  const pool = createMySqlPool(process.env);
  const uid = randomUUID();
  const app = createApp({ store: new FarmStore(pool), verifyToken: async () => ({ uid }) });
  t.after(async () => {
    await app.close();
    try {
      await pool.execute('DELETE FROM starter_farm_commands WHERE player_uid = ?', [uid]);
      await pool.execute('DELETE FROM farm_wallet_entries WHERE player_uid = ?', [uid]);
      await pool.execute('DELETE FROM starter_farms WHERE player_uid = ?', [uid]);
    } finally {
      await pool.end();
    }
  });
  await pool.execute('INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned, progression_gates) VALUES (?, 5, TRUE, TRUE)', [uid]);
  const headers = { authorization: 'Bearer reward-test' };
  const load = async () => (await app.inject({ url: '/v1/farm', headers })).json();
  const claim = async () => {
    const payload = { action: 'claim_daily_reward', expectedRevision: (await load()).revision, commandId: randomUUID() };
    const response = await app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
    return { payload, response, body: response.json() };
  };

  let state = await load();
  assert.equal(state.dailyReward.claimedToday, false);
  assert.equal(state.dailyReward.day, 1);

  const first = await claim();
  assert.equal(first.response.statusCode, 200, first.response.body);
  assert.equal(first.body.wallet.coins, 15);
  assert.deepEqual({ ...first.body.dailyReward, today: undefined, nextAt: undefined },
    { day: 1, streak: 1, claimedToday: true, coins: 10, rewards: [10, 15, 20, 25, 35, 45, 75], today: undefined, nextAt: undefined });
  const [[entry]] = await pool.execute('SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = ? AND command_id = ?',
    [uid, first.payload.commandId]);
  assert.deepEqual({ ...entry }, { reason: 'login_reward', coin_delta: 10 });
  assert.equal((await load()).dailyReward.claimedToday, true);

  // A second claim the same day is refused, and replaying the first returns the same result.
  const again = await claim();
  assert.equal(again.response.statusCode, 409);
  assert.equal(again.body.code, 'daily_reward_claimed');
  const replay = await app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload: first.payload });
  assert.deepEqual(replay.json(), first.body);

  // Yesterday's claim makes today day two of the streak.
  await pool.execute(`UPDATE starter_farm_commands SET quest_period = DATE_SUB(quest_period, INTERVAL 1 DAY)
    WHERE player_uid = ? AND action = 'claim_daily_reward'`, [uid]);
  state = await load();
  assert.deepEqual([state.dailyReward.day, state.dailyReward.streak, state.dailyReward.claimedToday], [2, 1, false]);
  const second = await claim();
  assert.equal(second.response.statusCode, 200, second.response.body);
  assert.deepEqual([second.body.dailyReward.day, second.body.dailyReward.streak, second.body.wallet.coins], [2, 2, 30]);

  // A missed day starts the streak over.
  await pool.execute(`UPDATE starter_farm_commands SET quest_period = DATE_SUB(quest_period, INTERVAL 2 DAY)
    WHERE player_uid = ? AND action = 'claim_daily_reward'`, [uid]);
  state = await load();
  assert.deepEqual([state.dailyReward.day, state.dailyReward.streak], [1, 0]);
});
