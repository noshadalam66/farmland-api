import { createTerrainStorage } from './terrain-storage.js';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { processTerrainJob } from './terrain-job.js';
import { readTerrainSourceConfig } from './terrain-sources.js';

const { DATABASE_URL, TERRAIN_ROOT } = process.env;
if (!DATABASE_URL || !TERRAIN_ROOT) throw new Error('Set DATABASE_URL and TERRAIN_ROOT.');

const sourceConfig = await readTerrainSourceConfig(process.env);
if (!sourceConfig) throw new Error('Set TERRAIN_REGION_CATALOG or TERRAIN_SOURCE and TERRAIN_SOURCE_ID.');
const config = {
  ...sourceConfig,
  root: resolve(TERRAIN_ROOT),
  terrainStorage: process.env.TERRAIN_STORAGE_BUCKET
    ? createTerrainStorage(process.env.TERRAIN_STORAGE_BUCKET) : undefined,
};

const watch = process.argv.includes('--watch');
const shutdown = new AbortController();
const stop = () => shutdown.abort();
if (watch) {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const pool = new pg.Pool({ connectionString: DATABASE_URL });
try {
  do {
    const status = await processTerrainJob(pool, config);
    if (!watch) {
      console.log(status);
      if (status === 'failed' || status === 'lease_lost') process.exitCode = 1;
      break;
    }

    if (status !== 'idle') console.log(status);
    if (status === 'idle' && !shutdown.signal.aborted) {
      try {
        await delay(5000, undefined, { signal: shutdown.signal });
      } catch (error) {
        if (!shutdown.signal.aborted) throw error;
      }
    }
  } while (!shutdown.signal.aborted);
} finally {
  await pool.end();
  if (watch) {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
