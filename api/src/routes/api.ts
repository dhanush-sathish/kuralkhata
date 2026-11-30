import express from 'express';
import type pg from 'pg';
import type { AppConfig } from '../config.js';
import { resetDemoData } from '../db/seed.js';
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
  query_customer_balance,
  undo_entry,
} from '../services/ledger.js';
import {
  GEMINI_TRANSCRIBE_MODEL,
  probeGeminiHealth,
  transcribeAudioWithGemini,
} from '../services/gemini.js';
import {
  BASIC_MODE_NOTICE,
  extractActions,
  type ParseExtractionResult,
  parseVoiceTranscriptStrict,
} from '../services/parser.js';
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

async function buildShopParseContext(
  pool: pg.Pool,
  rawPriceItems?: unknown
): Promise<ShopParseContext> {
  const customers = await list_customers('', { pool });
  const lex = loadTamilLexicon();

  const itemMap = new Map<string, ShopPriceListContextItem>();
  for (const it of lex.items) {
    itemMap.set(it.canonical.toLowerCase(), {
      canonical: it.canonical,
      tamil: it.tamil,
      unit: it.defaultUnit,
      price_inr: it.defaultPriceInr,
    });
  }

  if (Array.isArray(rawPriceItems)) {
    for (const raw of rawPriceItems) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : '';
      if (!canonical) continue;
      const tamil = typeof rec.tamil === 'string' && rec.tamil.trim() ? rec.tamil.trim() : canonical;
      const unit = typeof rec.unit === 'string' && rec.unit.trim() ? rec.unit.trim() : 'unit';
      const priceNum = Number(rec.price_inr);
      itemMap.set(canonical.toLowerCase(), {
        canonical,
        tamil,
        unit,
        price_inr: Number.isFinite(priceNum) && priceNum > 0 ? Math.round(priceNum) : 50,
      });
    }
  }

  return {
    priceListItems: Array.from(itemMap.values()),
    customerNames: customers.map((c) => ({
      name: c.name,
      name_ta: c.name_ta,
      area: c.area,
    })),
  };
}

export interface RouterDeps {
  pool: pg.Pool;
  config: AppConfig;
  isReady: () => boolean;
}

