import { PublicAvatarStore } from './public-avatar.js';
import { FarmRegistrationStore } from './farm-registration.js';
import { createMySqlPool } from './mysql-pool.js';
import { MySqlWorldStore } from './mysql-world.js';
import { MySqlProfileStore } from './mysql-profile.js';
import { MySqlAccountStore } from './mysql-account.js';
import { MySqlEmailVerification } from './mysql-email-verification.js';
import { MySqlRewardedAds } from './mysql-rewarded-ads.js';
import { MySqlLeaderboardStore } from './mysql-leaderboard.js';
import { startMySqlFarmSimulation } from './mysql-farm-simulation.js';
import { createMySqlNativeAuthSessions } from './mysql-native-auth.js';
import { RewardedAds } from './rewarded-ads.js';
import { EmailVerification, resendEmailSender } from './email-verification.js';
import { registerNativeAuth, registerNativeAuthRoutes } from './native-auth.js';
import { createTerrainStorage, readTerrainCdn } from './terrain-storage.js';
import { createTerrainLinks } from './terrain-links.js';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { readLegalConfig } from './legal-pages.js';
import pg from 'pg';
import { checkReadiness } from './readiness.js';
import { createApp } from './app.js';
import { startFarmSimulation } from './farm-simulation.js';
import { FarmStore } from './farm.js';
import { LeaderboardStore, parseLeaderboardWeights, startLeaderboardPublishing } from './leaderboard.js';
import { ProfileStore } from './profile.js';
import { readTerrainSourceConfig, terrainRegionOptions } from './terrain-sources.js';
import { createBuiltinTerrainPreview, createTerrainPreview } from './terrain-preview.js';
import { processTerrainJob, startTerrainJobs } from './terrain-job.js';
import { processMySqlTerrainJob } from './mysql-terrain-job.js';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { removeWorldTerrain, WorldStore } from './world.js';
import { AccountStore } from './account.js';

const { DATABASE_URL, FIREBASE_PROJECT_ID, WEB_ORIGIN, TERRAIN_ROOT, PORT } = process.env;
const mysqlConfigured = Boolean(process.env.DB_NAME || process.env.DB_USER || process.env.DB_PASSWORD);
if (mysqlConfigured && DATABASE_URL) throw new Error('Configure one farm database.');
if (Boolean(DATABASE_URL || mysqlConfigured) !== Boolean(FIREBASE_PROJECT_ID)) {
  throw new Error('Set the database configuration and FIREBASE_PROJECT_ID together to enable the farm API.');
}

const sources = await readTerrainSourceConfig(process.env);
// Without an elevation dataset the API generates terrain itself, so previews and
// new worlds work on hosts that cannot run the Python terrain worker.
const builtinTerrain = !sources && process.env.TERRAIN_BUILTIN !== 'off';
const terrainRoot = TERRAIN_ROOT ?? (builtinTerrain ? resolve('terrain-data') : undefined);
const terrainPreview = sources ? createTerrainPreview(sources)
  : builtinTerrain ? createBuiltinTerrainPreview() : undefined;

const mysql = mysqlConfigured ? createMySqlPool(process.env) : undefined;
const postgres = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL }) : undefined;
const pool = mysql ?? postgres;
const { EMAIL_VERIFICATION_KEY, EMAIL_VERIFICATION_RESEND_KEY, EMAIL_VERIFICATION_FROM } = process.env;
const verificationConfigured = Boolean(EMAIL_VERIFICATION_KEY || EMAIL_VERIFICATION_RESEND_KEY || EMAIL_VERIFICATION_FROM);
if (verificationConfigured && !(pool && EMAIL_VERIFICATION_KEY && EMAIL_VERIFICATION_RESEND_KEY && EMAIL_VERIFICATION_FROM))
  throw new Error('Set all email verification variables and database configuration together.');
const emailVerification = pool && EMAIL_VERIFICATION_KEY && EMAIL_VERIFICATION_RESEND_KEY && EMAIL_VERIFICATION_FROM
  ? (() => {
    const secret = Buffer.from(EMAIL_VERIFICATION_KEY, 'base64url');
    const send = resendEmailSender(EMAIL_VERIFICATION_RESEND_KEY, EMAIL_VERIFICATION_FROM);
    return mysql ? new MySqlEmailVerification(mysql, secret, send) : new EmailVerification(postgres!, secret, send);
  })() : undefined;
const terrainStorage = process.env.TERRAIN_STORAGE_BUCKET
  ? createTerrainStorage(process.env.TERRAIN_STORAGE_BUCKET, readTerrainCdn(process.env)) : undefined;
