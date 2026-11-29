import type { AppConfig } from '../config.js';
import type { LedgerItem, ParsedActionDraft, ParsedIntent, PaymentMode } from '../types.js';

export interface ParseExtractionResult {
  actions: ParsedActionDraft[];
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}

const FRACTION_WORDS: Array<[RegExp, number]> = [
  [/\bonnara\b|ஒன்றரை/gi, 1.5],
  [/\brendara\b|ரெண்டரை/gi, 2.5],
  [/\bmukkaal\b|முக்கால்/gi, 0.75],
  [/\barai\b|\bara\b|\bhalf\b|அரை/gi, 0.5],
  [/\bkaal\b|\bquarter\b|கால்/gi, 0.25],
];

const NUMBER_WORD_VALUES: Record<string, number> = {
  // Tanglish / Tamil transliteration
  oru: 1,
  onnu: 1,
  onru: 1,
  rendu: 2,
  irandu: 2,
  moonu: 3,
  moondru: 3,
  naalu: 4,
  naanku: 4,
  anju: 5,
  aindhu: 5,
  aaru: 6,
  ezhu: 7,
  ettu: 8,
  ombadhu: 9,
  onbadhu: 9,
  pathu: 10,
  paththu: 10,
  padhinonnu: 11,
  pannendu: 12,
  padhinaaru: 16,
  iruvadhu: 20,
  irupadhu: 20,
  muppadhu: 30,
  muppathu: 30,
  naarpadhu: 40,
  naappadhu: 40,
  aimbadhu: 50,
  ambadhu: 50,
  aruvadhu: 60,
  ezhuvadhu: 70,
  enbadhu: 80,
  thonnooru: 90,
  nooru: 100,
  noorthi: 100,
  noothi: 100,
  nuthi: 100,
  irunooru: 200,
  irunoorthi: 200,
  irunoothi: 200,
  munnooru: 300,
  munnoorthi: 300,
  munnoothi: 300,
  naanooru: 400,
  naanoorthi: 400,
  naanoothi: 400,
  ainooru: 500,
  ainoorthi: 500,
  ainoothi: 500,
  aranooru: 600,
  arunooru: 600,
  ezhunooru: 700,
  ennooru: 800,
  thollaayiram: 900,
  aayiram: 1000,
  ayiram: 1000,
  aayirathi: 1000,
  // Tamil script
  ஒரு: 1,
  ஒன்று: 1,
  ஒண்ணு: 1,
  ரெண்டு: 2,
  இரண்டு: 2,
  மூணு: 3,
  மூன்று: 3,
  நாலு: 4,
  நான்கு: 4,
  அஞ்சு: 5,
  ஐந்து: 5,
  ஆறு: 6,
  ஏழு: 7,
  எட்டு: 8,
  ஒன்பது: 9,
  பத்து: 10,
  இருபது: 20,
  முப்பது: 30,
  நாப்பது: 40,
  அம்பது: 50,
  ஐம்பது: 50,
  அறுபது: 60,
  எழுபது: 70,
  எண்பது: 80,
  தொண்ணூறு: 90,
  நூறு: 100,
  நூத்தி: 100,
  இருநூறு: 200,
  இருநூத்தி: 200,
  முன்னூறு: 300,
  நாநூறு: 400,
  நானூறு: 400,
  ஐநூறு: 500,
  அறுநூறு: 600,
  எழுநூறு: 700,
  எண்ணூறு: 800,
  தொள்ளாயிரம்: 900,
  ஆயிரம்: 1000,
  // English words
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
  thousand: 1000,
};

const UNIT_MAP: Record<string, string> = {
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  கிலோ: 'kg',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  கிராம்: 'g',
  l: 'litre',
  ltr: 'litre',
  liter: 'litre',
  liters: 'litre',
  litre: 'litre',
  litres: 'litre',
  லிட்டர்: 'litre',
  ml: 'ml',
  packet: 'packet',
  packets: 'packet',
  pkt: 'packet',
  pkts: 'packet',
  pack: 'packet',
  பாக்கெட்: 'packet',
  piece: 'piece',
  pieces: 'piece',
  pcs: 'piece',
  bag: 'bag',
  bags: 'bag',
  bottle: 'bottle',
  bottles: 'bottle',
  dozen: 'dozen',
};

