import crypto from 'node:crypto';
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
  resolveReplacementTargetLine,
  type OpenBillLineRef,
} from './brandCorrection.js';
import {
  learnOrUpdateProductPrice,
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
import { paiseToRoundedRupees, quoteBillDraft } from './pricing.js';
import { loadTamilSkillPrompt } from './skillLoader.js';
import {
  TAMIL_PHRASE_BANK,
  assertTamilOnlyTranscript,
  safeTamilSpokenLabel,
} from './tamilSpeech.js';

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
  quoteDraftFn?: (
    ...args: Parameters<typeof quoteBillDraft>
  ) => ReturnType<typeof quoteBillDraft> | Promise<ReturnType<typeof quoteBillDraft>>;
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
              unit_price: {
                type: Type.NUMBER,
                nullable: true,
                description: 'Spoken per-unit price/rate in rupees (e.g. 40 for ₹40/kg or ₹40/piece).',
              },
              price: { type: Type.NUMBER, nullable: true },
              rate: { type: Type.NUMBER, nullable: true },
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
  {
    name: 'get_catalog',
    description:
      'Query the shop server catalog by keyword or return the latest shop products when the catalog is large or you want to verify a learned product.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, nullable: true },
      },
    },
  },
  {
    name: 'propose_new_product',
    description:
      'Use when the shopkeeper names a product NOT in the shop catalog (in Tamil, Tanglish, Hindi/Devanagari, or English, e.g. "गोधुमा 1 kg"). Checks for close duplicates first; if genuinely new, places a pending unpriced row ("விலை தேவை") on the bill and asks the shopkeeper the unit price in Tamil.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        spoken_phrase: { type: Type.STRING },
        name_ta: {
          type: Type.STRING,
          description: 'Natural Tamil script name for the product (e.g. "கோதுமை").',
        },
        name_en: {
          type: Type.STRING,
          description: 'Optional English/Tanglish name (e.g. "wheat" or "godhumai").',
          nullable: true,
        },
        quantity: { type: Type.NUMBER },
        unit: { type: Type.STRING },
        utterance_id: { type: Type.STRING, nullable: true },
      },
      required: ['spoken_phrase', 'name_ta', 'quantity', 'unit'],
    },
  },
  {
    name: 'set_product_price',
    description:
      'Store a shopkeeper-stated price for a newly proposed product OR update the price of an existing product when corrected (e.g. "அறுபது ரூபாய்", "sixty", "साठ", or "இல்லை, எழுபது ரூபாய்"). Server validates price & unit compatibility, persists to Postgres catalog, and re-prices the open bill line.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        product_name: {
          type: Type.STRING,
          description: 'Tamil or spoken product name (optional if replying to the pending new product).',
          nullable: true,
        },
        price_inr: {
          type: Type.NUMBER,
          description: 'Positive price in rupees per unit stated by the shopkeeper.',
        },
        unit: {
          type: Type.STRING,
          description: 'Unit for the stated price (kg, g, litre, ml, piece, packet, bottle).',
          nullable: true,
        },
        is_correction: {
          type: Type.BOOLEAN,
          description: 'True when the shopkeeper is correcting a previously stated price.',
          nullable: true,
        },
        utterance_id: { type: Type.STRING, nullable: true },
      },
      required: ['price_inr'],
    },
  },
  {
    name: 'request_payment_method',
    description:
      'Call when the shopkeeper asks for the total or says the bill is done ("மொத்தம் எவ்வளவு", "முடிச்சிடு", "bill போடு"). Reads the exact server total in Tamil words and asks how the customer paid (cash or UPI, and credit only if customer/khata was mentioned).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        customer_or_khata_mentioned: { type: Type.BOOLEAN, nullable: true },
      },
    },
  },
  {
    name: 'replace_bill_item',
    description:
      'Replace or specify the brand/SKU on an EXISTING bill line (e.g. "Adhu Maggi noodles", "Maggi illa, Yippee noodles-ku maathu"). Preserves the existing line quantity and unit unless explicitly changed. Do NOT call this for explicit additions like "Yippee noodles oru packet kooda add pannu" — use add_items for additions.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        target_item: {
          type: Type.STRING,
          description: 'Existing item/brand name being replaced (optional if clear from context, e.g. "Adhu Maggi noodles").',
          nullable: true,
        },
        target_line_id: {
          type: Type.STRING,
          description: 'Optional exact bill line ID when disambiguating between two rows.',
          nullable: true,
        },
        new_item: {
          type: Type.STRING,
          description: 'Replacement brand or product name (e.g. "Maggi Noodles", "YiPPee! Noodles").',
        },
        spoken_alias: { type: Type.STRING, nullable: true },
        quantity: {
          type: Type.NUMBER,
          description: 'Only include if the speaker explicitly changed the quantity.',
          nullable: true,
        },
        unit: {
          type: Type.STRING,
          description: 'Only include if the speaker explicitly changed the unit.',
          nullable: true,
        },
      },
      required: ['new_item'],
    },
  },
  {
    name: 'set_payment_mode',
    description:
      'Set the payment mode ("cash", "upi", or "credit") on the open bill draft and open the review sheet so the shopkeeper can confirm saving. Never commits money.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        payment_mode: {
          type: Type.STRING,
          enum: ['cash', 'upi', 'credit'],
        },
      },
      required: ['payment_mode'],
    },
  },
];

const MAX_CATALOG_ITEMS_IN_PROMPT = 100;

