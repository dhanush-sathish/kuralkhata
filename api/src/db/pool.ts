import pg from 'pg';
import type { AppConfig } from '../config.js';
import { createMemoryPool } from './memoryPool.js';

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
    connectionTimeoutMillis: 2_000,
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

export async function resolveDatabasePool(config: AppConfig): Promise<{
  pool: pg.Pool;
  usingMemory: boolean;
}> {
  if (!process.env.DATABASE_URL?.trim()) {
    console.warn('[db] DATABASE_URL not configured — using in-memory database (data resets on restart)');
    return { pool: createMemoryPool(), usingMemory: true };
  }

  const pgPool = createPool(config);
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await pgPool.query('SELECT 1');
      return { pool: pgPool, usingMemory: false };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }
  console.warn(
    `[db] PostgreSQL unavailable (${lastErr instanceof Error ? lastErr.message : String(lastErr)}) — falling back to in-memory database`
  );
  await pgPool.end().catch(() => {});
  return { pool: createMemoryPool(), usingMemory: true };
}
