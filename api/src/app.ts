import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import type pg from 'pg';
import type { AppConfig } from './config.js';
import { createApiRouter } from './routes/api.js';
import { AppError } from './services/ledger.js';

function resolveWebDistDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // Works from both api/src/app.ts and api/dist/app.js
  return path.resolve(path.dirname(currentFile), '../..', 'web/dist');
}

export function createApp(opts: {
  pool: pg.Pool;
  config: AppConfig;
  isReady: () => boolean;
}): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', createApiRouter(opts));

  const webDistDir = resolveWebDistDir();
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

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
