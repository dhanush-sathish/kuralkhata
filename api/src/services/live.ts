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
import { type AppConfig, DEFAULT_GEMINI_LIVE_MODEL } from '../config.js';
import type {
  CustomerWithBalance,
  ShopParseContext,
  ShopPriceListContextItem,
  VoiceParsedCancellation,
  VoiceParsedItem,
} from '../types.js';
import { getGeminiClient } from './gemini.js';
import { list_customers, query_customer_balance } from './ledger.js';
import {
  extractAreaHint,
  normalizeAscii,
  resolveCanonicalItemName,
  resolveValidUnit,
  stripCustomerSuffixes,
} from './parser.js';
import { loadTamilLexicon, loadTamilSkillPrompt } from './skillLoader.js';

export const LIVE_UNAVAILABLE_MESSAGE = 'Live talk is not available right now';
const LIVE_CONNECT_TIMEOUT_MS = 8_000;

export type ConnectLiveFn = (params: LiveConnectParameters) => Promise<Session>;

export interface LiveBridgeDeps {
  pool: pg.Pool;
  config: AppConfig;
  connectLiveFn?: ConnectLiveFn;
}

interface ValidatedLiveItem extends VoiceParsedItem {
  estimated_unit_price_inr?: number;
  estimated_line_total_inr?: number;
}

export const LIVE_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'add_items',
    description:
      'Add one or more grocery items spoken by the shopkeeper to the live bill on screen. Call silently (should_confirm_now=false) whenever items are named so the bill updates in real time while shopkeeper and customer keep talking.',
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
            'False (default) to stay silent while shopkeeper/customer are still talking; true only when they paused and asked for the total or confirmation.',
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'cancel_items',
    description:
      'Cancel or reduce quantity of an item already on the live bill (e.g. வேண்டாம், cancel, नहीं). Stay silent unless clarification is needed.',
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
    name: 'select_customer',
    description:
      'Choose an existing customer for credit/khata, repayment, or balance query. Checks if multiple customers share the same name (e.g., Murugan on different streets).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        street_or_area: { type: Type.STRING, nullable: true },
        intent: {
          type: Type.STRING,
          enum: ['credit', 'repayment', 'balance_query'],
          nullable: true,
        },
        amount_inr: { type: Type.NUMBER, nullable: true },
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
    name: 'add_customer',
    description: 'Create or assign a new customer to the live bill or khata.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_name: { type: Type.STRING },
        area: { type: Type.STRING, nullable: true },
        standalone_add: {
          type: Type.BOOLEAN,
          description: 'True only if shopkeeper asked solely to register a new customer without items.',
        },
      },
      required: ['customer_name'],
    },
  },
  {
    name: 'request_save',
    description:
      'Open the confirmation card on screen before saving the current bill or transaction. Always call this before confirm_save so the shopkeeper sees the confirmation card first.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        payment_type: {
          type: Type.STRING,
          enum: ['cash', 'upi', 'credit'],
          nullable: true,
        },
        customer_name: { type: Type.STRING, nullable: true },
        total_amount_inr: { type: Type.NUMBER, nullable: true },
      },
    },
  },
  {
    name: 'confirm_save',
    description:
      'Execute saving after the confirmation card is already shown on screen and the shopkeeper confirms (e.g., சரி, ஆமா, சேர்த்துக்கோ, save, ok) or cancels (வேண்டாம், cancel).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        confirm: { type: Type.BOOLEAN },
      },
      required: ['confirm'],
    },
  },
];

