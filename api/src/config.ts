import crypto from 'node:crypto';

export const DEFAULT_SHOP_ID = 'sri-murugan-maligai';
export const DEFAULT_GEMINI_PARSE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_GEMINI_TRANSCRIBE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-12-2025';
// Backwards-compatible alias used across existing modules and tests
export const DEFAULT_GEMINI_MODEL = DEFAULT_GEMINI_PARSE_MODEL;

const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

export type StorageMode = 'postgres' | 'volatile_demo' | 'postgres_unavailable';

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  demoMode: 'local' | 'off';
  dbProvider: 'local' | 'supabase' | 'demo';
  databaseUrl: string;
  databaseConfigured: boolean;
  allowVolatileDemoDb: boolean;
  adminDatabaseUrl?: string;
  geminiApiKey: string;
  /** Primary parse model (GEMINI_PARSE_MODEL, fallback GEMINI_MODEL) */
  geminiParseModel: string;
  /** Backwards-compatible alias for geminiParseModel */
  geminiModel: string;
  geminiTranscribeModel: string;
  geminiLiveModel: string;
  shopId: string;
  shopCode: string;
  shopName: string;
  shopTimezone: string;
  seedDemoData: boolean;
  enableDemoReset: boolean;
  publicShopMode: boolean;
  shopPin: string;
  /** Backwards-compatible alias for shopPin */
  shopPasscode: string;
  sessionSecret: string;
  allowedOrigins: string[];
}

export function redactSensitiveText(input: string, secrets: string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.replaceAll(secret, '[REDACTED]');
    }
  }
  // Redact postgres://user:pass@host connection strings and Bearer tokens
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]');
  return out;
}

export function loadConfig(): AppConfig {
  const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';

  const dbProviderRaw = (process.env.DB_PROVIDER || 'local').trim().toLowerCase();
  const dbProvider: 'local' | 'supabase' | 'demo' =
    dbProviderRaw === 'supabase' ? 'supabase' : dbProviderRaw === 'demo' ? 'demo' : 'local';

  const explicitDbUrl = (process.env.DATABASE_URL || '').trim();
  const databaseConfigured = Boolean(explicitDbUrl) || dbProvider === 'supabase';

  const demoModeRaw = (process.env.DEMO_MODE || '').trim().toLowerCase();
  const demoMode: 'local' | 'off' = demoModeRaw === 'local' ? 'local' : 'off';

  const legacyVolatileFlag =
    dbProvider === 'demo' ||
    (process.env.ALLOW_VOLATILE_DEMO_DB || '').trim().toLowerCase() === 'true' ||
    process.argv.includes('--volatile-demo');

  // Production MUST require durable Postgres. In-memory storage is allowed ONLY outside production
  // behind an explicit DEMO_MODE=local (or explicit local volatile flag) with no DATABASE_URL set.
  const allowVolatileDemoDb =
    !isProduction &&
    !explicitDbUrl &&
    dbProvider !== 'supabase' &&
    (process.env.ALLOW_VOLATILE_DEMO_DB || '').trim().toLowerCase() !== 'false' &&
    (demoMode === 'local' || legacyVolatileFlag);

  const publicShopMode = (process.env.PUBLIC_SHOP_MODE || '').trim().toLowerCase() === 'true';

  // Default SEED_DEMO_DATA and ENABLE_DEMO_RESET to false
  const seedDemoRaw = (process.env.SEED_DEMO_DATA || 'false').trim().toLowerCase();
  const seedDemoData = !publicShopMode && !isProduction && seedDemoRaw === 'true';

  const resetRaw = (process.env.ENABLE_DEMO_RESET || 'false').trim().toLowerCase();
  const enableDemoReset = !publicShopMode && !isProduction && resetRaw === 'true';

  const allowedOriginsRaw = (process.env.ALLOWED_ORIGINS || '').trim();
  const allowedOrigins = allowedOriginsRaw
    ? allowedOriginsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const geminiParseModel = (
    process.env.GEMINI_PARSE_MODEL ||
    process.env.GEMINI_MODEL ||
    DEFAULT_GEMINI_PARSE_MODEL
  ).trim();
  const geminiTranscribeModel = (
    process.env.GEMINI_TRANSCRIBE_MODEL || DEFAULT_GEMINI_TRANSCRIBE_MODEL
  ).trim();
  const geminiLiveModel = (
    process.env.GEMINI_LIVE_MODEL || DEFAULT_GEMINI_LIVE_MODEL
  ).trim();

  const shopId = (process.env.SHOP_ID || process.env.SHOP_CODE || 'sri-murugan-maligai').trim() || 'sri-murugan-maligai';
  const shopCode = (process.env.SHOP_CODE || shopId).trim() || shopId;
  const shopPin = (process.env.SHOP_PIN || process.env.SHOP_PASSCODE || '').trim();

  return {
    nodeEnv,
    isProduction,
    port: Number.parseInt(process.env.PORT || '3000', 10) || 3000,
    demoMode,
    dbProvider,
    databaseUrl: explicitDbUrl || 'postgres://kuralkhata:kuralkhata@db:5432/kuralkhata',
    databaseConfigured,
    allowVolatileDemoDb,
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiParseModel,
    geminiModel: geminiParseModel,
    geminiTranscribeModel,
    geminiLiveModel,
    shopId,
    shopCode,
    shopName: (process.env.SHOP_NAME || 'Sri Murugan Maligai').trim(),
    shopTimezone: (process.env.SHOP_TIMEZONE || 'Asia/Kolkata').trim(),
    seedDemoData,
    enableDemoReset,
    publicShopMode,
    shopPin,
    shopPasscode: shopPin,
    sessionSecret: (process.env.SESSION_SECRET || '').trim() || EPHEMERAL_SESSION_SECRET,
    allowedOrigins,
  };
}
