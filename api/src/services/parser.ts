import { type AppConfig, DEFAULT_GEMINI_MODEL } from '../config.js';
import type {
  LedgerItem,
  ParsedActionDraft,
  ParsedIntent,
  PaymentMode,
  ShopParseContext,
  StrictVoiceParseJson,
  VoiceParseIntent,
  VoiceParsePaymentType,
  VoiceParsedCancellation,
  VoiceParsedItem,
} from '../types.js';
import {
  buildCatalogFromLexicon,
  matchCatalogCandidates,
  type CatalogItemRecord,
} from './catalog.js';
import {
  GEMINI_TIMEOUT_MS,
  VOICE_PARSE_RESPONSE_SCHEMA,
  buildContextualPromptText,
  buildThinkingConfig,
  generateStrictVoiceParseJson,
  matchItemWithGemini,
  transcribeAudioWithGemini,
} from './gemini.js';
import { ALLOWED_UNITS, normalizeUnit } from './ledger.js';
import {
  checkQuantitySanity,
  formatCanonicalDisplayQty,
  normalizeCanonicalUnit,
  normalizeSpokenQuantities,
  subtractQuantitiesNormalized,
  toMilliUnits,
} from './quantityGrammar.js';
import {
  crossScriptPhoneticKey,
  hasDevanagariScript,
  hasTamilScript,
  normalizeIndicDigitsAndUnicode,
} from './scriptNormalizer.js';
import { loadTamilLexicon, loadTamilSkillPrompt } from './skillLoader.js';

export interface VoiceParseExtras {
  audioBase64?: string;
  audioMimeType?: string;
  shopContext?: ShopParseContext;
  catalogItems?: CatalogItemRecord[];
}

export interface ParseExtractionResult {
  actions: ParsedActionDraft[];
  cancellations: VoiceParsedCancellation[];
  strict?: StrictVoiceParseJson;
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}

export const BASIC_MODE_NOTICE = 'Basic mode';

const AREA_KEYWORDS = [
  { regex: /\bkumaran(\s+road)?\b|குமரன்/i, area: 'Kumaran Road' },
  { regex: /\bavinashi(\s+road)?\b|அவிநாசி/i, area: 'Avinashi Road' },
  { regex: /\bbazaar(\s+street)?\b|பஜார்/i, area: 'Bazaar Street' },
  { regex: /\btemple(\s+street)?\b|கோவில்/i, area: 'Temple Street' },
  { regex: /\bgandhi(\s+nagar)?\b|காந்தி/i, area: 'Gandhi Nagar' },
];

const CANCEL_PHRASE_REGEX =
  /வேண்டாம்|vendam|vendaam|cancel\s*பண்ணுங்க|cancel\s*pannunga|cancel\s*pannu|\bcancel\b|नहीं|\bnahi\b|நீக்கு|எடுத்துடு|குறைங்க|குறை|கம்மி\s*பண்ணு|கம்மி|\bremove\b|\breduce\b|\bless\b|\bminus\b/i;

const EXPLICIT_CURRENCY_REGEX =
  /(?:₹|rs\.?|inr)\s*\d|\d+(?:\.\d+)?\s*(?:rupees?(?:[-\s]*(?:ku|kku))?|rupay|rooba(?:kku|ku)?|ruba(?:kku|ku)?|ruva(?:kku|ku)?|rs\.?|inr|(?:ரூபாய்|ரூபா|ரூவா|ரூ)(?:க்கு)?)(?=$|\s|[,;!?])|(?:rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)\s*\d/i;

const EXTRA_NON_NAME_WORDS = [
  'general',
  'ledger',
  'sale',
  'sales',
  'cash',
  'upi',
  'gpay',
  'google',
  'pay',
  'phonepe',
  'paytm',
  'credit',
  'udhar',
  'udhaar',
  'kadan',
  'khata',
  'account',
  'repayment',
  'repay',
  'paid',
  'settled',
  'settle',
  'received',
  'balance',
  'baakki',
  'baki',
  'paaki',
  'due',
  'dues',
  'reminder',
  'whatsapp',
  'undo',
  'cancel',
  'revert',
  'remove',
  'vendam',
  'vendaam',
  'nahi',
  'add',
  'check',
  'send',
  'show',
  'tell',
  'give',
  'get',
  'log',
  'record',
  'sold',
  'sell',
  'bought',
  'please',
  'what',
  'is',
  'my',
  'of',
  'a',
  'an',
  'pannu',
  'pannunga',
  'podu',
  'eludhu',
  'eludhiko',
  'anuppu',
  'thandhaanga',
  'thandhar',
  'kuduthaanga',
  'kuduthanga',
  'koduthaanga',
  'kattitaanga',
  'vandhuchu',
  'rupees',
  'rupay',
  'rooba',
  'ruba',
  'ruva',
  'rs',
  'inr',
  'evlo',
  'evalo',
  'how',
  'much',
  'for',
  'to',
  'from',
  'in',
  'on',
  'la',
  'ku',
  'kku',
  'oda',
  'udaiya',
  'the',
  'and',
  'apram',
  'appuram',
  'then',
  'கடன்',
  'பாக்கி',
  'எழுதிக்கோ',
  'எழுது',
  'போடு',
  'கணக்கில்',
  'கணக்கு',
  'குடுத்தாங்க',
  'கொடுத்தாங்க',
  'தந்தாங்க',
  'வந்துச்சு',
  'கட்டிட்டாங்க',
  'கேஷ்',
  'ரொக்கம்',
  'யுபிஐ',
  'ஜிபே',
  'ரூபா',
  'ரூவா',
  'ரூபாய்',
  'ரூ',
  'எவ்வளவு',
  'ரத்து',
  'வேண்டாம்',
  'நீக்கு',
  'எடுத்துடு',
  'பண்ணுங்க',
  'விற்பனை',
  'பண்ணு',
  'அனுப்பு',
  'வாட்ஸ்அப்',
  'ரிமைண்டர்',
  'கடைசி',
  'பதிவை',
  'नहीं',
  'kanakla',
  'kanakkula',
  'kanak',
  'pathipode',
  'pathipodu',
  'pudhu',
  'puthu',
  'new',
  'customer',
  'புதிய',
  'வாடிக்கையாளர்',
  'பதிப்போடு',
  'ரூபாய்க்கு',
  'ரூபாக்கு',
  'ரூவாக்கு',
  'ரூக்கு',
  'roobakku',
  'roobaku',
  'rubakku',
  'rubaku',
  'ruvakku',
  'ruvaku',
  'rupeesku',
  'rupeeskku',
  'தாங்க',
  'thanga',
  'thaanga',
  'கொடுங்க',
  'குடுங்க',
  'kodunga',
  'kudunga',
  'வேணும்',
  'venum',
  'vendum',
  'அண்ணா',
  'anna',
  'அக்கா',
  'akka',
  'தம்பி',
  'thambi',
  'போட்டு',
  'pottu',
  'போதும்',
  'podhum',
  'சரி',
  'sari',
  'ஆமா',
  'aama',
  'ama',
  'அப்பறம்',
  'apparam',
  'இன்னும்',
  'innum',
  'ஒரு',
  'oru',
  'எனக்கு',
  'enakku',
  'enaku',
  'வணக்கம்',
  'vanakkam',
  'குறை',
  'குறைங்க',
  'கம்மி',
  'reduce',
  'less',
  'minus',
  'கொஞ்சம்',
  'konjam',
  'பில்',
  'bill',
];

function getLexiconLookups(shopContext?: ShopParseContext) {
  const lex = loadTamilLexicon();
  const numberValues: Record<string, number> = { ...lex.numbers };
  const unitMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(lex.units)) {
    unitMap[k] = v;
    unitMap[normalizeAscii(k)] = v;
  }

  // Sort item aliases longest-first so multi-word aliases like "பொன்னி அரிசி" match before "அரிசி"
  const itemAliases: Array<{ alias: string; normAlias: string; canonical: string; defaultUnit: string }> = [];
  const synonymToCanonical = new Map<string, string>();
  for (const item of lex.items) {
    synonymToCanonical.set(item.canonical.toLowerCase(), item.canonical);
    synonymToCanonical.set(item.tamil.toLowerCase(), item.canonical);
    for (const syn of item.synonyms) {
      synonymToCanonical.set(syn.toLowerCase(), item.canonical);
      synonymToCanonical.set(normalizeAscii(syn), item.canonical);
      itemAliases.push({
        alias: syn,
        normAlias: normalizeAscii(syn),
        canonical: item.canonical,
        defaultUnit: item.defaultUnit || 'unit',
      });
    }
  }

  if (shopContext?.priceListItems) {
    for (const ctxItem of shopContext.priceListItems) {
      const canTrim = ctxItem.canonical.trim();
      const canLower = canTrim.toLowerCase();
      if (!canLower) continue;
      const defaultUnit = ctxItem.unit || 'unit';
      if (!synonymToCanonical.has(canLower)) {
        synonymToCanonical.set(canLower, canTrim);
        itemAliases.push({
          alias: canTrim,
          normAlias: normalizeAscii(canTrim),
          canonical: canTrim,
          defaultUnit,
        });
      }
      const taTrim = ctxItem.tamil.trim();
      const taLower = taTrim.toLowerCase();
      if (taLower && !synonymToCanonical.has(taLower)) {
        synonymToCanonical.set(taLower, canTrim);
        itemAliases.push({
          alias: taTrim,
          normAlias: normalizeAscii(taTrim),
          canonical: canTrim,
          defaultUnit,
        });
      }
      for (const rawAl of ctxItem.aliases ?? []) {
        const al = rawAl.trim();
        const alLower = al.toLowerCase();
        const alNorm = normalizeAscii(al);
        if (!alLower || synonymToCanonical.has(alLower)) continue;
        synonymToCanonical.set(alLower, canTrim);
        synonymToCanonical.set(alNorm, canTrim);
        itemAliases.push({
          alias: al,
          normAlias: alNorm,
          canonical: canTrim,
          defaultUnit,
        });
      }
    }
  }

  itemAliases.sort((a, b) => b.alias.length - a.alias.length);

  // Sort fractions longest-first so "ஒன்றரை" matches before "அரை"
  const fractions = Object.entries(lex.fractions).sort((a, b) => b[0].length - a[0].length);

  const fillerSet = new Set<string>(
    lex.fillers.flatMap((f) => [f.replace(/\.+$/g, '').trim(), normalizeAscii(f.replace(/\.+$/g, '').trim())])
  );

  const nonItemWords = new Set<string>([
    ...EXTRA_NON_NAME_WORDS.map(normalizeAscii),
    ...Object.keys(numberValues).map(normalizeAscii),
    ...Object.keys(lex.fractions).map(normalizeAscii),
    ...Object.keys(unitMap).map(normalizeAscii),
    ...lex.money_words.map(normalizeAscii),
    ...Array.from(fillerSet),
  ]);

  const nonNameWords = new Set<string>([
    ...Array.from(nonItemWords),
    ...itemAliases.flatMap((it) => it.normAlias.split(/\s+/)),
  ]);

  return {
    lex,
    numberValues,
    unitMap,
    itemAliases,
    synonymToCanonical,
    fractions,
    fillerSet,
    nonItemWords,
    nonNameWords,
  };
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost);
      diag = temp;
    }
  }
  return prev[b.length];
}

