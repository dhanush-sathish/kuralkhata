import type http from 'node:http';
import {
  type FunctionDeclaration,
  FunctionResponseScheduling,
  type LiveConnectParameters,
  type LiveServerMessage,
  Modality,
  type Session,
  Type,
} from '@google/genai';
import type pg from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import {
  type AppConfig,
  DEFAULT_GEMINI_LIVE_MODEL,
  redactSensitiveText,
  type StorageMode,
} from '../config.js';
import type {
  ShopParseContext,
  ShopPriceListContextItem,
  VoiceParsedCancellation,
} from '../types.js';
import {
  extractSessionTokenFromRequest,
  verifyShopSessionToken,
} from './auth.js';
import {
  listCatalogItems,
  matchCatalogCandidates,
  validateMatchItemSelection,
} from './catalog.js';
import { getGeminiLiveClient } from './gemini.js';
import {
  buildCustomerNamePair,
  findFuzzyCustomerMatches,
  generate_whatsapp_reminder,
  list_customers,
  query_customer_balance,
} from './ledger.js';
import { resolveCanonicalItemName, resolveValidUnit } from './parser.js';
import { formatPaiseInr, paiseToRoundedRupees, quoteBillDraft } from './pricing.js';
import { loadTamilSkillPrompt } from './skillLoader.js';

export const LIVE_UNAVAILABLE_MESSAGE = 'Live talk is not available right now';
const LIVE_CONNECT_TIMEOUT_MS = 10_000;
const LIVE_MAX_PAYLOAD_BYTES = 256 * 1024;
const LIVE_MAX_SESSION_MS = 10 * 60 * 1000; // 10-minute session cap
const LIVE_MAX_AUDIO_CHUNKS_PER_SEC = 60;

export type ConnectLiveFn = (params: LiveConnectParameters) => Promise<Session>;

export interface LiveBridgeDeps {
  pool: pg.Pool;
  config: AppConfig;
  connectLiveFn?: ConnectLiveFn;
  storageMode?: StorageMode;
}

/**
 * Server-validated Live tools.
 * CRITICAL SECURITY INVARIANT: There is NO `confirm_save` or money-committing tool.
 * Models can ONLY propose/edit drafts and request review; committing money requires
 * an explicit shopkeeper action in ConfirmSheet calling POST /api/drafts/:id/commit.
 */
export const LIVE_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'add_items',
    description:
      'Add one or more grocery items spoken by the shopkeeper to the live bill draft on screen. Call silently (should_confirm_now=false) while items are still being named.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        items: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              canonical_item: { type: Type.STRING },
              spoken_alias: { type: Type.STRING },
              quantity: { type: Type.NUMBER },
              unit: { type: Type.STRING },
              explicit_price_inr: { type: Type.NUMBER, nullable: true },
            },
            required: ['canonical_item', 'spoken_alias', 'quantity', 'unit'],
          },
        },
        customer_name: { type: Type.STRING, nullable: true },
        payment_type: {
          type: Type.STRING,
          enum: ['cash', 'upi', 'credit'],
          nullable: true,
        },
        should_confirm_now: {
          type: Type.BOOLEAN,
          description:
            'False (default) to stay silent while items are named; true only when shopkeeper paused and asked for the total or review.',
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'update_item_quantity',
    description:
      'Update or reduce quantity of an item already on the live bill draft (e.g. "அரிசி 250 gram குறை" or "change sugar to 2 kg").',
    parameters: {
      type: Type.OBJECT,
      properties: {
        canonical_item: { type: Type.STRING },
        mode: {
          type: Type.STRING,
          enum: ['set', 'reduce'],
        },
        quantity: { type: Type.NUMBER },
        unit: { type: Type.STRING },
      },
      required: ['canonical_item', 'mode', 'quantity', 'unit'],
    },
  },
  {
    name: 'remove_item',
    description:
      'Cancel or remove an item (or partial quantity) already on the live bill (e.g. வேண்டாம், cancel, नहीं).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        cancellations: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              canonical_item: { type: Type.STRING },
              cancel_all: { type: Type.BOOLEAN },
              quantity_to_remove: { type: Type.NUMBER, nullable: true },
              unit: { type: Type.STRING, nullable: true },
            },
            required: ['canonical_item', 'cancel_all'],
          },
        },
        should_speak: { type: Type.BOOLEAN },
      },
      required: ['cancellations'],
    },
  },
  {
    name: 'set_customer',
    description:
      'Select an existing customer for credit/khata. Checks fuzzy Tamil/Latin spelling and disambiguates same-name customers (e.g. Murugan on Kumaran Road vs Avinashi Road).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        street_or_area: { type: Type.STRING, nullable: true },
        payment_mode: {
          type: Type.STRING,
          enum: ['cash', 'upi', 'credit'],
          nullable: true,
        },
      },
      required: ['customer_name'],
    },
  },
  {
    name: 'propose_new_customer',
    description:
      'Propose a new customer draft (editable Tamil + English name, optional area, no phone required). Does NOT write to database until shopkeeper confirms.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        area: { type: Type.STRING, nullable: true },
        standalone_add: {
          type: Type.BOOLEAN,
          description: 'True only if shopkeeper asked solely to register a new customer without bill items.',
        },
      },
      required: ['customer_name'],
    },
  },
  {
    name: 'request_review',
    description:
      'Open the confirmation review card on screen showing the exact server-priced total. Never commits money — the shopkeeper taps Save to commit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        payment_type: {
          type: Type.STRING,
          enum: ['cash', 'upi', 'credit'],
          nullable: true,
        },
        customer_name: { type: Type.STRING, nullable: true },
      },
    },
  },
  {
    name: 'query_balance',
    description:
      'Fetch the exact live khata balance for an existing customer from the server database. Never guess a balance from memory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        street_or_area: { type: Type.STRING, nullable: true },
      },
      required: ['customer_name'],
    },
  },
  {
    name: 'propose_repayment',
    description:
      'Propose a khata repayment draft for an existing customer so the shopkeeper can review and tap Save in ConfirmSheet.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        street_or_area: { type: Type.STRING, nullable: true },
        amount_inr: { type: Type.NUMBER },
        payment_mode: {
          type: Type.STRING,
          enum: ['cash', 'upi'],
          nullable: true,
        },
      },
      required: ['customer_name', 'amount_inr'],
    },
  },
  {
    name: 'propose_reversal',
    description:
      'Propose reversing a specific ledger entry by its explicit entry_id. Requires explicit entry_id and opens ConfirmSheet; never executes directly.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        entry_id: { type: Type.INTEGER },
      },
      required: ['entry_id'],
    },
  },
  {
    name: 'preview_whatsapp_reminder',
    description:
      'Generate a preview of a polite Tamil/English WhatsApp payment reminder for a customer. Never auto-sends.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        street_or_area: { type: Type.STRING, nullable: true },
      },
      required: ['customer_name'],
    },
  },
  {
    name: 'match_item',
    description:
      'Match an unfamiliar or ambiguous spoken Tamil/Tanglish/English item phrase against the top catalog candidate IDs. Must only pick chosen_id from candidate_ids or return "unknown".',
    parameters: {
      type: Type.OBJECT,
      properties: {
        spoken_phrase: { type: Type.STRING },
        candidate_ids: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
        },
        chosen_id: {
          type: Type.STRING,
          description: 'Exact integer ID from candidate_ids as a string, or "unknown"',
          nullable: true,
        },
      },
      required: ['spoken_phrase', 'candidate_ids'],
    },
  },
];