function buildPriceContext(rawPriceItems?: unknown): ShopPriceListContextItem[] {
  const lex = loadTamilLexicon();
  const map = new Map<string, ShopPriceListContextItem>();
  for (const it of lex.items) {
    map.set(it.canonical.toLowerCase(), {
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
      const tamil =
        typeof rec.tamil === 'string' && rec.tamil.trim() ? rec.tamil.trim() : canonical;
      const unit = typeof rec.unit === 'string' && rec.unit.trim() ? rec.unit.trim() : 'unit';
      const priceNum = Number(rec.price_inr);
      map.set(canonical.toLowerCase(), {
        canonical,
        tamil,
        unit,
        price_inr: Number.isFinite(priceNum) && priceNum > 0 ? Math.round(priceNum) : 50,
      });
    }
  }
  return Array.from(map.values());
}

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
    `You are the quiet, ultra-fast voice assistant for "${shopName}", a Tamil Nadu maligai kadai (grocery shop).`,
    'You listen continuously to live shop speech in Tamil, Tanglish, Hindi, or English.',
    '',
    'CRITICAL BEHAVIOR RULES:',
    '1. STAY SILENT while the shopkeeper and customer are just chatting, greeting, or still naming items.',
    '   - Immediately update the screen bill silently via tool calls (`add_items` with should_confirm_now=false, `cancel_items`, `select_customer`, `add_customer`).',
    '   - Do NOT speak after every item or make small talk.',
    `2. SPEAK ONLY briefly (${preferEnglish ? 'short English' : 'natural spoken Tamil, under 15 words'}) when:`,
    '   - You need a short clarifying question (e.g. which street for Murugan, unclear item/quantity),',
    '   - Answering a customer balance query,',
    '   - The shopkeeper finishes the bill or asks to save (`request_save` -> state the total in Tamil and ask "சேமிக்கவா?").',
    '3. ALWAYS keep the confirmation card before saving:',
    '   - When the user asks to save/finish the bill, call `request_save` first so the confirmation card opens.',
    '   - Only call `confirm_save(confirm=true)` AFTER the confirmation card is open and the user says yes ("சரி", "ஆமா", "சேர்த்துக்கோ", "save", "ok").',
    '4. Fix misheard words to the closest item in the Shop Price List (e.g., "perppu" -> "toor dal").',
    '',
    `Shop Price List: ${priceLines}`,
    `Existing Customers: ${custLines}`,
    '',
    'Tamil Speech & Ledger Parsing Rules (from SKILL.md):',
    skillRules,
  ].join('\n');
}

