import type { AppConfig } from '../config.js';
import type { LedgerItem, ParsedActionDraft, ParsedIntent, PaymentMode } from '../types.js';
import { loadTamilLexicon, loadTamilSkillPrompt } from './skillLoader.js';

export interface ParseExtractionResult {
  actions: ParsedActionDraft[];
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}

const AREA_KEYWORDS = [
  { regex: /\bkumaran(\s+road)?\b|குமரன்/i, area: 'Kumaran Road' },
  { regex: /\bavinashi(\s+road)?\b|அவிநாசி/i, area: 'Avinashi Road' },
  { regex: /\bbazaar(\s+street)?\b|பஜார்/i, area: 'Bazaar Street' },
  { regex: /\btemple(\s+street)?\b|கோவில்/i, area: 'Temple Street' },
  { regex: /\bgandhi(\s+nagar)?\b|காந்தி/i, area: 'Gandhi Nagar' },
];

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
  'விற்பனை',
  'பண்ணு',
  'அனுப்பு',
  'வாட்ஸ்அப்',
  'ரிமைண்டர்',
  'கடைசி',
  'பதிவை',
];

function getLexiconLookups() {
  const lex = loadTamilLexicon();
  const numberValues: Record<string, number> = { ...lex.numbers };
  const unitMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(lex.units)) {
    unitMap[k] = v;
    unitMap[normalizeAscii(k)] = v;
  }

  // Sort item aliases longest-first so multi-word aliases like "பொன்னி அரிசி" match before "அரிசி"
  const itemAliases: Array<{ alias: string; normAlias: string; canonical: string; defaultUnit: string }> = [];
  for (const item of lex.items) {
    for (const syn of item.synonyms) {
      itemAliases.push({
        alias: syn,
        normAlias: normalizeAscii(syn),
        canonical: item.canonical,
        defaultUnit: item.defaultUnit || 'unit',
      });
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

  return { lex, numberValues, unitMap, itemAliases, fractions, fillerSet, nonNameWords };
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
    .replace(/(?:-)?(udaiya|udaya|oda|ukku|kku|ku|la|account|khata)$/i, '')
    .replace(/(உடைய|ஓட|க்கு|கணக்கில்|கணக்கு)$/g, '')
    .trim();
}

/**
 * Strips Tamil/Tanglish filler utterances ("ஆ...", "ம்ம்", "இன்னும்") while preserving commas
 * and meaningful tokens so downstream parsing stays clean.
 */
export function stripFillers(input: string): string {
  const { fillerSet } = getLexiconLookups();
  // Replace elongated hesitation sounds like "ஆ...", "ம்ம்..."
  const cleanedPunct = input.replace(/\.{2,}|…/g, ' ');
  const tokens = cleanedPunct.trim().split(/\s+/);
  const kept: string[] = [];

  for (const tok of tokens) {
    const core = tok.replace(/^[,;!?]+|[,;!?]+$/g, '');
    const coreNorm = normalizeAscii(core);
    if (!core) continue;
    // Keep standalone "சரி" / "அப்புறம்" if it is the ONLY token (e.g. confirmation reply)
    if (tokens.length > 1 && (fillerSet.has(core) || fillerSet.has(coreNorm))) {
      // Preserve trailing comma if attached to a stripped filler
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
        current += val;
      } else {
        current += val;
      }

      // Stop combining if this token ended with a comma/semicolon separating list items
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
  /\b(podu|eludhiko|eludhu|add|sale|credit|paid|repay|repayment|thandhaanga|kuduthaanga|koduthaanga|kattitaanga|vandhuchu|balance|baakki|reminder|whatsapp|undo|cancel|cash|upi|gpay|ledger|account)\b|போடு|எழுதிக்கோ|எழுது|விற்பனை|கடன்|கொடுத்தாங்க|குடுத்தாங்க|தந்தாங்க|கட்டிட்டாங்க|வந்துச்சு|பாக்கி|ரத்து|கேஷ்|ரொக்கம்|யுபிஐ|கணக்கில்/i;

export function splitMultiCommands(rawText: string): string[] {
  // Remove thousand-separator commas inside numbers like "1,380" BEFORE splitting
  const protectedText = rawText.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

  const candidateParts = protectedText
    .split(/[,;]+|\b(?:apram|appuram|and then|then)\b|அப்புறம்|மேலும்/gi)
    .map((s) => s.trim())
    .filter(Boolean);

  // Only split on commas/conjunctions if multiple clauses carry distinct ledger action cues.
  // A multi-item grocery list like "அஞ்சு கிலோ பருப்பு, பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி"
  // must stay ONE single bill command with 4 items!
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

function extractItemsAndAmount(normalizedClause: string): {
  items: LedgerItem[];
  amount_inr: number | null;
} {
  const { unitMap, itemAliases } = getLexiconLookups();
  const rawTokens = normalizedClause.split(/\s+/).filter(Boolean);
  const cleanTokens = rawTokens.map((t) => t.replace(/^[,;!?]+|[,;!?]+$/g, ''));
  const normTokens = cleanTokens.map((t) => normalizeAscii(t));

  const items: LedgerItem[] = [];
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

  // Scan tokens left-to-right so item order matches the shopkeeper's spoken order
  for (let idx = 0; idx < cleanTokens.length; idx++) {
    if (consumedItemTokenIndices.has(idx)) continue;

    let matchedEntry: { canonical: string; defaultUnit: string; span: number } | null = null;

    for (const entry of itemAliases) {
      const aliasParts = entry.alias.split(/\s+/);
      const span = aliasParts.length;
      if (idx + span > cleanTokens.length) continue;

      const sliceClean = cleanTokens.slice(idx, idx + span).join(' ');
      const sliceNorm = normTokens.slice(idx, idx + span).join(' ');

      if (sliceClean === entry.alias || sliceNorm === entry.normAlias) {
        matchedEntry = { canonical: entry.canonical, defaultUnit: entry.defaultUnit, span };
        break;
      }
    }

    if (!matchedEntry) continue;

    for (let k = idx; k < idx + matchedEntry.span; k++) {
      consumedItemTokenIndices.add(k);
    }

    let qty = 1;
    let unit = matchedEntry.defaultUnit;
    let foundQty = false;

    // Pattern 1: "<num> <unit> of <item>" (e.g. "2 packets of milk")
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

    // Pattern 2: "<num> <unit> <item>" (e.g. "5 கிலோ பருப்பு", "1.5 கிலோ தக்காளி", "500 g paruppu")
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

    // Pattern 3: "<num><unit> <item>" (e.g. "0.5kg rice") or "<num> <item>" (e.g. "4 சோப்பு")
    if (!foundQty && idx >= 1) {
      const glued = cleanTokens[idx - 1].match(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/);
      if (glued && unitMap[glued[2].toLowerCase()]) {
        qty = Number(glued[1]);
        unit = unitMap[glued[2].toLowerCase()];
        qtyNumberIndices.add(idx - 1);
        foundQty = true;
      } else {
        const num = parseNumToken(idx - 1);
        const prevWordIsMoney =
          idx >= 2 && /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)$/i.test(cleanTokens[idx - 2]);
        const nextIsMoney =
          idx + matchedEntry.span < cleanTokens.length &&
          /^(?:rs\.?|inr|rupees?|rupay|rooba|ruba|ruva|ரூபாய்|ரூபா|ரூவா|ரூ)$/i.test(
            cleanTokens[idx + matchedEntry.span]
          );
        if (num !== null && num <= 25 && !prevWordIsMoney && !nextIsMoney) {
          // Treat small number directly before item as quantity if either there's another number OR unit is countable (soap/egg/etc.)
          const allNums = normalizedClause.match(/\b\d+(?:\.\d+)?\b/g) || [];
          if (allNums.length > 1 || !/\b(rupees?|rooba|rs|₹)\b|ரூபா|ரூவா|ரூபாய்/i.test(normalizedClause)) {
            qty = num;
            qtyNumberIndices.add(idx - 1);
            foundQty = true;
          }
        }
      }
    }

    // Pattern 4: "<item> <num> <unit>" (e.g. "பருப்பு 5 கிலோ")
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

    items.push({ item: matchedEntry.canonical, qty, unit });
  }

  // Mark any "<number> <unit>" pair anywhere as quantity, not INR amount
  for (let i = 0; i < cleanTokens.length; i++) {
    const cleanTok = cleanTokens[i].replace(/^[₹]+|[.,!?]+$/g, '');
    const gluedUnit = cleanTok.match(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/);
    if (gluedUnit && unitMap[gluedUnit[2].toLowerCase()]) {
      qtyNumberIndices.add(i);
    }
    if (/^\d+(?:\.\d+)?$/.test(cleanTok) && lookupUnit(i + 1)) {
      qtyNumberIndices.add(i);
    }
  }

  // Extract amount_inr: prefer numbers explicitly near currency markers, else remaining standalone integer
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
  const { nonNameWords, lex } = getLexiconLookups();

  // Check explicit #id first
  const hashMatch = clause.match(/#(\d+)/);
  if (hashMatch) {
    return `#${hashMatch[1]}`;
  }

  // Check Tamil-script customer aliases from lexicon first (e.g. முருகன், செல்வி, கார்த்திக், அன்வர்)
  for (const [canonical, aliases] of Object.entries(lex.customer_aliases)) {
    for (const alias of aliases) {
      if (/[\u0B80-\u0BFF]/.test(alias) && clause.includes(alias)) {
        return canonical;
      }
    }
  }

  // Fallback: look for Tamil-script or Latin name tokens after stripping suffixes
  const tokens = clause.split(/\s+/);
  for (const tok of tokens) {
    const cleaned = tok.replace(/^[₹.,;!?]+|[.,;!?]+$/g, '');
    if (!cleaned || /^\d+(?:\.\d+)?$/.test(cleaned)) continue;
    const stripped = stripCustomerSuffixes(cleaned);
    if (!stripped) continue;
    const norm = normalizeAscii(stripped);
    if (nonNameWords.has(norm) || nonNameWords.has(stripped)) continue;
    if (/^(kumaran|avinashi|bazaar|temple|gandhi|road|street|nagar|குமரன்|அவிநாசி|பஜார்|கோவில்|காந்தி)$/i.test(norm)) {
      continue;
    }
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
    /\b(credit|udhar|udhaar|kadan|khata|account[-\s]*la|accountla|podu|eludhu|eludhiko)\b|கடன்|எழுதிக்கோ|கணக்கில்|கணக்கு|போடு|எழுது|உதார்/i.test(
      normalizedClause
    );
  const hasBaakkiOnly = /பாக்கி/.test(normalizedClause) && !hasBalance;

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
  } else if (
    hasGeneralSaleCue ||
    ((payment_mode === 'cash' || payment_mode === 'upi') && !hasRepayment && !hasCreditCue)
  ) {
    intent = 'general_sale';
    confidence = amount_inr || items.length > 0 ? 0.92 : 0.74;
  } else if (hasRepayment) {
    intent = 'khata_repayment';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = amount_inr && customer_name ? 0.92 : 0.74;
  } else if (hasCreditCue || hasBaakkiOnly) {
    intent = 'khata_credit';
    customer_name = extractPotentialCustomerName(rawClause);
    confidence = (amount_inr || items.length > 0) && customer_name ? 0.92 : 0.76;
  } else if (items.length > 0 && !extractPotentialCustomerName(rawClause)) {
    // e.g. "அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி"
    intent = 'general_sale';
    confidence = amount_inr ? 0.9 : 0.86;
  } else {
    customer_name = extractPotentialCustomerName(rawClause);
    intent = 'khata_credit';
    ambiguous_khata_type = Boolean(customer_name);
    confidence = customer_name && (amount_inr || items.length > 0) ? 0.82 : 0.45;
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
      notice: 'Key not set - using built-in Tamil lexicon parser',
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    config.geminiModel || 'gemini-2.5-flash'
  )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const skillContext = loadTamilSkillPrompt();

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: `${skillContext}\n\nUtterance: ${trimmed}` }],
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
