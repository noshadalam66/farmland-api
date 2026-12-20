import { createMySqlPool } from './mysql-pool.js';
import { checkReadiness } from './readiness.js';

try {
  const pool = createMySqlPool(process.env);
  try {
    await checkReadiness((sql) => pool.query(sql), {
      mysql: true,
      emailVerification: Boolean(process.env.EMAIL_VERIFICATION_KEY ||
        process.env.EMAIL_VERIFICATION_RESEND_KEY || process.env.EMAIL_VERIFICATION_FROM),
      rewardedAds: Boolean(process.env.ADMOB_ANDROID_REWARDED_UNIT || process.env.ADMOB_IOS_REWARDED_UNIT),
      terrainRoot: process.env.TERRAIN_ROOT,
    });
    console.log('MySQL and configured terrain readiness checks passed.');
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error('Readiness check failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
}
