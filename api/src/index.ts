import { createApp } from './app.js';
import { loadConfig, redactSensitiveText } from './config.js';
import { runMigrations } from './db/migrate.js';
import { resolveDatabasePool } from './db/pool.js';
import { seedDemoDataOnce } from './db/seed.js';
import { ensureShopRecord } from './services/auth.js';
import { seedCatalogFromLexicon } from './services/catalog.js';
import { verifyVoiceModelsHealth } from './services/gemini.js';
import { configureLedgerService } from './services/ledger.js';
import { attachLiveWebSocketServer } from './services/live.js';

async function bootstrap() {
  const config = loadConfig();
  console.log(
    `[startup] Initializing database (provider=${config.dbProvider}, demoMode=${config.demoMode}, env=${config.nodeEnv})...`
  );
  const { pool, usingMemory, storageMode, dbError } = await resolveDatabasePool(config);
  let ready = false;

  configureLedgerService({
    pool,
    shopId: config.shopId,
    shopName: config.shopName,
    timezone: config.shopTimezone,
  });

  if (storageMode === 'postgres') {
    console.log('[startup] Running SQL migrations...');
    await runMigrations(pool);
  }

  if (storageMode !== 'postgres_unavailable') {
    await ensureShopRecord(pool, {
      id: config.shopId,
      code: config.shopCode,
      name: config.shopName,
      pin: config.shopPin || undefined,
      timezone: config.shopTimezone,
      isDemo: storageMode === 'volatile_demo' || config.demoMode === 'local',
    });
    await seedCatalogFromLexicon(pool, config.shopId);
  }

  if (storageMode !== 'postgres_unavailable' && config.seedDemoData) {
    console.log('[startup] Checking initial demo seed...');
    await seedDemoDataOnce(pool, config.shopTimezone, config.shopId);
  } else if (storageMode === 'postgres_unavailable') {
    console.warn(`[startup] Starting in degraded read-blocked mode: ${dbError}`);
  } else if (!config.seedDemoData) {
    console.log('[startup] Demo seeding disabled (SEED_DEMO_DATA=false / real-shop clean start).');
  }

  // Non-blocking startup verification of configured Gemini models
  void verifyVoiceModelsHealth(config, { refresh: true, timeoutMs: 3_500 })
    .then((report) => {
      console.log(
        `[startup] Voice model check: parse=${report.parse.model}(${report.parse.status}), transcribe=${report.transcribe.model}(${report.transcribe.status}), live=${report.live.model}(${report.live.status})`
      );
    })
    .catch(() => {
      console.warn('[startup] Voice model startup check did not complete.');
    });

  ready = true;
  const app = createApp({
    pool,
    config,
    isReady: () => ready,
    storageMode,
    dbError,
  });

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(
      `[startup] KuralKhata API listening on http://0.0.0.0:${config.port} (shop=${config.shopId}, storage=${storageMode}, memory=${usingMemory})`
    );
  });
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config,
    storageMode,
  });

  const shutdown = async (signal: string) => {
    console.log(`[shutdown] Received ${signal}, closing server...`);
    ready = false;
    await liveWss.close();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('[startup] Fatal error:', redactSensitiveText(msg));
  process.exit(1);
});