const farms = pool ? new FarmStore(pool, terrainRoot, sources) : undefined;
const { ADMOB_ANDROID_REWARDED_UNIT, ADMOB_IOS_REWARDED_UNIT } = process.env;
const rewardedUnit = /^ca-app-pub-\d{16}\/\d{10}$/;
const rewardedAds = ADMOB_ANDROID_REWARDED_UNIT || ADMOB_IOS_REWARDED_UNIT
  ? (() => {
    if (!pool || !farms || !ADMOB_ANDROID_REWARDED_UNIT || !ADMOB_IOS_REWARDED_UNIT ||
        !rewardedUnit.test(ADMOB_ANDROID_REWARDED_UNIT) || !rewardedUnit.test(ADMOB_IOS_REWARDED_UNIT) ||
        ADMOB_ANDROID_REWARDED_UNIT === ADMOB_IOS_REWARDED_UNIT)
      throw new Error('Set the database and distinct Android and iOS AdMob rewarded ad units.');
    const units = { android: ADMOB_ANDROID_REWARDED_UNIT, ios: ADMOB_IOS_REWARDED_UNIT };
    return mysql ? new MySqlRewardedAds(mysql, farms, units) : new RewardedAds(postgres!, farms, units);
  })() : undefined;
const { NATIVE_FIREBASE_API_KEY, NATIVE_FIREBASE_AUTH_DOMAIN } = process.env;
const removeTerrain = (worldId: string) => removeWorldTerrain(worldId, terrainRoot, terrainStorage);
async function removeIdentity(uid: string) {
  try {
    await getAuth().deleteUser(uid);
  } catch (error) {
    if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
  }
}

const regions = sources && 'regions' in sources ? sources.regions : [];
const weights = parseLeaderboardWeights(process.env.LEADERBOARD_WEIGHTS);
const services = pool && farms && FIREBASE_PROJECT_ID ? {
  registerPublicAuth: NATIVE_FIREBASE_API_KEY && NATIVE_FIREBASE_AUTH_DOMAIN
    ? (app: import('fastify').FastifyInstance) => {
      const config = { apiKey: NATIVE_FIREBASE_API_KEY, authDomain: NATIVE_FIREBASE_AUTH_DOMAIN,
        verify: (token: string) => getAuth().verifyIdToken(token, true),
        mint: (uid: string) => getAuth().createCustomToken(uid) };
      if (mysql) registerNativeAuthRoutes(app, createMySqlNativeAuthSessions(mysql), config);
      else registerNativeAuth(app, postgres!, config);
    } : undefined,
  store: farms,
  rewardedAds,
  leaderboard: mysql ? new MySqlLeaderboardStore(mysql, weights, regions) : new LeaderboardStore(postgres!, weights, regions),
  worldStore: mysql ? new MySqlWorldStore(mysql, async (uid) => (await farms.load(uid)).town) : new WorldStore(postgres!),
  farmRegistration: mysql ? new FarmRegistrationStore(mysql) : undefined,
  avatarStore: mysql ? new PublicAvatarStore(mysql) : undefined,
  profileStore: mysql ? new MySqlProfileStore(mysql) : new ProfileStore(postgres!),
  terrainRoot,
  emailVerification,
  terrainStorage,
  accountStore: mysql ? new MySqlAccountStore(mysql, removeTerrain, removeIdentity)
    : new AccountStore(postgres!, removeTerrain, removeIdentity),
  terrainLinks: process.env.TERRAIN_SIGNING_KEY
    ? createTerrainLinks(Buffer.from(process.env.TERRAIN_SIGNING_KEY, 'base64url')) : undefined,
  terrainPreview,
  terrainRegions: sources ? terrainRegionOptions(sources) : [],
  checkReady: () => checkReadiness((sql) => mysql ? mysql.query(sql) : postgres!.query(sql), {
    mysql: Boolean(mysql), emailVerification: Boolean(emailVerification),
    rewardedAds: Boolean(rewardedAds), terrainRoot,
  }),
  verifyToken: (token: string) => getAuth().verifyIdToken(token),
} : undefined;
if (services) initializeApp({ projectId: FIREBASE_PROJECT_ID });

const legal = readLegalConfig(process.env);
const app = createApp(services, WEB_ORIGIN, process.env.API_BASE_PATH, legal);
if (!legal.contactEmail) app.log.warn('LEGAL_CONTACT_EMAIL is not set: the privacy, support and account deletion pages have no contact address.');
const onSimulationError = (error: unknown) => app.log.error({ err: error }, 'Farm simulation batch failed');
const onSimulationBacklog = (oldestSeconds: number) =>
  app.log.warn({ event: 'farm_timer_backlog', oldestSeconds }, 'Farm simulation timer backlog');
const stopFarmSimulation = mysql ? startMySqlFarmSimulation(mysql, onSimulationError, onSimulationBacklog)
  : postgres ? startFarmSimulation(postgres, onSimulationError, onSimulationBacklog) : undefined;
const stopLeaderboardPublishing = services ? startLeaderboardPublishing(services.leaderboard, (error) => {
  app.log.error({ err: error }, 'Leaderboard publication failed');
}) : undefined;
let stopTerrainJobs: (() => void) | undefined;
if (builtinTerrain && services && terrainRoot) {
  await mkdir(terrainRoot, { recursive: true });
  const config = { builtin: true as const, root: terrainRoot, terrainStorage };
  stopTerrainJobs = startTerrainJobs(
    () => mysql ? processMySqlTerrainJob(mysql, config) : processTerrainJob(postgres!, config),
    (error) => app.log.error({ err: error }, 'Built-in terrain generation failed'));
  app.log.info({ event: 'terrain_builtin', terrainRoot }, 'Generating terrain in the API: no elevation dataset is configured');
}
app.addHook('onClose', async () => {
  stopTerrainJobs?.();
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