const ITEM_ALIASES: Array<[string, string]> = [
  ['ponni arisi', 'rice'],
  ['ponni rice', 'rice'],
  ['பொன்னி அரிசி', 'rice'],
  ['arisi', 'rice'],
  ['ponni', 'rice'],
  ['அரிசி', 'rice'],
  ['rice', 'rice'],
  ['chawal', 'rice'],
  ['paal', 'milk'],
  ['பால்', 'milk'],
  ['milk', 'milk'],
  ['doodh', 'milk'],
  ['sakkarai', 'sugar'],
  ['sarkarai', 'sugar'],
  ['சர்க்கரை', 'sugar'],
  ['சக்கரை', 'sugar'],
  ['sugar', 'sugar'],
  ['cheeni', 'sugar'],
  ['cooking oil', 'cooking oil'],
  ['sunflower oil', 'cooking oil'],
  ['nallennai', 'cooking oil'],
  ['நல்லெண்ணெய்', 'cooking oil'],
  ['எண்ணெய்', 'cooking oil'],
  ['ennai', 'cooking oil'],
  ['oil', 'cooking oil'],
  ['tel', 'cooking oil'],
  ['thuvaram paruppu', 'toor dal'],
  ['துவரம் பருப்பு', 'toor dal'],
  ['toor dal', 'toor dal'],
  ['paruppu', 'toor dal'],
  ['பருப்பு', 'toor dal'],
  ['dal', 'toor dal'],
  ['dhal', 'toor dal'],
  ['uppu', 'salt'],
  ['உப்பு', 'salt'],
  ['salt', 'salt'],
  ['namak', 'salt'],
  ['godhumai maavu', 'wheat flour'],
  ['கோதுமை மாவு', 'wheat flour'],
  ['atta', 'wheat flour'],
  ['aata', 'wheat flour'],
  ['wheat flour', 'wheat flour'],
  ['maida', 'maida'],
  ['மைதா', 'maida'],
  ['rava', 'rava'],
  ['sooji', 'rava'],
  ['ரவை', 'rava'],
  ['puli', 'tamarind'],
  ['புளி', 'tamarind'],
  ['tamarind', 'tamarind'],
  ['vengayam', 'onion'],
  ['வெங்காயம்', 'onion'],
  ['onion', 'onion'],
  ['thakkali', 'tomato'],
  ['தக்காளி', 'tomato'],
  ['tomato', 'tomato'],
  ['muttai', 'egg'],
  ['முட்டை', 'egg'],
  ['egg', 'egg'],
  ['coffee', 'coffee'],
  ['காபி', 'coffee'],
  ['tea', 'tea'],
  ['டீ', 'tea'],
  ['biscuit', 'biscuit'],
  ['biscuits', 'biscuit'],
  ['பிஸ்கட்', 'biscuit'],
  ['soap', 'soap'],
  ['சோப்பு', 'soap'],
];

const AREA_KEYWORDS = [
  { regex: /\bkumaran(\s+road)?\b|குமரன்/i, area: 'Kumaran Road' },
  { regex: /\bavinashi(\s+road)?\b|அவிநாசி/i, area: 'Avinashi Road' },
  { regex: /\bbazaar(\s+street)?\b|பஜார்/i, area: 'Bazaar Street' },
  { regex: /\btemple(\s+street)?\b|கோவில்/i, area: 'Temple Street' },
  { regex: /\bgandhi(\s+nagar)?\b|காந்தி/i, area: 'Gandhi Nagar' },
];

const NON_NAME_WORDS = new Set([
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
  'podu',
  'eludhu',
  'anuppu',
  'thandhaanga',
  'thandhar',
  'kuduthaanga',
  'kuduthanga',
  'koduthaanga',
  'rupees',
  'rupay',
  'rooba',
  'ruba',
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
  ...Object.keys(NUMBER_WORD_VALUES),
  ...Object.keys(UNIT_MAP),
  ...ITEM_ALIASES.flatMap(([alias]) => alias.split(/\s+/)),
]);

