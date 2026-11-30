import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { resolveDatabasePool } from './db/pool.js';
import { seedDemoDataOnce } from './db/seed.js';
import { configureLedgerService } from './services/ledger.js';
import { attachLiveWebSocketServer } from './services/live.js';

async function bootstrap() {
  const config = loadConfig();
  console.log(`[startup] Initializing database (${config.dbProvider})...`);
  const { pool, usingMemory } = await resolveDatabasePool(config);
  let ready = false;

  configureLedgerService({
    pool,
    shopName: config.shopName,
    timezone: config.shopTimezone,
  });

  if (!usingMemory) {
    console.log('[startup] Running SQL migrations...');
    await runMigrations(pool);
  }

  if (config.seedDemoData) {
    console.log('[startup] Checking initial demo seed...');
    await seedDemoDataOnce(pool, config.shopTimezone);
  }

  ready = true;
  const app = createApp({ pool, config, isReady: () => ready });

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[startup] KuralKhata API listening on http://0.0.0.0:${config.port}`);
  });
  const liveWss = attachLiveWebSocketServer(server, { pool, config });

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
  console.error('[startup] Fatal error:', err);
  process.exit(1);
});
