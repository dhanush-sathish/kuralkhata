import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import type pg from 'pg';
import { redactSensitiveText, type AppConfig, type StorageMode } from './config.js';
import { createApiRouter } from './routes/api.js';
import { AppError } from './services/ledger.js';

function resolveWebDistDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), '../..', 'web/dist');
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch {
    return false;
  }
}

export function createApp(opts: {
  pool: pg.Pool;
  config: AppConfig;
  isReady: () => boolean;
  storageMode?: StorageMode;
  dbError?: string | null;
}): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  const { allowedOrigins, shopPasscode, isProduction } = opts.config;

  app.use(
    cors((req, cb) => {
      const origin = req.header('Origin');
      if (!origin) {
        cb(null, { origin: false });
        return;
      }
      const reqHost = req.header('Host');
      let sameHost = false;
      try {
        sameHost = Boolean(reqHost && new URL(origin).host === reqHost);
      } catch {
        sameHost = false;
      }

      if (allowedOrigins.length > 0) {
        const permitted = allowedOrigins.includes(origin) || sameHost;
        cb(null, {
          origin: permitted ? origin : false,
          credentials: permitted,
        });
        return;
      }

      if (shopPasscode || isProduction) {
        const permitted = sameHost || (!isProduction && isLocalhostOrigin(origin));
        cb(null, {
          origin: permitted ? origin : false,
          credentials: permitted,
        });
        return;
      }

      const permittedLocal = sameHost || isLocalhostOrigin(origin);
      cb(null, {
        origin: permittedLocal ? origin : false,
        credentials: permittedLocal,
      });
    })
  );

  app.use(express.json({ limit: '5mb' }));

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
    const secrets = [opts.config.geminiApiKey, opts.config.databaseUrl, opts.config.sessionSecret].filter(Boolean);
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: redactSensitiveText(err.message, secrets),
        code: err.code,
      });
      return;
    }
    const rawMsg = err instanceof Error ? err.message : 'Internal server error';
    const safeMsg = redactSensitiveText(rawMsg, secrets);
    console.error('[api] Unhandled error:', safeMsg);
    res.status(500).json({
      error: isProduction ? 'Internal server error' : safeMsg,
      code: 'INTERNAL_ERROR',
    });
  });

  return app;
}
