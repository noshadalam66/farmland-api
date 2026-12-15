import { createPool, type Pool } from 'mysql2/promise';

export function createMySqlPool(env: NodeJS.ProcessEnv): Pool {
  const { DB_NAME, DB_USER, DB_PASSWORD, DB_HOST, DB_PORT, DB_SOCKET } = env;
  if (!DB_NAME || !DB_USER || !DB_PASSWORD) {
    throw new Error('Set DB_NAME, DB_USER and DB_PASSWORD in the application environment.');
  }

  const port = Number(DB_PORT ?? 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be an integer between 1 and 65535.');
  }

  return createPool({
    host: DB_HOST ?? 'localhost',
    port,
    socketPath: DB_SOCKET,
    database: DB_NAME,
    user: DB_USER,
    password: DB_PASSWORD,
    charset: 'utf8mb4',
    timezone: 'Z',
  });
}