export function normalizeAscii(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function stripCustomerSuffixes(token: string): string {
  return token
    .replace(/['’]s$/i, '')
    .replace(/(?:-)?(udaiya|udaya|oda|ukku|kku|ku|la|account|khata)$/i, '')
    .replace(/(உடைய|ஓட|க்கு|கணக்கில்|கணக்கு)$/g, '')
    .trim();
}

/**
 * Replaces spoken Tamil/Tanglish/English number phrases with numeric literals
 * while preserving surrounding tokens.
 * Examples:
 * - "nooru muppadhu" -> "130"
 * - "irunooru" -> "200"
 * - "oru aayiram" -> "1000"
 * - "arai kilo" -> "0.5 kilo"
 */
export function convertSpokenNumbersToDigits(input: string): string {
  let text = input.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');
  for (const [pattern, val] of FRACTION_WORDS) {
    text = text.replace(pattern, ` ${val} `);
  }

  const tokens = text.trim().split(/\s+/);
  const out: string[] = [];
  let i = 0;

  const lookupNum = (rawTok: string): number | undefined => {
    const cleaned = rawTok.replace(/^[₹.,]+|[.,!?]+$/g, '');
    const lower = normalizeAscii(cleaned);
    return NUMBER_WORD_VALUES[cleaned] ?? NUMBER_WORD_VALUES[lower];
  };

  while (i < tokens.length) {
    const firstVal = lookupNum(tokens[i]);
    if (firstVal === undefined) {
      out.push(tokens[i]);
      i++;
      continue;
    }

    // Consume contiguous number words as one composite number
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
      } else if (val > 100 && val < 1000) {
        // e.g. irunooru (200), ainooru (500)
        current += val;
      } else {
        // 1..90
        current += val;
      }
      j++;
    }

    const combined = total + current;
    out.push(String(combined));
    i = j;
  }

  return out.join(' ').replace(/\s+/g, ' ').trim();
}

export function splitMultiCommands(rawText: string): string[] {
  // Remove thousand-separator commas inside numbers like "1,380" BEFORE splitting on comma
  const protectedText = rawText.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

  const primaryParts = protectedText
    .split(/[,;]+|\b(?:apram|appuram|and then|then)\b|அப்புறம்|மேலும்/gi)
    .map((s) => s.trim())
    .filter(Boolean);

  const verbCue =
    /\b(podu|add|sale|credit|paid|repay|repayment|thandhaanga|kuduthaanga|koduthaanga|balance|baakki|reminder|whatsapp|undo|cancel|cash|upi|gpay|ledger|account)\b|போடு|விற்பனை|கடன்|கொடுத்தாங்க|தந்தாங்க|பாக்கி|ரத்து/i;

  const finalClauses: string[] = [];
  for (const part of primaryParts) {
    const sub = part.split(/\s+(?:and|மற்றும்)\s+/i);
    if (sub.length > 1 && sub.every((s) => verbCue.test(s))) {
      for (const s of sub) {
        if (s.trim()) finalClauses.push(s.trim());
      }
    } else {
      finalClauses.push(part);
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

function extractItemsAndAmount(normalizedClause: string): {
  items: LedgerItem[];
  amount_inr: number | null;
} {
  const items: LedgerItem[] = [];
  // Track character spans consumed as item quantities so we don't confuse "500 g" or "2 kg" with INR amount
  const qtyNumberIndices = new Set<number>();
  const words = normalizedClause.split(/\s+/);

  // Find explicit item matches
  const lowerClause = normalizeAscii(normalizedClause);
  const foundItemNames = new Set<string>();

  for (const [alias, canonical] of ITEM_ALIASES) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s|[,.!?])`, 'i');
    if (regex.test(lowerClause) || normalizedClause.includes(alias)) {
      if (!foundItemNames.has(canonical)) {
        foundItemNames.add(canonical);
        // Look for qty + unit right before or right after the alias
        let qty = 1;
        let unit = 'unit';
        const tokens = normalizedClause.split(/\s+/);
        for (let idx = 0; idx < tokens.length; idx++) {
          const tokNorm = normalizeAscii(tokens[idx].replace(/[.,!?]+$/g, ''));
          if (tokNorm === alias || tokens[idx].includes(alias)) {
            // Check previous 2 tokens: "<num> <unit> <item>" or "<num> <item>"
            if (idx >= 3 && normalizeAscii(tokens[idx - 1]) === 'of') {
              const maybeNum = Number(tokens[idx - 3].replace(/[^0-9.]/g, ''));
              const maybeUnit = UNIT_MAP[normalizeAscii(tokens[idx - 2])] || UNIT_MAP[tokens[idx - 2]];
              if (Number.isFinite(maybeNum) && maybeNum > 0 && maybeUnit) {
                qty = maybeNum;
                unit = maybeUnit;
                qtyNumberIndices.add(idx - 3);
                break;
              }
            }
            if (idx >= 2) {
              const maybeNum = Number(tokens[idx - 2].replace(/[^0-9.]/g, ''));
              const maybeUnit = UNIT_MAP[normalizeAscii(tokens[idx - 1])] || UNIT_MAP[tokens[idx - 1]];
              if (Number.isFinite(maybeNum) && maybeNum > 0 && maybeUnit) {
                qty = maybeNum;
                unit = maybeUnit;
                qtyNumberIndices.add(idx - 2);
                break;
              }
            }
            if (idx >= 1) {
              // e.g. "0.5kg rice" or "2 kg" or "2 packet"
              const glued = tokens[idx - 1].match(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/);
              if (glued && UNIT_MAP[glued[2].toLowerCase()]) {
                qty = Number(glued[1]);
                unit = UNIT_MAP[glued[2].toLowerCase()];
                qtyNumberIndices.add(idx - 1);
                break;
              }
              const maybeNum = Number(tokens[idx - 1].replace(/[^0-9.]/g, ''));
              if (
                Number.isFinite(maybeNum) &&
                maybeNum > 0 &&
                maybeNum <= 20 &&
                !/rs|₹|rupee|rooba|ruba/i.test(tokens[idx - 1])
              ) {
                // Only treat small number immediately before item as qty if there is another number for amount
                const allNums = normalizedClause.match(/\b\d+(?:\.\d+)?\b/g) || [];
                if (allNums.length > 1) {
                  qty = maybeNum;
                  qtyNumberIndices.add(idx - 1);
                  break;
                }
              }
            }
            // Check next 2 tokens: "<item> <num> <unit>"
            if (idx + 2 < tokens.length) {
              const maybeNum = Number(tokens[idx + 1].replace(/[^0-9.]/g, ''));
              const maybeUnit = UNIT_MAP[normalizeAscii(tokens[idx + 2])] || UNIT_MAP[tokens[idx + 2]];
              if (Number.isFinite(maybeNum) && maybeNum > 0 && maybeUnit) {
                qty = maybeNum;
                unit = maybeUnit;
                qtyNumberIndices.add(idx + 1);
                break;
              }
            }
          }
        }
        items.push({ item: canonical, qty, unit });
      }
    }
  }

  // Also mark any "<number> <unit>" pair anywhere as quantity, not INR amount
  for (let i = 0; i < words.length; i++) {
    const cleanTok = words[i].replace(/^[₹]+|[.,!?]+$/g, '');
    const gluedUnit = cleanTok.match(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/);
    if (gluedUnit && UNIT_MAP[gluedUnit[2].toLowerCase()]) {
      qtyNumberIndices.add(i);
    }
    if (/^\d+(?:\.\d+)?$/.test(cleanTok) && i + 1 < words.length) {
      const nextNorm = normalizeAscii(words[i + 1].replace(/[.,!?]+$/g, ''));
      if (UNIT_MAP[nextNorm] || UNIT_MAP[words[i + 1]]) {
        qtyNumberIndices.add(i);
      }
    }
  }

  // Extract amount_inr: prefer numbers explicitly near currency markers, else remaining standalone integer
  let amount_inr: number | null = null;
  const currencyCandidates: number[] = [];
  const otherCandidates: number[] = [];

  for (let i = 0; i < words.length; i++) {
    if (qtyNumberIndices.has(i)) continue;
    const raw = words[i];
    // Skip #12 id references
    if (/^#\d+$/.test(raw)) continue;
    const match = raw.match(/^(?:rs\.?|inr|₹)?(\d+(?:\.\d+)?)(?:\/-)?$/i);
    if (!match) continue;
    const num = Math.round(Number(match[1]));
    if (!Number.isFinite(num) || num <= 0) continue;

    const prev = i > 0 ? normalizeAscii(words[i - 1]) : '';
    const next = i + 1 < words.length ? normalizeAscii(words[i + 1]) : '';
    const hasCurrencyCue =
      /^(?:rs\.?|inr|₹)/i.test(raw) ||
      /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ரூபாய்|ரூ)$/i.test(prev) ||
      /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ரூபாய்|ரூ)$/i.test(next);

    if (hasCurrencyCue) {
      currencyCandidates.push(num);
    } else {
      otherCandidates.push(num);
    }
  }

  if (currencyCandidates.length > 0) {
    amount_inr = currencyCandidates[0];
  } else if (otherCandidates.length > 0) {
    amount_inr = otherCandidates[0];
  }

  return { items, amount_inr };
}

function extractAreaHint(clause: string): string | null {
  for (const entry of AREA_KEYWORDS) {
    if (entry.regex.test(clause)) {
      return entry.area;
    }
  }
  return null;
}

function extractPotentialCustomerName(clause: string): string | null {
  // Check explicit #id first
  const hashMatch = clause.match(/#(\d+)/);
  if (hashMatch) {
    return `#${hashMatch[1]}`;
  }

  // Look for Tamil-script or Latin name tokens after stripping suffixes
  const tokens = clause.split(/\s+/);
  for (const tok of tokens) {
    const cleaned = tok.replace(/^[₹.,!?]+|[.,!?]+$/g, '');
    if (!cleaned || /^\d+$/.test(cleaned)) continue;
    const stripped = stripCustomerSuffixes(cleaned);
    if (!stripped) continue;
    const norm = normalizeAscii(stripped);
    if (NON_NAME_WORDS.has(norm)) continue;
    if (/^(kumaran|avinashi|bazaar|temple|gandhi|road|street|nagar)$/i.test(norm)) continue;
    // Return first plausible customer token (DB resolver will confirm against customers table)
    if (stripped.length >= 3) {
      return stripped;
    }
  }
  return null;
}

export function parseSingleClauseWithRules(rawClause: string): ParsedActionDraft {
  const normalizedClause = convertSpokenNumbersToDigits(rawClause);
  const { items, amount_inr } = extractItemsAndAmount(normalizedClause);
  const payment_mode = detectPaymentMode(normalizedClause);
  const areaHint = extractAreaHint(rawClause);

  const hasUndo =
    /\b(undo|revert|cancel)\b|cancel\s+pannu|thirumba\s+edu|ரத்து|கேன்சல்|அன்டூ/i.test(
      normalizedClause
    );
  const hasReminder =
    /\b(reminder|whatsapp|remind)\b|ரிமைண்டர்|வாட்ஸ்அப்|நினைவூட்டல்/i.test(normalizedClause);
  const hasBalance =
    /\b(balance|baakki|baki|paaki|evlo|evalo|dues?|how\s+much)\b|பாக்கி|எவ்வளவு|பேலன்ஸ்/i.test(
      normalizedClause
    );
  const hasRepayment =
    /\b(thandhaanga|thandhar|thandha|kuduthaanga|kuduthanga|koduthaanga|kuduthaar|paid|repay|repayment|settled|settle|received|vanginen)\b|கொடுத்தாங்க|தந்தாங்க|குடுத்தாங்க|திருப்பி|கொடுத்தார்|தந்தார்/i.test(
      normalizedClause
    );
  const hasGeneralSaleCue =
    /\b(general\s*ledger|general|ledger|cash\s*sale|upi\s*sale|sale|sold|sell|bill)\b|விற்பனை/i.test(
      normalizedClause
    );
  const hasCreditCue =
    /\b(credit|udhar|udhaar|kadan|khata|account[-\s]*la|accountla|podu|eludhu)\b|கடன்|கணக்கில்|கணக்கு|போடு|எழுது|உதார்/i.test(
      normalizedClause
    );

  let intent: ParsedIntent;
  let customer_name: string | null = null;
  let ambiguous_khata_type = false;
  let confidence = 0.9;

  if (hasUndo) {
    intent = 'undo';
    confidence = 0.94;
  } else if (hasReminder) {
    intent = 'whatsapp_reminder';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (hasBalance && !hasCreditCue && !hasRepayment && !hasGeneralSaleCue) {
    intent = 'balance_query';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = customer_name ? 0.92 : 0.72;
  } else if (hasGeneralSaleCue || ((payment_mode === 'cash' || payment_mode === 'upi') && !hasRepayment && !hasCreditCue)) {
    intent = 'general_sale';
    confidence = amount_inr ? 0.92 : 0.74;
  } else if (hasRepayment) {
    intent = 'khata_repayment';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = amount_inr && customer_name ? 0.92 : 0.74;
  } else if (hasCreditCue) {
    intent = 'khata_credit';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = amount_inr && customer_name ? 0.92 : 0.74;
  } else if (items.length > 0 && amount_inr && !extractPotentialCustomerName(rawClause)) {
    // e.g. "milk 45" -> general sale missing cash/upi
    intent = 'general_sale';
    confidence = 0.75;
  } else {
    customer_name = extractPotentialCustomerName(rawClause);
    intent = 'khata_credit';
    ambiguous_khata_type = Boolean(customer_name);
    confidence = customer_name && amount_inr ? 0.78 : 0.45;
  }

  return {
    intent,
    customer_name,
    customer_area_hint: areaHint,
    items:
      items.length > 0
        ? items
        : intent === 'general_sale'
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
    confidence,
    raw_clause: rawClause,
  };
}

export function parseWithRules(rawText: string): ParsedActionDraft[] {
  const clauses = splitMultiCommands(rawText);
  if (clauses.length === 0) return [];
  return clauses.map(parseSingleClauseWithRules);
}

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    actions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          intent: {
            type: 'STRING',
            enum: [
              'general_sale',
              'khata_credit',
              'khata_repayment',
              'balance_query',
              'whatsapp_reminder',
              'undo',
            ],
          },
          customer_name: { type: 'STRING', nullable: true },
          customer_area_hint: { type: 'STRING', nullable: true },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                item: { type: 'STRING' },
                qty: { type: 'NUMBER' },
                unit: { type: 'STRING' },
              },
              required: ['item', 'qty', 'unit'],
            },
          },
          amount_inr: { type: 'INTEGER', nullable: true },
          payment_mode: {
            type: 'STRING',
            enum: ['cash', 'upi', 'credit'],
            nullable: true,
          },
          confidence: { type: 'NUMBER' },
        },
        required: ['intent', 'items', 'confidence'],
      },
    },
  },
  required: ['actions'],
};

