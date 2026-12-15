import { createMySqlPool } from './mysql-pool.js';

try {
  const pool = createMySqlPool(process.env);
  try {
    await pool.query('SELECT 1 FROM player_profiles LIMIT 1');
    console.log('MySQL connection and player_profiles access verified.');
  } finally {
    await pool.end();
  }
} catch (error) {
  const code = (error as { code?: string }).code;
  console.error('MySQL connection or schema check failed.', code ?? '');
  process.exitCode = 1;
}
