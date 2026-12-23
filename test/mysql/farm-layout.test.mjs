import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../dist/app.js';
import { FarmStore } from '../../dist/farm.js';
import { createMySqlPool } from '../../dist/mysql-pool.js';

test('players reshape and enlarge fields, move farm items and build fences by level', async (t) => {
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
  await pool.execute(
    'INSERT INTO starter_farms (player_uid, coins, starter_parcel_owned, progression_gates) VALUES (?, 300, TRUE, TRUE)', [uid]);
  const headers = { authorization: 'Bearer layout-test' };
  const load = async () => (await app.inject({ url: '/v1/farm', headers })).json();
  const submit = (payload) => app.inject({ method: 'POST', url: '/v1/farm/commands', headers, payload });
  const command = async (action, parameters = {}, expected = 200) => {
    const { revision } = await load();
    const result = await submit({ action, expectedRevision: revision, commandId: randomUUID(), ...parameters });
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  };

  let state = await load();
  assert.deepEqual(state.layout.fields.starter, { cols: 10, rows: 10, blocks: 100, paidBlocks: 100 });
  assert.deepEqual(state.layout.places.starter, { x: 420, y: 650 });
  assert.deepEqual(state.layout.fences, []);
  assert.equal(state.layout.limits.seaTradeLevel, 6);

  // Level 1: any shape up to 100 blocks is free, larger fields and fences are locked.
  state = await command('shape_field', { fieldCols: 20, fieldRows: 5 });
  assert.deepEqual(state.layout.fields.starter, { cols: 20, rows: 5, blocks: 100, paidBlocks: 100 });
  assert.equal(state.wallet.coins, 300);
  assert.equal((await command('shape_field', { fieldCols: 12, fieldRows: 10 }, 409)).code, 'field_too_large');
  assert.equal((await command('build_fence', { farmItem: 'starter' }, 409)).code, 'progression_locked');
  assert.equal((await command('shape_field', { fieldCols: 30, fieldRows: 5 }, 400)).statusCode, 400);
  assert.equal((await command('build_fence', { farmItem: 'mill' }, 400)).statusCode, 400);
  assert.equal((await command('shape_field', { fieldCols: 10, fieldRows: 10, plotId: 'expansion' }, 409)).code, 'parcel_not_owned');

  // Moving the mill is free and kept inside the meadow.
  state = await command('place_farm_item', { farmItem: 'mill', placeX: 300, placeY: 620 });
  assert.deepEqual(state.layout.places.mill, { x: 300, y: 620 });
  assert.equal((await command('place_farm_item', { farmItem: 'mill', placeX: 300, placeY: 100 }, 400)).statusCode, 400);

  // Without level gates the field can grow: 2 coins for each block beyond what was paid for.
  await pool.execute('UPDATE starter_farms SET progression_gates = FALSE WHERE player_uid = ?', [uid]);
  const enlarge = { action: 'shape_field', expectedRevision: (await load()).revision, commandId: randomUUID(), fieldCols: 20, fieldRows: 10 };
  const first = await submit(enlarge);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual((await submit(enlarge)).json(), first.json());
  assert.equal((await submit({ ...enlarge, fieldCols: 19 })).json().code, 'command_id_reused');
  state = await load();
  assert.equal(state.wallet.coins, 100);
  assert.deepEqual(state.layout.fields.starter, { cols: 20, rows: 10, blocks: 200, paidBlocks: 200 });
  const [[entry]] = await pool.execute(
    'SELECT reason, coin_delta FROM farm_wallet_entries WHERE player_uid = ? AND command_id = ?', [uid, enlarge.commandId]);
  assert.deepEqual({ ...entry }, { reason: 'field_expansion', coin_delta: -200 });

  // Reshaping within the paid size costs nothing.
  state = await command('shape_field', { fieldCols: 14, fieldRows: 14 });
  assert.equal(state.wallet.coins, 100);
  assert.equal(state.layout.fields.starter.paidBlocks, 200);

  // A wooden fence around the field costs 20 coins, once.
  state = await command('build_fence', { farmItem: 'starter' });
  assert.deepEqual(state.layout.fences, ['starter']);
  assert.equal(state.wallet.coins, 80);
  assert.equal((await command('build_fence', { farmItem: 'starter' }, 409)).code, 'fence_built');

  // A planted field keeps its shape, and its harvest scales with its 196 blocks.
  state = await command('plant', { crop: 'wheat' });
  assert.equal((await command('shape_field', { fieldCols: 10, fieldRows: 10 }, 409)).code, 'field_in_use');
  await pool.execute(
    'UPDATE starter_farms SET planted_at = UTC_TIMESTAMP(6) - INTERVAL 1 HOUR, ready_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE player_uid = ?', [uid]);
  const before = (await load()).inventory.wheat;
  state = await command('harvest');
  assert.equal(state.inventory.wheat - before, 2);
});