export async function extractActions(
  text: string,
  config: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'>,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<ParseExtractionResult> {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      actions: [],
      parser_mode: 'rules',
      notice: 'Empty input',
    };
  }

  if (!config.geminiApiKey) {
    return {
      actions: parseWithRules(trimmed),
      parser_mode: 'rules',
      notice: 'Voice AI key not set - using built-in parser',
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    config.geminiModel || 'gemini-2.5-flash'
  )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const systemPrompt = [
    'You extract structured grocery shop ledger actions from Tamil, Tanglish, Hinglish, or English speech/text.',
    'Do NOT perform any math or totals beyond extracting numbers stated by the user.',
    'Intents: general_sale (shop counter cash/UPI sale), khata_credit (customer credit), khata_repayment (customer paying back dues), balance_query, whatsapp_reminder, undo.',
    'A single utterance may contain multiple independent actions (e.g. a khata credit AND a general sale). Return all actions in order.',
    'Normalize common grocery items to English (arisi->rice, paal->milk, sakkarai->sugar, ennai->cooking oil, paruppu->toor dal, uppu->salt).',
    'Never invent missing amounts or payment modes; leave them null.',
  ].join(' ');

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: `${systemPrompt}\n\nUtterance: ${trimmed}` }],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: GEMINI_RESPONSE_SCHEMA,
        },
      }),
    });

    if (!res.ok) {
      return {
        actions: parseWithRules(trimmed),
        parser_mode: 'rules',
        notice: `Gemini API returned ${res.status} - fell back to built-in parser`,
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) {
      return {
        actions: parseWithRules(trimmed),
        parser_mode: 'rules',
        notice: 'Gemini returned empty payload - fell back to built-in parser',
      };
    }

    const parsed = JSON.parse(rawJson) as { actions?: ParsedActionDraft[] };
    if (!parsed || !Array.isArray(parsed.actions) || parsed.actions.length === 0) {
      return {
        actions: parseWithRules(trimmed),
        parser_mode: 'rules',
        notice: 'Gemini returned no actions - fell back to built-in parser',
      };
    }

    const sanitized: ParsedActionDraft[] = parsed.actions.map((a) => ({
      intent: a.intent,
      customer_name: a.customer_name ?? null,
      customer_area_hint: a.customer_area_hint ?? null,
      items: Array.isArray(a.items) ? a.items : [],
      amount_inr:
        typeof a.amount_inr === 'number' && Number.isFinite(a.amount_inr) && a.amount_inr > 0
          ? Math.round(a.amount_inr)
          : null,
      payment_mode: a.payment_mode ?? null,
      confidence:
        typeof a.confidence === 'number' && Number.isFinite(a.confidence)
          ? Math.max(0, Math.min(1, a.confidence))
          : 0.85,
      raw_clause: trimmed,
    }));

    return {
      actions: sanitized,
      parser_mode: 'gemini',
      notice: null,
    };
  } catch {
    return {
      actions: parseWithRules(trimmed),
      parser_mode: 'rules',
      notice: 'Gemini unavailable - fell back to built-in parser',
    };
  }
}