export function buildLiveSystemInstruction(
  shopName: string,
  shopContext: ShopParseContext,
  lang: string = 'ta-IN'
): string {
  const skillRules = loadTamilSkillPrompt();
  const priceLines = shopContext.priceListItems
    .map((it) => `${it.canonical} (${it.tamil}, ₹${it.price_inr}/${it.unit})`)
    .join('; ');
  const custLines = shopContext.customerNames
    .map((c) => `${c.name} / ${c.name_ta} (${c.area})`)
    .join('; ');

  const preferEnglish = lang === 'en-IN';

  return [
    `You are the polite, quiet counter assistant for "${shopName}", a Tamil Nadu maligai kadai (grocery shop).`,
    'You listen continuously to live shop speech in Tamil, Tanglish, Hindi, or English.',
    '',
    'CRITICAL BEHAVIOR RULES:',
    '1. STAY QUIET while the shopkeeper and customer are chatting, greeting, or still naming items.',
    '   - Immediately update the screen bill silently via tool calls (`add_items` with should_confirm_now=false, `update_item_quantity`, `remove_item`, `set_customer`, `propose_new_customer`).',
    '   - Do NOT speak after every item or make small talk.',
    `2. SPEAK ONLY briefly (${preferEnglish ? 'short English' : 'natural spoken Tamil, under 15 words'}) in the shopkeeper's language when:`,
    '   - Asking a short clarifying question (which street for same-name customers, unknown item price, check huge quantity, or unclear item),',
    '   - Answering a customer balance query (NEVER guess balance — ALWAYS call `query_balance` first to read the exact server database balance),',
    '   - Opening review (`request_review` -> state total briefly and ask "சேமிக்கவா?" / "Ready to save?").',
    '3. POLITE ADDRESS RULE:',
    '   - Use respectful words like "அண்ணா" or "அக்கா" ONLY if the shopkeeper uses them first; otherwise keep polite, concise counter Tamil.',
    '4. ZERO COMMIT POWER:',
    '   - You CANNOT commit money or save entries. NEVER say "Saved" or "சேமிக்கப்பட்டது" until the app itself confirms.',
    '   - Cash or UPI selection only updates the draft — ALWAYS call `request_review` so the shopkeeper verifies the server-priced total and taps Save.',
    '   - Reversals require an explicit entry_id via `propose_reversal(entry_id)`.',
    '5. NEVER GUESS ITEMS OR PRICES:',
    '   - Match spoken words to the Shop Price List / Catalog. If unsure or unlisted, call `match_item` or pass the spoken word in `add_items` so the app shows options or offers "Add as new item".',
    '   - Never invent a price or default to ₹50.',
    '',
    `Shop Price List: ${priceLines}`,
    `Existing Customers: ${custLines}`,
    '',
    'Tamil Speech & Ledger Parsing Rules (from SKILL.md):',
    skillRules,
  ].join('\n');
}

