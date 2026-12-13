import { RewardedAds } from './rewarded-ads.js';
import { EmailVerification, resendEmailSender } from './email-verification.js';
import { registerNativeAuth } from './native-auth.js';
import { createTerrainStorage, readTerrainCdn } from './terrain-storage.js';
import { createTerrainLinks } from './terrain-links.js';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import pg from 'pg';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createApp } from './app.js';
import { startFarmSimulation } from './farm-simulation.js';
import { FarmStore } from './farm.js';
import { LeaderboardStore, parseLeaderboardWeights, startLeaderboardPublishing } from './leaderboard.js';
import { ProfileStore } from './profile.js';
import { readTerrainSourceConfig, terrainRegionOptions } from './terrain-sources.js';
import { createTerrainPreview } from './terrain-preview.js';
import { removeWorldTerrain, WorldStore } from './world.js';
import { AccountStore } from './account.js';

const { DATABASE_URL, FIREBASE_PROJECT_ID, WEB_ORIGIN, TERRAIN_ROOT, PORT } = process.env;
if (Boolean(DATABASE_URL) !== Boolean(FIREBASE_PROJECT_ID)) {
  throw new Error('Set DATABASE_URL and FIREBASE_PROJECT_ID together to enable the farm API.');
}

const sources = await readTerrainSourceConfig(process.env);
const terrainPreview = sources ? createTerrainPreview(sources) : undefined;

const pool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL }) : undefined;
const { EMAIL_VERIFICATION_KEY, EMAIL_VERIFICATION_RESEND_KEY, EMAIL_VERIFICATION_FROM } = process.env;
const verificationConfigured = Boolean(EMAIL_VERIFICATION_KEY || EMAIL_VERIFICATION_RESEND_KEY || EMAIL_VERIFICATION_FROM);
if (verificationConfigured && !(pool && EMAIL_VERIFICATION_KEY && EMAIL_VERIFICATION_RESEND_KEY && EMAIL_VERIFICATION_FROM))
  throw new Error('Set all email verification variables and database configuration together.');
const emailVerification = pool && EMAIL_VERIFICATION_KEY && EMAIL_VERIFICATION_RESEND_KEY && EMAIL_VERIFICATION_FROM
  ? new EmailVerification(pool, Buffer.from(EMAIL_VERIFICATION_KEY, 'base64url'),
    resendEmailSender(EMAIL_VERIFICATION_RESEND_KEY, EMAIL_VERIFICATION_FROM)) : undefined;
const terrainStorage = process.env.TERRAIN_STORAGE_BUCKET
  ? createTerrainStorage(process.env.TERRAIN_STORAGE_BUCKET, readTerrainCdn(process.env)) : undefined;
const farms = pool ? new FarmStore(pool, TERRAIN_ROOT, sources) : undefined;
const { ADMOB_ANDROID_REWARDED_UNIT, ADMOB_IOS_REWARDED_UNIT } = process.env;
const rewardedUnit = /^ca-app-pub-\d{16}\/\d{10}$/;
const rewardedAds = ADMOB_ANDROID_REWARDED_UNIT || ADMOB_IOS_REWARDED_UNIT
  ? (() => {
    if (!pool || !farms || !ADMOB_ANDROID_REWARDED_UNIT || !ADMOB_IOS_REWARDED_UNIT ||
        !rewardedUnit.test(ADMOB_ANDROID_REWARDED_UNIT) || !rewardedUnit.test(ADMOB_IOS_REWARDED_UNIT) ||
        ADMOB_ANDROID_REWARDED_UNIT === ADMOB_IOS_REWARDED_UNIT)
      throw new Error('Set the database and distinct Android and iOS AdMob rewarded ad units.');
    return new RewardedAds(pool, farms, { android: ADMOB_ANDROID_REWARDED_UNIT, ios: ADMOB_IOS_REWARDED_UNIT });
  })() : undefined;
const { NATIVE_FIREBASE_API_KEY, NATIVE_FIREBASE_AUTH_DOMAIN } = process.env;
const services = pool && farms && FIREBASE_PROJECT_ID ? {
  registerPublicAuth: NATIVE_FIREBASE_API_KEY && NATIVE_FIREBASE_AUTH_DOMAIN
    ? (app: import('fastify').FastifyInstance) => registerNativeAuth(app, pool, {
      apiKey: NATIVE_FIREBASE_API_KEY, authDomain: NATIVE_FIREBASE_AUTH_DOMAIN,
      verify: (token) => getAuth().verifyIdToken(token, true),
      mint: (uid) => getAuth().createCustomToken(uid),
    }) : undefined,
  store: farms,
  rewardedAds,
  leaderboard: new LeaderboardStore(pool, parseLeaderboardWeights(process.env.LEADERBOARD_WEIGHTS),
    sources && 'regions' in sources ? sources.regions : []),
  worldStore: new WorldStore(pool),
  profileStore: new ProfileStore(pool),
  terrainRoot: TERRAIN_ROOT,
  emailVerification,
  terrainStorage,
  accountStore: new AccountStore(pool, (worldId) => removeWorldTerrain(worldId, TERRAIN_ROOT, terrainStorage),
    async (uid) => {
      try {
        await getAuth().deleteUser(uid);
      } catch (error) {
        if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
      }
    }),
  terrainLinks: process.env.TERRAIN_SIGNING_KEY
    ? createTerrainLinks(Buffer.from(process.env.TERRAIN_SIGNING_KEY, 'base64url')) : undefined,
  terrainPreview,
  terrainRegions: sources ? terrainRegionOptions(sources) : [],
  checkReady: async () => {
    await pool.query('SELECT 1 FROM farm_simulation_timers LIMIT 1');
    if (emailVerification) await pool.query('SELECT 1 FROM player_email_verification LIMIT 1');
    if (rewardedAds) await pool.query('SELECT 1 FROM farm_reward_offers LIMIT 1');
    if (TERRAIN_ROOT) await access(TERRAIN_ROOT, constants.R_OK | constants.X_OK);
  },
  verifyToken: (token: string) => getAuth().verifyIdToken(token),
} : undefined;
if (services) initializeApp({ projectId: FIREBASE_PROJECT_ID });

const app = createApp(services, WEB_ORIGIN);
const stopFarmSimulation = pool ? startFarmSimulation(pool, (error) => {
  app.log.error({ err: error }, 'Farm simulation batch failed');
}, (oldestSeconds) => {
  app.log.warn({ event: 'farm_timer_backlog', oldestSeconds }, 'Farm simulation timer backlog');
}) : undefined;
const stopLeaderboardPublishing = services ? startLeaderboardPublishing(services.leaderboard, (error) => {
  app.log.error({ err: error }, 'Leaderboard publication failed');
}) : undefined;
app.addHook('onClose', async () => {
  await Promise.all([stopFarmSimulation?.(), stopLeaderboardPublishing?.()]);
  await pool?.end();
});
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
