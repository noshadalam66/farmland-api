import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { completeDueFarmTimers } from '../dist/farm-simulation.js';
import { createApp } from '../dist/app.js';
import { FarmStore } from '../dist/farm.js';

test('factory queues, warehouse limits and sales persist across sessions without duplicate charges', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a migrated test database.');
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const uid = randomUUID();
  const other = randomUUID();
  const app = createApp({ store: new FarmStore(pool), verifyToken: async (token) => ({ uid: token === 'other' ? other : uid }) });
  t.after(async () => {
    try {
      await app.close();
      await pool.query('DELETE FROM starter_farms WHERE player_uid = ANY($1)', [[uid, other]]);
    } finally {
      await pool.end();
    }
  });
  await pool.query('INSERT INTO starter_farms (player_uid, coins, rice) VALUES ($1, 100, 8)', [uid]);
  const command = (action, revision, industryCode) => ({ commandId: randomUUID(), expectedRevision: revision, action, industryCode });
  const send = (body, session = 'android') => app.inject({
    method: body ? 'POST' : 'GET', url: body ? '/v1/farm/commands' : '/v1/farm',
    headers: { authorization: `Bearer ${session}` }, payload: body,
  });
  async function apply(action, revision, code) {
    const result = await send(command(action, revision, code));
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  }

  assert.equal((await send(command('build_factory', 0, 'rice_mill'))).json().code, 'factory_requires_expansion');
  const expansion = await apply('buy_parcel', 0);
  const built = await apply('build_factory', expansion.revision, 'rice_mill');
  const order = command('queue_factory_batch', built.revision, 'package_rice');
  const [first, replay] = await Promise.all([send(order), send(order, 'web')]);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(replay.json(), first.json());
  const started = first.json();
  assert.equal(started.inventory.rice, 6);
  assert.equal(started.wallet.coins, built.wallet.coins - 1);
  assert.equal((await send({ ...order, industryCode: 'make_cheese' })).json().code, 'command_id_reused');
  const queued = await apply('queue_factory_batch', started.revision, 'package_rice');
  assert.equal(Date.parse(queued.industry.batches[1].readyAt) - Date.parse(queued.industry.batches[0].readyAt), 60_000);
  assert.equal((await send(command('queue_factory_batch', queued.revision, 'package_rice'))).json().code, 'factory_queue_full');
  assert.equal((await send(command('collect_factory_batch', queued.revision, 'rice_mill'))).json().code, 'factory_batch_not_ready');
  assert.deepEqual((await send(null, 'other')).json().industry.owned, []);

  await pool.query('UPDATE farm_factory_batches SET ready_at = now() - interval \'1 second\' WHERE player_uid = $1', [uid]);
  assert.equal((await send(null, 'ios')).json().returnSummary.factoryBatches, 2);
  await completeDueFarmTimers(pool);
  const { rows: [timers] } = await pool.query(`SELECT count(*)::int AS completed FROM farm_simulation_timers
    WHERE player_uid = $1 AND activity = 'factory_batch' AND completed_at IS NOT NULL`, [uid]);
  assert.equal(timers.completed, 2);
  await pool.query("INSERT INTO farm_factory_stock VALUES ($1, 'husk', 39)", [uid]);
  const blocked = await send(command('collect_factory_batch', queued.revision, 'rice_mill'));
  assert.equal(blocked.json().code, 'factory_storage_full');
  await pool.query("DELETE FROM farm_factory_stock WHERE player_uid = $1", [uid]);
  const collected = await apply('collect_factory_batch', queued.revision, 'rice_mill');
  assert.deepEqual(collected.industry.stock, { packaged_rice: 2, husk: 1 });
  assert.equal(collected.industry.batches.length, 1);
  const { rows: [remaining] } = await pool.query(`SELECT count(*)::int AS total FROM farm_simulation_timers
    WHERE player_uid = $1 AND activity = 'factory_batch'`, [uid]);
  assert.equal(remaining.total, 1);
  const sold = await apply('sell_factory_product', collected.revision, 'packaged_rice');
  assert.equal(sold.wallet.coins, collected.wallet.coins + sold.industry.prices.packaged_rice);
  assert.equal(sold.industry.stock.packaged_rice, 1);
  assert.deepEqual((await send(null, 'web')).json().industry, sold.industry);
});