function validateLiveCancellations(
  rawCancels: unknown,
  shopContext: ShopParseContext
): VoiceParsedCancellation[] {
  if (!Array.isArray(rawCancels)) return [];
  const valid: VoiceParsedCancellation[] = [];
  for (const entry of rawCancels) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const canonical = resolveCanonicalItemName(rec.canonical_item ?? rec.item, shopContext);
    if (!canonical) continue;

    const cancelAll = Boolean(rec.cancel_all);
    const unit = resolveValidUnit(rec.unit) ?? null;
    if (cancelAll) {
      valid.push({
        canonical_item: canonical,
        cancel_all: true,
        quantity_to_remove: null,
        unit,
      });
    } else {
      const rem = Number(rec.quantity_to_remove);
      if (!Number.isFinite(rem) || rem <= 0 || rem > 10_000) continue;
      valid.push({
        canonical_item: canonical,
        cancel_all: false,
        quantity_to_remove: Math.round(rem * 1000) / 1000,
        unit,
      });
    }
  }
  return valid;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachLiveWebSocketServer(
  server: http.Server,
  deps: LiveBridgeDeps
): { wss: WebSocketServer; close: () => Promise<void> } {
  const { pool, config } = deps;
  const wss = new WebSocketServer({
    server,
    path: '/api/live',
    maxPayload: LIVE_MAX_PAYLOAD_BYTES,
  });

  wss.on('connection', (clientWs, req) => {
    if (!config.geminiApiKey && !deps.connectLiveFn) {
      sendJson(clientWs, {
        type: 'error',
        code: 'KEY_NOT_SET',
        message: LIVE_UNAVAILABLE_MESSAGE,
      });
      clientWs.close(1008, LIVE_UNAVAILABLE_MESSAGE);
      return;
    }

    // Authenticate from HttpOnly cookie OR Authorization: Bearer header
    const extracted = extractSessionTokenFromRequest(req.headers);
    const headerClaims = verifyShopSessionToken(extracted.token, config, { allowAnyShop: true });
    const configuredPin = config.shopPin || config.shopPasscode;
    let authenticated = !configuredPin || Boolean(headerClaims);
    let sessionShopId = headerClaims?.shop_id || config.shopId;
    let sessionShopName = headerClaims?.shop_name || config.shopName;

    let clientClosed = false;
    let session: Session | null = null;
    let connectStarted = false;
    let shopContext: ShopParseContext = {
      priceListItems: [],
      customerNames: [],
    };
    const pendingClientMessages: Array<{ type: 'audio' | 'text'; payload: string }> = [];

    // Audio frame rate limiter (per second window)
    let audioWindowStart = Date.now();
    let audioChunksInWindow = 0;

    // Session max lifetime timer
    const maxLifetimeTimer = setTimeout(() => {
      closeWithUnavailable('Live session time limit reached.');
    }, LIVE_MAX_SESSION_MS);

    const closeWithUnavailable = (reason = LIVE_UNAVAILABLE_MESSAGE) => {
      clearTimeout(maxLifetimeTimer);
      if (!clientClosed && clientWs.readyState === WebSocket.OPEN) {
        sendJson(clientWs, {
          type: 'error',
          code: 'LIVE_UNAVAILABLE',
          message: reason,
        });
        try {
          clientWs.close(1011, reason);
        } catch {
          // ignore
        }
      }
      if (session) {
        try {
          session.close();
        } catch {
          // ignore
        }
        session = null;
      }
    };

    const loadShopCatalogContext = async () => {
      const [catalogItems, customers] = await Promise.all([
        listCatalogItems(pool, sessionShopId),
        list_customers('', { pool, shop_id: sessionShopId }),
      ]);
      const priceListItems: ShopPriceListContextItem[] = catalogItems.map((cat) => ({
        canonical: cat.name_en,
        tamil: cat.name_ta,
        unit: cat.unit,
        price_inr:
          cat.default_price_paise !== null && cat.default_price_paise !== undefined
            ? cat.default_price_paise / 100
            : cat.default_price_inr ?? 0,
        aliases: cat.aliases.map((a) => a.alias),
      }));
      shopContext = {
        priceListItems,
        customerNames: customers.map((c) => ({
          name: c.name,
          name_ta: c.name_ta,
          area: c.area,
        })),
      };
      return { catalogItems, customers };
    };

    const handleToolCall = async (
      liveSession: Session,
      call: { id?: string; name?: string; args?: Record<string, unknown> }
    ) => {
      const name = call.name || '';
      const args = (call.args && typeof call.args === 'object' ? call.args : {}) as Record<
        string,
        unknown
      >;
      let response: Record<string, unknown> = { ok: true };
      let scheduling = FunctionResponseScheduling.SILENT;

      try {
        if (name === 'match_item') {
          const spokenPhrase =
            typeof args.spoken_phrase === 'string' ? args.spoken_phrase.trim() : '';
          const catalogItems = await listCatalogItems(pool, sessionShopId);
          const matchRes = matchCatalogCandidates(spokenPhrase, catalogItems, 5);
          const suppliedIds =
            Array.isArray(args.candidate_ids) && args.candidate_ids.length > 0
              ? args.candidate_ids.filter(
                  (v): v is number => typeof v === 'number' && Number.isInteger(v)
                )
              : matchRes.candidates.map((c) => c.id);
          const hasChosen = args.chosen_id !== undefined && args.chosen_id !== null;
          const validated = hasChosen
            ? validateMatchItemSelection(args.chosen_id, suppliedIds)
            : null;
          scheduling = FunctionResponseScheduling.SILENT;
          response = {
            ok: !hasChosen || validated !== null,
            rejected_invalid_id: hasChosen && validated === null,
            spoken_phrase: spokenPhrase,
            tier: matchRes.tier,
            chosen_id: validated,
            candidates: matchRes.candidates.map((c) => ({
              id: c.item.id,
              name_en: c.item.name_en,
              name_ta: c.item.name_ta,
              unit: c.item.unit,
              score: c.score,
            })),
          };
        } else if (name === 'add_items') {
          const catalogItems = await listCatalogItems(pool, sessionShopId);
          const rawList = Array.isArray(args.items) ? args.items : [];
          const quoteInputs: Array<{
            item: string;
            spoken_alias: string;
            qty: number;
            unit: string;
            catalog_item_id?: number;
            explicit_price_inr?: number | null;
            explicit_price?: boolean;
          }> = [];
          const uncertainList: Array<{
            spoken_phrase: string;
            quantity: number;
            unit: string;
            explicit_price_inr: number | null;
            matchRes: ReturnType<typeof matchCatalogCandidates>;
          }> = [];

          for (const entry of rawList) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as Record<string, unknown>;
            const spokenPhrase =
              typeof rec.spoken_alias === 'string' && rec.spoken_alias.trim()
                ? rec.spoken_alias.trim()
                : typeof rec.canonical_item === 'string' && rec.canonical_item.trim()
                  ? rec.canonical_item.trim()
                  : '';
            if (!spokenPhrase) continue;

            const rawQty = Number(rec.quantity ?? rec.qty);
            if (!Number.isFinite(rawQty) || rawQty <= 0 || rawQty > 10_000) continue;
            const validUnit = resolveValidUnit(rec.unit) ?? 'unit';
            const expPriceRaw = Number(rec.explicit_price_inr ?? rec.amount_inr);
            const hasExplicitPrice = Number.isFinite(expPriceRaw) && expPriceRaw > 0;

            const matchRes = matchCatalogCandidates(spokenPhrase, catalogItems, 5);
            if (matchRes.tier === 'high' && matchRes.top) {
              quoteInputs.push({
                item: matchRes.top.item.name_en,
                spoken_alias: spokenPhrase,
                qty: Math.round(rawQty * 1000) / 1000,
                unit: validUnit,
                catalog_item_id: matchRes.top.item.id,
                explicit_price_inr: hasExplicitPrice ? expPriceRaw : null,
                explicit_price: hasExplicitPrice,
              });
            } else {
              uncertainList.push({
                spoken_phrase: spokenPhrase,
                quantity: Math.round(rawQty * 1000) / 1000,
                unit: validUnit,
                explicit_price_inr: hasExplicitPrice ? expPriceRaw : null,
                matchRes,
              });
            }
          }

          // Server-side deterministic integer-paise pricing (ZERO ₹50 fallback)
          const quote = quoteBillDraft(quoteInputs, catalogItems);
          const items = quote.items.map((line, idx) => ({
            canonical_item: line.item,
            spoken_alias: quoteInputs[idx]?.spoken_alias || line.item,
            quantity: line.qty,
            unit: line.unit,
            qty_milli: line.qty_milli,
            display_qty: line.display_qty,
            catalog_item_id: line.catalog_item_id,
            explicit_price_inr: line.explicit_price ? line.amount_inr ?? null : null,
            price_unknown: line.price_unknown,
            price_reason: line.price_reason,
            unit_price_paise: line.unit_price_paise,
            amount_paise: line.amount_paise,
            estimated_unit_price_inr:
              typeof line.unit_price_paise === 'number'
                ? line.unit_price_paise / 100
                : undefined,
            estimated_line_total_inr:
              typeof line.amount_paise === 'number'
                ? paiseToRoundedRupees(line.amount_paise)
                : undefined,
            needs_quantity_check: line.needs_quantity_check,
            sanity_warning: line.sanity_warning,
          }));

          const customerName =
            typeof args.customer_name === 'string' && args.customer_name.trim()
              ? args.customer_name.trim()
              : null;
          const paymentType =
            args.payment_type === 'cash' ||
            args.payment_type === 'upi' ||
            args.payment_type === 'credit'
              ? args.payment_type
              : null;

          if (items.length > 0 || customerName || paymentType) {
            sendJson(clientWs, {
              type: 'action',
              action: 'add_items',
              items,
              customer_name: customerName,
              payment_type: paymentType,
            });
          }

          const firstUncertain = uncertainList[0] ?? null;
          if (firstUncertain) {
            const isSuggestion =
              firstUncertain.matchRes.tier === 'medium' && Boolean(firstUncertain.matchRes.top);
            const topCand = firstUncertain.matchRes.top;
            sendJson(clientWs, {
              type: 'action',
              action: 'clarify_catalog_item',
              reason: isSuggestion ? 'confirm_catalog_suggestion' : 'confirm_new_catalog_item',
              spoken_phrase: firstUncertain.spoken_phrase,
              quantity: firstUncertain.quantity,
              unit: firstUncertain.unit,
              explicit_price_inr: firstUncertain.explicit_price_inr,
              suggestion:
                isSuggestion && topCand
                  ? {
                      catalog_item_id: topCand.item.id,
                      name_en: topCand.item.name_en,
                      name_ta: topCand.item.name_ta,
                      unit: topCand.item.unit,
                      default_price_inr: topCand.item.default_price_inr,
                      default_price_paise: topCand.item.default_price_paise,
                      score: topCand.score,
                    }
                  : null,
              candidates: firstUncertain.matchRes.candidates.map((c) => ({
                id: c.item.id,
                name_en: c.item.name_en,
                name_ta: c.item.name_ta,
                unit: c.item.unit,
                default_price_inr: c.item.default_price_inr,
                default_price_paise: c.item.default_price_paise,
                score: c.score,
              })),
            });
          }

          const unknownItems = items.filter((it) => it.price_unknown).map((it) => it.canonical_item);
          const qtyChecks = items.filter((it) => it.needs_quantity_check).map((it) => it.canonical_item);
          const shouldConfirmNow = Boolean(args.should_confirm_now);
          scheduling =
            shouldConfirmNow ||
            unknownItems.length > 0 ||
            qtyChecks.length > 0 ||
            Boolean(firstUncertain)
              ? FunctionResponseScheduling.WHEN_IDLE
              : FunctionResponseScheduling.SILENT;
          response = {
            ok: items.length > 0,
            added_count: items.length,
            items,
            total_paise: quote.total_paise,
            estimated_added_inr: quote.total_inr,
            unknown_price_items: unknownItems,
            quantity_check_items: qtyChecks,
            uncertain_items: uncertainList.map((u) => ({
              spoken_phrase: u.spoken_phrase,
              tier: u.matchRes.tier,
              top_candidate: u.matchRes.top
                ? {
                    id: u.matchRes.top.item.id,
                    name_en: u.matchRes.top.item.name_en,
                    name_ta: u.matchRes.top.item.name_ta,
                  }
                : null,
            })),
            instruction: firstUncertain
              ? firstUncertain.matchRes.tier === 'medium' && firstUncertain.matchRes.top
                ? `Ask briefly (<12 words): Did you mean ${firstUncertain.matchRes.top.item.name_ta} (${firstUncertain.matchRes.top.item.name_en})?`
                : `Do NOT add '${firstUncertain.spoken_phrase}' yet. Ask briefly: Add '${firstUncertain.spoken_phrase}' as a new item?`
              : qtyChecks.length > 0
                ? `Ask briefly to verify the large quantity for ${qtyChecks.join(', ')}.`
                : unknownItems.length > 0
                  ? `Ask briefly for the rupee price of ${unknownItems.join(', ')}.`
                  : undefined,
          };
        } else if (name === 'update_item_quantity') {
          const canonical = resolveCanonicalItemName(args.canonical_item, shopContext);
          const qty = Number(args.quantity);
          const unit = resolveValidUnit(args.unit) ?? 'unit';
          const mode = args.mode === 'reduce' ? 'reduce' : 'set';
          if (canonical && Number.isFinite(qty) && qty > 0) {
            if (mode === 'reduce') {
              sendJson(clientWs, {
                type: 'action',
                action: 'cancel_items',
                cancellations: [
                  {
                    canonical_item: canonical,
                    cancel_all: false,
                    quantity_to_remove: Math.round(qty * 1000) / 1000,
                    unit,
                  },
                ],
              });
            } else {
              sendJson(clientWs, {
                type: 'action',
                action: 'update_item_quantity',
                canonical_item: canonical,
                quantity: Math.round(qty * 1000) / 1000,
                unit,
              });
            }
            response = { ok: true, canonical_item: canonical, mode, quantity: qty, unit };
          } else {
            response = { ok: false, error: 'Invalid item or quantity' };
          }
          scheduling = FunctionResponseScheduling.SILENT;
        } else if (name === 'remove_item' || name === 'cancel_items') {
          const cancellations = validateLiveCancellations(args.cancellations, shopContext);
          if (cancellations.length > 0) {
            sendJson(clientWs, {
              type: 'action',
              action: 'cancel_items',
              cancellations,
            });
          }
          scheduling = args.should_speak
            ? FunctionResponseScheduling.WHEN_IDLE
            : FunctionResponseScheduling.SILENT;
          response = { ok: cancellations.length > 0, cancellations };
        } else if (
          name === 'set_customer' ||
          name === 'select_customer' ||
          name === 'query_balance' ||
          name === 'propose_repayment' ||
          name === 'preview_whatsapp_reminder'
        ) {
          const custName =
            typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
          const areaHint =
            typeof args.street_or_area === 'string' && args.street_or_area.trim()
              ? args.street_or_area.trim()
              : null;
          const intent: 'credit' | 'repayment' | 'balance_query' | 'whatsapp_reminder' =
            name === 'query_balance'
              ? 'balance_query'
              : name === 'propose_repayment'
                ? 'repayment'
                : name === 'preview_whatsapp_reminder'
                  ? 'whatsapp_reminder'
                  : args.intent === 'repayment' || args.intent === 'balance_query'
                    ? args.intent
                    : 'credit';

          const amountInr =
            typeof args.amount_inr === 'number' &&
            Number.isFinite(args.amount_inr) &&
            args.amount_inr > 0
              ? args.amount_inr
              : null;
          const paymentMode =
            args.payment_mode === 'upi' || args.payment_mode === 'cash'
              ? args.payment_mode
              : intent === 'credit'
                ? 'credit'
                : 'cash';

          const customers = await list_customers('', { pool, shop_id: sessionShopId });
          const matches = findFuzzyCustomerMatches(custName, customers, areaHint);

          if (matches.length === 0) {
            if (intent === 'credit' && custName) {
              const pair = buildCustomerNamePair(custName);
              sendJson(clientWs, {
                type: 'action',
                action: 'add_customer',
                customer_name: pair.name_en,
                customer_name_ta: pair.name_ta,
                area: areaHint || 'Local',
                standalone: false,
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: false,
                proposed_new_customer: {
                  name_en: pair.name_en,
                  name_ta: pair.name_ta,
                  area: areaHint || 'Local',
                },
                instruction: `Ask briefly: Add "${pair.name_ta}" (${pair.name_en}) as a new customer?`,
              };
            } else {
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: false,
                instruction: 'Ask briefly which customer they mean.',
              };
            }
          } else if (matches.length > 1) {
            const candidates = matches.map((c) => ({
              id: c.id,
              name: c.name,
              name_ta: c.name_ta,
              area: c.area,
              balance_paise: c.balance_paise,
              balance_inr: c.balance_inr,
              last_purchase: c.last_purchase ?? null,
            }));
            sendJson(clientWs, {
              type: 'action',
              action: 'disambiguate_customer',
              candidates,
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              found: true,
              ambiguous: true,
              candidates,
              instruction: `Ask briefly which street: ${candidates.map((c) => `${c.name_ta} (${c.area})`).join(' / ')}.`,
            };
          } else {
            const chosen = matches[0];
            if (intent === 'balance_query') {
              const bal = await query_customer_balance(chosen.id, {
                pool,
                shop_id: sessionShopId,
              });
              sendJson(clientWs, {
                type: 'action',
                action: 'select_customer',
                customer: {
                  id: chosen.id,
                  name: chosen.name,
                  name_ta: chosen.name_ta,
                  area: chosen.area,
                  balance_paise: bal.balance_paise,
                  balance_inr: bal.balance_inr,
                },
                intent: 'balance_query',
                balance_paise: bal.balance_paise,
                balance_inr: bal.balance_inr,
                message_ta: bal.message_ta,
                message_en: bal.message_en,
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: true,
                customer_id: chosen.id,
                customer: chosen.name,
                area: chosen.area,
                balance_paise: bal.balance_paise,
                balance_inr: bal.balance_inr,
                instruction: `State briefly: ${chosen.name_ta} (${chosen.area}) balance is ₹${formatPaiseInr(bal.balance_paise)}.`,
              };
            } else if (intent === 'whatsapp_reminder') {
              const rem = await generate_whatsapp_reminder(chosen.id, {
                pool,
                shop_id: sessionShopId,
                shop_name: sessionShopName,
              });
              sendJson(clientWs, {
                type: 'action',
                action: 'preview_whatsapp_reminder',
                customer: {
                  id: chosen.id,
                  name: chosen.name,
                  name_ta: chosen.name_ta,
                  area: chosen.area,
                  balance_paise: rem.balance_paise,
                  balance_inr: rem.balance_inr,
                },
                message_ta: rem.message_ta,
                message_en: rem.message_en,
                whatsapp_url: rem.whatsapp_url,
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: true,
                preview_ready: true,
                balance_paise: rem.balance_paise,
                instruction: 'Say briefly: Reminder preview is open on screen.',
              };
            } else {
              sendJson(clientWs, {
                type: 'action',
                action: 'select_customer',
                customer: {
                  id: chosen.id,
                  name: chosen.name,
                  name_ta: chosen.name_ta,
                  area: chosen.area,
                  balance_paise: chosen.balance_paise,
                  balance_inr: chosen.balance_inr,
                },
                intent,
                amount_inr: amountInr,
                payment_mode: paymentMode,
              });
              scheduling =
                intent === 'repayment' && amountInr
                  ? FunctionResponseScheduling.WHEN_IDLE
                  : FunctionResponseScheduling.SILENT;
              response = {
                found: true,
                customer_id: chosen.id,
                name: chosen.name,
                name_ta: chosen.name_ta,
                area: chosen.area,
                balance_paise: chosen.balance_paise,
                balance_inr: chosen.balance_inr,
                instruction:
                  intent === 'repayment' && amountInr
                    ? `Repayment draft opened for ${chosen.name_ta} (#${chosen.id}). Ask shopkeeper to tap Save.`
                    : undefined,
              };
            }
          }
        } else if (name === 'propose_new_customer' || name === 'add_customer') {
          const custName =
            typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
          const area =
            typeof args.area === 'string' && args.area.trim() ? args.area.trim() : 'Local';
          const standalone = Boolean(args.standalone_add);

          if (custName) {
            // Check fuzzy existing matches first to avoid duplicate customers!
            const existing = await list_customers('', { pool, shop_id: sessionShopId });
            const fuzzy = findFuzzyCustomerMatches(
              custName,
              existing,
              area === 'Local' ? null : area
            );
            if (fuzzy.length > 0) {
              sendJson(clientWs, {
                type: 'action',
                action: 'disambiguate_customer',
                candidates: fuzzy.map((c) => ({
                  id: c.id,
                  name: c.name,
                  name_ta: c.name_ta,
                  area: c.area,
                  balance_paise: c.balance_paise,
                  balance_inr: c.balance_inr,
                })),
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                ok: true,
                existing_matches: fuzzy.map((c) => ({
                  id: c.id,
                  name: c.name,
                  name_ta: c.name_ta,
                  area: c.area,
                })),
                instruction: `Ask briefly if they mean existing customer ${fuzzy[0].name_ta} (${fuzzy[0].area}) or a new customer.`,
              };
            } else {
              const pair = buildCustomerNamePair(custName);
              sendJson(clientWs, {
                type: 'action',
                action: 'add_customer',
                customer_name: pair.name_en,
                customer_name_ta: pair.name_ta,
                area,
                standalone,
              });
              scheduling = standalone
                ? FunctionResponseScheduling.WHEN_IDLE
                : FunctionResponseScheduling.SILENT;
              response = {
                ok: true,
                proposed_customer: {
                  name_en: pair.name_en,
                  name_ta: pair.name_ta,
                  area,
                },
                confirmation_sheet_open: standalone,
              };
            }
          } else {
            response = { ok: false, error: 'Customer name is required.' };
          }
        } else if (name === 'propose_reversal') {
          const entryId = Number(args.entry_id);
          if (!Number.isInteger(entryId) || entryId <= 0) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              error: 'Reversal requires an explicit entry_id.',
              instruction: 'Tell the shopkeeper to tap Undo on the exact transaction card.',
            };
          } else {
            sendJson(clientWs, {
              type: 'action',
              action: 'propose_reversal',
              entry_id: entryId,
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: true,
              entry_id: entryId,
              confirmation_sheet_open: true,
              instruction: `Review opened for reversing entry #${entryId}. Ask shopkeeper to tap Save to confirm.`,
            };
          }
        } else if (name === 'request_review' || name === 'request_save') {
          if (deps.storageMode === 'postgres_unavailable') {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              writes_blocked: true,
              error: 'PostgreSQL is unavailable. Saves are blocked.',
              instruction: 'Tell the shopkeeper database is offline and cannot save right now.',
            };
          } else {
            const paymentType =
              args.payment_type === 'cash' ||
              args.payment_type === 'upi' ||
              args.payment_type === 'credit'
                ? args.payment_type
                : null;
            const customerName =
              typeof args.customer_name === 'string' && args.customer_name.trim()
                ? args.customer_name.trim()
                : null;
            sendJson(clientWs, {
              type: 'action',
              action: 'request_save',
              payment_type: paymentType,
              customer_name: customerName,
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: true,
              confirmation_sheet_open: true,
              instruction:
                'Review card opened with server-priced total. Ask shopkeeper briefly to verify and tap Save. Do NOT say Saved.',
            };
          }
        } else if (name === 'confirm_save') {
          // HARD SAFETY RULE: Model NEVER has commit power.
          const confirm = Boolean(args.confirm);
          if (!confirm) {
            sendJson(clientWs, {
              type: 'action',
              action: 'cancel_save',
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = { ok: true, cancelled: true };
          } else {
            sendJson(clientWs, {
              type: 'action',
              action: 'request_save',
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              code: 'MODEL_COMMIT_FORBIDDEN',
              error:
                'Model cannot authorize or commit money. Shopkeeper must tap Save in ConfirmSheet.',
              instruction:
                'Ask the shopkeeper to tap the Save button on screen to complete the transaction. Never say Saved.',
            };
          }
        } else {
          scheduling = FunctionResponseScheduling.SILENT;
          response = { ok: false, error: `Unknown tool: ${name}` };
        }
      } catch (err) {
        scheduling = FunctionResponseScheduling.WHEN_IDLE;
        const msg = err instanceof Error ? err.message : String(err);
        response = {
          ok: false,
          error: redactSensitiveText(msg, [config.geminiApiKey]),
        };
      }

      try {
        liveSession.sendToolResponse({
          functionResponses: [
            {
              id: call.id,
              name,
              response,
              scheduling,
            },
          ],
        });
      } catch {
        // Ignore if session already closed
      }
    };

    const startLiveSession = async (lang = 'ta-IN') => {
      if (connectStarted || clientClosed) return;
      connectStarted = true;

      try {
        await loadShopCatalogContext();

        const connectFn: ConnectLiveFn =
          deps.connectLiveFn ??
          ((params) => getGeminiLiveClient(config.geminiApiKey).live.connect(params));
        const model = config.geminiLiveModel || DEFAULT_GEMINI_LIVE_MODEL;

        let activeSession: Session | null = null;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const connectTimeout = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error('Gemini Live connection timeout'));
          }, LIVE_CONNECT_TIMEOUT_MS);
        });

        try {
          activeSession = await Promise.race([
            connectFn({
              model,
              config: {
                responseModalities: [Modality.AUDIO],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: 'Zephyr' },
                  },
                },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                tools: [{ functionDeclarations: LIVE_TOOL_DECLARATIONS }],
                systemInstruction: buildLiveSystemInstruction(
                  sessionShopName,
                  shopContext,
                  lang
                ),
              },
              callbacks: {
                onmessage: (message: LiveServerMessage) => {
                  if (clientClosed) return;
                  const content = message.serverContent;

                  if (content?.inputTranscription?.text) {
                    sendJson(clientWs, {
                      type: 'input_transcript',
                      text: content.inputTranscription.text,
                    });
                  }
                  if (content?.outputTranscription?.text) {
                    sendJson(clientWs, {
                      type: 'output_transcript',
                      text: content.outputTranscription.text,
                    });
                  }
                  for (const part of content?.modelTurn?.parts ?? []) {
                    if (part.inlineData?.data) {
                      sendJson(clientWs, {
                        type: 'audio',
                        audio: part.inlineData.data,
                      });
                    }
                  }
                  if (content?.interrupted) {
                    sendJson(clientWs, { type: 'interrupted' });
                  }
                  if (content?.turnComplete) {
                    sendJson(clientWs, { type: 'turn_complete' });
                  }

                  for (const call of message.toolCall?.functionCalls ?? []) {
                    if (activeSession) {
                      void handleToolCall(activeSession, call);
                    }
                  }
                },
                onerror: () => {
                  if (!clientClosed) {
                    closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
                  }
                },
                onclose: () => {
                  if (!clientClosed) {
                    closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
                  }
                },
              },
            }),
            connectTimeout,
          ]);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }

        if (clientClosed) {
          try {
            activeSession.close();
          } catch {
            // ignore
          }
          return;
        }

        session = activeSession;
        sendJson(clientWs, {
          type: 'ready',
          model,
          shop_id: sessionShopId,
        });

        while (pendingClientMessages.length > 0 && session && !clientClosed) {
          const queued = pendingClientMessages.shift()!;
          if (queued.type === 'audio') {
            session.sendRealtimeInput({
              audio: { data: queued.payload, mimeType: 'audio/pcm;rate=16000' },
            });
          } else {
            session.sendRealtimeInput({ text: queued.payload });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const safe = redactSensitiveText(msg, [config.geminiApiKey]);
        console.warn('[live] Gemini Live connection failed:', safe);
        closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
      }
    };

    const autoStartTimer = setTimeout(() => {
      if (authenticated && !connectStarted && !clientClosed) {
        void startLiveSession();
      }
    }, 250);

    clientWs.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'setup') {
        clearTimeout(autoStartTimer);
        const setupToken = typeof msg.auth_token === 'string' ? msg.auth_token : null;
        if (setupToken) {
          const setupClaims = verifyShopSessionToken(setupToken, config, { allowAnyShop: true });
          if (setupClaims) {
            authenticated = true;
            sessionShopId = setupClaims.shop_id;
            sessionShopName = setupClaims.shop_name;
          }
        }
        if (configuredPin && !authenticated) {
          sendJson(clientWs, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'Shop authentication required.',
          });
          clientWs.close(1008, 'Unauthorized');
          return;
        }
        if (!connectStarted) {
          const lang = typeof msg.lang === 'string' ? msg.lang : 'ta-IN';
          void startLiveSession(lang);
        }
        return;
      }

      if (!authenticated) {
        sendJson(clientWs, {
          type: 'error',
          code: 'UNAUTHORIZED',
          message: 'Shop authentication required.',
        });
        clientWs.close(1008, 'Unauthorized');
        return;
      }

      if (msg.type === 'ui_state') {
        return;
      }

      if (msg.type === 'audio' && typeof msg.audio === 'string' && msg.audio.length > 0) {
        const now = Date.now();
        if (now - audioWindowStart >= 1_000) {
          audioWindowStart = now;
          audioChunksInWindow = 0;
        }
        audioChunksInWindow += 1;
        if (audioChunksInWindow > LIVE_MAX_AUDIO_CHUNKS_PER_SEC) {
          return; // drop excess frames without crashing session
        }

        if (session) {
          try {
            session.sendRealtimeInput({
              audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } catch {
            closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
          }
        } else {
          if (!connectStarted) {
            clearTimeout(autoStartTimer);
            void startLiveSession();
          }
          if (pendingClientMessages.length < 40) {
            pendingClientMessages.push({ type: 'audio', payload: msg.audio });
          }
        }
        return;
      }

      if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        if (session) {
          try {
            session.sendRealtimeInput({ text: msg.text.trim() });
          } catch {
            closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
          }
        } else {
          if (!connectStarted) {
            clearTimeout(autoStartTimer);
            void startLiveSession();
          }
          pendingClientMessages.push({ type: 'text', payload: msg.text.trim() });
        }
      }
    });

    const cleanup = () => {
      clientClosed = true;
      clearTimeout(autoStartTimer);
      clearTimeout(maxLifetimeTimer);
      if (session) {
        try {
          session.close();
        } catch {
          // ignore
        }
        session = null;
      }
    };

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);
  });

  return {
    wss,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          try {
            client.close();
          } catch {
            // ignore
          }
        }
        wss.close(() => resolve());
      }),
  };
}
