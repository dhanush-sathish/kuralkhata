import pg from 'pg';
import type { AppConfig } from '../config.js';

const { Pool } = pg;

export function createPool(config: AppConfig): pg.Pool {
  const useTls =
    config.dbProvider === 'supabase' ||
    config.databaseUrl.includes('sslmode=require') ||
    config.databaseUrl.includes('supabase.co');

  return new Pool({
    connectionString: config.databaseUrl,
    ssl: useTls ? { rejectUnauthorized: false } : undefined,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function waitForDatabase(
  pool: pg.Pool,
  maxAttempts = 30,
  delayMs = 1500
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      lastError = err;
      console.log(
        `[db] Waiting for database (attempt ${attempt}/${maxAttempts}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(
    `Database did not become ready after ${maxAttempts} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}
