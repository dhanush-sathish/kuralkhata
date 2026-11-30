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
  GEMINI_TIMEOUT_MS,
  VOICE_PARSE_RESPONSE_SCHEMA,
  buildContextualPromptText,
  buildThinkingConfig,
  generateStrictVoiceParseJson,
  transcribeAudioWithGemini,
} from './gemini.js';
import { ALLOWED_UNITS, normalizeUnit } from './ledger.js';
import { loadTamilLexicon, loadTamilSkillPrompt } from './skillLoader.js';

export interface VoiceParseExtras {
  audioBase64?: string;
  audioMimeType?: string;
  shopContext?: ShopParseContext;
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
  /வேண்டாம்|vendam|vendaam|cancel\s*பண்ணுங்க|cancel\s*pannunga|cancel\s*pannu|\bcancel\b|नहीं|\bnahi\b|நீக்கு|எடுத்துடு|\bremove\b/i;

const EXPLICIT_CURRENCY_REGEX =
  /(?:₹|rs\.?|inr)\s*\d|\d+(?:\.\d+)?\s*(?:rupees?|rupay|rooba|ruba|ruva|rs\.?|inr|ரூபாய்|ரூபா|ரூவா|ரூ)\b|(?:rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)\s*\d/i;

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
      const canLower = ctxItem.canonical.trim().toLowerCase();
      if (!canLower) continue;
      if (!synonymToCanonical.has(canLower)) {
        synonymToCanonical.set(canLower, ctxItem.canonical.trim());
        itemAliases.push({
          alias: ctxItem.canonical.trim(),
          normAlias: normalizeAscii(ctxItem.canonical.trim()),
          canonical: ctxItem.canonical.trim(),
          defaultUnit: ctxItem.unit || 'unit',
        });
      }
      const taLower = ctxItem.tamil.trim().toLowerCase();
      if (taLower && !synonymToCanonical.has(taLower)) {
        synonymToCanonical.set(taLower, ctxItem.canonical.trim());
        itemAliases.push({
          alias: ctxItem.tamil.trim(),
          normAlias: normalizeAscii(ctxItem.tamil.trim()),
          canonical: ctxItem.canonical.trim(),
          defaultUnit: ctxItem.unit || 'unit',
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

  const nonNameWords = new Set<string>([
    ...EXTRA_NON_NAME_WORDS.map(normalizeAscii),
    ...Object.keys(numberValues).map(normalizeAscii),
    ...Object.keys(lex.fractions).map(normalizeAscii),
    ...Object.keys(unitMap).map(normalizeAscii),
    ...lex.money_words.map(normalizeAscii),
    ...Array.from(fillerSet),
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
  if (!/^[a-z]{4,}$/.test(normToken)) return null;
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
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const { synonymToCanonical, itemAliases } = getLexiconLookups(shopContext);
  const lower = trimmed.toLowerCase();
  const ascii = normalizeAscii(trimmed);
  const direct = synonymToCanonical.get(lower) ?? synonymToCanonical.get(ascii);
  if (direct) return direct;
  const fuzzy = fuzzyMatchItemAlias(ascii, itemAliases);
  return fuzzy ? fuzzy.canonical : lower;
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

      items.push({
        canonical_item: canonical,
        spoken_alias: spokenAlias,
        quantity: Math.round(qtyNum * 1000) / 1000,
        unit: validUnit,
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
      if (cancelAll) {
        cancellations.push({
          canonical_item: canonical,
          cancel_all: true,
          quantity_to_remove: null,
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
        });
      }
    }
  }

  const transcript =
    typeof obj.transcript === 'string' && obj.transcript.trim() ? obj.transcript.trim() : null;

  return {
    transcript,
    customer_name,
    is_new_customer,
    items,
    cancellations,
    payment_type,
    intent,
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
  let text = stripFillers(input).replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

  for (const [word, val] of fractions) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAscii = /^[a-zA-Z]+$/.test(word);
    const pattern = isAscii
      ? new RegExp(`\\b${escaped}\\b`, 'gi')
      : new RegExp(`(?:^|(?<=[\\s,;]))${escaped}(?=$|[\\s,;.,!?])`, 'g');
    text = text.replace(pattern, ` ${val} `);
  }

  const tokens = text.trim().split(/\s+/);
  const out: string[] = [];
  let i = 0;

  const lookupNum = (rawTok: string): number | undefined => {
    const cleaned = rawTok.replace(/^[₹.,;]+|[.,;!?]+$/g, '');
    if (!cleaned) return undefined;
    const lower = normalizeAscii(cleaned);
    return numberValues[cleaned] ?? numberValues[lower];
  };

  while (i < tokens.length) {
    const firstVal = lookupNum(tokens[i]);
    if (firstVal === undefined) {
      out.push(tokens[i]);
      i++;
      continue;
    }

    let total = 0;
    let current = 0;
    let j = i;
    while (j < tokens.length) {
      const val = lookupNum(tokens[j]);
      if (val === undefined) break;

      if (val === 1000) {
        current = (current === 0 ? 1 : current) * 1000;
        total += current;
        current = 0;
      } else if (val === 100) {
        current = (current === 0 ? 1 : current) * 100;
      } else {
        current += val;
      }

      if (/[,;]$/.test(tokens[j])) {
        j++;
        break;
      }
      j++;
    }

    const combined = total + current;
    const trailingPunct = tokens[j - 1].match(/[,;]$/)?.[0] ?? '';
    out.push(`${combined}${trailingPunct}`);
    i = j;
  }

  return out.join(' ').replace(/\s+/g, ' ').trim();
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
}

function extractItemsAndAmountFromSegment(
  normalizedSegment: string,
  shopContext?: ShopParseContext
): {
  items: ExtractedItemWithMeta[];
  amount_inr: number | null;
} {
  const { unitMap, itemAliases } = getLexiconLookups(shopContext);
  const rawTokens = normalizedSegment.split(/\s+/).filter(Boolean);
  const cleanTokens = rawTokens.map((t) => t.replace(/^[,;!?]+|[,;!?]+$/g, ''));
  const normTokens = cleanTokens.map((t) => normalizeAscii(t));

  const items: ExtractedItemWithMeta[] = [];
  const qtyNumberIndices = new Set<number>();
  const consumedItemTokenIndices = new Set<number>();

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

  for (let idx = 0; idx < cleanTokens.length; idx++) {
    if (consumedItemTokenIndices.has(idx)) continue;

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

    if (!matchedEntry) {
      const fuzzy = fuzzyMatchItemAlias(normTokens[idx], itemAliases);
      if (fuzzy) {
        matchedEntry = {
          alias: cleanTokens[idx],
          canonical: fuzzy.canonical,
          defaultUnit: fuzzy.defaultUnit,
          span: 1,
        };
      }
    }

    if (!matchedEntry) continue;

    for (let k = idx; k < idx + matchedEntry.span; k++) {
      consumedItemTokenIndices.add(k);
    }

    let qty = 1;
    let unit = matchedEntry.defaultUnit;
    let foundQty = false;

    // Pattern 1: "<num> <unit> of <item>"
    if (idx >= 3 && normTokens[idx - 1] === 'of') {
      const num = parseNumToken(idx - 3);
      const u = lookupUnit(idx - 2);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(idx - 3);
        foundQty = true;
      }
    }

    // Pattern 2: "<num> <unit> <item>"
    if (!foundQty && idx >= 2) {
      const num = parseNumToken(idx - 2);
      const u = lookupUnit(idx - 1);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(idx - 2);
        foundQty = true;
      }
    }

    // Pattern 3: "<num><unit> <item>" or "<num> <item>"
    if (!foundQty && idx >= 1) {
      const glued = cleanTokens[idx - 1].match(/^(\d+(?:\.\d+)?)([^\d\s]+)$/);
      if (glued && (unitMap[glued[2]] || unitMap[glued[2].toLowerCase()])) {
        qty = Number(glued[1]);
        unit = unitMap[glued[2]] || unitMap[glued[2].toLowerCase()];
        qtyNumberIndices.add(idx - 1);
        foundQty = true;
      } else {
        const num = parseNumToken(idx - 1);
        const prevWordIsMoney =
          idx >= 2 &&
          /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)$/i.test(
            cleanTokens[idx - 2]
          );
        const nextIsMoney =
          idx + matchedEntry.span < cleanTokens.length &&
          /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)$/i.test(
            cleanTokens[idx + matchedEntry.span]
          );
        if (num !== null && !prevWordIsMoney && !nextIsMoney) {
          const hasCurrencyCue = EXPLICIT_CURRENCY_REGEX.test(normalizedSegment);
          const allNums = normalizedSegment.match(/\b\d+(?:\.\d+)?\b/g) || [];
          if (allNums.length > 1 || !hasCurrencyCue) {
            qty = num;
            qtyNumberIndices.add(idx - 1);
            foundQty = true;
          }
        }
      }
    }

    // Pattern 4: "<item> <num> <unit>"
    const afterIdx = idx + matchedEntry.span;
    if (!foundQty && afterIdx + 1 < cleanTokens.length) {
      const num = parseNumToken(afterIdx);
      const u = lookupUnit(afterIdx + 1);
      if (num !== null && u) {
        qty = num;
        unit = u;
        qtyNumberIndices.add(afterIdx);
        foundQty = true;
      }
    }

    items.push({
      item: matchedEntry.canonical,
      spoken_alias: matchedEntry.alias,
      qty,
      unit,
      hasExplicitQty: foundQty,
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

  let amount_inr: number | null = null;
  const currencyCandidates: number[] = [];
  const otherCandidates: number[] = [];
  const moneyRegex = /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)$/i;

  for (let i = 0; i < cleanTokens.length; i++) {
    if (qtyNumberIndices.has(i)) continue;
    const raw = cleanTokens[i];
    if (/^#\d+$/.test(raw)) continue;
    const match = raw.match(/^(?:rs\.?|inr|₹)?(\d+(?:\.\d+)?)(?:\/-)?$/i);
    if (!match) continue;
    const num = Math.round(Number(match[1]));
    if (!Number.isFinite(num) || num <= 0) continue;

    const prev = i > 0 ? cleanTokens[i - 1] : '';
    const next = i + 1 < cleanTokens.length ? cleanTokens[i + 1] : '';
    const hasCurrencyCue =
      /^(?:rs\.?|inr|₹)/i.test(raw) || moneyRegex.test(prev) || moneyRegex.test(next);

    if (hasCurrencyCue) {
      currencyCandidates.push(num);
    } else {
      otherCandidates.push(num);
    }
  }

  if (currencyCandidates.length > 0) {
    amount_inr = currencyCandidates[0];
  } else if (items.length === 0 && otherCandidates.length > 0) {
    // Only fall back to bare numbers as INR amount when NO grocery items were parsed.
    // Prevents stray numbers like "10" in item orders from turning into ₹10 line prices.
    amount_inr = otherCandidates[0];
  }

  return { items, amount_inr };
}

function extractItemsCancellationsAndAmount(
  normalizedClause: string,
  shopContext?: ShopParseContext
): {
  items: ExtractedItemWithMeta[];
  cancellations: VoiceParsedCancellation[];
  amount_inr: number | null;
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
        // If there are multiple items in one unpunctuated sentence ending with cancel,
        // only the last item right before the cancel phrase is cancelled.
        const lastItem = seg.items[seg.items.length - 1];
        const earlierItems = seg.items.slice(0, -1);
        return {
          items: earlierItems,
          cancellations: [
            {
              canonical_item: lastItem.item,
              cancel_all: !lastItem.hasExplicitQty,
              quantity_to_remove: lastItem.hasExplicitQty ? lastItem.qty : null,
            },
          ],
          amount_inr: seg.amount_inr,
        };
      }
    }
    const whole = extractItemsAndAmountFromSegment(normalizedClause, shopContext);
    return { items: whole.items, cancellations: [], amount_inr: whole.amount_inr };
  }

  const allItems: ExtractedItemWithMeta[] = [];
  const cancellations: VoiceParsedCancellation[] = [];
  let amountInr: number | null = null;

  for (const segText of segments) {
    const seg = extractItemsAndAmountFromSegment(segText, shopContext);
    if (seg.amount_inr !== null && amountInr === null) {
      amountInr = seg.amount_inr;
    }
    if (CANCEL_PHRASE_REGEX.test(segText) && seg.items.length > 0) {
      for (const it of seg.items) {
        cancellations.push({
          canonical_item: it.item,
          cancel_all: !it.hasExplicitQty,
          quantity_to_remove: it.hasExplicitQty ? it.qty : null,
        });
      }
    } else {
      allItems.push(...seg.items);
    }
  }

  // If the full clause had an explicit currency amount across segments, recover it
  if (amountInr === null && EXPLICIT_CURRENCY_REGEX.test(normalizedClause)) {
    const whole = extractItemsAndAmountFromSegment(normalizedClause, shopContext);
    amountInr = whole.amount_inr;
  }

  return { items: allItems, cancellations, amount_inr: amountInr };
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
    for (let i = result.length - 1; i >= 0 && remainingToRemove > 0; i--) {
      if (result[i].item.toLowerCase() !== target) continue;
      if (result[i].qty <= remainingToRemove + 1e-6) {
        remainingToRemove -= result[i].qty;
        result.splice(i, 1);
      } else {
        result[i].qty = Math.round((result[i].qty - remainingToRemove) * 1000) / 1000;
        remainingToRemove = 0;
      }
    }
  }

