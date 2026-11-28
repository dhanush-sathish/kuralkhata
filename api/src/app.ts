import cors from 'cors';
import express from 'express';
import type pg from 'pg';
import type { AppConfig } from './config.js';
import { createApiRouter } from './routes/api.js';
import { AppError } from './services/ledger.js';

export function createApp(opts: {
  pool: pg.Pool;
  config: AppConfig;
  isReady: () => boolean;
}): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', createApiRouter(opts));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
      });
      return;
    }
    console.error('[api] Unhandled error:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  return app;
}