function fuzzyMatchItemAlias(
  normToken: string,
  itemAliases: Array<{ alias: string; normAlias: string; canonical: string; defaultUnit: string }>
): { alias: string; canonical: string; defaultUnit: string } | null {
  if (!/^[a-z]{5,}$/.test(normToken)) return null;
  const maxDist = normToken.length >= 6 ? 2 : 1;
  let best: { alias: string; canonical: string; defaultUnit: string; dist: number } | null = null;

  for (const entry of itemAliases) {
    if (entry.normAlias.includes(' ') || !/^[a-z]{4,}$/.test(entry.normAlias)) continue;
    const dist = levenshteinDistance(normToken, entry.normAlias);
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = {
        alias: entry.alias,
        canonical: entry.canonical,
        defaultUnit: entry.defaultUnit,
        dist,
      };
      if (dist === 1 && normToken.length <= 5) break;
    }
  }
  return best ? { alias: best.alias, canonical: best.canonical, defaultUnit: best.defaultUnit } : null;
}

export function normalizeAscii(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function stripCustomerSuffixes(token: string): string {
  return token
    .replace(/['’]s$/i, '')
    .replace(/(?:-)?(udaiya|udaya|oda|ukku|kku|ku|la|account|khata|kanakla|kanakkula|kanak)$/i, '')
    .replace(/(உடைய|ஓட|க்கு|கணக்கில்|கணக்கு)$/g, '')
    .trim();
}

export function extractAreaHint(clause: string): string | null {
  for (const entry of AREA_KEYWORDS) {
    if (entry.regex.test(clause)) {
      return entry.area;
    }
  }
  return null;
}

/**
 * Normalizes a unit string using lexicon.units and standard ledger unit aliases.
 * Returns null if the unit is invalid/unsupported.
 */
export function resolveValidUnit(rawUnit: unknown): string | null {
  if (typeof rawUnit !== 'string') return null;
  const trimmed = rawUnit.trim();
  if (!trimmed) return null;
  const fromGrammar = normalizeCanonicalUnit(trimmed);
  if (fromGrammar && ALLOWED_UNITS.has(fromGrammar)) {
    return fromGrammar;
  }
  const { unitMap } = getLexiconLookups();
  const mapped = unitMap[trimmed] ?? unitMap[normalizeAscii(trimmed)];
  if (mapped && ALLOWED_UNITS.has(mapped)) {
    return mapped;
  }
  try {
    return normalizeUnit(trimmed);
  } catch {
    return null;
  }
}

export function resolveCanonicalItemName(
  rawName: unknown,
  shopContext?: ShopParseContext
): string | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = normalizeIndicDigitsAndUnicode(rawName).trim();
  if (!trimmed) return null;
  const { synonymToCanonical, itemAliases } = getLexiconLookups(shopContext);
  const lower = trimmed.toLowerCase();
  const ascii = normalizeAscii(trimmed);
  const direct = synonymToCanonical.get(lower) ?? synonymToCanonical.get(ascii);
  if (direct) return direct;
  const fuzzy = fuzzyMatchItemAlias(ascii, itemAliases);
  if (fuzzy) return fuzzy.canonical;

  if (hasDevanagariScript(trimmed) || hasTamilScript(trimmed)) {
    const crossKey = crossScriptPhoneticKey(trimmed);
    if (crossKey.length >= 4) {
      for (const entry of itemAliases) {
        if (crossScriptPhoneticKey(entry.alias) === crossKey) {
          return entry.canonical;
        }
      }
    }
  }

  return lower;
}

/**
 * Validates model output against strict JSON contract and ignores any item with invalid unit or quantity.
 */
export function validateStrictVoiceParseOutput(
  raw: unknown,
  shopContext?: ShopParseContext
): StrictVoiceParseJson | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  const rawIntent = typeof obj.intent === 'string' ? obj.intent.trim() : '';
  const validIntents = new Set<VoiceParseIntent>([
    'sale',
    'khata_payment',
    'balance_query',
    'add_customer',
  ]);
  if (!validIntents.has(rawIntent as VoiceParseIntent)) {
    return null;
  }
  const intent = rawIntent as VoiceParseIntent;

  let payment_type: VoiceParsePaymentType = null;
  if (obj.payment_type === 'cash' || obj.payment_type === 'upi' || obj.payment_type === 'credit') {
    payment_type = obj.payment_type;
  }

  const customer_name =
    typeof obj.customer_name === 'string' && obj.customer_name.trim()
      ? obj.customer_name.trim()
      : null;

  const is_new_customer = Boolean(obj.is_new_customer);

  const clarification_question =
    typeof obj.clarification_question === 'string' && obj.clarification_question.trim()
      ? obj.clarification_question.trim()
      : null;

  const rawConfidence = typeof obj.confidence === 'number' ? obj.confidence : Number(obj.confidence);
  const confidence =
    Number.isFinite(rawConfidence) && rawConfidence >= 0 && rawConfidence <= 1
      ? Math.round(rawConfidence * 100) / 100
      : 0.9;

  const items: VoiceParsedItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const canonical = resolveCanonicalItemName(rec.canonical_item ?? rec.item, shopContext);
      if (!canonical) continue;

      const rawQty = rec.quantity ?? rec.qty;
      const qtyNum = typeof rawQty === 'number' ? rawQty : Number(rawQty);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > 10_000) {
        continue;
      }

      const validUnit = resolveValidUnit(rec.unit);
      if (!validUnit) {
        continue;
      }

      const spokenAlias =
        typeof rec.spoken_alias === 'string' && rec.spoken_alias.trim()
          ? rec.spoken_alias.trim()
          : canonical;

      const rawExplicitPrice = rec.explicit_price_inr;
      const explicitPriceNum =
        typeof rawExplicitPrice === 'number'
          ? rawExplicitPrice
          : rawExplicitPrice !== null && rawExplicitPrice !== undefined && rawExplicitPrice !== ''
            ? Number(rawExplicitPrice)
            : NaN;
      const explicit_price_inr =
        Number.isFinite(explicitPriceNum) && explicitPriceNum > 0 && explicitPriceNum <= 1_000_000
          ? Math.round(explicitPriceNum)
          : null;

      items.push({
        canonical_item: canonical,
        spoken_alias: spokenAlias,
        quantity: Math.round(qtyNum * 1000) / 1000,
        unit: validUnit,
        ...(explicit_price_inr !== null ? { explicit_price_inr } : {}),
      });
    }
  }

  const cancellations: VoiceParsedCancellation[] = [];
  if (Array.isArray(obj.cancellations)) {
    for (const entry of obj.cancellations) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const canonical = resolveCanonicalItemName(rec.canonical_item ?? rec.item, shopContext);
      if (!canonical) continue;

      const cancelAll = Boolean(rec.cancel_all);
      const cancelUnit = resolveValidUnit(rec.unit);
      if (cancelAll) {
        cancellations.push({
          canonical_item: canonical,
          cancel_all: true,
          quantity_to_remove: null,
          ...(cancelUnit ? { unit: cancelUnit } : {}),
        });
      } else {
        const rawRem = rec.quantity_to_remove;
        const remNum = typeof rawRem === 'number' ? rawRem : Number(rawRem);
        if (!Number.isFinite(remNum) || remNum <= 0 || remNum > 10_000) {
          continue;
        }
        cancellations.push({
          canonical_item: canonical,
          cancel_all: false,
          quantity_to_remove: Math.round(remNum * 1000) / 1000,
          ...(cancelUnit ? { unit: cancelUnit } : {}),
        });
      }
    }
  }

  const transcript =
    typeof obj.transcript === 'string' && obj.transcript.trim() ? obj.transcript.trim() : null;

  const rawBillTotal = obj.bill_total_inr;
  const billTotalNum =
    typeof rawBillTotal === 'number'
      ? rawBillTotal
      : rawBillTotal !== null && rawBillTotal !== undefined && rawBillTotal !== ''
        ? Number(rawBillTotal)
        : NaN;
  const bill_total_inr =
    Number.isFinite(billTotalNum) && billTotalNum > 0 && billTotalNum <= 1_000_000
      ? Math.round(billTotalNum)
      : null;

  return {
    transcript,
    customer_name,
    is_new_customer,
    items,
    cancellations,
    payment_type,
    intent,
    ...(bill_total_inr !== null ? { bill_total_inr } : {}),
    clarification_question,
    confidence,
  };
}

/**
 * Strips Tamil/Tanglish filler utterances ("ஆ...", "ம்ம்", "இன்னும்") while preserving commas
 * and meaningful tokens so downstream parsing stays clean.
 */