function matchCustomersLive(
  rawName: string,
  areaHint: string | null,
  customers: CustomerWithBalance[]
): CustomerWithBalance[] {
  const trimmed = rawName.trim();
  if (!trimmed) return [];

  const idMatch = trimmed.match(/#(\d+)/);
  if (idMatch) {
    const id = Number(idMatch[1]);
    const found = customers.find((c) => c.id === id);
    return found ? [found] : [];
  }

  const candidateTerms: string[] = [normalizeAscii(stripCustomerSuffixes(trimmed))];
  for (const tok of trimmed.split(/\s+/)) {
    const cleaned = stripCustomerSuffixes(tok.replace(/^[₹.,!?]+|[.,!?]+$/g, ''));
    const norm = normalizeAscii(cleaned);
    if (norm.length >= 3) candidateTerms.push(norm);
  }

  let matched = customers.filter((c) => {
    const names = [c.name, c.name_ta, ...c.aliases].map((s) => normalizeAscii(s));
    return candidateTerms.some(
      (term) =>
        names.some((n) => n === term || n.includes(term) || (term.length >= 4 && term.includes(n))) ||
        c.name_ta === trimmed
    );
  });

  const effectiveArea = areaHint || extractAreaHint(trimmed);
  if (matched.length > 1 && effectiveArea) {
    const hint = normalizeAscii(effectiveArea);
    const areaFiltered = matched.filter((c) => normalizeAscii(c.area).includes(hint));
    if (areaFiltered.length > 0) {
      matched = areaFiltered;
    }
  }
  return matched;
}

function validateLiveItems(
  rawItems: unknown,
  shopContext: ShopParseContext
): ValidatedLiveItem[] {
  if (!Array.isArray(rawItems)) return [];
  const priceLookup = new Map<string, ShopPriceListContextItem>();
  for (const p of shopContext.priceListItems) {
    priceLookup.set(p.canonical.toLowerCase(), p);
  }

  const valid: ValidatedLiveItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const canonical = resolveCanonicalItemName(rec.canonical_item ?? rec.item, shopContext);
    if (!canonical) continue;

    const rawQty = rec.quantity ?? rec.qty;
    const qtyNum = typeof rawQty === 'number' ? rawQty : Number(rawQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > 10_000) continue;

    const unit = resolveValidUnit(rec.unit);
    if (!unit) continue;

    const qty = Math.round(qtyNum * 1000) / 1000;
    const priceEntry = priceLookup.get(canonical.toLowerCase());
    let estimatedLineTotal: number | undefined;
    let unitPrice: number | undefined;
    if (priceEntry) {
      unitPrice = priceEntry.price_inr;
      if (priceEntry.unit === 'kg' && unit === 'g') {
        estimatedLineTotal = Math.max(1, Math.round((qty / 1000) * priceEntry.price_inr));
      } else {
        estimatedLineTotal = Math.max(1, Math.round(qty * priceEntry.price_inr));
      }
    }

    valid.push({
      canonical_item: canonical,
      spoken_alias:
        typeof rec.spoken_alias === 'string' && rec.spoken_alias.trim()
          ? rec.spoken_alias.trim()
          : canonical,
      quantity: qty,
      unit,
      estimated_unit_price_inr: unitPrice,
      estimated_line_total_inr: estimatedLineTotal,
    });
  }
  return valid;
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
    if (cancelAll) {
      valid.push({
        canonical_item: canonical,
        cancel_all: true,
        quantity_to_remove: null,
      });
    } else {
      const rem = Number(rec.quantity_to_remove);
      if (!Number.isFinite(rem) || rem <= 0 || rem > 10_000) continue;
      valid.push({
        canonical_item: canonical,
        cancel_all: false,
        quantity_to_remove: Math.round(rem * 1000) / 1000,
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
  const wss = new WebSocketServer({ server, path: '/api/live' });

  wss.on('connection', (clientWs) => {
    if (!config.geminiApiKey && !deps.connectLiveFn) {
      sendJson(clientWs, {
        type: 'error',
        code: 'KEY_NOT_SET',
        message: LIVE_UNAVAILABLE_MESSAGE,
      });
      clientWs.close(1008, LIVE_UNAVAILABLE_MESSAGE);
      return;
    }

    let clientClosed = false;
    let session: Session | null = null;
    let connectStarted = false;
    let confirmationShown = false;
    let shopContext: ShopParseContext = {
      priceListItems: buildPriceContext(),
      customerNames: [],
    };
    const pendingClientMessages: Array<{ type: 'audio' | 'text'; payload: string }> = [];

    const closeWithUnavailable = (reason = LIVE_UNAVAILABLE_MESSAGE) => {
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
        if (name === 'add_items') {
          const items = validateLiveItems(args.items, shopContext);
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

          if (items.length > 0) {
            sendJson(clientWs, {
              type: 'action',
              action: 'add_items',
              items,
              customer_name: customerName,
              payment_type: paymentType,
            });
          }

          const estimatedAdded = items.reduce(
            (sum, it) => sum + (it.estimated_line_total_inr ?? 0),
            0
          );
          const shouldConfirmNow = Boolean(args.should_confirm_now);
          scheduling = shouldConfirmNow
            ? FunctionResponseScheduling.WHEN_IDLE
            : FunctionResponseScheduling.SILENT;
          response = {
            ok: items.length > 0,
            added_count: items.length,
            items,
            estimated_added_inr: estimatedAdded,
          };
        } else if (name === 'cancel_items') {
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
        } else if (name === 'select_customer') {
          const custName =
            typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
          const areaHint =
            typeof args.street_or_area === 'string' && args.street_or_area.trim()
              ? args.street_or_area.trim()
              : null;
          const intent =
            args.intent === 'repayment' || args.intent === 'balance_query'
              ? args.intent
              : 'credit';
          const amountInr =
            typeof args.amount_inr === 'number' && Number.isFinite(args.amount_inr) && args.amount_inr > 0
              ? Math.round(args.amount_inr)
              : null;
          const paymentMode =
            args.payment_mode === 'upi' || args.payment_mode === 'cash'
              ? args.payment_mode
              : intent === 'credit'
                ? 'credit'
                : 'cash';

          const customers = await list_customers('', { pool });
          const matches = matchCustomersLive(custName, areaHint, customers);

          if (matches.length === 0) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              found: false,
              instruction:
                'Ask briefly in Tamil who the customer is or if they are a new customer.',
            };
          } else if (matches.length > 1) {
            const candidates = matches.map((c) => ({
              id: c.id,
              name: c.name,
              name_ta: c.name_ta,
              area: c.area,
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
              instruction: `Ask briefly in Tamil which street: ${candidates.map((c) => c.area).join(' / ')}.`,
            };
          } else {
            const chosen = matches[0];
            if (intent === 'balance_query') {
              const bal = await query_customer_balance(chosen.id, { pool });
              sendJson(clientWs, {
                type: 'action',
                action: 'select_customer',
                customer: {
                  id: chosen.id,
                  name: chosen.name,
                  name_ta: chosen.name_ta,
                  area: chosen.area,
                  balance_inr: bal.balance_inr,
                },
                intent: 'balance_query',
                balance_inr: bal.balance_inr,
                message_ta: bal.message_ta,
                message_en: bal.message_en,
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: true,
                customer: chosen.name,
                area: chosen.area,
                balance_inr: bal.balance_inr,
                instruction: `State briefly in Tamil that ${chosen.name_ta} (${chosen.area}) balance is ₹${bal.balance_inr}.`,
              };
            } else {
              if (intent === 'repayment' && amountInr) {
                confirmationShown = true;
              }
              sendJson(clientWs, {
                type: 'action',
                action: 'select_customer',
                customer: {
                  id: chosen.id,
                  name: chosen.name,
                  name_ta: chosen.name_ta,
                  area: chosen.area,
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
                balance_inr: chosen.balance_inr,
              };
            }
          }
        } else if (name === 'add_customer') {
          const custName =
            typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
          const area =
            typeof args.area === 'string' && args.area.trim() ? args.area.trim() : 'Local';
          const standalone = Boolean(args.standalone_add);

          if (custName) {
            if (standalone) {
              confirmationShown = true;
            }
            sendJson(clientWs, {
              type: 'action',
              action: 'add_customer',
              customer_name: custName,
              area,
              standalone,
            });
          }
          scheduling = standalone
            ? FunctionResponseScheduling.WHEN_IDLE
            : FunctionResponseScheduling.SILENT;
          response = {
            ok: Boolean(custName),
            customer_name: custName,
            area,
            confirmation_sheet_open: standalone,
          };
        } else if (name === 'request_save') {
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
          confirmationShown = true;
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
              'Confirmation card is open on screen. Briefly say the total in Tamil and ask "சேமிக்கவா?"',
          };
        } else if (name === 'confirm_save') {
          const confirm = Boolean(args.confirm);
          if (!confirm) {
            confirmationShown = false;
            sendJson(clientWs, {
              type: 'action',
              action: 'cancel_save',
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = { ok: true, cancelled: true };
          } else if (!confirmationShown) {
            confirmationShown = true;
            sendJson(clientWs, {
              type: 'action',
              action: 'request_save',
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              confirmation_sheet_open: true,
              instruction:
                'Confirmation card must be verified before saving. Tell the shopkeeper in Tamil to say "சரி" or tap Save.',
            };
          } else {
            confirmationShown = false;
            sendJson(clientWs, {
              type: 'action',
              action: 'confirm_save',
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: true,
              saved: true,
              instruction: 'Say briefly in Tamil: "சேமிக்கப்பட்டது."',
            };
          }
        }
      } catch (err) {
        scheduling = FunctionResponseScheduling.WHEN_IDLE;
        response = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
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

    const startLiveSession = async (rawPriceItems?: unknown, lang = 'ta-IN') => {
      if (connectStarted || clientClosed) return;
      connectStarted = true;

      try {
        const customers = await list_customers('', { pool });
        shopContext = {
          priceListItems: buildPriceContext(rawPriceItems),
          customerNames: customers.map((c) => ({
            name: c.name,
            name_ta: c.name_ta,
            area: c.area,
          })),
        };

        const connectFn: ConnectLiveFn =
          deps.connectLiveFn ??
          ((params) => getGeminiClient(config.geminiApiKey).live.connect(params));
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
                  config.shopName,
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
        const safe = config.geminiApiKey ? msg.replaceAll(config.geminiApiKey, '[REDACTED]') : msg;
        console.warn('[live] Gemini Live connection failed:', safe);
        closeWithUnavailable(LIVE_UNAVAILABLE_MESSAGE);
      }
    };

    const autoStartTimer = setTimeout(() => {
      if (!connectStarted && !clientClosed) {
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
        if (!connectStarted) {
          const lang = typeof msg.lang === 'string' ? msg.lang : 'ta-IN';
          confirmationShown = Boolean(msg.confirmationOpen);
          void startLiveSession(msg.price_items, lang);
        }
        return;
      }

      if (msg.type === 'ui_state') {
        if (typeof msg.confirmationOpen === 'boolean') {
          confirmationShown = msg.confirmationOpen;
        }
        return;
      }

      if (msg.type === 'audio' && typeof msg.audio === 'string' && msg.audio.length > 0) {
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

    clientWs.on('close', () => {
      clientClosed = true;
      clearTimeout(autoStartTimer);
      if (session) {
        try {
          session.close();
        } catch {
          // ignore
        }
        session = null;
      }
    });

    clientWs.on('error', () => {
      clientClosed = true;
      clearTimeout(autoStartTimer);
      if (session) {
        try {
          session.close();
        } catch {
          // ignore
        }
        session = null;
      }
    });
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
