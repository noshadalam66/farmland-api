import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { cropFreshMilliseconds, FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('a ripe crop withers if it is not harvested in time and must be cleared', async (t) => {
  const pool = createMySqlPool(process.env);
  const uid = randomUUID();
  const app = createApp({ store: new FarmStore(pool), verifyToken: async () => ({ uid }) });
  t.after(async () => {
    await app.close();
    try {
      for (const table of ['starter_farm_commands', 'farm_wallet_entries', 'farm_progression_days', 'farm_progression_tracks']) {
        await pool.execute(`DELETE FROM ${table} WHERE player_uid = ?`, [uid]);
      }
      await pool.execute('DELETE FROM starter_farms WHERE player_uid = ?', [uid]);
    } finally {
      await pool.end();
    }
  });
  assert.equal(cropFreshMilliseconds, 6 * 60 * 60 * 1000);
  await pool.execute(`INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned, progression_gates, planted_crop, planted_at, ready_at)
    VALUES (?, 5, TRUE, TRUE, 'wheat', UTC_TIMESTAMP() - INTERVAL 7 HOUR, UTC_TIMESTAMP() - INTERVAL 7 HOUR + INTERVAL 1 MINUTE)`, [uid]);
  const headers = { authorization: 'Bearer wither-test' };
  const load = async () => (await app.inject({ url: '/v1/farm', headers })).json();
  const send = async (action) => {
    const payload = { action, plotId: 'starter', expectedRevision: (await load()).revision, commandId: randomUUID() };
    const response = await app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
    return { payload, response, body: response.json() };
  };

  // Ripe for more than six hours: the crop has withered.
  let state = await load();
  assert.equal(state.plot.withered, true);
  assert.equal(state.plot.condition.stage, 'withered');
  assert.equal(Date.parse(state.plot.witherAt) - Date.parse(state.plot.readyAt), cropFreshMilliseconds);
  assert.equal(state.returnSummary?.withered ?? 1, 1);

  // It cannot be harvested: it has to be cleared, which gives no wheat and no XP.
  const harvest = await send('harvest');
  assert.equal(harvest.response.statusCode, 409, harvest.response.body);
  assert.equal(harvest.body.code, 'crop_withered');
  const wheat = state.inventory?.wheat ?? state.wheat;
  const cleared = await send('clear_withered');
  assert.equal(cleared.response.statusCode, 200, cleared.response.body);
  assert.equal(cleared.body.plot, null);
  assert.equal(cleared.body.inventory?.wheat ?? cleared.body.wheat, wheat);
  const [tracks] = await pool.execute("SELECT * FROM farm_progression_tracks WHERE player_uid = ? AND track = 'farming'", [uid]);
  assert.equal(tracks.length, 0);
  const [[receipt]] = await pool.execute('SELECT action, plot_id FROM starter_farm_commands WHERE command_id = ?', [cleared.payload.commandId]);
  assert.deepEqual({ ...receipt }, { action: 'clear_withered', plot_id: 'starter' });
  // Replaying the command returns the same result; an empty field cannot be cleared.
  const replay = await app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload: cleared.payload });
  assert.deepEqual([replay.json().revision, replay.json().plot], [cleared.body.revision, cleared.body.plot]);
  assert.equal((await send('clear_withered')).body.code, 'plot_empty');

  // A crop ripe for less than six hours is still fresh: it is harvested, not cleared.
  await pool.execute(`UPDATE starter_farms SET planted_crop = 'wheat', planted_at = UTC_TIMESTAMP() - INTERVAL 2 HOUR,
    ready_at = UTC_TIMESTAMP() - INTERVAL 1 HOUR WHERE player_uid = ?`, [uid]);
  state = await load();
  assert.equal(state.plot.withered, undefined);
  assert.equal(state.plot.condition.stage, 'mature');
  assert.equal((await send('clear_withered')).body.code, 'crop_not_withered');
  const fresh = await send('harvest');
  assert.equal(fresh.response.statusCode, 200, fresh.response.body);
  assert.ok((fresh.body.inventory?.wheat ?? fresh.body.wheat) > wheat);
});
