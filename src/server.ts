import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import pg from 'pg';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { FarmStore } from './farm.js';
import { LeaderboardStore } from './leaderboard.js';
import { ProfileStore } from './profile.js';
import { createTerrainPreview } from './terrain-preview.js';
import { WorldStore } from './world.js';

const { DATABASE_URL, FIREBASE_PROJECT_ID, WEB_ORIGIN, TERRAIN_ROOT, PORT } = process.env;
if (Boolean(DATABASE_URL) !== Boolean(FIREBASE_PROJECT_ID)) {
  throw new Error('Set DATABASE_URL and FIREBASE_PROJECT_ID together to enable the farm API.');
}

const { TERRAIN_SOURCE, TERRAIN_SOURCE_ID, TERRAIN_WATER_SOURCE, TERRAIN_WATER_SOURCE_ID, TERRAIN_PYTHON } = process.env;
if (Boolean(TERRAIN_SOURCE) !== Boolean(TERRAIN_SOURCE_ID) ||
    Boolean(TERRAIN_WATER_SOURCE) !== Boolean(TERRAIN_WATER_SOURCE_ID)) {
  throw new Error('Set terrain source paths and identifiers in pairs.');
}
const terrainPreview = TERRAIN_SOURCE && TERRAIN_SOURCE_ID ? createTerrainPreview({
  source: resolve(TERRAIN_SOURCE), sourceId: TERRAIN_SOURCE_ID,
  python: TERRAIN_PYTHON ?? 'python3',
  exporter: fileURLToPath(new URL('../workers/terrain/export.py', import.meta.url)),
  water: TERRAIN_WATER_SOURCE && TERRAIN_WATER_SOURCE_ID
    ? { source: resolve(TERRAIN_WATER_SOURCE), sourceId: TERRAIN_WATER_SOURCE_ID }
    : undefined,
}) : undefined;

const pool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL }) : undefined;
const services = pool && FIREBASE_PROJECT_ID ? {
  store: new FarmStore(pool),
  leaderboard: new LeaderboardStore(pool),
  worldStore: new WorldStore(pool),
  profileStore: new ProfileStore(pool),
  terrainRoot: TERRAIN_ROOT,
  terrainPreview,
  checkReady: async () => {
    await pool.query('SELECT 1 FROM starter_farms LIMIT 1');
    if (TERRAIN_ROOT) await access(TERRAIN_ROOT, constants.R_OK | constants.X_OK);
  },
  verifyToken: (token: string) => getAuth().verifyIdToken(token),
} : undefined;
if (services) initializeApp({ projectId: FIREBASE_PROJECT_ID });

const app = createApp(services, WEB_ORIGIN);
app.addHook('onClose', async () => { await pool?.end(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close(); });
}

try {
  await app.listen({ host: '0.0.0.0', port: Number(PORT ?? 8080) });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}