export function stripFillers(input: string): string {
  const { fillerSet } = getLexiconLookups();
  const cleanedPunct = input.replace(/\.{2,}|…/g, ' ');
  const tokens = cleanedPunct.trim().split(/\s+/);
  const kept: string[] = [];

  for (const tok of tokens) {
    const core = tok.replace(/^[,;!?]+|[,;!?]+$/g, '');
    const coreNorm = normalizeAscii(core);
    if (!core) continue;
    if (tokens.length > 1 && (fillerSet.has(core) || fillerSet.has(coreNorm))) {
      if (tok.endsWith(',') && kept.length > 0 && !kept[kept.length - 1].endsWith(',')) {
        kept[kept.length - 1] = `${kept[kept.length - 1]},`;
      }
      continue;
    }
    kept.push(tok);
  }
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Replaces spoken Tamil/Kongu/Tanglish/English number phrases & fractions with numeric literals
 * while preserving surrounding tokens.
 */
export function convertSpokenNumbersToDigits(input: string): string {
  const { numberValues, fractions } = getLexiconLookups();
  const stripped = stripFillers(input);
  return normalizeSpokenQuantities(stripped, numberValues, fractions);
}

const ACTION_VERB_CUE =
  /\b(podu|pathipode|pathipodu|eludhiko|eludhu|add|sale|credit|paid|repay|repayment|thandhaanga|kuduthaanga|koduthaanga|kattitaanga|vandhuchu|balance|baakki|reminder|whatsapp|undo|cash|upi|gpay|ledger|account|kanakla|kanakkula)\b|போடு|எழுதிக்கோ|எழுது|விற்பனை|கடன்|கொடுத்தாங்க|குடுத்தாங்க|தந்தாங்க|கட்டிட்டாங்க|வந்துச்சு|பாக்கி|ரத்து|கேஷ்|ரொக்கம்|யுபிஐ|கணக்கில்/i;

export function splitMultiCommands(rawText: string): string[] {
  const protectedText = rawText.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

  const candidateParts = protectedText
    .split(/[,;]+|\b(?:apram|appuram|and then|then)\b|அப்புறம்|மேலும்/gi)
    .map((s) => s.trim())
    .filter(Boolean);

  const actionPartsCount = candidateParts.filter((p) => ACTION_VERB_CUE.test(p)).length;
  const primaryParts =
    candidateParts.length > 1 && actionPartsCount >= 2 ? candidateParts : [protectedText.trim()];

  const finalClauses: string[] = [];
  for (const part of primaryParts) {
    const sub = part.split(/\s+(?:and|மற்றும்)\s+/i);
    if (sub.length > 1 && sub.every((s) => ACTION_VERB_CUE.test(s))) {
      for (const s of sub) {
        if (s.trim()) finalClauses.push(s.trim());
      }
    } else if (part.trim()) {
      finalClauses.push(part.trim());
    }
  }

  return finalClauses.filter(Boolean);
}

function detectPaymentMode(clause: string): PaymentMode | null {
  if (/\b(upi|gpay|google\s*pay|phonepe|paytm|qr)\b|யுபிஐ|ஜிபே/i.test(clause)) {
    return 'upi';
  }
  if (/\b(cash|rokkam)\b|கேஷ்|ரொக்கம்/i.test(clause)) {
    return 'cash';
  }
  return null;
}

interface ExtractedItemWithMeta extends LedgerItem {
  spoken_alias: string;
  hasExplicitQty: boolean;
  hasExplicitUnit?: boolean;
  tokenStart: number;
  tokenEnd: number;
}

const MONEY_WORD_TOKEN_REGEX =
  /^(?:rs\.?|inr|rupees?(?:ku|kku)?|rupee|rupay|rooba(?:kku|ku)?|ruba(?:kku|ku)?|ruva(?:kku|ku)?|(?:ரூபாய்|ரூபா|ரூவா|ரூ)(?:க்கு)?)$/i;
const ITEM_REQUEST_CUE_REGEX =
  /^(?:தாங்க|வேணும்|கொடுங்க|குடுங்க|thanga|thaanga|venum|kodunga|kudunga)$/i;
const TOTAL_CUE_TOKEN_REGEX = /^(?:total|மொத்தம்|moththam|bill|bill\s*amount)$/i;
const KHATA_CUSTOMER_CLAUSE_REGEX =
  /\b(kanakla|kanakkula|kanak|pathipode|pathipodu|credit|kadan|udhar|udhaar|paid|repay|repayment|thandhaanga|thandhar|kuduthaanga|kuduthanga|koduthaanga|kattitaanga|vandhuchu|baakki|baki|paaki|balance|reminder|whatsapp)\b|கடன்|பாக்கி|எழுதிக்கோ|எழுது|போடு|கணக்கில்|கணக்கு|குடுத்தாங்க|கொடுத்தாங்க|தந்தாங்க|வந்துச்சு|கட்டிட்டாங்க|ரிமைண்டர்/i;

function isCustomerOrAreaToken(
  token: string,
  shopContext?: ShopParseContext,
  lexCustomerAliases?: Record<string, string[]>
): boolean {
  const cleaned = stripCustomerSuffixes(token.replace(/^[₹.,;!?]+|[.,;!?]+$/g, ''));
  if (!cleaned) return false;
  const norm = normalizeAscii(cleaned);
  if (
    /^(kumaran|avinashi|bazaar|temple|gandhi|road|street|nagar|குமரன்|அவிநாசி|பஜார்|கோவில்|காந்தி)$/i.test(
      norm
    )
  ) {
    return true;
  }
  if (lexCustomerAliases) {
    for (const [canon, aliases] of Object.entries(lexCustomerAliases)) {
      if (normalizeAscii(canon) === norm) return true;
      if (aliases.some((a) => normalizeAscii(a) === norm || a === cleaned)) return true;
    }
  }
  if (shopContext?.customerNames) {
    for (const c of shopContext.customerNames) {
      if (
        c.name
          .toLowerCase()
          .split(/\s+/)
          .some((w) => w === norm) ||
        c.name_ta === cleaned
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractItemsAndAmountFromSegment(
  normalizedSegment: string,
  shopContext?: ShopParseContext
): {
  items: ExtractedItemWithMeta[];
  amount_inr: number | null;
  bill_total_inr: number | null;
  conflicting_amount: boolean;
} {
  const { lex, unitMap, itemAliases, nonItemWords, nonNameWords } = getLexiconLookups(shopContext);
  const rawTokens = normalizedSegment.split(/\s+/).filter(Boolean);
  const cleanTokens = rawTokens.map((t) => t.replace(/^[,;!?]+|[,;!?]+$/g, ''));
  const normTokens = cleanTokens.map((t) => normalizeAscii(t));

  const items: ExtractedItemWithMeta[] = [];
  const qtyNumberIndices = new Set<number>();
  const consumedItemTokenIndices = new Set<number>();
  const totalTokenIndices = new Set<number>();

  const lookupUnit = (idx: number): string | undefined => {
    if (idx < 0 || idx >= cleanTokens.length) return undefined;
    return unitMap[cleanTokens[idx]] ?? unitMap[normTokens[idx]];
  };

  const parseNumToken = (idx: number): number | null => {
    if (idx < 0 || idx >= cleanTokens.length) return null;
    const tok = cleanTokens[idx];
    if (/^#\d+$/.test(tok)) return null;
    if (/^(?:rs\.?|inr|₹)/i.test(tok)) return null;
    const match = tok.match(/^(\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const n = Number(match[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  // Detect explicit bill total mentions (e.g. "மொத்தம் 250 ரூபா", "total 250 rupees", "total ₹250")
  const totalCandidates: number[] = [];
  for (let i = 0; i < cleanTokens.length; i++) {
    if (!TOTAL_CUE_TOKEN_REGEX.test(cleanTokens[i])) continue;
    // Pattern: total [₹]123 [rupees]
    for (let look = i + 1; look <= Math.min(i + 2, cleanTokens.length - 1); look++) {
      const tok = cleanTokens[look];
      const m = tok.match(/^(?:rs\.?|inr|₹)?(\d+(?:\.\d+)?)(?:\/-)?$/i);
      if (m) {
        const val = Math.round(Number(m[1]));
        if (Number.isFinite(val) && val > 0) {
          totalCandidates.push(val);
          totalTokenIndices.add(i);
          totalTokenIndices.add(look);
          if (look + 1 < cleanTokens.length && MONEY_WORD_TOKEN_REGEX.test(cleanTokens[look + 1])) {
            totalTokenIndices.add(look + 1);
          }
          break;
        }
      }
    }
    // Pattern: 123 [rupees] total
    if (!totalTokenIndices.has(i) && i >= 1) {
      const prev1 = cleanTokens[i - 1];
      const prev2 = i >= 2 ? cleanTokens[i - 2] : '';
      const numTokIdx = MONEY_WORD_TOKEN_REGEX.test(prev1) ? i - 2 : i - 1;
      const m =
        numTokIdx >= 0
          ? cleanTokens[numTokIdx].match(/^(?:rs\.?|inr|₹)?(\d+(?:\.\d+)?)(?:\/-)?$/i)
          : null;
      if (m && (MONEY_WORD_TOKEN_REGEX.test(prev1) || /^(?:rs\.?|inr|₹)/i.test(prev2 || prev1))) {
        const val = Math.round(Number(m[1]));
        if (Number.isFinite(val) && val > 0) {
          totalCandidates.push(val);
          totalTokenIndices.add(i);
          totalTokenIndices.add(numTokIdx);
          if (MONEY_WORD_TOKEN_REGEX.test(prev1)) totalTokenIndices.add(i - 1);
        }
      }
    }
  }

  // Pass 1: Match known catalog / synonym items
  for (let idx = 0; idx < cleanTokens.length; idx++) {
    if (consumedItemTokenIndices.has(idx) || totalTokenIndices.has(idx)) continue;

    let matchedEntry: {
      alias: string;
      canonical: string;
      defaultUnit: string;
      span: number;
    } | null = null;

    for (const entry of itemAliases) {
      const aliasParts = entry.alias.split(/\s+/);
      const span = aliasParts.length;
      if (idx + span > cleanTokens.length) continue;

      const sliceClean = cleanTokens.slice(idx, idx + span).join(' ');
      const sliceNorm = normTokens.slice(idx, idx + span).join(' ');

      if (sliceClean === entry.alias || sliceNorm === entry.normAlias) {
        matchedEntry = {
          alias: sliceClean,
          canonical: entry.canonical,
          defaultUnit: entry.defaultUnit,
          span,
        };
        break;
      }
    }

    if (
      !matchedEntry &&
      !nonNameWords.has(normTokens[idx]) &&
      !unitMap[cleanTokens[idx]] &&
      !unitMap[normTokens[idx]] &&
      !MONEY_WORD_TOKEN_REGEX.test(cleanTokens[idx]) &&
      !TOTAL_CUE_TOKEN_REGEX.test(cleanTokens[idx]) &&
      !isCustomerOrAreaToken(cleanTokens[idx], shopContext, lex.customer_aliases)
    ) {
      const fuzzy = fuzzyMatchItemAlias(normTokens[idx], itemAliases);
      if (fuzzy) {
        matchedEntry = {
          alias: cleanTokens[idx],
          canonical: fuzzy.canonical,
          defaultUnit: fuzzy.defaultUnit,
          span: 1,
        };
      } else if (hasDevanagariScript(cleanTokens[idx]) || hasTamilScript(cleanTokens[idx])) {
        const tokenCrossKey = crossScriptPhoneticKey(cleanTokens[idx]);
        if (tokenCrossKey.length >= 4) {
          for (const entry of itemAliases) {
            if (!entry.alias.includes(' ') && crossScriptPhoneticKey(entry.alias) === tokenCrossKey) {
              matchedEntry = {
                alias: cleanTokens[idx],
                canonical: entry.canonical,
                defaultUnit: entry.defaultUnit,
                span: 1,
              };
              break;
            }
          }
        }
      }
    }

    if (!matchedEntry) continue;

    for (let k = idx; k < idx + matchedEntry.span; k++) {
      consumedItemTokenIndices.add(k);
    }

    let qty = 1;
    let unit = matchedEntry.defaultUnit;
    let foundQty = false;
    let foundUnit = false;
    let tokenStart = idx;
    let tokenEnd = idx + matchedEntry.span - 1;

    // Pattern 1: "<num> <unit> of <item>"
    if (idx >= 3 && normTokens[idx - 1] === 'of' && !totalTokenIndices.has(idx - 3)) {
      const num = parseNumToken(idx - 3);
      const u = lookupUnit(idx - 2);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(idx - 3);
        consumedItemTokenIndices.add(idx - 3);
        consumedItemTokenIndices.add(idx - 2);
        consumedItemTokenIndices.add(idx - 1);
        tokenStart = idx - 3;
        foundQty = true;
        foundUnit = true;
      }
    }

    // Pattern 2: "<num> <unit> <item>"
    if (!foundQty && idx >= 2 && !totalTokenIndices.has(idx - 2)) {
      const num = parseNumToken(idx - 2);
      const u = lookupUnit(idx - 1);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(idx - 2);
        consumedItemTokenIndices.add(idx - 2);
        consumedItemTokenIndices.add(idx - 1);
        tokenStart = idx - 2;
        foundQty = true;
        foundUnit = true;
      }
    }

    // Pattern 3: "<num><unit> <item>" or "<num> <item>"
    if (!foundQty && idx >= 1 && !totalTokenIndices.has(idx - 1)) {
      const glued = cleanTokens[idx - 1].match(/^(\d+(?:\.\d+)?)([^\d\s]+)$/);
      if (glued && (unitMap[glued[2]] || unitMap[glued[2].toLowerCase()])) {
        qty = Number(glued[1]);
        unit = unitMap[glued[2]] || unitMap[glued[2].toLowerCase()];
        qtyNumberIndices.add(idx - 1);
        consumedItemTokenIndices.add(idx - 1);
        tokenStart = idx - 1;
        foundQty = true;
        foundUnit = true;
      } else {
        const num = parseNumToken(idx - 1);
        const prevWordIsMoney =
          idx >= 2 && MONEY_WORD_TOKEN_REGEX.test(cleanTokens[idx - 2]);
        const nextIsMoney =
          idx + matchedEntry.span < cleanTokens.length &&
          MONEY_WORD_TOKEN_REGEX.test(cleanTokens[idx + matchedEntry.span]);
        if (num !== null && !prevWordIsMoney && !nextIsMoney) {
          const hasCurrencyCue = EXPLICIT_CURRENCY_REGEX.test(normalizedSegment);
          const allNums = normalizedSegment.match(/\b\d+(?:\.\d+)?\b/g) || [];
          if (allNums.length > 1 || !hasCurrencyCue) {
            qty = num;
            qtyNumberIndices.add(idx - 1);
            consumedItemTokenIndices.add(idx - 1);
            tokenStart = idx - 1;
            foundQty = true;
          }
        }
      }
    }

    // Pattern 4: "<item> <num> <unit>"
    const afterIdx = idx + matchedEntry.span;
    if (!foundQty && afterIdx + 1 < cleanTokens.length && !totalTokenIndices.has(afterIdx)) {
      const num = parseNumToken(afterIdx);
      const u = lookupUnit(afterIdx + 1);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(afterIdx);
        consumedItemTokenIndices.add(afterIdx);
        consumedItemTokenIndices.add(afterIdx + 1);
        tokenEnd = afterIdx + 1;
        foundQty = true;
        foundUnit = true;
      }
    }

    const sanity = checkQuantitySanity(qty, unit);
    items.push({
      item: matchedEntry.canonical,
      spoken_alias: matchedEntry.alias,
      qty,
      unit,
      ...(foundQty && !foundUnit ? { unit_assumed: true } : {}),
      ...(sanity.needsCheck
        ? { needs_quantity_check: true, sanity_warning: sanity.warning }
        : {}),
      hasExplicitQty: foundQty,
      hasExplicitUnit: foundUnit,
      tokenStart,
      tokenEnd,
    });
  }

  for (let i = 0; i < cleanTokens.length; i++) {
    const cleanTok = cleanTokens[i].replace(/^[₹]+|[.,!?]+$/g, '');
    const gluedUnit = cleanTok.match(/^(\d+(?:\.\d+)?)([^\d\s]+)$/);
    if (gluedUnit && (unitMap[gluedUnit[2]] || unitMap[gluedUnit[2].toLowerCase()])) {
      qtyNumberIndices.add(i);
    }
    if (/^\d+(?:\.\d+)?$/.test(cleanTok) && lookupUnit(i + 1)) {
      qtyNumberIndices.add(i);
    }
  }

  // Pass 2: Extract unlisted items with explicit "<qty> <unit> <word>", "<word> <qty> <unit>",
  // "<small_qty <= 20> <word>" (e.g. "ஒரு குர்குரே"), or "<word> தாங்க/வேணும்"
  const isUnknownItemWord = (tok: string): boolean => {
    if (!tok || /^\d+(?:\.\d+)?$/.test(tok) || /^#\d+$/.test(tok)) return false;
    if (CANCEL_PHRASE_REGEX.test(tok)) return false;
    const stripped = stripCustomerSuffixes(tok);
    const norm = normalizeAscii(tok);
    const normStripped = normalizeAscii(stripped);
    if (norm.length < 2) return false;
    if (nonItemWords.has(norm) || nonItemWords.has(normStripped) || nonItemWords.has(tok)) {
      return false;
    }
    if (unitMap[tok] || unitMap[norm]) return false;
    if (MONEY_WORD_TOKEN_REGEX.test(tok)) return false;
    if (ITEM_REQUEST_CUE_REGEX.test(tok)) return false;
    if (TOTAL_CUE_TOKEN_REGEX.test(tok)) return false;
    if (isCustomerOrAreaToken(tok, shopContext, lex.customer_aliases)) return false;
    return true;
  };

  for (let i = 0; i + 2 < cleanTokens.length; i++) {
    if (
      consumedItemTokenIndices.has(i) ||
      consumedItemTokenIndices.has(i + 1) ||
      consumedItemTokenIndices.has(i + 2) ||
      totalTokenIndices.has(i)
    ) {
      continue;
    }
    const num = parseNumToken(i);
    const u = lookupUnit(i + 1);
    const itemWord = cleanTokens[i + 2];
    if (num !== null && u && isUnknownItemWord(itemWord)) {
      qtyNumberIndices.add(i);
      consumedItemTokenIndices.add(i);
      consumedItemTokenIndices.add(i + 1);
      consumedItemTokenIndices.add(i + 2);
      items.push({
        item: itemWord.toLowerCase(),
        spoken_alias: itemWord,
        qty: num,
        unit: u,
        hasExplicitQty: true,
        tokenStart: i,
        tokenEnd: i + 2,
      });
    }
  }

  // Pass 2b: "<unknownWord> <qty> <unit>" (e.g. "குர்குரே 2 பாக்கெட்")
  for (let i = 0; i + 2 < cleanTokens.length; i++) {
    if (
      consumedItemTokenIndices.has(i) ||
      consumedItemTokenIndices.has(i + 1) ||
      consumedItemTokenIndices.has(i + 2) ||
      totalTokenIndices.has(i)
    ) {
      continue;
    }
    const itemWord = cleanTokens[i];
    const num = parseNumToken(i + 1);
    const u = lookupUnit(i + 2);
    if (num !== null && u && isUnknownItemWord(itemWord)) {
      qtyNumberIndices.add(i + 1);
      consumedItemTokenIndices.add(i);
      consumedItemTokenIndices.add(i + 1);
      consumedItemTokenIndices.add(i + 2);
      items.push({
        item: itemWord.toLowerCase(),
        spoken_alias: itemWord,
        qty: num,
        unit: u,
        hasExplicitQty: true,
        tokenStart: i,
        tokenEnd: i + 2,
      });
    }
  }

  const isKhataClause = KHATA_CUSTOMER_CLAUSE_REGEX.test(normalizedSegment);

  // Pass 2c: "<small_num <= 20> <unknownWord>" (e.g. "ஒரு குர்குரே" -> "1 குர்குரே")
  for (let i = 0; i + 1 < cleanTokens.length; i++) {
    if (
      consumedItemTokenIndices.has(i) ||
      consumedItemTokenIndices.has(i + 1) ||
      qtyNumberIndices.has(i) ||
      totalTokenIndices.has(i) ||
      totalTokenIndices.has(i + 1)
    ) {
      continue;
    }
    const num = parseNumToken(i);
    if (num === null || num > 20) continue;
    const prevIsMoney = i > 0 && MONEY_WORD_TOKEN_REGEX.test(cleanTokens[i - 1]);
    const nextIsUnitOrMoney =
      Boolean(lookupUnit(i + 1)) || MONEY_WORD_TOKEN_REGEX.test(cleanTokens[i + 1]);
    const afterIsMoney =
      i + 2 < cleanTokens.length && MONEY_WORD_TOKEN_REGEX.test(cleanTokens[i + 2]);
    const itemWord = cleanTokens[i + 1];
    if (
      !prevIsMoney &&
      !nextIsUnitOrMoney &&
      !afterIsMoney &&
      (!isKhataClause || items.length > 0) &&
      isUnknownItemWord(itemWord)
    ) {
      qtyNumberIndices.add(i);
      consumedItemTokenIndices.add(i);
      consumedItemTokenIndices.add(i + 1);
      items.push({
        item: itemWord.toLowerCase(),
        spoken_alias: itemWord,
        qty: num,
        unit: 'unit',
        hasExplicitQty: true,
        tokenStart: i,
        tokenEnd: i + 1,
      });
    }
  }

  // Pass 2d: "<unknownWord> தாங்க/வேணும்/கொடுங்க" (standalone item request with no explicit qty)
  for (let i = 0; i + 1 < cleanTokens.length; i++) {
    if (
      consumedItemTokenIndices.has(i) ||
      consumedItemTokenIndices.has(i + 1) ||
      totalTokenIndices.has(i)
    ) {
      continue;
    }
    const itemWord = cleanTokens[i];
    const cue = cleanTokens[i + 1];
    if (ITEM_REQUEST_CUE_REGEX.test(cue) && isUnknownItemWord(itemWord)) {
      consumedItemTokenIndices.add(i);
      consumedItemTokenIndices.add(i + 1);
      items.push({
        item: itemWord.toLowerCase(),
        spoken_alias: itemWord,
        qty: 1,
        unit: 'unit',
        hasExplicitQty: false,
        tokenStart: i,
        tokenEnd: i + 1,
      });
    }
  }

  // Identify currency tokens
  interface CurrencyTokenInfo {
    tokenStart: number;
    tokenEnd: number;
    numIndex: number;
    amount: number;
  }
  const currencyMentions: CurrencyTokenInfo[] = [];
  const otherCandidates: number[] = [];

  for (let i = 0; i < cleanTokens.length; i++) {
    if (qtyNumberIndices.has(i) || totalTokenIndices.has(i)) continue;
    const raw = cleanTokens[i];
    if (/^#\d+$/.test(raw)) continue;
    const match = raw.match(/^(?:rs\.?|inr|₹)?(\d+(?:\.\d+)?)(?:\/-)?$/i);
    if (!match) continue;
    const num = Math.round(Number(match[1]));
    if (!Number.isFinite(num) || num <= 0) continue;

    const prev = i > 0 ? cleanTokens[i - 1] : '';
    const next = i + 1 < cleanTokens.length ? cleanTokens[i + 1] : '';
    const prevIsMoney = i > 0 && !totalTokenIndices.has(i - 1) && MONEY_WORD_TOKEN_REGEX.test(prev);
    const nextIsMoney =
      i + 1 < cleanTokens.length &&
      !totalTokenIndices.has(i + 1) &&
      MONEY_WORD_TOKEN_REGEX.test(next);
    const hasPrefixSymbol = /^(?:rs\.?|inr|₹)/i.test(raw);

    if (hasPrefixSymbol || prevIsMoney || nextIsMoney) {
      currencyMentions.push({
        tokenStart: prevIsMoney ? i - 1 : i,
        tokenEnd: nextIsMoney ? i + 1 : i,
        numIndex: i,
        amount: num,
      });
    } else {
      otherCandidates.push(num);
    }
  }

  // Pass 3: Unlisted rupee-priced items like "20 ரூபா கொத்தமல்லி" (or "கொத்தமல்லி 20 ரூபா" when not a khata clause)
  const consumedCurrencyIndices = new Set<number>();

  // First attach adjacent currency mentions to already-matched items (e.g. "20 ரூபா பால்", "நூறு ரூபாய்க்கு சீனி", "1 kg dal 150 rupees")
  if (items.length > 0 && currencyMentions.length > 0 && !isKhataClause) {
    const attachExplicitCurrency = (it: ExtractedItemWithMeta, amount: number) => {
      it.amount_inr = amount;
      it.explicit_price = true;
      // Price-first phrases like "நூறு ரூபாய்க்கு சீனி" without an explicit unit denote Rs-worth pack, not 1 kg
      if (!it.hasExplicitQty && (it.unit === 'kg' || it.unit === 'litre' || it.unit === 'bag' || it.unit === 'dozen')) {
        it.unit = 'unit';
      }
    };
    if (items.length === 1 && currencyMentions.length === 1) {
      attachExplicitCurrency(items[0], currencyMentions[0].amount);
      consumedCurrencyIndices.add(0);
    } else {
      for (let cIdx = 0; cIdx < currencyMentions.length; cIdx++) {
        const cm = currencyMentions[cIdx];
        for (const it of items) {
          if (it.explicit_price) continue;
          if (cm.tokenStart === it.tokenEnd + 1 || cm.tokenEnd + 1 === it.tokenStart) {
            attachExplicitCurrency(it, cm.amount);
            consumedCurrencyIndices.add(cIdx);
            break;
          }
        }
      }
    }
  }

  // Now check remaining currency mentions followed by an unlisted item word (e.g. "20 ரூபா கொத்தமல்லி")
  for (let cIdx = 0; cIdx < currencyMentions.length; cIdx++) {
    if (consumedCurrencyIndices.has(cIdx)) continue;
    const cm = currencyMentions[cIdx];
    const nextIdx = cm.tokenEnd + 1;
    if (
      nextIdx < cleanTokens.length &&
      !consumedItemTokenIndices.has(nextIdx) &&
      !totalTokenIndices.has(nextIdx) &&
      isUnknownItemWord(cleanTokens[nextIdx])
    ) {
      const word = cleanTokens[nextIdx];
      consumedItemTokenIndices.add(nextIdx);
      consumedCurrencyIndices.add(cIdx);
      items.push({
        item: word,
        spoken_alias: word,
        qty: 1,
        unit: 'unit',
        amount_inr: cm.amount,
        explicit_price: true,
        hasExplicitQty: false,
        tokenStart: cm.tokenStart,
        tokenEnd: nextIdx,
      });
      continue;
    }

    const prevIdx = cm.tokenStart - 1;
    if (
      !isKhataClause &&
      prevIdx >= 0 &&
      !consumedItemTokenIndices.has(prevIdx) &&
      !totalTokenIndices.has(prevIdx) &&
      isUnknownItemWord(cleanTokens[prevIdx])
    ) {
      const word = cleanTokens[prevIdx];
      consumedItemTokenIndices.add(prevIdx);
      consumedCurrencyIndices.add(cIdx);
      items.push({
        item: word,
        spoken_alias: word,
        qty: 1,
        unit: 'unit',
        amount_inr: cm.amount,
        explicit_price: true,
        hasExplicitQty: false,
        tokenStart: prevIdx,
        tokenEnd: cm.tokenEnd,
      });
    }
  }

  let amount_inr: number | null = null;
  if (currencyMentions.length > 0) {
    amount_inr = currencyMentions[0].amount;
  } else if (items.length === 0 && otherCandidates.length > 0) {
    // Only fall back to bare numbers as INR amount when NO grocery items were parsed,
    // and never treat bare "ஒரு" (= 1) without currency word as 1 rupee.
    const nonOne = otherCandidates.find((v) => v > 1);
    amount_inr = nonOne ?? null;
  }

  const distinctTotals = Array.from(new Set(totalCandidates));
  const bill_total_inr = distinctTotals.length === 1 ? distinctTotals[0] : null;
  const conflicting_amount = distinctTotals.length > 1;

  return { items, amount_inr, bill_total_inr, conflicting_amount };
}

function extractItemsCancellationsAndAmount(
  normalizedClause: string,
  shopContext?: ShopParseContext
): {
  items: ExtractedItemWithMeta[];
  cancellations: VoiceParsedCancellation[];
  amount_inr: number | null;
  bill_total_inr: number | null;
  conflicting_amount: boolean;
} {
  // Split clause by commas/semicolons so mid-sentence cancellations like
  // "5 kg rice, 2 kg dal, 1 kg dal cancel பண்ணுங்க" or "2 kg atta, thayir வேண்டாம்"
  // cleanly separate ordered items from cancelled items.
  const segments = normalizedClause
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length <= 1) {
    if (CANCEL_PHRASE_REGEX.test(normalizedClause)) {
      const seg = extractItemsAndAmountFromSegment(normalizedClause, shopContext);
      if (seg.items.length > 0) {
        const lastItem = seg.items[seg.items.length - 1];
        const earlierItems = seg.items.slice(0, -1);
        return {
          items: earlierItems,
          cancellations: [
            {
              canonical_item: lastItem.item,
              cancel_all: !lastItem.hasExplicitQty,
              quantity_to_remove: lastItem.hasExplicitQty ? lastItem.qty : null,
              unit: lastItem.hasExplicitUnit ? lastItem.unit : null,
            },
          ],
          amount_inr: seg.amount_inr,
          bill_total_inr: seg.bill_total_inr,
          conflicting_amount: seg.conflicting_amount,
        };
      }
    }
    const whole = extractItemsAndAmountFromSegment(normalizedClause, shopContext);
    return {
      items: whole.items,
      cancellations: [],
      amount_inr: whole.amount_inr,
      bill_total_inr: whole.bill_total_inr,
      conflicting_amount: whole.conflicting_amount,
    };
  }

  const allItems: ExtractedItemWithMeta[] = [];
  const cancellations: VoiceParsedCancellation[] = [];
  let amountInr: number | null = null;
  const totals: number[] = [];
  let conflicting = false;

  for (const segText of segments) {
    const seg = extractItemsAndAmountFromSegment(segText, shopContext);
    if (seg.conflicting_amount) conflicting = true;
    if (seg.bill_total_inr !== null) totals.push(seg.bill_total_inr);
    if (seg.amount_inr !== null && amountInr === null) {
      amountInr = seg.amount_inr;
    }
    if (CANCEL_PHRASE_REGEX.test(segText) && seg.items.length > 0) {
      for (const it of seg.items) {
        cancellations.push({
          canonical_item: it.item,
          cancel_all: !it.hasExplicitQty,
          quantity_to_remove: it.hasExplicitQty ? it.qty : null,
          unit: it.hasExplicitUnit ? it.unit : null,
        });
      }
    } else {
      allItems.push(...seg.items);
    }
  }

  if (amountInr === null && EXPLICIT_CURRENCY_REGEX.test(normalizedClause)) {
    const whole = extractItemsAndAmountFromSegment(normalizedClause, shopContext);
    amountInr = whole.amount_inr;
    if (whole.bill_total_inr !== null && totals.length === 0) {
      totals.push(whole.bill_total_inr);
    }
  }

  const distinctTotals = Array.from(new Set(totals));
  if (distinctTotals.length > 1) conflicting = true;
  const bill_total_inr = distinctTotals.length === 1 ? distinctTotals[0] : null;

  return {
    items: allItems,
    cancellations,
    amount_inr: amountInr,
    bill_total_inr,
    conflicting_amount: conflicting,
  };
}

export function applyCancellationsToItems(
  items: LedgerItem[],
  cancellations: VoiceParsedCancellation[]
): LedgerItem[] {
  if (!cancellations || cancellations.length === 0) return items;
  const result = items.map((it) => ({ ...it }));

  for (const cancel of cancellations) {
    const target = cancel.canonical_item.toLowerCase();
    if (cancel.cancel_all || !cancel.quantity_to_remove) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (result[i].item.toLowerCase() === target) {
          result.splice(i, 1);
        }
      }
      continue;
    }

    let remainingToRemove = cancel.quantity_to_remove;
    const removeUnit = cancel.unit ?? null;
    for (let i = result.length - 1; i >= 0 && remainingToRemove > 0; i--) {
      if (result[i].item.toLowerCase() !== target) continue;
      const sub = subtractQuantitiesNormalized(
        result[i].qty,
        result[i].unit,
        remainingToRemove,
        removeUnit
      );
      if (sub.incompatible) continue;
      if (sub.removedAll) {
        result.splice(i, 1);
        remainingToRemove = 0;
      } else {
        result[i].qty = sub.qty;
        result[i].unit = sub.unit;
        remainingToRemove = 0;
      }
    }
  }

  return result;
}

function extractPotentialCustomerName(
  clause: string,
  excludedTerms?: Set<string>
): string | null {
  const { nonNameWords, lex } = getLexiconLookups();

  const hashMatch = clause.match(/#(\d+)/);
  if (hashMatch) {
    return `#${hashMatch[1]}`;
  }

  for (const [canonical, aliases] of Object.entries(lex.customer_aliases)) {
    for (const alias of aliases) {
      if (/[\u0B80-\u0BFF]/.test(alias) && clause.includes(alias)) {
        return canonical;
      }
    }
  }

  const tokens = clause.split(/\s+/);
  for (const tok of tokens) {
    const cleaned = tok.replace(/^[₹.,;!?]+|[.,;!?]+$/g, '');
    if (!cleaned || /^\d+(?:\.\d+)?$/.test(cleaned)) continue;
    const stripped = stripCustomerSuffixes(cleaned);
    if (!stripped) continue;
    const norm = normalizeAscii(stripped);
    if (nonNameWords.has(norm) || nonNameWords.has(stripped)) continue;
    if (
      excludedTerms &&
      (excludedTerms.has(norm) ||
        excludedTerms.has(stripped) ||
        excludedTerms.has(cleaned) ||
        excludedTerms.has(normalizeAscii(cleaned)))
    ) {
      continue;
    }
    if (
      /^(kumaran|avinashi|bazaar|temple|gandhi|road|street|nagar|குமரன்|அவிநாசி|பஜார்|கோவில்|காந்தி)$/i.test(
        norm
      )
    ) {
      continue;
    }
    if (stripped.length >= 3) {
      return stripped;
    }
  }
  return null;
}

function extractNewCustomerName(clause: string): string | null {
  const { nonNameWords } = getLexiconLookups();
  const afterKeyword = clause.match(
    /(?:(?:pudhu|puthu|new)\s*customer(?:\s+add)?(?:\s+pannu|\s+pannunga)?|add\s+(?:new\s+)?customer|புதிய\s*வாடிக்கையாளர்(?:\s*சேர்)?)[,:\s-]+(.+)/i
  );
  const candidatePool = afterKeyword ? afterKeyword[1] : clause;
  const firstSegment = candidatePool.split(/[,;]/)[0] || candidatePool;
  const tokens = firstSegment.trim().split(/\s+/);
  const nameTokens: string[] = [];

  for (const tok of tokens) {
    const cleaned = tok.replace(/^[₹.,;!?]+|[.,;!?]+$/g, '');
    if (!cleaned) continue;
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) break;
    const stripped = stripCustomerSuffixes(cleaned);
    if (!stripped) continue;
    const norm = normalizeAscii(stripped);
    if (nonNameWords.has(norm) || nonNameWords.has(stripped)) {
      if (nameTokens.length > 0) break;
      continue;
    }
    nameTokens.push(stripped);
    if (nameTokens.length >= 2) break;
  }

  return nameTokens.length > 0 ? nameTokens.join(' ') : null;
}

export function parseSingleClauseWithRules(
  rawClause: string,
  shopContext?: ShopParseContext
): {
  draft: ParsedActionDraft;
  cancellations: VoiceParsedCancellation[];
  strictItems: VoiceParsedItem[];
} {
  const normalizedClause = convertSpokenNumbersToDigits(rawClause);
  const {
    items: rawExtractedItems,
    cancellations,
    amount_inr,
    bill_total_inr,
    conflicting_amount: segConflict,
  } = extractItemsCancellationsAndAmount(normalizedClause, shopContext);
  const payment_mode = detectPaymentMode(normalizedClause);
  const areaHint = extractAreaHint(rawClause);

  const strictItems: VoiceParsedItem[] = rawExtractedItems.map((it) => ({
    canonical_item: it.item,
    spoken_alias: it.spoken_alias,
    quantity: it.qty,
    unit: it.unit,
    ...(it.explicit_price && typeof it.amount_inr === 'number'
      ? { explicit_price_inr: it.amount_inr }
      : {}),
  }));

  const netItems = applyCancellationsToItems(
    rawExtractedItems.map((it) => {
      const isBareMissingQty =
        !it.hasExplicitQty &&
        !it.explicit_price &&
        !amount_inr &&
        !bill_total_inr &&
        cancellations.length === 0;
      return {
        item: it.item,
        qty: it.qty,
        unit: it.unit,
        ...(isBareMissingQty ? { missing_quantity: true } : {}),
        ...(it.unit_assumed ? { unit_assumed: true } : {}),
        ...(it.needs_quantity_check
          ? { needs_quantity_check: true, sanity_warning: it.sanity_warning }
          : {}),
        ...(it.explicit_price && typeof it.amount_inr === 'number'
          ? { amount_inr: it.amount_inr, explicit_price: true }
          : {}),
      };
    }),
    cancellations
  );

  const isWholeEntryUndo =
    /\b(undo|revert)\b|last\s+entry\s+cancel|கடைசி\s*பதிவை\s*(?:ரத்து|கேன்சல்)|ரத்து\s*பண்ணு/i.test(
      normalizedClause
    ) &&
    rawExtractedItems.length === 0 &&
    cancellations.length === 0;

  const isNewCustomerCue =
    /\b(?:pudhu|puthu|new)\s*customer\b|\badd\s+(?:new\s+)?customer\b|புதிய\s*வாடிக்கையாளர்/i.test(
      normalizedClause
    );

  const hasReminder =
    /\b(reminder|whatsapp|remind)\b|ரிமைண்டர்|வாட்ஸ்அப்|நினைவூட்டல்/i.test(normalizedClause);
  const hasBalance =
    /\b(balance|baakki|baki|paaki|evlo|evalo|dues?|how\s+much)\b|எவ்வளவு\s*பாக்கி|பாக்கி\s*எவ்வளவு|எவ்வளவு|பேலன்ஸ்/i.test(
      normalizedClause
    );
  const hasRepayment =
    /\b(thandhaanga|thandhar|thandha|kuduthaanga|kuduthanga|koduthaanga|kuduthaar|kattitaanga|kattitanga|vandhuchu|vanthuchu|paid|repay|repayment|settled|settle|received|vanginen)\b|கொடுத்தாங்க|குடுத்தாங்க|தந்தாங்க|திருப்பி|கொடுத்தார்|தந்தார்|வந்துச்சு|கட்டிட்டாங்க/i.test(
      normalizedClause
    );
  const hasGeneralSaleCue =
    /\b(general\s*ledger|general|ledger|cash\s*sale|upi\s*sale|sale|sold|sell|bill)\b|விற்பனை|பில்/i.test(
      normalizedClause
    );
  const hasCreditCue =
    /\b(credit|udhar|udhaar|kadan|khata|kanakla|kanakkula|kanak|pathipode|pathipodu|account[-\s]*la|accountla|podu|eludhu|eludhiko)\b|கடன்|எழுதிக்கோ|கணக்கில்|கணக்கு|போடு|எழுது|உதார்/i.test(
      normalizedClause
    );
  const hasBaakkiOnly = /பாக்கி/.test(normalizedClause) && !hasBalance;

  const excludedItemTerms = new Set<string>();
  for (const it of rawExtractedItems) {
    for (const w of [it.item, it.spoken_alias].flatMap((s) => s.split(/\s+/))) {
      const clean = w.replace(/^[₹.,;!?]+|[.,;!?]+$/g, '');
      if (clean) {
        excludedItemTerms.add(clean);
        excludedItemTerms.add(normalizeAscii(clean));
      }
    }
  }
  for (const c of cancellations) {
    for (const w of c.canonical_item.split(/\s+/)) {
      const clean = w.replace(/^[₹.,;!?]+|[.,;!?]+$/g, '');
      if (clean) {
        excludedItemTerms.add(clean);
        excludedItemTerms.add(normalizeAscii(clean));
      }
    }
  }

  let intent: ParsedIntent;
  let customer_name: string | null = null;
  let is_new_customer = false;
  let ambiguous_khata_type = false;
  let confidence = 0.9;

  if (isWholeEntryUndo) {
    intent = 'undo';
    confidence = 0.94;
  } else if (isNewCustomerCue) {
    is_new_customer = true;
    customer_name =
      extractNewCustomerName(rawClause) ??
      extractPotentialCustomerName(rawClause, excludedItemTerms);
    if (netItems.length === 0 && !amount_inr && !bill_total_inr) {
      intent = 'add_customer';
      confidence = customer_name ? 0.92 : 0.72;
    } else if ((payment_mode === 'cash' || payment_mode === 'upi') && !hasCreditCue) {
      intent = 'general_sale';
      confidence = 0.9;
    } else {
      intent = 'khata_credit';
      confidence = customer_name ? 0.92 : 0.75;
    }
  } else if (hasReminder) {
    intent = 'whatsapp_reminder';
    customer_name = extractPotentialCustomerName(rawClause, excludedItemTerms);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (hasBalance && !hasCreditCue && !hasRepayment && !hasGeneralSaleCue) {
    intent = 'balance_query';
    customer_name = extractPotentialCustomerName(rawClause, excludedItemTerms);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (
    hasGeneralSaleCue ||
    ((payment_mode === 'cash' || payment_mode === 'upi') && !hasRepayment && !hasCreditCue)
  ) {
    intent = 'general_sale';
    confidence = amount_inr || bill_total_inr || netItems.length > 0 || cancellations.length > 0 ? 0.92 : 0.74;
  } else if (hasRepayment) {
    intent = 'khata_repayment';
    customer_name = extractPotentialCustomerName(rawClause, excludedItemTerms);
    confidence = (amount_inr || bill_total_inr) && customer_name ? 0.92 : 0.74;
  } else if (hasCreditCue || hasBaakkiOnly) {
    intent = 'khata_credit';
    customer_name = extractPotentialCustomerName(rawClause, excludedItemTerms);
    confidence = (amount_inr || bill_total_inr || netItems.length > 0) && customer_name ? 0.92 : 0.76;
  } else if (
    (netItems.length > 0 || cancellations.length > 0) &&
    !extractPotentialCustomerName(rawClause, excludedItemTerms)
  ) {
    intent = 'general_sale';
    confidence = amount_inr || bill_total_inr ? 0.9 : 0.88;
  } else {
    customer_name = extractPotentialCustomerName(rawClause, excludedItemTerms);
    intent = 'khata_credit';
    ambiguous_khata_type = Boolean(customer_name);
    confidence = customer_name && (amount_inr || bill_total_inr || netItems.length > 0) ? 0.82 : 0.45;
  }

  let effectiveAmount: number | null = amount_inr ?? bill_total_inr ?? null;
  let conflictingAmount = segConflict;
  let conflictDetails: string | null = null;

  if (netItems.length > 0 && intent !== 'khata_repayment') {
    const allHaveExplicit = netItems.every(
      (it) => it.explicit_price && typeof it.amount_inr === 'number' && it.amount_inr > 0
    );
    const anyHasExplicit = netItems.some((it) => it.explicit_price);
    if (allHaveExplicit) {
      const explicitSum = netItems.reduce((s, it) => s + (it.amount_inr ?? 0), 0);
      if (bill_total_inr !== null && bill_total_inr !== explicitSum) {
        conflictingAmount = true;
        conflictDetails = `Item prices sum to Rs ${explicitSum}, while bill total says Rs ${bill_total_inr}`;
        effectiveAmount = null;
      } else {
        effectiveAmount = bill_total_inr ?? explicitSum;
      }
    } else if (bill_total_inr !== null) {
      effectiveAmount = bill_total_inr;
    } else if (anyHasExplicit) {
      // Mixed explicit + non-explicit items (e.g. "20 ரூபா கொத்தமல்லி, 1 kg rice"): do NOT pretend ₹20 is the whole bill!
      effectiveAmount = null;
    }
  }

  return {
    draft: {
      intent,
      customer_name,
      customer_area_hint: areaHint,
      is_new_customer,
      items:
        netItems.length > 0
          ? netItems
          : intent === 'general_sale' && cancellations.length === 0
            ? [{ item: 'groceries', qty: 1, unit: 'unit' }]
            : [],
      ...(netItems.length > 0
        ? {
            spoken_aliases: netItems.map((ni) => {
              const matched = rawExtractedItems.find(
                (r) => r.item.toLowerCase() === ni.item.toLowerCase()
              );
              return matched?.spoken_alias ?? ni.item;
            }),
          }
        : {}),
      amount_inr: effectiveAmount,
      bill_total_inr,
      conflicting_amount: conflictingAmount,
      conflict_details: conflictDetails,
      payment_mode:
        intent === 'khata_credit'
          ? 'credit'
          : intent === 'general_sale' || intent === 'khata_repayment'
            ? payment_mode
            : null,
      ambiguous_khata_type,
      clarification_question: null,
      confidence,
      raw_clause: rawClause,
    },
    cancellations,
    strictItems,
  };
}

export function parseWithRules(rawText: string, shopContext?: ShopParseContext): ParsedActionDraft[] {
  const clauses = splitMultiCommands(rawText);
  if (clauses.length === 0) return [];
  return clauses.map((c) => parseSingleClauseWithRules(c, shopContext).draft);
}

export function parseStrictVoiceWithRules(
  rawText: string,
  shopContext?: ShopParseContext
): {
  strict: StrictVoiceParseJson;
  drafts: ParsedActionDraft[];
} {
  const clauses = splitMultiCommands(rawText);
  if (clauses.length === 0) {
    return {
      strict: {
        transcript: rawText.trim() || null,
        customer_name: null,
        is_new_customer: false,
        items: [],
        cancellations: [],
        payment_type: null,
        intent: 'sale',
        bill_total_inr: null,
        clarification_question: null,
        confidence: 0.4,
      },
      drafts: [],
    };
  }

  const parsedClauses = clauses.map((c) => parseSingleClauseWithRules(c, shopContext));
  const primary = parsedClauses[0].draft;

  const intent: VoiceParseIntent =
    primary.intent === 'add_customer'
      ? 'add_customer'
      : primary.intent === 'balance_query'
        ? 'balance_query'
        : primary.intent === 'khata_repayment'
          ? 'khata_payment'
          : 'sale';

  const payment_type: VoiceParsePaymentType =
    primary.intent === 'khata_credit'
      ? 'credit'
      : primary.payment_mode === 'cash' || primary.payment_mode === 'upi' || primary.payment_mode === 'credit'
        ? primary.payment_mode
        : null;

  const allStrictItems = parsedClauses.flatMap((p) => p.strictItems);
  const allCancellations = parsedClauses.flatMap((p) => p.cancellations);

  return {
    strict: {
      transcript: rawText.trim() || null,
      customer_name: primary.customer_name ?? null,
      is_new_customer: Boolean(primary.is_new_customer),
      items: allStrictItems,
      cancellations: allCancellations,
      payment_type,
      intent,
      bill_total_inr: primary.bill_total_inr ?? null,
      clarification_question: primary.clarification_question ?? null,
      confidence: primary.confidence,
    },
    drafts: parsedClauses.map((p) => p.draft),
  };
}

function strictVoiceJsonToDraft(
  strict: StrictVoiceParseJson,
  rawText: string,
  shopContext?: ShopParseContext
): ParsedActionDraft {
  const effectiveRaw = rawText.trim() || strict.transcript?.trim() || '';
  const netItems = applyCancellationsToItems(
    strict.items.map((it) => {
      const sanity = checkQuantitySanity(it.quantity, it.unit);
      return {
        item: it.canonical_item,
        qty: it.quantity,
        unit: it.unit,
        ...(sanity.needsCheck
          ? { needs_quantity_check: true, sanity_warning: sanity.warning }
          : {}),
        ...(typeof it.explicit_price_inr === 'number' && it.explicit_price_inr > 0
          ? { amount_inr: it.explicit_price_inr, explicit_price: true }
          : {}),
      };
    }),
    strict.cancellations
  );

  // Extract explicit currency-marked amount or bill total if spoken
  const normalized = convertSpokenNumbersToDigits(effectiveRaw);
  let explicitAmount: number | null =
    typeof strict.bill_total_inr === 'number' && strict.bill_total_inr > 0
      ? strict.bill_total_inr
      : null;
  let conflictingAmount = false;
  let conflictDetails: string | null = null;

  if (normalized) {
    const seg = extractItemsAndAmountFromSegment(normalized, shopContext);
    if (seg.conflicting_amount) {
      conflictingAmount = true;
    }
    if (explicitAmount === null && seg.bill_total_inr !== null) {
      explicitAmount = seg.bill_total_inr;
    }
    if (explicitAmount === null && (EXPLICIT_CURRENCY_REGEX.test(normalized) || netItems.length === 0)) {
      if (netItems.length <= 1 || netItems.every((it) => it.explicit_price)) {
        explicitAmount = seg.amount_inr;
      }
    }
  }

  if (netItems.length > 0 && netItems.every((it) => it.explicit_price && typeof it.amount_inr === 'number')) {
    const explicitSum = netItems.reduce((s, it) => s + (it.amount_inr ?? 0), 0);
    if (strict.bill_total_inr && strict.bill_total_inr !== explicitSum) {
      conflictingAmount = true;
      conflictDetails = `Item prices sum to Rs ${explicitSum}, while bill total says Rs ${strict.bill_total_inr}`;
      explicitAmount = null;
    } else if (explicitAmount === null) {
      explicitAmount = explicitSum;
    }
  }

  let intent: ParsedIntent = 'general_sale';
  if (strict.intent === 'add_customer') {
    intent = 'add_customer';
  } else if (strict.intent === 'balance_query') {
    intent = 'balance_query';
  } else if (strict.intent === 'khata_payment') {
    intent = 'khata_repayment';
  } else if (
    strict.payment_type === 'credit' ||
    (strict.customer_name && strict.payment_type !== 'cash' && strict.payment_type !== 'upi') ||
    (strict.is_new_customer && strict.customer_name && strict.payment_type !== 'cash' && strict.payment_type !== 'upi')
  ) {
    intent = 'khata_credit';
  } else {
    intent = 'general_sale';
  }

  const areaHint = extractAreaHint(`${effectiveRaw} ${strict.customer_name || ''}`);

  return {
    intent,
    customer_name: strict.customer_name,
    customer_area_hint: areaHint,
    is_new_customer: Boolean(strict.is_new_customer),
    items:
      netItems.length > 0
        ? netItems
        : intent === 'general_sale' && strict.cancellations.length === 0 && !strict.clarification_question
          ? [{ item: 'groceries', qty: 1, unit: 'unit' }]
          : [],
    ...(netItems.length > 0
      ? {
          spoken_aliases: netItems.map((ni) => {
            const matched = strict.items.find(
              (si) => si.canonical_item.toLowerCase() === ni.item.toLowerCase()
            );
            return matched?.spoken_alias ?? ni.item;
          }),
        }
      : {}),
    amount_inr: explicitAmount,
    bill_total_inr: strict.bill_total_inr ?? null,
    conflicting_amount: conflictingAmount,
    conflict_details: conflictDetails,
    payment_mode:
      intent === 'khata_credit'
        ? 'credit'
        : strict.payment_type === 'cash' || strict.payment_type === 'upi'
          ? strict.payment_type
          : null,
    clarification_question: strict.clarification_question ?? null,
    confidence: typeof strict.confidence === 'number' ? strict.confidence : 0.92,
    raw_clause: effectiveRaw,
  };
}

export async function parseVoiceTranscriptStrict(
  text: string,
  config: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'> & { geminiTranscribeModel?: string },
  fetchImpl?: typeof fetch,
  extras?: VoiceParseExtras
): Promise<{
  strict: StrictVoiceParseJson;
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}> {
  const trimmed = text.trim();
  const hasAudio = Boolean(extras?.audioBase64 && extras?.audioMimeType);

  if ((!trimmed && !hasAudio) || !config.geminiApiKey) {
    const fallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
    return {
      strict: fallback.strict,
      parser_mode: 'rules',
      notice: BASIC_MODE_NOTICE,
    };
  }

  const systemInstruction = loadTamilSkillPrompt();
  const model = config.geminiModel || DEFAULT_GEMINI_MODEL;
  const transcribeModel = config.geminiTranscribeModel || model;

  const transcribePromise =
    !fetchImpl && hasAudio && extras?.audioBase64 && extras?.audioMimeType
      ? transcribeAudioWithGemini({
          apiKey: config.geminiApiKey,
          model: transcribeModel,
          audioBase64: extras.audioBase64,
          audioMimeType: extras.audioMimeType,
          timeoutMs: GEMINI_TIMEOUT_MS,
        }).catch(() => '')
      : null;

  try {
    let rawJsonText = '';
    if (fetchImpl) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`Gemini timeout after ${GEMINI_TIMEOUT_MS}ms`));
          reject(new Error(`Gemini timeout after ${GEMINI_TIMEOUT_MS}ms`));
        }, GEMINI_TIMEOUT_MS);
      });

      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (extras?.audioBase64 && extras?.audioMimeType) {
        parts.push({
          inlineData: {
            mimeType: extras.audioMimeType,
            data: extras.audioBase64,
          },
        });
      }
      parts.push({ text: buildContextualPromptText(trimmed, extras?.shopContext) });

      try {
        const res = await Promise.race([
          fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemInstruction }] },
              contents: [{ role: 'user', parts }],
              generationConfig: {
                responseMimeType: 'application/json',
                responseSchema: VOICE_PARSE_RESPONSE_SCHEMA,
                thinkingConfig: buildThinkingConfig(model),
              },
            }),
          }),
          timeoutPromise,
        ]);
        if (!res.ok) {
          const fallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
          return {
            strict: fallback.strict,
            parser_mode: 'rules',
            notice: BASIC_MODE_NOTICE,
          };
        }
        const data = (await Promise.race([
          res.json() as Promise<{
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          }>,
          timeoutPromise,
        ]));
        rawJsonText = (data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim();
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      rawJsonText = await generateStrictVoiceParseJson({
        apiKey: config.geminiApiKey,
        model,
        systemInstruction,
        transcript: trimmed,
        audioBase64: extras?.audioBase64,
        audioMimeType: extras?.audioMimeType,
        shopContext: extras?.shopContext,
        timeoutMs: GEMINI_TIMEOUT_MS,
      });
    }

    if (!rawJsonText) {
      const sttText = transcribePromise ? (await transcribePromise).trim() : '';
      const fallback = parseStrictVoiceWithRules(trimmed || sttText, extras?.shopContext);
      return {
        strict: fallback.strict,
        parser_mode: 'rules',
        notice: BASIC_MODE_NOTICE,
      };
    }

    const parsedRaw = JSON.parse(rawJsonText);
    const validated = validateStrictVoiceParseOutput(parsedRaw, extras?.shopContext);
    if (!validated) {
      const sttText = transcribePromise ? (await transcribePromise).trim() : '';
      const fallback = parseStrictVoiceWithRules(trimmed || sttText, extras?.shopContext);
      return {
        strict: fallback.strict,
        parser_mode: 'rules',
        notice: BASIC_MODE_NOTICE,
      };
    }

    if (!validated.transcript && transcribePromise) {
      const sttText = await transcribePromise;
      if (sttText) {
        validated.transcript = sttText;
      }
    }
    if (!validated.transcript && trimmed) {
      validated.transcript = trimmed;
    }

    // Catalog grounding & Gemini match_item tool validation on non-high spoken aliases
    const catalogPool =
      extras?.catalogItems && extras.catalogItems.length > 0 ? extras.catalogItems : null;
    if (catalogPool && validated.items.length > 0) {
      const groundedItems: VoiceParsedItem[] = [];
      for (const it of validated.items) {
        const phrase = (it.spoken_alias || it.canonical_item).trim();
        const match = matchCatalogCandidates(phrase, catalogPool, 5);
        if (match.tier === 'high' && match.top) {
          groundedItems.push({
            ...it,
            canonical_item: match.top.item.name_en,
          });
          continue;
        }
        // For medium/low scores, invoke match_item(spoken_phrase, candidate_ids[]) when candidates exist
        if (match.candidates.length > 0 && match.candidates[0].score >= 0.35 && !fetchImpl) {
          const toolPick = await matchItemWithGemini({
            apiKey: config.geminiApiKey,
            model,
            spokenPhrase: phrase,
            candidates: match.candidates,
          });
          if (typeof toolPick.chosenId === 'number') {
            const chosen = match.candidates.find((c) => c.id === toolPick.chosenId);
            if (chosen) {
              groundedItems.push({
                ...it,
                canonical_item: chosen.item.name_en,
                spoken_alias: phrase,
              });
              continue;
            }
          }
        }
        // Do not let Gemini replace an unknown/unlearned word with a guessed catalog item
        groundedItems.push({
          ...it,
          canonical_item: phrase,
          spoken_alias: phrase,
        });
      }
      validated.items = groundedItems;
    }

    // Fallback to deterministic rules parser if Gemini returned empty items or low confidence
    // without a clarification question, while the rules parser extracts concrete items/cancellations.
    const effectiveTextForRules = (validated.transcript || trimmed).trim();
    const geminiEmptyOnSale =
      validated.intent === 'sale' &&
      validated.items.length === 0 &&
      validated.cancellations.length === 0 &&
      !validated.customer_name &&
      !validated.bill_total_inr &&
      !validated.clarification_question;
    const geminiLowConfidence = validated.confidence < 0.55 && !validated.clarification_question;
    if ((geminiEmptyOnSale || geminiLowConfidence) && effectiveTextForRules) {
      const rulesCheck = parseStrictVoiceWithRules(effectiveTextForRules, extras?.shopContext);
      if (rulesCheck.strict.items.length > 0 || rulesCheck.strict.cancellations.length > 0) {
        return {
          strict: rulesCheck.strict,
          parser_mode: 'rules',
          notice: BASIC_MODE_NOTICE,
        };
      }
    }

    return {
      strict: validated,
      parser_mode: 'gemini',
      notice: null,
    };
  } catch {
    const sttText = transcribePromise ? (await transcribePromise.catch(() => '')).trim() : '';
    const fallback = parseStrictVoiceWithRules(trimmed || sttText, extras?.shopContext);
    return {
      strict: fallback.strict,
      parser_mode: 'rules',
      notice: BASIC_MODE_NOTICE,
    };
  }
}

