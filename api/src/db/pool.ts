import pg from 'pg';
import { type AppConfig, type StorageMode, redactSensitiveText } from '../config.js';
import { AppError } from '../services/ledger.js';
import { createMemoryPool } from './memoryPool.js';

const { Pool } = pg;

export function createPool(config: AppConfig): pg.Pool {
  const useTls =
    config.dbProvider === 'supabase' ||
    config.databaseUrl.includes('sslmode=require') ||
    config.databaseUrl.includes('sslmode=verify-full') ||
    config.databaseUrl.includes('supabase.co');

  return new Pool({
    connectionString: config.databaseUrl,
    // Always verify TLS certificates for remote PostgreSQL (never rejectUnauthorized: false)
    ssl: useTls ? { rejectUnauthorized: true } : undefined,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
  });
}

export function createUnavailablePool(reason: string): pg.Pool {
  const makeError = () => new AppError(reason, 503, 'DB_UNAVAILABLE');
  const failQuery = async () => {
    throw makeError();
  };
  const unavailableClient = {
    query: failQuery,
    release: () => {},
  };
  const unavailablePool = {
    query: failQuery,
    connect: async () => unavailableClient,
    end: async () => {},
  };
  return unavailablePool as unknown as pg.Pool;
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
      const safeMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      console.log(`[db] Waiting for database (attempt ${attempt}/${maxAttempts}): ${safeMsg}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  const safeMsg = redactSensitiveText(
    lastError instanceof Error ? lastError.message : String(lastError)
  );
  throw new Error(`Database did not become ready after ${maxAttempts} attempts: ${safeMsg}`);
}

export async function resolveDatabasePool(config: AppConfig): Promise<{
  pool: pg.Pool;
  usingMemory: boolean;
  storageMode: StorageMode;
  dbError: string | null;
}> {
  // Production MUST require durable Postgres — never allow in-memory storage.
  if (config.isProduction && !config.databaseConfigured) {
    const reason =
      'DATABASE_URL is not configured in production. Database offline - cannot save.';
    console.error(`[db] ${reason}`);
    return {
      pool: createUnavailablePool(reason),
      usingMemory: false,
      storageMode: 'postgres_unavailable',
      dbError: reason,
    };
  }

  // Volatile in-memory storage is allowed ONLY outside production behind explicit DEMO_MODE=local
  // (or legacy local volatile flag) when no external Postgres DATABASE_URL is configured.
  if (!config.isProduction && config.allowVolatileDemoDb && !config.databaseConfigured) {
    console.warn(
      '[db] DEMO_MODE=local active — using volatile in-memory storage (DEMO DATA - NOT SAVED)'
    );
    return {
      pool: createMemoryPool(),
      usingMemory: true,
      storageMode: 'volatile_demo',
      dbError: null,
    };
  }

  // If Postgres is configured (or DEMO_MODE=local was not explicitly requested), connect to Postgres.
  // Never silently fall back to memory if Postgres is unreachable.
  const targetUrl = config.databaseConfigured
    ? config.databaseUrl
    : 'postgres://kuralkhata:kuralkhata@127.0.0.1:5432/kuralkhata';
  const targetConfig: AppConfig = { ...config, databaseUrl: targetUrl };
  const pgPool = createPool(targetConfig);
  const attempts = config.databaseConfigured ? 3 : 1;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await pgPool.query('SELECT 1');
      return {
        pool: pgPool,
        usingMemory: false,
        storageMode: 'postgres',
        dbError: null,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }

  const rawMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  const safeMsg = redactSensitiveText(rawMsg, [config.databaseUrl, config.geminiApiKey]);
  const reason = config.databaseConfigured
    ? `Database offline - cannot save (${safeMsg}).`
    : 'Database offline - cannot save. Set DATABASE_URL or start locally with DEMO_MODE=local.';

  console.error(`[db] ${reason}`);
  await pgPool.end().catch(() => {});

  return {
    pool: createUnavailablePool(reason),
    usingMemory: false,
    storageMode: 'postgres_unavailable',
    dbError: reason,
  };
}
