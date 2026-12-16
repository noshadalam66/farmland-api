import { createTerrainStorage } from './terrain-storage.js';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { createMySqlPool } from './mysql-pool.js';
import { processMySqlTerrainJob } from './mysql-terrain-job.js';
import { processTerrainJob } from './terrain-job.js';
import { readTerrainSourceConfig } from './terrain-sources.js';

const { DATABASE_URL, TERRAIN_ROOT } = process.env;
const useMySql = Boolean(process.env.DB_NAME || process.env.DB_USER || process.env.DB_PASSWORD);
if (!TERRAIN_ROOT || (!DATABASE_URL && !useMySql)) {
  throw new Error('Set TERRAIN_ROOT and either DB_NAME, DB_USER, DB_PASSWORD or DATABASE_URL.');
}
if (useMySql && DATABASE_URL) throw new Error('Configure one terrain job database.');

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

const mysql = useMySql ? createMySqlPool(process.env) : undefined;
const postgres = mysql ? undefined : new pg.Pool({ connectionString: DATABASE_URL });
const processJob = mysql ? () => processMySqlTerrainJob(mysql, config)
  : () => processTerrainJob(postgres!, config);
try {
  do {
    const status = await processJob();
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
  await (mysql ?? postgres)?.end();
  if (watch) {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