export async function extractActions(
  text: string,
  config: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'> & { geminiTranscribeModel?: string },
  fetchImpl?: typeof fetch,
  extras?: VoiceParseExtras
): Promise<ParseExtractionResult> {
  const trimmed = text.trim();
  const hasAudio = Boolean(extras?.audioBase64 && extras?.audioMimeType);
  if (!trimmed && !hasAudio) {
    return {
      actions: [],
      cancellations: [],
      parser_mode: 'rules',
      notice: BASIC_MODE_NOTICE,
    };
  }

  if (!config.geminiApiKey) {
    const ruleFallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
    return {
      actions: ruleFallback.drafts,
      cancellations: ruleFallback.strict.cancellations,
      strict: ruleFallback.strict,
      parser_mode: 'rules',
      notice: BASIC_MODE_NOTICE,
    };
  }

  const geminiResult = await parseVoiceTranscriptStrict(trimmed, config, fetchImpl, extras);
  if (geminiResult.parser_mode === 'rules') {
    const fallbackSource = geminiResult.strict.transcript?.trim() || trimmed;
    const ruleFallback = parseStrictVoiceWithRules(fallbackSource, extras?.shopContext);
    return {
      actions: ruleFallback.drafts,
      cancellations: ruleFallback.strict.cancellations,
      strict: ruleFallback.strict,
      parser_mode: 'rules',
      notice: geminiResult.notice ?? BASIC_MODE_NOTICE,
    };
  }

  return {
    actions: [strictVoiceJsonToDraft(geminiResult.strict, trimmed, extras?.shopContext)],
    cancellations: geminiResult.strict.cancellations,
    strict: geminiResult.strict,
    parser_mode: 'gemini',
    notice: null,
  };
}
