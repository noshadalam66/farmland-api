import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMySqlPool } from '../../dist/mysql-pool.js';
import { createMySqlTerrainQueue } from '../../dist/mysql-terrain-job.js';
import { MySqlWorldStore } from '../../dist/mysql-world.js';
import { processTerrainQueue } from '../../dist/terrain-job.js';

test('MySQL exposes actual exporter milestones and fences a cancelled lease', async (t) => {
  const pool = createMySqlPool(process.env);
  const store = new MySqlWorldStore(pool);
  const queue = createMySqlTerrainQueue(pool);
  const uid = randomUUID(), cancelledUid = randomUUID();
  const root = await mkdtemp(join(tmpdir(), 'farmland-progress-'));
  t.after(async () => {
    try {
      await pool.execute('DELETE FROM world_requests WHERE player_uid IN (?, ?)', [uid, cancelledUid]);
    } finally {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  const selection = { latitude: 25, longitude: 51, areaKm2: 1, requestId: randomUUID() };
  await store.queue(uid, selection);
  const exporter = join(root, 'fixture.mjs');
  await writeFile(exporter, `
    if (process.env.FARMLAND_TERRAIN_PROGRESS !== '1') process.exit(1);
    console.log('FARMLAND_STAGE fetching_datasets');
    console.log('FARMLAND_STAGE generating_heightmap');
    console.log('FARMLAND_STAGE fetching_datasets');
    console.log('FARMLAND_STAGE unknown');
    console.log('FARMLAND_STAGE building_chunks');
    console.log('FARMLAND_STAGE placing_starter_farm');
  `);
  const milestones = [];
  const result = await processTerrainQueue({
    ...queue,
    async claim() {
      const job = await queue.claim();
      assert.equal(job.worldId, (await store.load(uid)).worldId);
      milestones.push((await store.load(uid)).generationStage);
      return job;
    },
    async advance(job, stage) {
      await queue.advance(job, stage);
      milestones.push((await store.load(uid)).generationStage);
    },
  }, { python: process.execPath, exporter, root, source: 'fixture', sourceId: 'fixture/1' });
  assert.equal(result, 'ready');
  assert.deepEqual(milestones, [
    'validating_boundary', 'fetching_datasets', 'generating_heightmap',
    'building_chunks', 'placing_starter_farm',
  ]);
  assert.equal((await store.load(uid)).status, 'ready');
  assert.equal((await store.load(uid)).generationStage, undefined);

  const cancelledRequestId = randomUUID();
  await store.queue(cancelledUid, { ...selection, requestId: cancelledRequestId });
  const cancelledLease = await queue.claim();
  await store.cancel(cancelledUid, cancelledRequestId);
  const retryRequestId = randomUUID();
  await store.replaceFailed(cancelledUid, { ...selection, requestId: retryRequestId }, cancelledRequestId);
  const retry = await queue.claim();
  assert.equal(retry.worldId, cancelledLease.worldId);
  assert.notEqual(retry.leaseId, cancelledLease.leaseId);
  await queue.advance(cancelledLease, 'placing_starter_farm');
  assert.equal((await store.load(cancelledUid)).generationStage, 'validating_boundary');
});