  return result;
}

function extractPotentialCustomerName(clause: string): string | null {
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
  const { items: rawExtractedItems, cancellations, amount_inr } =
    extractItemsCancellationsAndAmount(normalizedClause, shopContext);
  const payment_mode = detectPaymentMode(normalizedClause);
  const areaHint = extractAreaHint(rawClause);

  const strictItems: VoiceParsedItem[] = rawExtractedItems.map((it) => ({
    canonical_item: it.item,
    spoken_alias: it.spoken_alias,
    quantity: it.qty,
    unit: it.unit,
  }));

  const netItems = applyCancellationsToItems(
    rawExtractedItems.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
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
    customer_name = extractNewCustomerName(rawClause) ?? extractPotentialCustomerName(rawClause);
    if (netItems.length === 0 && !amount_inr) {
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
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (hasBalance && !hasCreditCue && !hasRepayment && !hasGeneralSaleCue) {
    intent = 'balance_query';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (
    hasGeneralSaleCue ||
    ((payment_mode === 'cash' || payment_mode === 'upi') && !hasRepayment && !hasCreditCue)
  ) {
    intent = 'general_sale';
    confidence = amount_inr || netItems.length > 0 || cancellations.length > 0 ? 0.92 : 0.74;
  } else if (hasRepayment) {
    intent = 'khata_repayment';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = amount_inr && customer_name ? 0.92 : 0.74;
  } else if (hasCreditCue || hasBaakkiOnly) {
    intent = 'khata_credit';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = (amount_inr || netItems.length > 0) && customer_name ? 0.92 : 0.76;
  } else if ((netItems.length > 0 || cancellations.length > 0) && !extractPotentialCustomerName(rawClause)) {
    intent = 'general_sale';
    confidence = amount_inr ? 0.9 : 0.88;
  } else {
    customer_name = extractPotentialCustomerName(rawClause);
    intent = 'khata_credit';
    ambiguous_khata_type = Boolean(customer_name);
    confidence = customer_name && (amount_inr || netItems.length > 0) ? 0.82 : 0.45;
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
      amount_inr,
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
    strict.items.map((it) => ({
      item: it.canonical_item,
      qty: it.quantity,
      unit: it.unit,
    })),
    strict.cancellations
  );

  // Extract explicit currency-marked amount (e.g. "200 ரூபா") if spoken
  const normalized = convertSpokenNumbersToDigits(effectiveRaw);
  let explicitAmount: number | null = null;
  if (normalized) {
    if (EXPLICIT_CURRENCY_REGEX.test(normalized)) {
      const seg = extractItemsAndAmountFromSegment(normalized, shopContext);
      explicitAmount = seg.amount_inr;
    } else if (netItems.length === 0) {
      const seg = extractItemsAndAmountFromSegment(normalized, shopContext);
      explicitAmount = seg.amount_inr;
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
    (strict.customer_name && strict.payment_type === null && netItems.length === 0) ||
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
    amount_inr: explicitAmount,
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
  config: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'>,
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

  const transcribePromise =
    !fetchImpl && hasAudio && extras?.audioBase64 && extras?.audioMimeType
      ? transcribeAudioWithGemini({
          apiKey: config.geminiApiKey,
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
      const fallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
      return {
        strict: fallback.strict,
        parser_mode: 'rules',
        notice: BASIC_MODE_NOTICE,
      };
    }

    const parsedRaw = JSON.parse(rawJsonText);
    const validated = validateStrictVoiceParseOutput(parsedRaw, extras?.shopContext);
    if (!validated) {
      const fallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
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

    return {
      strict: validated,
      parser_mode: 'gemini',
      notice: null,
    };
  } catch {
    const fallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
    return {
      strict: fallback.strict,
      parser_mode: 'rules',
      notice: BASIC_MODE_NOTICE,
    };
  }
}

export async function extractActions(
  text: string,
  config: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'>,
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
    const ruleFallback = parseStrictVoiceWithRules(trimmed, extras?.shopContext);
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
