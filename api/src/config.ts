export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

export interface AppConfig {
  port: number;
  dbProvider: 'local' | 'supabase';
  databaseUrl: string;
  adminDatabaseUrl?: string;
  geminiApiKey: string;
  geminiModel: string;
  shopName: string;
  shopTimezone: string;
  seedDemoData: boolean;
  enableDemoReset: boolean;
}

export function loadConfig(): AppConfig {
  const dbProviderRaw = (process.env.DB_PROVIDER || 'local').trim().toLowerCase();
  const dbProvider: 'local' | 'supabase' = dbProviderRaw === 'supabase' ? 'supabase' : 'local';

  return {
    port: Number.parseInt(process.env.PORT || '3000', 10) || 3000,
    dbProvider,
    databaseUrl:
      process.env.DATABASE_URL || 'postgres://kuralkhata:kuralkhata@db:5432/kuralkhata',
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiModel: (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim(),
    shopName: (process.env.SHOP_NAME || 'Sri Murugan Maligai').trim(),
    shopTimezone: (process.env.SHOP_TIMEZONE || 'Asia/Kolkata').trim(),
    seedDemoData: (process.env.SEED_DEMO_DATA || 'true').trim().toLowerCase() !== 'false',
    enableDemoReset: (process.env.ENABLE_DEMO_RESET || 'true').trim().toLowerCase() !== 'false',
  };
}
