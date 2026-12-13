import express from 'express';
import type pg from 'pg';
import { redactSensitiveText, type AppConfig, type StorageMode } from '../config.js';
import { resetDemoData } from '../db/seed.js';
import {
  clearSessionCookie,
  extractSessionTokenFromRequest,
  findShopByCode,
  issueShopSessionToken,
  setSessionCookie,
  verifyShopPasscode,
  verifyShopPinHash,
  verifyShopSessionToken,
  type ShopSessionClaims,
} from '../services/auth.js';
import {
  parseBrandCorrectionUtterance,
  resolveReplacementTargetLine,
  type OpenBillLineRef,
} from '../services/brandCorrection.js';
import {
  addCatalogAlias,
  createCatalogItemWithAlias,
  deleteCatalogItem,
  importCatalogPrices,
  listCatalogAuditLog,
  listCatalogItems,
  matchCatalogCandidates,
  recordCatalogAudit,
  updateCatalogItem,
  type CatalogItemRecord,
} from '../services/catalog.js';
import {
  cancelConfirmationDraft,
  commitConfirmationDraft,
  createConfirmationDraft,
  lookupOperationResult,
  type CreateDraftInput,
} from '../services/drafts.js';
import {
  probeGeminiHealth,
  transcribeAudioWithGemini,
  verifyVoiceModelsHealth,
} from '../services/gemini.js';
import {
  AppError,
  checkLedgerConsistency,
  create_customer,
  generate_whatsapp_reminder,
  get_customer_history,
  get_dashboard_summary,
  list_customers,
  list_entries,
  log_customer_khata,
  log_general_ledger,
  log_new_customer_and_khata_credit,
  query_customer_balance,
  undo_entry,
} from '../services/ledger.js';
import {
  BASIC_MODE_NOTICE,
  extractActions,
  type ParseExtractionResult,
  parseVoiceTranscriptStrict,
} from '../services/parser.js';
import { quoteBillDraft, type PricedLineInput } from '../services/pricing.js';
import { resolveActions } from '../services/resolver.js';
import {
  loadTamilLexicon,
  loadTamilSkillPrompt,
  saveTamilSkillPrompt,
} from '../services/skillLoader.js';
import type {
  PendingClarification,
  ResolvedAction,
  ShopParseContext,
  ShopPriceListContextItem,
} from '../types.js';
import { formatInr } from '../utils/format.js';

const MAX_AUDIO_BASE64_CHARS = 3_500_000; // ~2.6 MB raw audio cap
const VOICE_RATE_WINDOW_MS = 60_000;
const VOICE_RATE_MAX_REQUESTS = 40;

interface ShopRequestContext {
  shopId: string;
  shopCode: string;
  shopName: string;
  authSource: 'bearer' | 'cookie' | 'none';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      shopCtx?: ShopRequestContext;
    }
  }
}

async function buildShopParseContext(
  pool: pg.Pool,
  shopId: string
): Promise<{ shopContext: ShopParseContext; catalogItems: CatalogItemRecord[] }> {
  const [customers, catalogItems] = await Promise.all([
    list_customers('', { pool, shop_id: shopId }),
    listCatalogItems(pool, shopId),
  ]);

  // Server-owned catalog is the sole source of truth for prices.
  const priceListItems: ShopPriceListContextItem[] = catalogItems.map((it) => ({
    canonical: it.name_en,
    tamil: it.name_ta,
    unit: it.unit,
    price_inr:
      typeof it.default_price_paise === 'number' && it.default_price_paise > 0
        ? it.default_price_paise / 100
        : it.default_price_inr ?? 0,
    aliases: it.aliases.map((a) => a.alias),
  }));

  return {
    catalogItems,
    shopContext: {
      priceListItems,
      customerNames: customers.map((c) => ({
        name: c.name,
        name_ta: c.name_ta,
        area: c.area,
      })),
    },
  };
}

export interface RouterDeps {
  pool: pg.Pool;
  config: AppConfig;
  isReady: () => boolean;
  storageMode?: StorageMode;
  dbError?: string | null;
}