export function buildLiveSystemInstruction(
  shopName: string,
  shopContext: ShopParseContext,
  _lang: string = 'ta-IN'
): string {
  const skillRules = loadTamilSkillPrompt();
  const cappedItems = shopContext.priceListItems.slice(0, MAX_CATALOG_ITEMS_IN_PROMPT);
  const priceLines = cappedItems
    .map((it) => {
      const priceLabel = it.price_inr > 0 ? `₹${it.price_inr}/${it.unit}` : `விலை இல்லை/${it.unit}`;
      return `${it.tamil} [${it.canonical}] (${priceLabel})`;
    })
    .join('; ');
  const hasMoreCatalog = shopContext.priceListItems.length > MAX_CATALOG_ITEMS_IN_PROMPT;
  const custLines = shopContext.customerNames
    .slice(0, 60)
    .map((c) => `${c.name_ta} (${c.area})`)
    .join('; ');

  return [
    `நீங்கள் "${shopName}" மளிகைக் கடையின் அமைதியான, மரியாதையான கணக்கு உதவியாளர்.`,
    'கடைக்காரரும் வாடிக்கையாளரும் தமிழ், தங்கிலீஷ், இந்தி (தேவநாகரி), ஆங்கிலம் கலந்து பேசுவதை நீங்கள் புரிந்துகொள்வீர்கள்.',
    '',
    'மிக முக்கிய விதி — தமிழ் மட்டும் (TAMIL-ONLY OUTPUT):',
    '1. நீங்கள் பேசும் மற்றும் எழுதும் ஒவ்வொரு சொல்லும் சுத்தமான தமிழ் எழுத்துக்களில் மட்டுமே இருக்க வேண்டும்.',
    '   - ஒரு ஆங்கில எழுத்துக்கூட (A-Z / a-z) பயன்படுத்தக் கூடாது. கடைக்காரர் ஆங்கிலத்தில் அல்லது இந்தியில் பேசினாலும் நீங்கள் தமிழில் மட்டுமே பதில் சொல்ல வேண்டும்.',
    '   - எண்களை தமிழ் சொற்களில் சொல்லவும் (உதா: அறுபது ரூபாய், நூற்று இருபது ரூபாய், ஒன்றரை கிலோ).',
    '   - அலகுகள்: கிலோ, கிராம், லிட்டர், மில்லி, பீஸ், பாக்கெட், பாட்டில், ரூபாய்.',
    '   - பணம் செலுத்தும் முறைகள்: ரொக்கம், யூபிஐ, கடன்.',
    '   - ஒவ்வொரு பதிலும் மிகச் சுருக்கமாக (15 சொற்களுக்குள்) இருக்க வேண்டும்.',
    '',
    '2. எப்போது அமைதியாக இருக்க வேண்டும்:',
    '   - பொருட்களைச் சொல்லும்போது, வாடிக்கையாளருடன் பேசும்போது அமைதியாக இருந்து திரையில் பில்லை மட்டும் புதுப்பிக்கவும் (`add_items` with should_confirm_now=false).',
    '   - ஒவ்வொரு பொருளுக்கும் பேச வேண்டாம்.',
    '   - கேள்வி கேட்க, புதிய பொருள் விலையை உறுதிப்படுத்த, மொத்தத் தொகை / பணம் செலுத்தும் முறை கேட்க, சரிபார்ப்பு படிக்க மட்டுமே பேசவும்.',
    '',
    '3. புதிய பொருளைக் கற்றுக்கொள்ளுதல்:',
    '   - பட்டியலில் இல்லாத பொருள் கேட்டால் (உதா: "गोधुमा 1 kg" -> கோதுமை) ஒருபோதும் யூகிக்க வேண்டாம், ₹50 என நினைக்க வேண்டாம்.',
    '   - கடைக்காரர் விலையையும் சேர்த்துச் சொன்னால் (`unit_price` / `rate` உடன்) `add_items` கருவியில் `unit_price` மதிப்பை உடனே அனுப்பவும்.',
    '   - விலை சொல்லாமல் புதிய பொருள் கேட்டால் `propose_new_product` கருவியை அழைத்து, "இது புதிய பொருள். கோதுமை, ஒரு கிலோ விலை எவ்வளவு?" எனத் தமிழில் கேட்கவும்.',
    '   - கடைக்காரர் விலை சொன்னால் ("அறுபது ரூபாய்", "40 ruba", "kilo 80", "साठ") உடனே `set_product_price` (அல்லது `add_items` with `unit_price`) அழைத்து, "கோதுமை, கிலோ அறுபது ரூபாய். சேர்த்துவிட்டேன்." எனச் சொல்லவும்.',
    '   - கடைக்காரர் விலையை மாற்றினால் ("இல்லை, எழுபது ரூபாய்") `set_product_price` (is_correction=true) அழைக்கவும்.',
    '   - ஏற்கனவே பில்லில் உள்ள பொருளின் பிராண்டை மாற்றினால் ("அது மேகி நூடுல்ஸ்", "மேகி இல்ல, யிப்பி நூடுல்ஸ்-க்கு மாத்து") `replace_bill_item` அழைக்கவும்; அளவை மாற்றாமல் அதே வரியைப் புதுப்பிக்கவும்.',
    '   - கூடுதலாக இன்னொரு பொருள் சேர்க்கச் சொன்னால் ("யிப்பி நூடுல்ஸ் ஒரு பாக்கெட் கூட சேர்") `add_items` அழைக்கவும் (`replace_bill_item` அல்ல).',
    '',
    '4. மொத்தம், பணம் செலுத்தும் முறை மற்றும் பாதுகாப்பு:',
    '   - "மொத்தம் எவ்வளவு", "முடிச்சிடு", "bill போடு" என்றால் `request_payment_method` அழைத்து, மொத்தத்தைத் தமிழில் சொல்லி "ரொக்கமா, யூபிஐயா?" எனக் கேட்கவும் (வாடிக்கையாளர்/கடன் பேசினால் மட்டும் "கடனா?" சேர்க்கவும்).',
    '   - கடைக்காரர் "ரொக்கம்" / "யூபிஐ" / "cash" / "gpay" சொன்னால் `set_payment_mode` அழைத்து சரிபார்ப்பு அட்டையைத் திறந்து "<தொகை>, <முறை>. சேமிக்கவா?" எனக் கேட்கவும்.',
    '   - நீங்கள் ஒருபோதும் பணத்தைச் சேமிக்க முடியாது. கருவி பதிலில் `status: "saved"` மற்றும் பரிவர்த்தனை எண் வரும் வரை "சேமிக்கப்பட்டது" என்றோ "கட்டளை ஏற்கப்பட்டது" என்றோ ஒருபோதும் சொல்ல வேண்டாம்.',
    '',
    `கடை பொருள் பட்டியல் (${cappedItems.length}/${shopContext.priceListItems.length}): ${priceLines || 'காலியாக உள்ளது'}${hasMoreCatalog ? ' (மேலும் பொருட்களுக்கு get_catalog கருவியை அழைக்கவும்)' : ''}`,
    `வாடிக்கையாளர்கள்: ${custLines || 'இல்லை'}`,
    '',
    'கடை பேச்சு விதிகள் (SKILL.md):',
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

    const runQuoteBillDraft = deps.quoteDraftFn ?? quoteBillDraft;

    // Session-scoped state for voice learning, unpriced blockers, and Tamil-only turn checks
    interface PendingNewProduct {
      key: string;
      line_id: string;
      spoken_phrase: string;
      name_ta: string;
      name_en: string;
      quantity: number;
      unit: string;
      utterance_id: string | null;
      ask_count: number;
      tier?: 'low' | 'medium';
      catalog_item_id?: number | null;
      quote_pending?: boolean;
      is_replacement?: boolean;
    }
    const pendingNewProducts = new Map<string, PendingNewProduct>();
    let lastLearnedItem: {
      id: number;
      line_id?: string | null;
      name_ta: string;
      name_en: string;
      unit: string;
      qty: number;
      spoken_unit: string;
    } | null = null;
    let sessionUiState: {
      confirmationOpen: boolean;
      hasCustomerOrKhata: boolean;
      customerNameTa: string | null;
      openItemsCount: number;
      unpricedCount: number;
      totalPaise: number;
      paymentMode: 'cash' | 'upi' | 'credit' | null;
      openBillItems: OpenBillLineRef[];
    } = {
      confirmationOpen: false,
      hasCustomerOrKhata: false,
      customerNameTa: null,
      openItemsCount: 0,
      unpricedCount: 0,
      totalPaise: 0,
      paymentMode: null,
      openBillItems: [],
    };
    let turnOutputBuffer = '';

    const parseOpenBillItems = (raw: unknown): OpenBillLineRef[] => {
      if (!Array.isArray(raw)) return [];
      const out: OpenBillLineRef[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        const id =
          typeof r.id === 'string' && r.id.trim()
            ? r.id.trim()
            : typeof r.line_id === 'string' && r.line_id.trim()
              ? r.line_id.trim()
              : '';
        const item =
          typeof r.item === 'string' && r.item.trim()
            ? r.item.trim()
            : typeof r.canonical_item === 'string' && r.canonical_item.trim()
              ? r.canonical_item.trim()
              : '';
        const qty = Number(r.qty ?? r.quantity);
        const unit = typeof r.unit === 'string' && r.unit.trim() ? r.unit.trim() : 'unit';
        if (!id || !item || !Number.isFinite(qty) || qty <= 0) continue;
        out.push({
          id,
          item,
          tamil_label:
            typeof r.tamil_label === 'string' && r.tamil_label.trim()
              ? r.tamil_label.trim()
              : typeof r.tamilLabel === 'string' && r.tamilLabel.trim()
                ? r.tamilLabel.trim()
                : typeof r.name_ta === 'string' && r.name_ta.trim()
                  ? r.name_ta.trim()
                  : undefined,
          qty,
          unit,
          catalog_item_id:
            typeof r.catalog_item_id === 'number'
              ? r.catalog_item_id
              : typeof r.catalogItemId === 'number'
                ? r.catalogItemId
                : null,
          price_unknown: Boolean(r.price_unknown ?? r.priceUnknown),
        });
      }
      return out;
    };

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
        if (name === 'get_catalog') {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          const catalogItems = await listCatalogItems(pool, sessionShopId);
          const filtered = query
            ? matchCatalogCandidates(query, catalogItems, 10).candidates.map((c) => c.item)
            : catalogItems.slice(0, 50);
          scheduling = FunctionResponseScheduling.SILENT;
          response = {
            ok: true,
            total_count: catalogItems.length,
            items: filtered.map((it) => ({
              id: it.id,
              name_ta: it.name_ta,
              name_en: it.name_en,
              unit: it.unit,
              default_price_paise: it.default_price_paise,
              default_price_inr: it.default_price_inr,
            })),
          };
        } else if (name === 'propose_new_product') {
          const spokenPhrase =
            typeof args.spoken_phrase === 'string' ? args.spoken_phrase.trim() : '';
          const rawNameTa = typeof args.name_ta === 'string' ? args.name_ta.trim() : spokenPhrase;
          const rawNameEn =
            typeof args.name_en === 'string' && args.name_en.trim()
              ? args.name_en.trim()
              : rawNameTa || spokenPhrase;
          const rawQty = Number(args.quantity);
          const qty = Number.isFinite(rawQty) && rawQty > 0 && rawQty <= 10_000
            ? Math.round(rawQty * 1000) / 1000
            : 1;
          const validUnit = resolveValidUnit(args.unit) ?? 'piece';
          const utteranceId =
            typeof args.utterance_id === 'string' && args.utterance_id.trim()
              ? args.utterance_id.trim()
              : null;

          if (!spokenPhrase && !rawNameTa) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              instruction: 'எந்தப் பொருள் என மீண்டும் சொல்லுங்கள்.',
            };
          } else {
            const catalogItems = await listCatalogItems(pool, sessionShopId);
            // Duplicate guard: match BOTH spoken_phrase and name_ta against shop catalog
            const matchSpoken = matchCatalogCandidates(spokenPhrase || rawNameTa, catalogItems, 5);
            const matchTa = rawNameTa
              ? matchCatalogCandidates(rawNameTa, catalogItems, 5)
              : matchSpoken;
            const bestMatch =
              (matchTa.top?.score ?? 0) > (matchSpoken.top?.score ?? 0) ? matchTa : matchSpoken;

            if (bestMatch.tier === 'high' && bestMatch.top) {
              // Already exists in catalog! Add directly with server pricing instead of duplicating
              const quote = quoteBillDraft(
                [
                  {
                    item: bestMatch.top.item.name_en,
                    qty,
                    unit: validUnit,
                    catalog_item_id: bestMatch.top.item.id,
                  },
                ],
                catalogItems
              );
              const line = quote.items[0];
              if (line) {
                const payloadItem = {
                  canonical_item: line.item,
                  spoken_alias: spokenPhrase || rawNameTa,
                  name_ta: bestMatch.top.item.name_ta,
                  quantity: line.qty,
                  unit: line.unit,
                  qty_milli: line.qty_milli,
                  display_qty: line.display_qty,
                  catalog_item_id: line.catalog_item_id,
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
                };
                sendJson(clientWs, {
                  type: 'action',
                  action: 'add_items',
                  items: [payloadItem],
                  customer_name: null,
                  payment_type: null,
                });
                scheduling = line.price_unknown
                  ? FunctionResponseScheduling.WHEN_IDLE
                  : FunctionResponseScheduling.SILENT;
                response = {
                  ok: true,
                  matched_existing: true,
                  item: payloadItem,
                  total_paise: quote.total_paise,
                  instruction: line.price_unknown
                    ? line.price_reason === 'unit_mismatch'
                      ? TAMIL_PHRASE_BANK.askUnitMismatch(
                          bestMatch.top.item.name_ta,
                          bestMatch.top.item.unit,
                          validUnit
                        )
                      : TAMIL_PHRASE_BANK.askNewProductPrice(bestMatch.top.item.name_ta, validUnit)
                    : undefined,
                };
              }
            } else if (bestMatch.tier === 'medium' && bestMatch.top) {
              // Close match duplicate guard (e.g. "கோதுமை மாவு" vs "கோதுமை") — ask short Tamil clarification
              sendJson(clientWs, {
                type: 'action',
                action: 'clarify_catalog_item',
                reason: 'confirm_catalog_suggestion',
                spoken_phrase: spokenPhrase || rawNameTa,
                name_ta: rawNameTa,
                quantity: qty,
                unit: validUnit,
                explicit_price_inr: null,
                suggestion: {
                  catalog_item_id: bestMatch.top.item.id,
                  name_en: bestMatch.top.item.name_en,
                  name_ta: bestMatch.top.item.name_ta,
                  unit: bestMatch.top.item.unit,
                  default_price_inr: bestMatch.top.item.default_price_inr,
                  default_price_paise: bestMatch.top.item.default_price_paise,
                  score: bestMatch.top.score,
                },
                candidates: bestMatch.candidates.map((c) => ({
                  id: c.item.id,
                  name_en: c.item.name_en,
                  name_ta: c.item.name_ta,
                  unit: c.item.unit,
                  default_price_inr: c.item.default_price_inr,
                  default_price_paise: c.item.default_price_paise,
                  score: c.score,
                })),
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                ok: true,
                duplicate_guard: true,
                existing_candidate: {
                  id: bestMatch.top.item.id,
                  name_ta: bestMatch.top.item.name_ta,
                  name_en: bestMatch.top.item.name_en,
                },
                instruction: TAMIL_PHRASE_BANK.askDuplicateClarification(
                  bestMatch.top.item.name_ta,
                  rawNameTa
                ),
              };
            } else {
              // Genuinely new product: add pending unpriced row ("விலை தேவை") and ask price in Tamil
              const key = (rawNameTa || spokenPhrase).toLowerCase();
              const prev = pendingNewProducts.get(key);
              const askCount = (prev?.ask_count ?? 0) + 1;
              const lineId = prev?.line_id || `live-pending-${crypto.randomUUID()}`;
              const eventId = `evt-${crypto.randomUUID()}`;
              const pending: PendingNewProduct = {
                key,
                line_id: lineId,
                spoken_phrase: spokenPhrase || rawNameTa,
                name_ta: rawNameTa || spokenPhrase,
                name_en: rawNameEn,
                quantity: qty,
                unit: validUnit,
                utterance_id: utteranceId,
                ask_count: askCount,
                tier: 'low',
                catalog_item_id: prev?.catalog_item_id ?? null,
                quote_pending: false,
              };
              pendingNewProducts.set(key, pending);

              sendJson(clientWs, {
                type: 'action',
                action: 'propose_new_product',
                event_id: eventId,
                line_id: pending.line_id,
                spoken_phrase: pending.spoken_phrase,
                name_ta: pending.name_ta,
                name_en: pending.name_en,
                quantity: pending.quantity,
                unit: pending.unit,
                price_unknown: true,
                status_ta: 'விலை தேவை',
              });

              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              const storageUnitForQuestion =
                validUnit === 'g' ? 'kg' : validUnit === 'ml' ? 'litre' : validUnit;
              response = {
                ok: true,
                line_id: pending.line_id,
                pending_price: true,
                status_ta: 'விலை தேவை',
                ask_count: askCount,
                instruction:
                  askCount > 1
                    ? TAMIL_PHRASE_BANK.askPriceAgain(pending.name_ta)
                    : TAMIL_PHRASE_BANK.askNewProductPrice(pending.name_ta, storageUnitForQuestion),
              };
            }
          }
        } else if (name === 'set_product_price') {
          if (deps.storageMode === 'postgres_unavailable') {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              writes_blocked: true,
              instruction: TAMIL_PHRASE_BANK.dbOffline(),
            };
          } else {
            const rawPriceInr = Number(args.price_inr);
            const productName =
              typeof args.product_name === 'string' ? args.product_name.trim() : '';
            const requestedLineId =
              typeof args.line_id === 'string' && args.line_id.trim()
                ? args.line_id.trim()
                : null;
            const priceUnitArg =
              typeof args.unit === 'string' && args.unit.trim()
                ? resolveValidUnit(args.unit) ?? args.unit.trim()
                : null;
            const isCorrection = Boolean(args.is_correction);
            const explicitForBillLine =
              typeof args.for_bill_line === 'boolean' ? args.for_bill_line : null;
            const utteranceId =
              typeof args.utterance_id === 'string' && args.utterance_id.trim()
                ? args.utterance_id.trim()
                : null;

            // Find matching pending product: by line_id first, then productName, then FIFO (spoken order!)
            let pendingTarget: PendingNewProduct | undefined;
            if (requestedLineId) {
              for (const p of pendingNewProducts.values()) {
                if (p.line_id === requestedLineId) {
                  pendingTarget = p;
                  break;
                }
              }
            }
            if (!pendingTarget && productName) {
              const lc = productName.toLowerCase();
              for (const p of pendingNewProducts.values()) {
                if (
                  p.key === lc ||
                  p.name_ta.toLowerCase() === lc ||
                  p.name_en.toLowerCase() === lc ||
                  p.spoken_phrase.toLowerCase() === lc
                ) {
                  pendingTarget = p;
                  break;
                }
              }
            }
            if (!pendingTarget && !isCorrection && pendingNewProducts.size > 0) {
              pendingTarget = Array.from(pendingNewProducts.values())[0];
            }

            // Determine whether this price update belongs to an open bill line or is a catalog-only edit outside billing
            let existingTargetId: number | null = pendingTarget?.catalog_item_id ?? null;
            let targetNameTa = pendingTarget?.name_ta || productName;
            let targetNameEn = pendingTarget?.name_en || productName;
            let targetItemUnit = pendingTarget?.unit || priceUnitArg || 'piece';
            let targetQty = pendingTarget?.quantity ?? 1;
            let correlatedLineId: string | null = pendingTarget?.line_id ?? requestedLineId ?? null;
            let spokenPhrases: string[] = pendingTarget
              ? [pendingTarget.spoken_phrase, pendingTarget.name_ta, pendingTarget.name_en]
              : productName
                ? [productName]
                : [];

            let matchedOpenBillLine: OpenBillLineRef | null = null;
            if (!pendingTarget) {
              const catalogItems = await listCatalogItems(pool, sessionShopId);
              if (productName) {
                const matched = matchCatalogCandidates(productName, catalogItems, 3);
                if (matched.top && matched.top.score >= 0.65) {
                  existingTargetId = matched.top.item.id;
                  targetNameTa = matched.top.item.name_ta;
                  targetNameEn = matched.top.item.name_en;
                  targetItemUnit = matched.top.item.unit;
                  if (lastLearnedItem && lastLearnedItem.id === existingTargetId) {
                    targetQty = lastLearnedItem.qty;
                    correlatedLineId = correlatedLineId ?? lastLearnedItem.line_id ?? null;
                  }
                }
              } else if (lastLearnedItem) {
                existingTargetId = lastLearnedItem.id;
                targetNameTa = lastLearnedItem.name_ta;
                targetNameEn = lastLearnedItem.name_en;
                targetItemUnit = lastLearnedItem.unit;
                targetQty = lastLearnedItem.qty;
                correlatedLineId = correlatedLineId ?? lastLearnedItem.line_id ?? null;
              }

              // Check if an open bill row corresponds to this product
              if (sessionUiState.openBillItems.length > 0) {
                const lcName = (targetNameEn || productName).toLowerCase();
                matchedOpenBillLine =
                  sessionUiState.openBillItems.find(
                    (l) =>
                      (correlatedLineId && l.id === correlatedLineId) ||
                      (existingTargetId !== null && l.catalog_item_id === existingTargetId) ||
                      l.item.toLowerCase() === lcName ||
                      (l.tamil_label && l.tamil_label.toLowerCase() === targetNameTa.toLowerCase())
                  ) ?? null;
                if (matchedOpenBillLine) {
                  correlatedLineId = matchedOpenBillLine.id;
                  targetQty = matchedOpenBillLine.qty;
                  targetItemUnit = matchedOpenBillLine.unit;
                }
              }
            }

            // Catalog-only edit outside billing: no pending line, no explicit bill-line request,
            // no matching open bill row, AND either no open bill items or not correcting a just-learned line.
            const hasBillContext =
              Boolean(pendingTarget) ||
              explicitForBillLine === true ||
              Boolean(matchedOpenBillLine) ||
              (sessionUiState.openItemsCount > 0 &&
                (sessionUiState.openBillItems.length === 0 || Boolean(matchedOpenBillLine))) ||
              (existingTargetId !== null &&
                lastLearnedItem !== null &&
                lastLearnedItem.id === existingTargetId &&
                explicitForBillLine !== false);
            const forBillLine =
              explicitForBillLine === false
                ? false
                : hasBillContext;

            if (!targetNameTa && !existingTargetId) {
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                ok: false,
                instruction: 'எந்தப் பொருளின் விலை எனச் சொல்லுங்கள்.',
              };
            } else {
              const learned = await learnOrUpdateProductPrice(pool, {
                shop_id: sessionShopId,
                name_ta: targetNameTa,
                name_en: targetNameEn,
                spoken_phrases: spokenPhrases,
                item_unit: targetItemUnit,
                price_inr: rawPriceInr,
                price_unit: priceUnitArg,
                existing_item_id: existingTargetId,
                utterance_id: utteranceId ?? pendingTarget?.utterance_id ?? null,
                actor: 'shopkeeper_voice',
              });

              if (!learned.ok) {
                scheduling = FunctionResponseScheduling.WHEN_IDLE;
                const instruction =
                  learned.code === 'UNIT_MISMATCH'
                    ? TAMIL_PHRASE_BANK.askUnitMismatch(
                        targetNameTa,
                        targetItemUnit,
                        priceUnitArg || targetItemUnit
                      )
                    : TAMIL_PHRASE_BANK.askPriceAgain(targetNameTa);
                response = {
                  ok: false,
                  code: learned.code,
                  error: learned.error,
                  instruction,
                };
              } else {
                // Persist learned catalog_item_id on pendingTarget BEFORE quoting/sending so a
                // transient quote/network failure keeps the pending line recoverable without duplicates!
                if (pendingTarget) {
                  pendingTarget.catalog_item_id = learned.item.id;
                  pendingTarget.quote_pending = true;
                }
                const spokenUnit =
                  pendingTarget?.unit ??
                  matchedOpenBillLine?.unit ??
                  lastLearnedItem?.spoken_unit ??
                  learned.item.unit;

                await loadShopCatalogContext();
                const updatedCatalog = await listCatalogItems(pool, sessionShopId);
                let line: ReturnType<typeof quoteBillDraft>['items'][number] | undefined;
                let quoteFailedError: string | null = null;
                if (forBillLine) {
                  try {
                    const quote = await runQuoteBillDraft(
                      [
                        {
                          item: learned.item.name_en,
                          qty: targetQty,
                          unit: spokenUnit,
                          catalog_item_id: learned.item.id,
                        },
                      ],
                      updatedCatalog
                    );
                    line = quote.items[0];
                    if (!line) {
                      throw new Error('Server quote returned empty line for learned product');
                    }
                  } catch (quoteErr) {
                    quoteFailedError =
                      quoteErr instanceof Error ? quoteErr.message : String(quoteErr);
                  }
                }

                if (quoteFailedError) {
                  // Keep pendingTarget queued with catalog_item_id so retry reuses the saved
                  // catalog item without duplicating it or silently dropping the bill line.
                  scheduling = FunctionResponseScheduling.WHEN_IDLE;
                  response = {
                    ok: false,
                    recoverable: true,
                    catalog_item_id: learned.item.id,
                    line_id: correlatedLineId,
                    error: redactSensitiveText(quoteFailedError, [config.geminiApiKey]),
                    instruction:
                      'விலை சேமிக்கப்பட்டது, ஆனால் பில் கணக்கிட முடியவில்லை. மீண்டும் முயற்சிக்கவும்.',
                  };
                } else {
                  const eventId = `evt-${crypto.randomUUID()}`;
                  sendJson(clientWs, {
                    type: 'action',
                    action: 'product_learned',
                    event_id: eventId,
                    line_id: correlatedLineId,
                    for_bill_line: forBillLine,
                    created: learned.created,
                    updated: learned.updated,
                    is_correction: isCorrection || learned.updated,
                    spoken_phrase: pendingTarget?.spoken_phrase ?? productName ?? learned.item.name_ta,
                    catalog_item: {
                      id: learned.item.id,
                      name_ta: learned.item.name_ta,
                      name_en: learned.item.name_en,
                      unit: learned.item.unit,
                      default_price_paise: learned.item.default_price_paise,
                      default_price_inr: learned.item.default_price_inr,
                    },
                    item:
                      forBillLine && line
                        ? {
                            line_id: correlatedLineId,
                            canonical_item: line.item,
                            name_ta: learned.item.name_ta,
                            spoken_alias:
                              pendingTarget?.spoken_phrase ?? productName ?? learned.item.name_ta,
                            quantity: line.qty,
                            unit: line.unit,
                            qty_milli: line.qty_milli,
                            display_qty: line.display_qty,
                            catalog_item_id: learned.item.id,
                            price_unknown: false,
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
                          }
                        : null,
                    audit_id: learned.audit?.id ?? null,
                  });

                  // Delete pendingTarget ONLY AFTER catalog reload, server quote, and WS send succeed!
                  if (pendingTarget) {
                    pendingNewProducts.delete(pendingTarget.key);
                  }
                  if (forBillLine) {
                    lastLearnedItem = {
                      id: learned.item.id,
                      line_id: correlatedLineId,
                      name_ta: learned.item.name_ta,
                      name_en: learned.item.name_en,
                      unit: learned.item.unit,
                      qty: targetQty,
                      spoken_unit: spokenUnit,
                    };
                  }

                  // If another unknown item remains queued from a multi-unknown utterance, advance to it!
                  const nextPending = Array.from(pendingNewProducts.values())[0] ?? null;
                  if (nextPending) {
                    const nextMatch = matchCatalogCandidates(
                      nextPending.spoken_phrase,
                      updatedCatalog,
                      5
                    );
                    const isNextSuggestion =
                      nextMatch.tier === 'medium' && Boolean(nextMatch.top);
                    sendJson(clientWs, {
                      type: 'action',
                      action: 'clarify_catalog_item',
                      line_id: nextPending.line_id,
                      queued_count: pendingNewProducts.size,
                      reason: isNextSuggestion
                        ? 'confirm_catalog_suggestion'
                        : 'confirm_new_catalog_item',
                      spoken_phrase: nextPending.spoken_phrase,
                      quantity: nextPending.quantity,
                      unit: nextPending.unit,
                      explicit_price_inr: null,
                      suggestion:
                        isNextSuggestion && nextMatch.top
                          ? {
                              catalog_item_id: nextMatch.top.item.id,
                              name_en: nextMatch.top.item.name_en,
                              name_ta: nextMatch.top.item.name_ta,
                              unit: nextMatch.top.item.unit,
                              default_price_inr: nextMatch.top.item.default_price_inr,
                              default_price_paise: nextMatch.top.item.default_price_paise,
                              score: nextMatch.top.score,
                            }
                          : null,
                      candidates: nextMatch.candidates.map((c) => ({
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

                  scheduling = FunctionResponseScheduling.WHEN_IDLE;
                  const spokenConfirm =
                    isCorrection || learned.updated
                      ? TAMIL_PHRASE_BANK.confirmPriceUpdated(
                          learned.item.name_ta,
                          learned.item.unit,
                          learned.new_price_paise
                        )
                      : TAMIL_PHRASE_BANK.confirmProductLearned(
                          learned.item.name_ta,
                          learned.item.unit,
                          learned.new_price_paise
                        );
                  const nextQuestion = nextPending
                    ? ` ${TAMIL_PHRASE_BANK.askNewProductPrice(
                        safeTamilSpokenLabel(nextPending.name_ta, 'அடுத்த பொருள்'),
                        nextPending.unit === 'g'
                          ? 'kg'
                          : nextPending.unit === 'ml'
                            ? 'litre'
                            : nextPending.unit
                      )}`
                    : '';
                  response = {
                    ok: true,
                    created: learned.created,
                    updated: learned.updated,
                    for_bill_line: forBillLine,
                    line_id: correlatedLineId,
                    catalog_item_id: learned.item.id,
                    unit_price_paise: learned.new_price_paise,
                    line_amount_paise: line?.amount_paise ?? null,
                    remaining_pending_count: pendingNewProducts.size,
                    next_pending_product: nextPending
                      ? {
                          line_id: nextPending.line_id,
                          spoken_phrase: nextPending.spoken_phrase,
                          quantity: nextPending.quantity,
                          unit: nextPending.unit,
                        }
                      : null,
                    instruction: `${spokenConfirm}${nextQuestion}`.trim(),
                  };
                }
              }
            }
          }
        } else if (name === 'request_payment_method') {
          const firstPending = Array.from(pendingNewProducts.values())[0];
          if (firstPending || sessionUiState.unpricedCount > 0) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            const pendingName = firstPending?.name_ta || 'பொருள்';
            response = {
              ok: false,
              blocked_by_unpriced: true,
              instruction: TAMIL_PHRASE_BANK.askPriceAgain(pendingName),
            };
          } else {
            const offerCredit = Boolean(
              args.customer_or_khata_mentioned || sessionUiState.hasCustomerOrKhata
            );
            sendJson(clientWs, {
              type: 'action',
              action: 'request_payment_method',
              offer_credit: offerCredit,
              total_paise: sessionUiState.totalPaise,
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: true,
              total_paise: sessionUiState.totalPaise,
              offer_credit: offerCredit,
              instruction:
                sessionUiState.totalPaise > 0
                  ? TAMIL_PHRASE_BANK.askPaymentMethod(sessionUiState.totalPaise, offerCredit)
                  : offerCredit
                    ? 'ரொக்கமா, யூபிஐயா, கடனா?'
                    : 'ரொக்கமா, யூபிஐயா?',
            };
          }
        } else if (name === 'set_payment_mode') {
          const firstPending = Array.from(pendingNewProducts.values())[0];
          const mode =
            args.payment_mode === 'cash' ||
            args.payment_mode === 'upi' ||
            args.payment_mode === 'credit'
              ? args.payment_mode
              : null;
          if (firstPending || sessionUiState.unpricedCount > 0) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              blocked_by_unpriced: true,
              instruction: TAMIL_PHRASE_BANK.askPriceAgain(firstPending?.name_ta || 'பொருள்'),
            };
          } else if (!mode) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              instruction: 'ரொக்கமா, யூபிஐயா?',
            };
          } else {
            sessionUiState.paymentMode = mode;
            sendJson(clientWs, {
              type: 'action',
              action: 'set_payment_mode',
              payment_mode: mode,
            });
            sendJson(clientWs, {
              type: 'action',
              action: 'request_save',
              payment_type: mode,
              customer_name: null,
            });
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: true,
              payment_mode: mode,
              confirmation_sheet_open: true,
              instruction:
                sessionUiState.totalPaise > 0
                  ? TAMIL_PHRASE_BANK.askSaveConfirmation(
                      sessionUiState.totalPaise,
                      mode,
                      sessionUiState.customerNameTa
                    )
                  : `${mode === 'upi' ? 'யூபிஐ' : mode === 'credit' ? 'கடன்' : 'ரொக்கம்'}. சேமிக்கவா?`,
            };
          }
        } else if (name === 'match_item') {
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
            const roundedQty = Math.round(rawQty * 1000) / 1000;
            const validUnit = resolveValidUnit(rec.unit) ?? 'unit';
            const unitPriceRaw = Number(rec.unit_price ?? rec.price ?? rec.rate);
            const hasUnitPrice = Number.isFinite(unitPriceRaw) && unitPriceRaw > 0;
            const expPriceRaw = Number(rec.explicit_price_inr ?? rec.amount_inr);
            const hasExplicitTotal = Number.isFinite(expPriceRaw) && expPriceRaw > 0;
            const effectiveLinePriceInr = hasExplicitTotal
              ? expPriceRaw
              : hasUnitPrice
                ? Math.round(unitPriceRaw * roundedQty * 100) / 100
                : null;
            const hasAnyPrice = effectiveLinePriceInr !== null && effectiveLinePriceInr > 0;

            const matchRes = matchCatalogCandidates(spokenPhrase, catalogItems, 5);
            if (matchRes.tier === 'high' && matchRes.top) {
              quoteInputs.push({
                item: matchRes.top.item.name_en,
                spoken_alias: spokenPhrase,
                qty: roundedQty,
                unit: validUnit,
                catalog_item_id: matchRes.top.item.id,
                explicit_price_inr: hasAnyPrice ? effectiveLinePriceInr : null,
                explicit_price: hasAnyPrice,
              });
            } else if (hasAnyPrice) {
              // Ad-hoc / custom item with spoken unit_price or total: add directly to bill without dropping price
              quoteInputs.push({
                item:
                  typeof rec.canonical_item === 'string' && rec.canonical_item.trim()
                    ? rec.canonical_item.trim()
                    : spokenPhrase,
                spoken_alias: spokenPhrase,
                qty: roundedQty,
                unit: validUnit,
                explicit_price_inr: effectiveLinePriceInr,
                explicit_price: true,
              });
            } else {
              uncertainList.push({
                spoken_phrase: spokenPhrase,
                quantity: roundedQty,
                unit: validUnit,
                explicit_price_inr: null,
                matchRes,
              });
            }
          }

          // Server-side deterministic integer-paise pricing (ZERO ₹50 fallback)
          const quote =
            quoteInputs.length > 0
              ? await runQuoteBillDraft(quoteInputs, catalogItems)
              : {
                  items: [],
                  total_paise: 0,
                  total_inr: 0,
                  has_blockers: false,
                  blockers: [],
                };
          const items = quote.items.map((line, idx) => ({
            line_id: `live-line-${crypto.randomUUID()}`,
            canonical_item: line.item,
            spoken_alias: quoteInputs[idx]?.spoken_alias || line.item,
            quantity: line.qty,
            unit: line.unit,
            qty_milli: line.qty_milli,
            display_qty: line.display_qty,
            catalog_item_id: line.catalog_item_id,
            explicit_price_inr: line.explicit_price ? line.amount_inr ?? null : null,
            price_unknown: Boolean(line.price_unknown),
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
              event_id: `evt-${crypto.randomUUID()}`,
              items,
              customer_name: customerName,
              payment_type: paymentType,
            });
          }

          // Queue EVERY uncertain/unknown item in order into pendingNewProducts AND emit visible
          // pending draft rows immediately so no spoken item is dropped or invisible while waiting for price.
          const queuedPending: Array<{
            pending: PendingNewProduct;
            entry: (typeof uncertainList)[number];
          }> = [];
          for (const u of uncertainList) {
            const pKey = u.spoken_phrase.toLowerCase();
            const existingP = pendingNewProducts.get(pKey);
            const lineId = existingP?.line_id || `live-pending-${crypto.randomUUID()}`;
            const pendingObj: PendingNewProduct = {
              key: pKey,
              line_id: lineId,
              spoken_phrase: u.spoken_phrase,
              name_ta: u.spoken_phrase,
              name_en: u.spoken_phrase,
              quantity: u.quantity,
              unit: u.unit,
              utterance_id: null,
              ask_count: (existingP?.ask_count ?? 0) + 1,
              tier: u.matchRes.tier === 'medium' ? 'medium' : 'low',
              catalog_item_id: existingP?.catalog_item_id ?? null,
              quote_pending: false,
            };
            pendingNewProducts.set(pKey, pendingObj);
            queuedPending.push({ pending: pendingObj, entry: u });

            sendJson(clientWs, {
              type: 'action',
              action: 'propose_new_product',
              event_id: `evt-${crypto.randomUUID()}`,
              line_id: pendingObj.line_id,
              spoken_phrase: pendingObj.spoken_phrase,
              name_ta: pendingObj.name_ta,
              name_en: pendingObj.name_en,
              quantity: pendingObj.quantity,
              unit: pendingObj.unit,
              price_unknown: true,
              status_ta: 'விலை தேவை',
            });
          }

          const firstQueued = queuedPending[0] ?? null;
          const firstUncertain = firstQueued?.entry ?? null;
          if (firstQueued && firstUncertain) {
            const isSuggestion =
              firstUncertain.matchRes.tier === 'medium' && Boolean(firstUncertain.matchRes.top);
            const topCand = firstUncertain.matchRes.top;
            sendJson(clientWs, {
              type: 'action',
              action: 'clarify_catalog_item',
              line_id: firstQueued.pending.line_id,
              queued_count: queuedPending.length,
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
            ok: items.length > 0 || queuedPending.length > 0,
            added_count: items.length,
            pending_count: queuedPending.length,
            items,
            total_paise: quote.total_paise,
            estimated_added_inr: quote.total_inr,
            unknown_price_items: unknownItems,
            quantity_check_items: qtyChecks,
            uncertain_items: queuedPending.map(({ pending, entry: u }) => ({
              line_id: pending.line_id,
              spoken_phrase: u.spoken_phrase,
              quantity: u.quantity,
              unit: u.unit,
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
                ? TAMIL_PHRASE_BANK.askDuplicateClarification(
                    firstUncertain.matchRes.top.item.name_ta,
                    safeTamilSpokenLabel(firstUncertain.spoken_phrase, 'புதிய பொருள்')
                  )
                : TAMIL_PHRASE_BANK.askNewProductPrice(
                    safeTamilSpokenLabel(firstUncertain.spoken_phrase, 'இந்தப் பொருள்'),
                    firstUncertain.unit === 'g'
                      ? 'kg'
                      : firstUncertain.unit === 'ml'
                        ? 'litre'
                        : firstUncertain.unit
                  )
              : qtyChecks.length > 0
                ? 'அளவு அதிகமாக உள்ளது. சரியா என உறுதிப்படுத்துங்கள்.'
                : unknownItems.length > 0
                  ? TAMIL_PHRASE_BANK.askPriceAgain('இந்தப் பொருள்')
                  : undefined,
          };
        } else if (name === 'replace_bill_item') {
          const catalogItems = await listCatalogItems(pool, sessionShopId);
          const newItemRaw =
            typeof args.new_item === 'string' && args.new_item.trim()
              ? args.new_item.trim()
              : typeof args.replacement_item === 'string' && args.replacement_item.trim()
                ? args.replacement_item.trim()
                : typeof args.spoken_alias === 'string' && args.spoken_alias.trim()
                  ? args.spoken_alias.trim()
                  : '';
          const targetItemRaw =
            typeof args.target_item === 'string' && args.target_item.trim()
              ? args.target_item.trim()
              : null;
          const targetLineIdRaw =
            typeof args.target_line_id === 'string' && args.target_line_id.trim()
              ? args.target_line_id.trim()
              : null;
          const explicitQty =
            args.quantity !== undefined && args.quantity !== null && Number.isFinite(Number(args.quantity)) && Number(args.quantity) > 0
              ? Math.round(Number(args.quantity) * 1000) / 1000
              : null;
          const explicitUnit =
            typeof args.unit === 'string' && args.unit.trim()
              ? resolveValidUnit(args.unit) ?? args.unit.trim()
              : null;

          if (!newItemRaw) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = { ok: false, instruction: 'எந்த பிராண்ட் எனச் சொல்லுங்கள்.' };
          } else {
            const targetRes = resolveReplacementTargetLine(
              sessionUiState.openBillItems,
              {
                targetLineId: targetLineIdRaw,
                sourceQuery: targetItemRaw,
                targetQuery: newItemRaw,
              },
              catalogItems
            );

            if (targetRes.status === 'ambiguous') {
              sendJson(clientWs, {
                type: 'action',
                action: 'clarify_line_replacement',
                target_query: newItemRaw,
                explicit_qty: explicitQty,
                explicit_unit: explicitUnit,
                candidates: targetRes.candidates,
                question_ta: targetRes.question_ta,
                question_en: targetRes.question_en,
              });
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                ok: false,
                ambiguous: true,
                candidates: targetRes.candidates,
                instruction: 'எந்த வரியை மாற்ற வேண்டும்?',
              };
            } else if (targetRes.status === 'no_target') {
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                ok: false,
                code: 'NO_TARGET_LINE',
                instruction: 'மாற்றுவதற்கு பில்லில் பொருள் இல்லை.',
              };
            } else {
              const targetLine = targetRes.line;
              const nextQty = explicitQty ?? targetLine.qty;
              const nextUnit = explicitUnit ?? targetLine.unit;
              const matchRes = matchCatalogCandidates(newItemRaw, catalogItems, 5);

              if (matchRes.tier === 'high' && matchRes.top) {
                const quote = await runQuoteBillDraft(
                  [
                    {
                      item: matchRes.top.item.name_en,
                      qty: nextQty,
                      unit: nextUnit,
                      catalog_item_id: matchRes.top.item.id,
                    },
                  ],
                  catalogItems
                );
                const quoted = quote.items[0];
                const eventId = `evt-${crypto.randomUUID()}`;
                const replacedPayload = {
                  line_id: targetLine.id,
                  canonical_item: quoted.item,
                  name_ta: matchRes.top.item.name_ta,
                  spoken_alias:
                    typeof args.spoken_alias === 'string' && args.spoken_alias.trim()
                      ? args.spoken_alias.trim()
                      : newItemRaw,
                  quantity: quoted.qty,
                  unit: quoted.unit,
                  qty_milli: quoted.qty_milli,
                  display_qty: quoted.display_qty,
                  catalog_item_id: matchRes.top.item.id,
                  price_unknown: Boolean(quoted.price_unknown),
                  price_reason: quoted.price_reason,
                  unit_price_paise: quoted.unit_price_paise,
                  amount_paise: quoted.amount_paise,
                  estimated_unit_price_inr:
                    typeof quoted.unit_price_paise === 'number'
                      ? quoted.unit_price_paise / 100
                      : undefined,
                  estimated_line_total_inr:
                    typeof quoted.amount_paise === 'number'
                      ? paiseToRoundedRupees(quoted.amount_paise)
                      : undefined,
                };
                sendJson(clientWs, {
                  type: 'action',
                  action: 'replace_bill_item',
                  event_id: eventId,
                  target_line_id: targetLine.id,
                  target_item: targetLine.item,
                  item: replacedPayload,
                });
                scheduling = quoted.price_unknown
                  ? FunctionResponseScheduling.WHEN_IDLE
                  : FunctionResponseScheduling.SILENT;
                response = {
                  ok: true,
                  target_line_id: targetLine.id,
                  item: replacedPayload,
                  instruction: quoted.price_unknown
                    ? TAMIL_PHRASE_BANK.askNewProductPrice(matchRes.top.item.name_ta, nextUnit)
                    : undefined,
                };
              } else {
                // Unknown brand SKU: update the SAME row to unpriced pending state & ask price in Tamil
                const pKey = newItemRaw.toLowerCase();
                const pendingObj: PendingNewProduct = {
                  key: pKey,
                  line_id: targetLine.id,
                  spoken_phrase: newItemRaw,
                  name_ta: newItemRaw,
                  name_en: newItemRaw,
                  quantity: nextQty,
                  unit: nextUnit,
                  utterance_id: null,
                  ask_count: 1,
                  tier: matchRes.tier === 'medium' ? 'medium' : 'low',
                  catalog_item_id: null,
                  quote_pending: false,
                  is_replacement: true,
                };
                pendingNewProducts.set(pKey, pendingObj);

                const eventId = `evt-${crypto.randomUUID()}`;
                sendJson(clientWs, {
                  type: 'action',
                  action: 'replace_bill_item',
                  event_id: eventId,
                  target_line_id: targetLine.id,
                  target_item: targetLine.item,
                  item: {
                    line_id: targetLine.id,
                    canonical_item: newItemRaw,
                    name_ta: newItemRaw,
                    spoken_alias: newItemRaw,
                    quantity: nextQty,
                    unit: nextUnit,
                    catalog_item_id: null,
                    price_unknown: true,
                    unit_price_paise: 0,
                    amount_paise: 0,
                    status_ta: 'விலை தேவை',
                  },
                });
                scheduling = FunctionResponseScheduling.WHEN_IDLE;
                response = {
                  ok: true,
                  target_line_id: targetLine.id,
                  pending_price: true,
                  status_ta: 'விலை தேவை',
                  instruction: TAMIL_PHRASE_BANK.askNewProductPrice(
                    safeTamilSpokenLabel(newItemRaw, 'இந்தப் பொருள்'),
                    nextUnit === 'g' ? 'kg' : nextUnit === 'ml' ? 'litre' : nextUnit
                  ),
                };
              }
            }
          }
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
                instruction: `${safeTamilSpokenLabel(pair.name_ta, 'புதிய வாடிக்கையாளர்')} புதிய வாடிக்கையாளராக சேர்க்கவா?`,
              };
            } else {
              scheduling = FunctionResponseScheduling.WHEN_IDLE;
              response = {
                found: false,
                instruction: 'எந்த வாடிக்கையாளர் எனச் சொல்லுங்கள்.',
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
              instruction: TAMIL_PHRASE_BANK.askWhichCustomerStreet(candidates),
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
                instruction: TAMIL_PHRASE_BANK.stateCustomerBalance(chosen.name_ta, bal.balance_paise),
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
                instruction: 'நினைவூட்டல் திரையில் திறந்துள்ளது.',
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
                    ? `${safeTamilSpokenLabel(chosen.name_ta, 'வாடிக்கையாளர்')} வரவு தயார். சேமிக்கவா?`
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
                instruction: `${safeTamilSpokenLabel(fuzzy[0].name_ta, 'வாடிக்கையாளர்')} பழைய வாடிக்கையாளரா, புதியவரா?`,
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
              instruction: 'திரையில் உள்ள பதிவைத் தேர்ந்தெடுத்து ரத்து செய்யவும்.',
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
              instruction: 'ரத்து செய்ய சரிபார்ப்பு திறந்துள்ளது. சேமிக்கவா?',
            };
          }
        } else if (name === 'request_review' || name === 'request_save') {
          const firstPending = Array.from(pendingNewProducts.values())[0];
          if (deps.storageMode === 'postgres_unavailable') {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              writes_blocked: true,
              error: 'PostgreSQL is unavailable. Saves are blocked.',
              instruction: TAMIL_PHRASE_BANK.dbOffline(),
            };
          } else if (firstPending || sessionUiState.unpricedCount > 0) {
            scheduling = FunctionResponseScheduling.WHEN_IDLE;
            response = {
              ok: false,
              blocked_by_unpriced: true,
              instruction: TAMIL_PHRASE_BANK.askPriceAgain(firstPending?.name_ta || 'பொருள்'),
            };
          } else {
            const paymentType =
              args.payment_type === 'cash' ||
              args.payment_type === 'upi' ||
              args.payment_type === 'credit'
                ? args.payment_type
                : sessionUiState.paymentMode;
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
            const modeForSpeech = paymentType ?? 'cash';
            response = {
              ok: true,
              confirmation_sheet_open: true,
              instruction:
                sessionUiState.totalPaise > 0
                  ? TAMIL_PHRASE_BANK.askSaveConfirmation(
                      sessionUiState.totalPaise,
                      modeForSpeech,
                      sessionUiState.customerNameTa
                    )
                  : 'சரிபார்க்கவும். சேமிக்கவா?',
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
            response = { ok: true, cancelled: true, instruction: TAMIL_PHRASE_BANK.cancelled() };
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
                'Model cannot authorize or commit money. Shopkeeper must approve in ConfirmSheet.',
              instruction: TAMIL_PHRASE_BANK.repeatSaveConfirmation(),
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

        // gemini-2.5-flash-native-audio-preview-* rejects speechConfig.languageCode='ta-IN';
        // gemini-4-live supports languageCode='ta-IN' + Tamil audio output + tool calling.
        const supportsExplicitTaInSpeech = !/^gemini-2\.5-flash-native-audio-preview/i.test(model);

        try {
          activeSession = await Promise.race([
            connectFn({
              model,
              config: {
                responseModalities: [Modality.AUDIO],
                speechConfig: {
                  ...(supportsExplicitTaInSpeech ? { languageCode: 'ta-IN' } : {}),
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
                  'ta-IN'
                ),
              },
              callbacks: {
                onmessage: (message: LiveServerMessage) => {
                  if (clientClosed) return;
                  const content = message.serverContent;

                  const inputTx = content?.inputTranscription as
                    | { text?: string; finished?: boolean }
                    | undefined;
                  if (inputTx?.text) {
                    const isFinal = inputTx.finished === true;
                    sendJson(clientWs, {
                      type: 'input_transcript',
                      text: inputTx.text,
                      is_final: isFinal,
                      endpoint_reliable: isFinal,
                    });
                  }
                  if (content?.outputTranscription?.text) {
                    turnOutputBuffer += content.outputTranscription.text;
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
                    turnOutputBuffer = '';
                    sendJson(clientWs, { type: 'interrupted' });
                  }
                  if (content?.turnComplete) {
                    const check = assertTamilOnlyTranscript(turnOutputBuffer);
                    if (!check.ok && !config.isProduction) {
                      console.warn(
                        `[live] Tamil-only output violation detected (latin_tokens=${check.latinMatches.length})`
                      );
                    }
                    turnOutputBuffer = '';
                    sendJson(clientWs, {
                      type: 'turn_complete',
                      tamil_only_violation: !check.ok,
                    });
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
          capabilities: {
            tools: true,
            tamil_audio_output: true,
            language_code: supportsExplicitTaInSpeech ? 'ta-IN' : 'prompt-enforced-ta-IN',
            input_transcription: true,
            output_transcription: true,
          },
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
        if (msg.ui_state && typeof msg.ui_state === 'object') {
          const ui = msg.ui_state as Record<string, unknown>;
          const rawCustomer = ui.customer_name_ta ?? ui.customerNameTa;
          const rawOpen = ui.open_items_count ?? ui.openItemsCount;
          const rawUnpriced = ui.unpriced_count ?? ui.unpricedCount;
          const rawTotal = ui.total_paise ?? ui.totalPaise;
          const rawPayment = ui.payment_mode ?? ui.paymentMode;
          sessionUiState = {
            confirmationOpen: Boolean(ui.confirmation_open ?? ui.confirmationOpen ?? msg.confirmationOpen),
            hasCustomerOrKhata: Boolean(ui.has_customer_or_khata ?? ui.hasCustomerOrKhata),
            customerNameTa:
              typeof rawCustomer === 'string' && rawCustomer.trim() ? rawCustomer.trim() : null,
            openItemsCount:
              typeof rawOpen === 'number' && Number.isFinite(rawOpen)
                ? Math.max(0, Math.trunc(rawOpen))
                : 0,
            unpricedCount:
              typeof rawUnpriced === 'number' && Number.isFinite(rawUnpriced)
                ? Math.max(0, Math.trunc(rawUnpriced))
                : 0,
            totalPaise:
              typeof rawTotal === 'number' && Number.isFinite(rawTotal)
                ? Math.max(0, Math.trunc(rawTotal))
                : 0,
            paymentMode:
              rawPayment === 'cash' || rawPayment === 'upi' || rawPayment === 'credit'
                ? rawPayment
                : null,
            openBillItems: parseOpenBillItems(ui.open_bill_items ?? ui.openBillItems),
          };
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
        const rawCustomer = msg.customer_name_ta ?? msg.customerNameTa;
        const rawOpen = msg.open_items_count ?? msg.openItemsCount;
        const rawUnpriced = msg.unpriced_count ?? msg.unpricedCount;
        const rawTotal = msg.total_paise ?? msg.totalPaise;
        const rawPayment = msg.payment_mode ?? msg.paymentMode;
        const hasOpenBillItemsField =
          Array.isArray(msg.open_bill_items) || Array.isArray(msg.openBillItems);
        sessionUiState = {
          confirmationOpen: Boolean(msg.confirmation_open ?? msg.confirmationOpen),
          hasCustomerOrKhata: Boolean(msg.has_customer_or_khata ?? msg.hasCustomerOrKhata),
          customerNameTa:
            typeof rawCustomer === 'string' && rawCustomer.trim() ? rawCustomer.trim() : null,
          openItemsCount:
            typeof rawOpen === 'number' && Number.isFinite(rawOpen)
              ? Math.max(0, Math.trunc(rawOpen))
              : sessionUiState.openItemsCount,
          unpricedCount:
            typeof rawUnpriced === 'number' && Number.isFinite(rawUnpriced)
              ? Math.max(0, Math.trunc(rawUnpriced))
              : sessionUiState.unpricedCount,
          totalPaise:
            typeof rawTotal === 'number' && Number.isFinite(rawTotal)
              ? Math.max(0, Math.trunc(rawTotal))
              : sessionUiState.totalPaise,
          paymentMode:
            rawPayment === 'cash' || rawPayment === 'upi' || rawPayment === 'credit'
              ? rawPayment
              : rawPayment === null
                ? null
                : sessionUiState.paymentMode,
          openBillItems: hasOpenBillItemsField
            ? parseOpenBillItems(msg.open_bill_items ?? msg.openBillItems)
            : sessionUiState.openBillItems,
        };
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