export function createApiRouter(deps: RouterDeps): express.Router {
  const router = express.Router();
  const { pool, config, isReady } = deps;

  router.get('/health', async (_req, res) => {
    if (!isReady()) {
      res.status(503).json({ status: 'starting', db: 'initializing' });
      return;
    }
    try {
      await pool.query('SELECT 1');
      const geminiProbe = await probeGeminiHealth({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
      });
      res.json({
        status: 'ok',
        db: 'connected',
        provider: config.dbProvider,
        gemini_key_set: geminiProbe.key_set,
        gemini_model: config.geminiModel,
        gemini_live_model: config.geminiLiveModel,
        gemini_ok: geminiProbe.ok,
        gemini_status: geminiProbe.status,
        gemini_error: geminiProbe.error,
      });
    } catch (err) {
      res.status(503).json({
        status: 'error',
        db: 'disconnected',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/meta', (_req, res) => {
    res.json({
      shop_name: config.shopName,
      timezone: config.shopTimezone,
      db_provider: config.dbProvider,
      gemini_configured: Boolean(config.geminiApiKey),
      gemini_model: config.geminiApiKey ? config.geminiModel : null,
      gemini_live_model: config.geminiApiKey ? config.geminiLiveModel : null,
      seed_demo_data: config.seedDemoData,
      enable_demo_reset: config.enableDemoReset,
    });
  });

  router.get('/skill/lexicon', (_req, res) => {
    res.json(loadTamilLexicon());
  });

  router.get('/skill/prompt', (_req, res) => {
    res.json({ content: loadTamilSkillPrompt() });
  });

  router.put('/skill/prompt', (req, res, next) => {
    try {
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

  router.get('/dashboard', async (_req, res, next) => {
    try {
      const summary = await get_dashboard_summary({ pool, timezone: config.shopTimezone });
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  router.get('/debug/consistency', async (_req, res, next) => {
    try {
      const report = await checkLedgerConsistency({ pool, timezone: config.shopTimezone });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers', async (req, res, next) => {
    try {
      const search = typeof req.query.q === 'string' ? req.query.q : '';
      const customers = await list_customers(search, { pool });
      res.json({ customers });
    } catch (err) {
      next(err);
    }
  });

  router.post('/customers', async (req, res, next) => {
    try {
      const { name, name_ta, area, phone, notes } = req.body ?? {};
      const result = await create_customer({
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
      const id = Number(req.params.id);
      const result = await query_customer_balance(id, { pool });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/history', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const result = await get_customer_history(id, { pool });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/reminder', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const result = await generate_whatsapp_reminder(id, {
        pool,
        shop_name: config.shopName,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/entries', async (req, res, next) => {
    try {
      const ledger =
        req.query.ledger === 'general' || req.query.ledger === 'khata'
          ? req.query.ledger
          : undefined;
      const customerId = req.query.customer_id ? Number(req.query.customer_id) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const entries = await list_entries({
        pool,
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
      const { item, qty = 1, unit = 'unit', amount_inr, payment_mode, idempotency_key, notes } =
        req.body ?? {};
      const result = await log_general_ledger(item, Number(qty), unit, Number(amount_inr), payment_mode, {
        pool,
        idempotency_key,
        notes,
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/ledger/khata', async (req, res, next) => {
    try {
      const {
        customer_id,
        items_list = [],
        total_amount_inr,
        entry_type,
        payment_mode,
        idempotency_key,
        notes,
      } = req.body ?? {};
      const result = await log_customer_khata(
        Number(customer_id),
        items_list,
        Number(total_amount_inr),
        entry_type,
        {
          pool,
          payment_mode,
          idempotency_key,
          notes,
        }
      );
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/ledger/undo', async (req, res, next) => {
    try {
      const { entry_id, idempotency_key } = req.body ?? {};
      const result = await undo_entry(
        entry_id !== undefined ? Number(entry_id) : undefined,
        { pool, idempotency_key }
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/transcribe', async (req, res, next) => {
    try {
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
      if (!config.geminiApiKey) {
        res.status(503).json({
          ok: false,
          transcript: null,
          model: GEMINI_TRANSCRIBE_MODEL,
          notice: BASIC_MODE_NOTICE,
          error: 'GEMINI_API_KEY is not set',
        });
        return;
      }

      const transcript = await transcribeAudioWithGemini({
        apiKey: config.geminiApiKey,
        audioBase64,
        audioMimeType,
      });
      res.json({
        ok: true,
        transcript,
        model: GEMINI_TRANSCRIBE_MODEL,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/voice-parse', async (req, res, next) => {
    try {
      const { text, audio_base64, audio_mime_type, price_items } = req.body ?? {};
      const textStr = typeof text === 'string' ? text : '';
      const audioBase64 = typeof audio_base64 === 'string' && audio_base64.trim() ? audio_base64.trim() : undefined;
      const audioMimeType =
        typeof audio_mime_type === 'string' && audio_mime_type.trim()
          ? audio_mime_type.trim()
          : undefined;

      if (!textStr.trim() && !(audioBase64 && audioMimeType)) {
        throw new AppError('text or audio is required for /api/voice-parse');
      }

      const shopContext = await buildShopParseContext(pool, price_items);
      const result = await parseVoiceTranscriptStrict(textStr, config, undefined, {
        audioBase64,
        audioMimeType,
        shopContext,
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
      const { text, audio_base64, audio_mime_type, price_items, stt_confidence, context } = req.body ?? {};
      const textStr = typeof text === 'string' ? text : '';
      const audioBase64 = typeof audio_base64 === 'string' && audio_base64.trim() ? audio_base64.trim() : undefined;
      const audioMimeType =
        typeof audio_mime_type === 'string' && audio_mime_type.trim()
          ? audio_mime_type.trim()
          : undefined;

      if (!textStr.trim() && !(audioBase64 && audioMimeType)) {
        throw new AppError('text or audio is required for /api/parse');
      }

      const incomingPending = (context?.pending as PendingClarification | undefined) ?? null;
      const isCancelReply = /^(illa|vendam|no|cancel|stop|இல்லை|வேண்டாம்)$/i.test(textStr.trim());
      const isGeminiClarificationFollowup =
        incomingPending?.reason === 'gemini_clarification' && !isCancelReply;

      const effectivePending = isGeminiClarificationFollowup ? null : incomingPending;
      const textForExtract = isGeminiClarificationFollowup
        ? `${incomingPending?.draft?.raw_clause || ''} ${textStr}`.trim()
        : textStr;

      let extraction: ParseExtractionResult;
      if (effectivePending) {
        extraction = {
          actions: [],
          cancellations: [],
          parser_mode: 'rules',
          notice: config.geminiApiKey ? null : BASIC_MODE_NOTICE,
        };
      } else {
        const shopContext = await buildShopParseContext(pool, price_items);
        extraction = await extractActions(textForExtract, config, undefined, {
          audioBase64,
          audioMimeType,
          shopContext,
        });
      }

      const resolvedTranscript =
        extraction.strict?.transcript ?? (textForExtract.trim() || null);

      const resolved = await resolveActions({
        pool,
        shopName: config.shopName,
        drafts: extraction.actions,
        cancellations: extraction.cancellations,
        sttConfidence: typeof stt_confidence === 'number' ? stt_confidence : undefined,
        pendingContext: effectivePending,
        rawText: textForExtract,
        transcript: resolvedTranscript,
        parserMode: extraction.parser_mode,
        notice: extraction.notice,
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
        entry?: unknown;
        error?: string;
      }> = [];

      for (const action of actions) {
        try {
          if (action.intent === 'general_sale') {
            const firstItem = action.items?.[0] ?? { item: 'groceries', qty: 1, unit: 'unit' };
            const saved = await log_general_ledger(
              firstItem.item,
              firstItem.qty,
              firstItem.unit,
              Number(action.amount_inr),
              (action.payment_mode === 'upi' ? 'upi' : 'cash') as 'cash' | 'upi',
              {
                pool,
                idempotency_key: action.idempotency_key,
                items: action.items && action.items.length > 0 ? action.items : undefined,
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
              balance_inr: created.customer.balance_inr,
              entry: created.customer,
            });
          } else if (action.intent === 'khata_credit' || action.intent === 'khata_repayment') {
            let targetCustomerId = Number(action.customer_id);
            if (
              action.intent === 'khata_credit' &&
              action.is_new_customer &&
              (!Number.isFinite(targetCustomerId) || targetCustomerId <= 0) &&
              action.customer_name
            ) {
              const created = await create_customer({
                name: String(action.customer_name),
                name_ta: action.customer_name_ta ?? undefined,
                area: action.customer_area ?? undefined,
                pool,
              });
              targetCustomerId = created.customer.id;
            }
            const saved = await log_customer_khata(
              targetCustomerId,
              action.items ?? [],
              Number(action.amount_inr),
              action.intent === 'khata_credit' ? 'credit' : 'repayment',
              {
                pool,
                payment_mode: action.payment_mode === 'upi' ? 'upi' : 'cash',
                idempotency_key: action.idempotency_key,
              }
            );
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              duplicate: saved.duplicate,
              message_ta: saved.message_ta,
              message_en: saved.message_en,
              balance_inr: saved.balance_inr,
              entry: saved.entry,
            });
          } else if (action.intent === 'undo') {
            const targetId = (action as ResolvedAction & { target_entry_id?: number })
              .target_entry_id;
            const undone = await undo_entry(targetId, {
              pool,
              idempotency_key: action.idempotency_key,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              duplicate: undone.duplicate,
              message_ta: undone.message_ta,
              message_en: undone.message_en,
              balance_inr: undone.customer_balance_inr,
              entry: undone.reversal_entry,
            });
          } else if (action.intent === 'balance_query') {
            const bal = await query_customer_balance(Number(action.customer_id), { pool });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              message_ta: bal.message_ta,
              message_en: bal.message_en,
              balance_inr: bal.balance_inr,
            });
          } else if (action.intent === 'whatsapp_reminder') {
            const rem = await generate_whatsapp_reminder(Number(action.customer_id), {
              pool,
              shop_name: config.shopName,
            });
            results.push({
              action_index: action.action_index,
              intent: action.intent,
              ok: true,
              message_ta: rem.message_ta,
              message_en: rem.message_en,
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

  router.post('/demo/reset', async (_req, res, next) => {
    try {
      if (!config.enableDemoReset) {
        throw new AppError('Demo reset is disabled (ENABLE_DEMO_RESET=false).', 403, 'FORBIDDEN');
      }
      await resetDemoData(pool, config.shopTimezone);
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