export function createApiRouter(deps: RouterDeps): express.Router {
  const router = express.Router();
  const { pool, config, isReady } = deps;
  const storageMode: StorageMode = deps.storageMode ?? 'postgres';
  const dbError = deps.dbError ?? null;
  const writesBlocked = storageMode === 'postgres_unavailable';

  const configuredPin = config.shopPin || config.shopPasscode;

  // Per-IP+shop sliding-window voice rate limiter
  const voiceRateHits = new Map<string, number[]>();
  const voiceRateMaxRequests = config.isProduction ? VOICE_RATE_MAX_REQUESTS : 300;
  const enforceVoiceRateLimit = (req: express.Request) => {
    const key = `${req.shopCtx?.shopId ?? config.shopId}:${req.ip || 'local'}`;
    const now = Date.now();
    const recent = (voiceRateHits.get(key) ?? []).filter((t) => now - t < VOICE_RATE_WINDOW_MS);
    if (recent.length >= voiceRateMaxRequests) {
      throw new AppError(
        'Too many voice requests right now. Please pause a few seconds and try again.',
        429,
        'RATE_LIMITED'
      );
    }
    recent.push(now);
    voiceRateHits.set(key, recent);
  };

  const enforceAudioSizeCap = (audioBase64?: string) => {
    if (audioBase64 && audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      throw new AppError(
        'Audio recording is too large. Please keep each voice clip under 60 seconds.',
        413,
        'AUDIO_TOO_LARGE'
      );
    }
  };

  const requireWritableStorage = () => {
    if (writesBlocked) {
      throw new AppError(
        dbError || 'PostgreSQL database is unavailable. Writes are blocked.',
        503,
        'DB_UNAVAILABLE'
      );
    }
  };

  const getShopCtx = (req: express.Request): ShopRequestContext =>
    req.shopCtx ?? {
      shopId: config.shopId,
      shopCode: config.shopCode,
      shopName: config.shopName,
      authSource: 'none',
    };

  router.get('/health', async (_req, res) => {
    if (!isReady()) {
      res.status(503).json({ status: 'starting', db: 'initializing' });
      return;
    }
    if (storageMode === 'postgres_unavailable') {
      res.status(503).json({
        status: 'degraded',
        db: 'unavailable',
        storage_mode: storageMode,
        writes_blocked: true,
        db_error: dbError,
        provider: config.dbProvider,
        shop_id: config.shopId,
        gemini_key_set: Boolean(config.geminiApiKey),
        gemini_model: config.geminiParseModel,
        gemini_transcribe_model: config.geminiTranscribeModel,
        gemini_live_model: config.geminiLiveModel,
      });
      return;
    }
    try {
      await pool.query('SELECT 1');
      const geminiProbe = await probeGeminiHealth({
        apiKey: config.geminiApiKey,
        model: config.geminiParseModel,
      });
      res.json({
        status: 'ok',
        db: storageMode === 'volatile_demo' ? 'volatile_demo' : 'connected',
        storage_mode: storageMode,
        writes_blocked: false,
        db_error: null,
        provider: config.dbProvider,
        shop_id: config.shopId,
        gemini_key_set: geminiProbe.key_set,
        gemini_model: config.geminiParseModel,
        gemini_transcribe_model: config.geminiTranscribeModel,
        gemini_live_model: config.geminiLiveModel,
        gemini_ok: geminiProbe.ok,
        gemini_status: geminiProbe.status,
        gemini_error: geminiProbe.error,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(503).json({
        status: 'error',
        db: 'disconnected',
        storage_mode: storageMode,
        writes_blocked: true,
        error: redactSensitiveText(msg, [config.databaseUrl, config.geminiApiKey]),
      });
    }
  });

  router.get('/health/voice', async (req, res, next) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const report = await verifyVoiceModelsHealth(config, { refresh });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  router.get('/meta', (req, res) => {
    const extracted = extractSessionTokenFromRequest(req.headers);
    const claims = verifyShopSessionToken(extracted.token, config, { allowAnyShop: true });
    res.json({
      shop_id: claims?.shop_id ?? config.shopId,
      shop_code: claims?.shop_code ?? config.shopCode,
      shop_name: claims?.shop_name ?? config.shopName,
      timezone: config.shopTimezone,
      db_provider: config.dbProvider,
      storage_mode: storageMode,
      is_demo_storage: storageMode === 'volatile_demo',
      writes_blocked: writesBlocked,
      db_error: dbError,
      auth_required: Boolean(configuredPin),
      public_shop_mode: config.publicShopMode,
      is_production: config.isProduction,
      gemini_configured: Boolean(config.geminiApiKey),
      gemini_model: config.geminiParseModel,
      gemini_transcribe_model: config.geminiTranscribeModel,
      gemini_live_model: config.geminiLiveModel,
      seed_demo_data: config.seedDemoData,
      enable_demo_reset: config.enableDemoReset,
    });
  });

  router.post('/auth/login', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        shop_code?: unknown;
        pin?: unknown;
        passcode?: unknown;
      };
      const providedCode = typeof body.shop_code === 'string' ? body.shop_code.trim() : '';
      const providedPin =
        typeof body.pin === 'string' && body.pin
          ? body.pin
          : typeof body.passcode === 'string'
            ? body.passcode
            : '';

      // If shop_code is supplied, look up the shop in the `shops` table first
      if (providedCode) {
        const shop = await findShopByCode(pool, providedCode);
        if (!shop) {
          res.status(401).json({
            ok: false,
            error: 'Invalid shop code or PIN.',
            code: 'INVALID_CREDENTIALS',
          });
          return;
        }
        if (shop.pin_hash) {
          if (!verifyShopPinHash(providedPin, shop.pin_hash)) {
            res.status(401).json({
              ok: false,
              error: 'Invalid shop code or PIN.',
              code: 'INVALID_CREDENTIALS',
            });
            return;
          }
        } else if (configuredPin && !verifyShopPasscode(providedPin, configuredPin)) {
          res.status(401).json({
            ok: false,
            error: 'Invalid shop code or PIN.',
            code: 'INVALID_CREDENTIALS',
          });
          return;
        }

        const { token, claims } = issueShopSessionToken({
          shopId: shop.id,
          shopCode: shop.code,
          shopName: shop.name,
          sessionSecret: config.sessionSecret,
        });
        setSessionCookie(req, res, token);
        res.json({
          ok: true,
          auth_required: Boolean(shop.pin_hash || configuredPin),
          shop_id: claims.shop_id,
          shop_code: claims.shop_code,
          shop_name: claims.shop_name,
          token,
          expires_at: claims.exp,
        });
        return;
      }

      if (!configuredPin) {
        res.json({
          ok: true,
          auth_required: false,
          shop_id: config.shopId,
          shop_code: config.shopCode,
          shop_name: config.shopName,
          token: null,
          expires_at: null,
        });
        return;
      }

      if (!verifyShopPasscode(providedPin, configuredPin)) {
        res.status(401).json({
          ok: false,
          error: 'Invalid shop PIN.',
          code: 'INVALID_PASSCODE',
        });
        return;
      }

      const { token, claims } = issueShopSessionToken({
        shopId: config.shopId,
        shopCode: config.shopCode,
        shopName: config.shopName,
        sessionSecret: config.sessionSecret,
      });
      setSessionCookie(req, res, token);
      res.json({
        ok: true,
        auth_required: true,
        shop_id: claims.shop_id,
        shop_code: claims.shop_code,
        shop_name: claims.shop_name,
        token,
        expires_at: claims.exp,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  router.get('/auth/session', (req, res) => {
    const extracted = extractSessionTokenFromRequest(req.headers);
    const claims = verifyShopSessionToken(extracted.token, config, { allowAnyShop: true });
    if (!configuredPin && !claims) {
      res.json({
        authenticated: true,
        auth_required: false,
        shop_id: config.shopId,
        shop_code: config.shopCode,
        shop_name: config.shopName,
      });
      return;
    }
    if (!claims) {
      res.status(401).json({
        authenticated: false,
        auth_required: true,
        error: 'Authentication required.',
        code: 'UNAUTHORIZED',
      });
      return;
    }
    res.json({
      authenticated: true,
      auth_required: Boolean(configuredPin),
      shop_id: claims.shop_id,
      shop_code: claims.shop_code,
      shop_name: claims.shop_name,
      expires_at: claims.exp,
    });
  });

  // Session + Shop Scoping + Cookie CSRF middleware on all operational routes
  router.use((req, res, next) => {
    const extracted = extractSessionTokenFromRequest(req.headers);
    const claims: ShopSessionClaims | null = verifyShopSessionToken(extracted.token, config, {
      allowAnyShop: true,
    });

    if (configuredPin && !claims) {
      res.status(401).json({
        error: 'Shop sign-in required.',
        code: 'UNAUTHORIZED',
      });
      return;
    }

    // CSRF protection when authenticating via HttpOnly cookie on state-changing methods
    if (
      extracted.source === 'cookie' &&
      claims &&
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.method === 'PATCH')
    ) {
      const hasCustomHeader = Boolean(req.header('x-requested-with'));
      const origin = req.header('origin');
      const host = req.header('host');
      let sameOrigin = false;
      if (origin && host) {
        try {
          sameOrigin = new URL(origin).host === host || config.allowedOrigins.includes(origin);
        } catch {
          sameOrigin = false;
        }
      }
      if (!hasCustomHeader && !sameOrigin) {
        res.status(403).json({
          error: 'CSRF check failed for cookie-authenticated request.',
          code: 'CSRF_FORBIDDEN',
        });
        return;
      }
    }

    req.shopCtx = claims
      ? {
          shopId: claims.shop_id,
          shopCode: claims.shop_code,
          shopName: claims.shop_name,
          authSource: extracted.source ?? 'bearer',
        }
      : {
          shopId: config.shopId,
          shopCode: config.shopCode,
          shopName: config.shopName,
          authSource: 'none',
        };
    next();
  });

  router.get('/skill/lexicon', (_req, res) => {
    res.json(loadTamilLexicon());
  });

  router.get('/skill/prompt', (_req, res) => {
    res.json({ content: loadTamilSkillPrompt() });
  });

  router.put('/skill/prompt', (req, res, next) => {
    try {
      requireWritableStorage();
      if (config.isProduction || config.publicShopMode) {
        throw new AppError(
          'Editing skill prompt is disabled in production.',
          403,
          'FORBIDDEN'
        );
      }
      const { content } = req.body ?? {};
      if (typeof content !== 'string' || !content.trim()) {
        throw new AppError('content is required for /api/skill/prompt');
      }
      const result = saveTamilSkillPrompt(content);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // ---- Server-owned per-shop Catalog CRUD ----

  router.get('/catalog', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const items = await listCatalogItems(pool, shopId);
      res.json({ items });
    } catch (err) {
      next(err);
    }
  });

  router.get('/catalog/audit', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const entries = await listCatalogAuditLog(pool, shopId, Number.isFinite(limit) ? limit : 50);
      res.json({ entries });
    } catch (err) {
      next(err);
    }
  });

  router.post('/catalog/alias', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const body = (req.body ?? {}) as Record<string, unknown>;

      if (body.new_item && typeof body.new_item === 'object') {
        const spec = body.new_item as Record<string, unknown>;
        const nameEn = typeof spec.name_en === 'string' ? spec.name_en.trim() : '';
        if (!nameEn) {
          throw new AppError('new_item.name_en is required for /api/catalog/alias');
        }
        const nameTa = typeof spec.name_ta === 'string' ? spec.name_ta.trim() : undefined;
        const unit = typeof spec.unit === 'string' ? spec.unit.trim() : undefined;
        const alias = typeof spec.alias === 'string' ? spec.alias.trim() : undefined;
        const rawPricePaise = spec.default_price_paise;
        const rawPriceInr = spec.default_price_inr;
        const defaultPricePaise =
          rawPricePaise !== undefined && rawPricePaise !== null && Number.isFinite(Number(rawPricePaise)) && Number(rawPricePaise) > 0
            ? Math.round(Number(rawPricePaise))
            : null;
        const defaultPriceInr =
          defaultPricePaise === null && rawPriceInr !== undefined && rawPriceInr !== null && Number.isFinite(Number(rawPriceInr)) && Number(rawPriceInr) > 0
            ? Number(rawPriceInr)
            : null;
        const packSizeMilli =
          spec.pack_size_milli !== undefined &&
          spec.pack_size_milli !== null &&
          Number.isFinite(Number(spec.pack_size_milli)) &&
          Number(spec.pack_size_milli) > 0
            ? Math.round(Number(spec.pack_size_milli))
            : null;

        const result = await createCatalogItemWithAlias(pool, {
          shop_id: shopId,
          name_en: nameEn,
          name_ta: nameTa,
          unit,
          default_price_paise: defaultPricePaise,
          default_price_inr: defaultPriceInr,
          pack_size_milli: packSizeMilli,
          alias,
        });
        res.status(result.created ? 201 : 200).json({ ok: true, ...result });
        return;
      }

      const itemId = Number(body.item_id);
      const alias = typeof body.alias === 'string' ? body.alias.trim() : '';
      const source = body.source === 'seed' ? 'seed' : 'learned';
      if (!Number.isInteger(itemId) || itemId <= 0 || !alias) {
        throw new AppError(
          'Valid item_id and alias (or new_item) are required for /api/catalog/alias'
        );
      }

      const result = await addCatalogAlias(pool, itemId, alias, source, shopId);
      if (!result) {
        res.status(404).json({ error: `Catalog item #${itemId} not found.` });
        return;
      }
      res.status(result.created ? 201 : 200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.put('/catalog/:id', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const itemId = Number(req.params.id);
      if (!Number.isInteger(itemId) || itemId <= 0) {
        throw new AppError('Valid catalog item id is required.', 400, 'INVALID_ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const updated = await updateCatalogItem(pool, shopId, itemId, {
        name_ta: typeof body.name_ta === 'string' ? body.name_ta : undefined,
        name_en: typeof body.name_en === 'string' ? body.name_en : undefined,
        unit: typeof body.unit === 'string' ? body.unit : undefined,
        default_price_paise:
          body.default_price_paise === null
            ? null
            : typeof body.default_price_paise === 'number'
              ? body.default_price_paise
              : undefined,
        default_price_inr:
          body.default_price_inr === null
            ? null
            : typeof body.default_price_inr === 'number'
              ? body.default_price_inr
              : undefined,
        pack_size_milli:
          body.pack_size_milli === null
            ? null
            : typeof body.pack_size_milli === 'number'
              ? body.pack_size_milli
              : undefined,
      });
      if (!updated) {
        res.status(404).json({ error: `Catalog item #${itemId} not found.` });
        return;
      }
      await recordCatalogAudit(pool, {
        shop_id: shopId,
        catalog_item_id: updated.id,
        action: 'update_price',
        actor: 'shopkeeper_ui',
        new_price_paise: updated.default_price_paise ?? null,
        unit: updated.unit,
      });
      res.json({ ok: true, item: updated });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/catalog/:id', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const itemId = Number(req.params.id);
      if (!Number.isInteger(itemId) || itemId <= 0) {
        throw new AppError('Valid catalog item id is required.', 400, 'INVALID_ID');
      }
      const deleted = await deleteCatalogItem(pool, shopId, itemId);
      if (!deleted) {
        res.status(404).json({ error: `Catalog item #${itemId} not found.` });
        return;
      }
      res.json({ ok: true, deleted: true, id: itemId });
    } catch (err) {
      next(err);
    }
  });

  router.post('/catalog/import', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
      if (entries.length === 0) {
        throw new AppError('entries array is required for /api/catalog/import');
      }
      const result = await importCatalogPrices(pool, shopId, entries);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // ---- Server-Priced Confirmation Drafts & Idempotent Commit ----

  router.post('/drafts/quote', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const rawItems = Array.isArray(req.body?.items) ? (req.body.items as PricedLineInput[]) : [];
      const catalog = await listCatalogItems(pool, shopId);
      const quote = quoteBillDraft(rawItems, catalog);
      res.json(quote);
    } catch (err) {
      next(err);
    }
  });

  router.post('/drafts', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const body = (req.body ?? {}) as CreateDraftInput;
      const draft = await createConfirmationDraft(pool, shopId, body);
      res.status(201).json({ ok: true, draft });
    } catch (err) {
      next(err);
    }
  });

  router.post('/drafts/:id/commit', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const draftId = String(req.params.id || '').trim();
      const { version, operation_id } = (req.body ?? {}) as {
        version?: unknown;
        operation_id?: unknown;
      };
      const result = await commitConfirmationDraft(pool, shopId, {
        draft_id: draftId,
        version: Number(version),
        operation_id: typeof operation_id === 'string' ? operation_id : '',
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.post('/drafts/:id/cancel', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const draftId = String(req.params.id || '').trim();
      const result = await cancelConfirmationDraft(pool, shopId, draftId);
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  router.get('/operations/:operationId', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const opId = String(req.params.operationId || '').trim();
      const lookup = await lookupOperationResult(pool, shopId, opId);
      res.json(lookup);
    } catch (err) {
      next(err);
    }
  });

  // ---- Dashboard, Customers & Ledger ----

  router.get('/dashboard', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const summary = await get_dashboard_summary({
        pool,
        shop_id: shopId,
        timezone: config.shopTimezone,
      });
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  router.get('/debug/consistency', async (req, res, next) => {
    try {
      if (config.isProduction || config.publicShopMode) {
        throw new AppError('Debug route is disabled in production.', 403, 'FORBIDDEN');
      }
      const { shopId } = getShopCtx(req);
      const report = await checkLedgerConsistency({
        pool,
        shop_id: shopId,
        timezone: config.shopTimezone,
      });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const search = typeof req.query.q === 'string' ? req.query.q : '';
      const customers = await list_customers(search, { pool, shop_id: shopId });
      res.json({ customers });
    } catch (err) {
      next(err);
    }
  });

  router.post('/customers', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const { name, name_ta, area, phone, notes } = req.body ?? {};
      const result = await create_customer({
        shop_id: shopId,
        name: typeof name === 'string' ? name : '',
        name_ta: typeof name_ta === 'string' ? name_ta : undefined,
        area: typeof area === 'string' ? area : undefined,
        phone: typeof phone === 'string' ? phone : undefined,
        notes: typeof notes === 'string' ? notes : undefined,
        pool,
      });
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/balance', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const id = Number(req.params.id);
      const result = await query_customer_balance(id, { pool, shop_id: shopId });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/history', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const id = Number(req.params.id);
      const result = await get_customer_history(id, { pool, shop_id: shopId });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/reminder', async (req, res, next) => {
    try {
      const { shopId, shopName } = getShopCtx(req);
      const id = Number(req.params.id);
      const result = await generate_whatsapp_reminder(id, {
        pool,
        shop_id: shopId,
        shop_name: shopName,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/entries', async (req, res, next) => {
    try {
      const { shopId } = getShopCtx(req);
      const ledger =
        req.query.ledger === 'general' || req.query.ledger === 'khata'
          ? req.query.ledger
          : undefined;
      const customerId = req.query.customer_id ? Number(req.query.customer_id) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const entries = await list_entries({
        pool,
        shop_id: shopId,
        ledger,
        customer_id: Number.isInteger(customerId) ? customerId : undefined,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      res.json({ entries });
    } catch (err) {
      next(err);
    }
  });

  router.post('/ledger/general', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const {
        item,
        qty = 1,
        unit = 'unit',
        amount_inr,
        amount_paise,
        payment_mode,
        idempotency_key,
        notes,
        items,
      } = req.body ?? {};
      const result = await log_general_ledger(
        item,
        Number(qty),
        unit,
        Number(amount_inr ?? 0),
        payment_mode,
        {
          pool,
          shop_id: shopId,
          idempotency_key,
          notes,
          items: Array.isArray(items) ? items : undefined,
          amount_paise:
            typeof amount_paise === 'number' && Number.isSafeInteger(amount_paise)
              ? amount_paise
              : undefined,
        }
      );
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/ledger/khata', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const {
        customer_id,
        items_list = [],
        total_amount_inr,
        amount_paise,
        entry_type,
        payment_mode,
        idempotency_key,
        notes,
      } = req.body ?? {};
      const result = await log_customer_khata(
        Number(customer_id),
        items_list,
        Number(total_amount_inr ?? 0),
        entry_type,
        {
          pool,
          shop_id: shopId,
          payment_mode,
          idempotency_key,
          notes,
          amount_paise:
            typeof amount_paise === 'number' && Number.isSafeInteger(amount_paise)
              ? amount_paise
              : undefined,
        }
      );
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/ledger/undo', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId } = getShopCtx(req);
      const { entry_id, idempotency_key } = req.body ?? {};
      const result = await undo_entry(
        entry_id !== undefined && entry_id !== null ? Number(entry_id) : undefined,
        { pool, shop_id: shopId, idempotency_key }
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ---- Voice Transcribe & Parse ----

  router.post('/transcribe', async (req, res, next) => {
    try {
      enforceVoiceRateLimit(req);
      const { audio_base64, audio_mime_type } = req.body ?? {};
      const audioBase64 =
        typeof audio_base64 === 'string' && audio_base64.trim() ? audio_base64.trim() : '';
      const audioMimeType =
        typeof audio_mime_type === 'string' && audio_mime_type.trim()
          ? audio_mime_type.trim()
          : '';

      if (!audioBase64 || !audioMimeType) {
        throw new AppError('audio_base64 and audio_mime_type are required for /api/transcribe');
      }
      enforceAudioSizeCap(audioBase64);

      if (!config.geminiApiKey) {
        res.status(503).json({
          ok: false,
          transcript: null,
          model: config.geminiTranscribeModel,
          notice: BASIC_MODE_NOTICE,
          error: 'Transcription unavailable (key not set).',
        });
        return;
      }

      const transcript = await transcribeAudioWithGemini({
        apiKey: config.geminiApiKey,
        model: config.geminiTranscribeModel,
        audioBase64,
        audioMimeType,
      });
      res.json({
        ok: true,
        transcript,
        model: config.geminiTranscribeModel,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/voice-parse', async (req, res, next) => {
    try {
      enforceVoiceRateLimit(req);
      const { shopId } = getShopCtx(req);
      const { text, audio_base64, audio_mime_type } = req.body ?? {};
      const textStr = typeof text === 'string' ? text : '';
      const audioBase64 =
        typeof audio_base64 === 'string' && audio_base64.trim() ? audio_base64.trim() : undefined;
      const audioMimeType =
        typeof audio_mime_type === 'string' && audio_mime_type.trim()
          ? audio_mime_type.trim()
          : undefined;

      if (!textStr.trim() && !(audioBase64 && audioMimeType)) {
        throw new AppError('text or audio is required for /api/voice-parse');
      }
      enforceAudioSizeCap(audioBase64);

      const { shopContext, catalogItems } = await buildShopParseContext(pool, shopId);
      const result = await parseVoiceTranscriptStrict(textStr, config, undefined, {
        audioBase64,
        audioMimeType,
        shopContext,
        catalogItems,
      });
      res.json({
        transcript: result.strict.transcript ?? (textStr.trim() || null),
        customer_name: result.strict.customer_name,
        is_new_customer: result.strict.is_new_customer,
        items: result.strict.items,
        cancellations: result.strict.cancellations,
        payment_type: result.strict.payment_type,
        intent: result.strict.intent,
        clarification_question: result.strict.clarification_question,
        confidence: result.strict.confidence,
        parser_mode: result.parser_mode,
        notice: result.notice,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/parse', async (req, res, next) => {
    try {
      enforceVoiceRateLimit(req);
      const { shopId, shopName } = getShopCtx(req);
      const { text, audio_base64, audio_mime_type, stt_confidence, context } = req.body ?? {};
      const textStr = typeof text === 'string' ? text : '';
      const audioBase64 =
        typeof audio_base64 === 'string' && audio_base64.trim() ? audio_base64.trim() : undefined;
      const audioMimeType =
        typeof audio_mime_type === 'string' && audio_mime_type.trim()
          ? audio_mime_type.trim()
          : undefined;

      if (!textStr.trim() && !(audioBase64 && audioMimeType)) {
        throw new AppError('text or audio is required for /api/parse');
      }
      enforceAudioSizeCap(audioBase64);

      const incomingPending = (context?.pending as PendingClarification | undefined) ?? null;
      const isCancelReply = /^(illa|vendam|no|cancel|stop|இல்லை|வேண்டாம்)$/i.test(textStr.trim());
      const isGeminiClarificationFollowup =
        incomingPending?.reason === 'gemini_clarification' && !isCancelReply;

      const effectivePending = isGeminiClarificationFollowup ? null : incomingPending;
      const textForExtract = isGeminiClarificationFollowup
        ? `${incomingPending?.draft?.raw_clause || ''} ${textStr}`.trim()
        : textStr;

      const { shopContext, catalogItems } = await buildShopParseContext(pool, shopId);

      // Parse open bill lines from client context for spoken/typed brand corrections
      const rawOpenLines = Array.isArray(context?.open_bill_lines)
        ? (context.open_bill_lines as Array<Record<string, unknown>>)
        : [];
      const openBillLines: OpenBillLineRef[] = rawOpenLines
        .map((r) => ({
          id:
            typeof r.id === 'string' && r.id.trim()
              ? r.id.trim()
              : typeof r.line_id === 'string' && r.line_id.trim()
                ? r.line_id.trim()
                : '',
          item:
            typeof r.item === 'string' && r.item.trim()
              ? r.item.trim()
              : typeof r.canonical_item === 'string' && r.canonical_item.trim()
                ? r.canonical_item.trim()
                : '',
          tamil_label:
            typeof r.tamil_label === 'string' && r.tamil_label.trim()
              ? r.tamil_label.trim()
              : typeof r.name_ta === 'string' && r.name_ta.trim()
                ? r.name_ta.trim()
                : undefined,
          qty: Number(r.qty ?? r.quantity ?? 1),
          unit: typeof r.unit === 'string' && r.unit.trim() ? r.unit.trim() : 'unit',
          catalog_item_id: typeof r.catalog_item_id === 'number' ? r.catalog_item_id : null,
          price_unknown: Boolean(r.price_unknown),
        }))
        .filter((l) => l.id && l.item && Number.isFinite(l.qty) && l.qty > 0);

      const buildReplaceItemResponse = (
        targetLine: OpenBillLineRef,
        targetQuery: string,
        explicitQty: number | null,
        explicitUnit: string | null
      ) => {
        const nextQty = explicitQty ?? targetLine.qty;
        const nextUnit = explicitUnit ?? targetLine.unit;
        const matched = matchCatalogCandidates(targetQuery, catalogItems, 5);

        if (matched.tier === 'high' && matched.top) {
          const quote = quoteBillDraft(
            [
              {
                item: matched.top.item.name_en,
                qty: nextQty,
                unit: nextUnit,
                catalog_item_id: matched.top.item.id,
              },
            ],
            catalogItems
          );
          const line = quote.items[0];
          return {
            status: 'replace_item',
            parser_mode: 'rules',
            notice: config.geminiApiKey ? null : BASIC_MODE_NOTICE,
            transcript: textForExtract.trim() || null,
            message_ta: `${matched.top.item.name_ta} என மாற்றப்பட்டது.`,
            message_en: `Updated line to ${matched.top.item.name_en}.`,
            actions: [],
            cancellations: [],
            pending: null,
            replacement: {
              target_line_id: targetLine.id,
              target_item: targetLine.item,
              item: {
                ...line,
                canonical_item: line.item,
                quantity: line.qty,
                tamil_label: matched.top.item.name_ta,
                catalog_item_id: matched.top.item.id,
              },
              needs_price: Boolean(line.price_unknown),
            },
          };
        }

        // Unknown brand SKU: replace the SAME line with unpriced pending row ("விலை தேவை / Price needed")
        const unknownLine = {
          item: targetQuery,
          tamil_label: targetQuery,
          qty: nextQty,
          unit: nextUnit,
          catalog_item_id: null,
          price_unknown: true,
          amount_inr: 0,
          amount_paise: 0,
        };
        return {
          status: 'replace_item',
          parser_mode: 'rules',
          notice: config.geminiApiKey ? null : BASIC_MODE_NOTICE,
          transcript: textForExtract.trim() || null,
          message_ta: `"${targetQuery}" விலை தேவை. ஒரு ${nextUnit} விலை எவ்வளவு ரூபாய்?`,
          message_en: `"${targetQuery}" needs a price. How many rupees per ${nextUnit}?`,
          actions: [],
          cancellations: [],
          pending: {
            action_index: 0,
            reason: 'missing_price',
            draft: {
              intent: 'general_sale',
              items: [unknownLine],
              confidence: 1,
              raw_clause: textForExtract,
            },
            remaining_drafts: [],
            resolved_actions: [],
            target_item: targetQuery,
            target_line_id: targetLine.id,
            question_ta: `"${targetQuery}" (${nextQty} ${nextUnit}) விலை பட்டியலில் இல்லை. ஒரு ${nextUnit} எவ்வளவு ரூபாய்?`,
            question_en: `"${targetQuery}" is not priced yet. What is the price per ${nextUnit} in Rs?`,
            quick_replies: [
              { label: '₹15', value: '15' },
              { label: '₹20', value: '20' },
              { label: '₹30', value: '30' },
              { label: 'வேண்டாம் · Cancel', value: 'no' },
            ],
          } satisfies PendingClarification,
          replacement: {
            target_line_id: targetLine.id,
            target_item: targetLine.item,
            item: unknownLine,
            needs_price: true,
          },
        };
      };

      // Handle follow-up answer to disambiguate_line_replacement
      if (effectivePending?.reason === 'disambiguate_line_replacement') {
        if (isCancelReply) {
          res.json({
            status: 'cancelled',
            parser_mode: 'rules',
            notice: null,
            transcript: textStr.trim() || null,
            message_ta: 'மாற்றம் ரத்து செய்யப்பட்டது.',
            message_en: 'Line replacement cancelled.',
            actions: [],
            cancellations: [],
            pending: null,
          });
          return;
        }
        const candidates = effectivePending.line_candidates ?? openBillLines;
        let pickedLine: OpenBillLineRef | null = null;
        let targetQuery = effectivePending.replacement_target_query || '';
        const explicitReply = textStr.trim().match(/^replace_line:([^:]+)(?::(.+))?$/);
        if (explicitReply) {
          pickedLine = candidates.find((c) => c.id === explicitReply[1]) ?? null;
          if (explicitReply[2]?.trim()) {
            targetQuery = explicitReply[2].trim();
          }
        } else {
          const numPick = textStr.trim().match(/^#?(\d+)$/);
          if (numPick) {
            const idx = Number(numPick[1]) - 1;
            if (idx >= 0 && idx < candidates.length) {
              pickedLine = candidates[idx];
            }
          } else {
            const lowerReply = textStr.trim().toLowerCase();
            pickedLine =
              candidates.find(
                (c) =>
                  c.item.toLowerCase().includes(lowerReply) ||
                  (c.tamil_label && c.tamil_label.toLowerCase().includes(lowerReply))
              ) ?? null;
          }
        }
        if (pickedLine && targetQuery) {
          res.json(
            buildReplaceItemResponse(
              pickedLine,
              targetQuery,
              effectivePending.replacement_explicit_qty ?? null,
              effectivePending.replacement_explicit_unit ?? null
            )
          );
          return;
        }
        res.json({
          status: 'needs_clarification',
          parser_mode: 'rules',
          notice: null,
          transcript: textStr.trim() || null,
          message_ta: effectivePending.question_ta,
          message_en: effectivePending.question_en,
          actions: [],
          cancellations: [],
          pending: effectivePending,
        });
        return;
      }

      // Check for spoken/typed brand correction when open bill lines exist (including while payment mode is still unselected)
      if (
        (!effectivePending || effectivePending.reason === 'missing_payment_mode') &&
        openBillLines.length > 0 &&
        textForExtract.trim()
      ) {
        const parsedCorr = parseBrandCorrectionUtterance(textForExtract);
        if (parsedCorr) {
          const targetRes = resolveReplacementTargetLine(
            openBillLines,
            {
              sourceQuery: parsedCorr.sourceQuery,
              targetQuery: parsedCorr.targetQuery,
            },
            catalogItems
          );
          if (targetRes.status === 'resolved') {
            res.json(
              buildReplaceItemResponse(
                targetRes.line,
                parsedCorr.targetQuery,
                parsedCorr.explicitQty,
                parsedCorr.explicitUnit
              )
            );
            return;
          }
          if (targetRes.status === 'ambiguous') {
            const pendingDisambig: PendingClarification = {
              action_index: 0,
              reason: 'disambiguate_line_replacement',
              draft: {
                intent: 'general_sale',
                items: [],
                confidence: 1,
                raw_clause: textForExtract,
              },
              remaining_drafts: [],
              resolved_actions: [],
              replacement_target_query: parsedCorr.targetQuery,
              replacement_explicit_qty: parsedCorr.explicitQty,
              replacement_explicit_unit: parsedCorr.explicitUnit,
              line_candidates: targetRes.candidates.map((c) => ({
                id: c.id,
                item: c.item,
                tamil_label: c.tamil_label,
                qty: c.qty,
                unit: c.unit,
              })),
              question_ta: targetRes.question_ta,
              question_en: targetRes.question_en,
              quick_replies: [
                ...targetRes.candidates.map((c) => ({
                  label: `${c.tamil_label || c.item} (${c.qty} ${c.unit})`,
                  value: `replace_line:${c.id}:${parsedCorr.targetQuery}`,
                })),
                { label: 'வேண்டாம் · Cancel', value: 'no' },
              ],
            };
            res.json({
              status: 'needs_clarification',
              parser_mode: 'rules',
              notice: config.geminiApiKey ? null : BASIC_MODE_NOTICE,
              transcript: textForExtract.trim() || null,
              message_ta: targetRes.question_ta,
              message_en: targetRes.question_en,
              actions: [],
              cancellations: [],
              pending: pendingDisambig,
            });
            return;
          }
        }
      }

      let extraction: ParseExtractionResult;
      if (effectivePending) {
        extraction = {
          actions: [],
          cancellations: [],
          parser_mode: 'rules',
          notice: config.geminiApiKey ? null : BASIC_MODE_NOTICE,
        };
      } else {
        extraction = await extractActions(textForExtract, config, undefined, {
          audioBase64,
          audioMimeType,
          shopContext,
          catalogItems,
        });
      }

      const resolvedTranscript =
        extraction.strict?.transcript ?? (textForExtract.trim() || null);

      const audioOnlyUnavailable =
        !textForExtract.trim() &&
        Boolean(audioBase64 && audioMimeType) &&
        extraction.parser_mode === 'rules' &&
        !resolvedTranscript;

      if (audioOnlyUnavailable) {
        res.json({
          status: 'needs_repeat',
          parser_mode: 'rules',
          notice: extraction.notice ?? BASIC_MODE_NOTICE,
          message_ta:
            'குரல் பதிவு மாற்றம் இப்போது கிடைக்கவில்லை. கீழே தட்டச்சு செய்து உள்ளிடவும்.',
          message_en:
            'Audio transcription is unavailable in Basic mode. Please type your order below.',
          actions: [],
          cancellations: [],
          pending: null,
          transcript: null,
        });
        return;
      }

      const resolved = await resolveActions({
        pool,
        shopId,
        shopName,
        drafts: extraction.actions,
        cancellations: extraction.cancellations,
        sttConfidence: typeof stt_confidence === 'number' ? stt_confidence : undefined,
        pendingContext: effectivePending,
        rawText: textForExtract,
        transcript: resolvedTranscript,
        parserMode: extraction.parser_mode,
        notice: extraction.notice,
        shopContext,
        geminiConfig: config,
      });

      res.json({
        ...resolved,
        transcript: resolved.transcript ?? resolvedTranscript,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/execute', async (req, res, next) => {
    try {
      requireWritableStorage();
      const { shopId, shopName } = getShopCtx(req);
      const { actions } = (req.body ?? {}) as { actions?: ResolvedAction[] };
      if (!Array.isArray(actions) || actions.length === 0) {
        throw new AppError('actions array is required for /api/execute');
      }

      const results: Array<{
        action_index: number;
        intent: string;
        ok: boolean;
        duplicate?: boolean;
        message_ta: string;
        message_en: string;
        balance_inr?: number | null;
        balance_paise?: number | null;
        entry?: unknown;
        customer?: unknown;
        error?: string;
      }> = [];

      for (const action of actions) {
        try {
          if (action.intent === 'general_sale') {
            if (action.payment_mode !== 'cash' && action.payment_mode !== 'upi') {
              throw new AppError(
                'Cash or UPI payment mode is required for general_sale.',
                400,
                'PAYMENT_MODE_REQUIRED'
              );
            }
            const firstItem = action.items?.[0] ?? { item: 'groceries', qty: 1, unit: 'unit' };
            const saved = await log_general_ledger(
              firstItem.item,
              firstItem.qty,
              firstItem.unit,
              Number(action.amount_inr),
              action.payment_mode,
              {
                pool,
                shop_id: shopId,
                idempotency_key: action.idempotency_key,
                items: action.items && action.items.length > 0 ? action.items : undefined,
                amount_paise: action.amount_paise ?? undefined,
              }
            );
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              duplicate: saved.duplicate,
              message_ta: saved.message_ta,
              message_en: saved.message_en,
              entry: saved.entry,
            });
          } else if (action.intent === 'add_customer') {
            const created = await create_customer({
              shop_id: shopId,
              name: String(action.customer_name || ''),
              name_ta: action.customer_name_ta ?? undefined,
              area: action.customer_area ?? undefined,
              pool,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              message_ta: created.message_ta,
              message_en: created.message_en,
              balance_paise: created.customer.balance_paise,
              balance_inr: created.customer.balance_inr,
              customer: created.customer,
              entry: created.customer,
            });
          } else if (action.intent === 'khata_credit' || action.intent === 'khata_repayment') {
            const targetCustomerId = Number(action.customer_id);
            const hasCustomerId = Number.isInteger(targetCustomerId) && targetCustomerId > 0;

            if (
              action.intent === 'khata_credit' &&
              !hasCustomerId &&
              action.is_new_customer &&
              typeof action.customer_name === 'string' &&
              action.customer_name.trim()
            ) {
              const saved = await log_new_customer_and_khata_credit(
                {
                  name: action.customer_name,
                  name_ta: action.customer_name_ta ?? undefined,
                  area: action.customer_area ?? undefined,
                },
                action.items ?? [],
                Number(action.amount_inr),
                {
                  pool,
                  shop_id: shopId,
                  idempotency_key: action.idempotency_key,
                  amount_paise: action.amount_paise ?? undefined,
                }
              );
              results.push({
                action_index: action.action_index,
                intent: action.intent,
                ok: true,
                duplicate: saved.duplicate,
                message_ta: saved.message_ta,
                message_en: saved.message_en,
                balance_paise: saved.balance_paise,
                balance_inr: saved.balance_inr,
                customer: saved.customer,
                entry: saved.entry,
              });
            } else if (!hasCustomerId) {
              throw new AppError(
                'Customer selection or confirmed new customer is required for khata entry.',
                400,
                'CUSTOMER_REQUIRED'
              );
            } else {
              if (action.intent === 'khata_repayment' && action.payment_mode === 'credit') {
                throw new AppError('Repayment must use cash or upi payment mode.');
              }
              const saved = await log_customer_khata(
                targetCustomerId,
                action.items ?? [],
                Number(action.amount_inr),
                action.intent === 'khata_credit' ? 'credit' : 'repayment',
                {
                  pool,
                  shop_id: shopId,
                  payment_mode: action.payment_mode === 'upi' ? 'upi' : 'cash',
                  idempotency_key: action.idempotency_key,
                  amount_paise: action.amount_paise ?? undefined,
                }
              );
              results.push({
                action_index: action.action_index,
                intent: action.intent,
                ok: true,
                duplicate: saved.duplicate,
                message_ta: saved.message_ta,
                message_en: saved.message_en,
                balance_paise: saved.balance_paise,
                balance_inr: saved.balance_inr,
                customer: saved.customer,
                entry: saved.entry,
              });
            }
          } else if (action.intent === 'undo') {
            const targetId = action.target_entry_id;
            const undone = await undo_entry(targetId, {
              pool,
              shop_id: shopId,
              idempotency_key: action.idempotency_key,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              duplicate: undone.duplicate,
              message_ta: undone.message_ta,
              message_en: undone.message_en,
              balance_paise: undone.customer_balance_paise,
              balance_inr: undone.customer_balance_inr,
              entry: undone.reversal_entry,
            });
          } else if (action.intent === 'balance_query') {
            const bal = await query_customer_balance(Number(action.customer_id), {
              pool,
              shop_id: shopId,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              message_ta: bal.message_ta,
              message_en: bal.message_en,
              balance_paise: bal.balance_paise,
              balance_inr: bal.balance_inr,
            });
          } else if (action.intent === 'whatsapp_reminder') {
            const rem = await generate_whatsapp_reminder(Number(action.customer_id), {
              pool,
              shop_id: shopId,
              shop_name: shopName,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              message_ta: rem.message_ta,
              message_en: rem.message_en,
              balance_paise: rem.balance_paise,
              balance_inr: rem.balance_inr,
            });
          } else {
            throw new AppError(`Unsupported action intent: ${String(action.intent)}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({
            action_index: action.action_index,
            intent: action.intent,
            ok: false,
            message_ta: `பிழை: ${msg}`,
            message_en: `Error: ${msg}`,
            error: msg,
          });
        }
      }

      const allOk = results.every((r) => r.ok);
      const summaryTa = results.map((r) => r.message_ta).join(' ');
      const summaryEn = results.map((r) => r.message_en).join(' ');

      res.status(allOk ? 200 : 207).json({
        ok: allOk,
        message_ta: summaryTa || `₹${formatInr(0)}`,
        message_en: summaryEn,
        results,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/demo/reset', async (req, res, next) => {
    try {
      requireWritableStorage();
      if (!config.enableDemoReset || config.publicShopMode || config.isProduction) {
        throw new AppError(
          'Demo reset is disabled for this shop configuration.',
          403,
          'FORBIDDEN'
        );
      }
      const { shopId } = getShopCtx(req);
      await resetDemoData(pool, config.shopTimezone, shopId);
      res.json({
        ok: true,
        message_ta: 'மாதிரி தரவுகள் மீட்டமைக்கப்பட்டன.',
        message_en: 'Demo data has been reset.',
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
