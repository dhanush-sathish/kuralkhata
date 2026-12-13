/**
 * Pure brand & product line-correction parser and target resolver.
 *
 * Handles spoken/typed Tamil, Tanglish, and English brand/product replacements on an
 * existing bill line without confusing explicit additions ("kooda add pannu") with edits.
 *
 * Examples:
 *  - "Adhu Maggi noodles" / "அது மேகி நூடுல்ஸ்" -> contextual replace of single matching line
 *  - "Maggi illa, Yippee noodles-ku maathu" -> explicit replace Maggi -> Yippee noodles
 *  - "change Tata salt to Aashirvaad salt" -> explicit replace Tata salt -> Aashirvaad salt
 *  - "Yippee noodles oru packet kooda add pannu" -> returns null (explicit addition, NOT replacement)
 */

import {
  matchCatalogCandidates,
  normalizeTamilText,
  normalizeTanglishText,
  type CatalogItemRecord,
} from './catalog.js';

function normalizePhrase(input: string): { latin: string; tamil: string } {
  return {
    latin: normalizeTanglishText(input),
    tamil: normalizeTamilText(input),
  };
}

export interface OpenBillLineRef {
  id: string;
  item: string;
  tamil_label?: string;
  qty: number;
  unit: string;
  catalog_item_id?: number | null;
  price_unknown?: boolean;
}

export interface ParsedBrandCorrection {
  sourceQuery: string | null;
  targetQuery: string;
  explicitQty: number | null;
  explicitUnit: string | null;
  isContextual: boolean;
  rawUtterance: string;
}

export type ReplacementTargetResult =
  | { status: 'resolved'; line: OpenBillLineRef }
  | {
      status: 'ambiguous';
      candidates: OpenBillLineRef[];
      question_ta: string;
      question_en: string;
    }
  | { status: 'no_target' };

const EXPLICIT_ADDITION_GUARD_RE =
  /(?:கூட\s*(?:சேர்|சேரு|சேர்த்து|போடு|வை|குடு|கொடு)|இன்னொன்னு|இன்னொரு|இன்னும்\s*(?:ஒரு|ஒண்ணு|ரெண்டு|மூணு|\d+)|\b(?:kooda|kuda|extra|also\s+add|add\s+(?:one|1|two|2|another|more)|one\s+more|more\s+add|innoru|innonnu|innum\s+(?:oru|onnu|rendu|\d+))\b)/iu;

const REPLACE_VERB_RE =
  /(?:மாத்து|மாத்துங்க|மாற்று|மாற்றுங்க|பதிலா|பதிலாக|வேண்டாம்|வேணாம்|இல்லை|இல்ல|\b(?:maathu|mathu|maathunga|mathunga|maattru|change|replace|switch|swap|instead|make\s+it|badhila|badhilaga|illa|illai|ille|vendam|vendaam|venam|venaam)\b)/iu;

function cleanBrandPhrase(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/^[,.:;\-–—\s]+|[,.:;\-–—\s]+$/g, '')
    // Strip trailing Tamil/Tanglish dative/action suffixes ("-ku maathu", "ku mathu", "க்கு மாத்து", "ஆக மாற்று", "podu")
    .replace(
      /(?:-(?:ku|kku|a|aa|la|nu)|(?:\s+(?:ku|kku|nu|podu|podunga|vechu|vai|maathu|mathu|maathunga|mathunga|maattru|maattrunga|panna|pannu|pannunga|sey|seiyunga|vendam|vendaam|venam|venaam|illa|illai|ille|please|anna|akka))|(?:க்கு|ஆக|ஆ|மாத்து|மாத்துங்க|மாற்று|மாற்றுங்க|போடு|போடுங்க|வை|வேண்டாம்|வேணாம்|இல்லை|இல்ல))+$/giu,
      ''
    )
    .replace(/(?:-?(?:ku|kku)|க்கு)$/iu, '')
    .replace(/^[,.:;\-–—\s]+|[,.:;\-–—\s]+$/g, '')
    .trim();
}

const QTY_WORD_MAP: Record<string, number> = {
  oru: 1,
  onnu: 1,
  one: 1,
  ஒரு: 1,
  ஒண்ணு: 1,
  ஒன்று: 1,
  rendu: 2,
  two: 2,
  ரெண்டு: 2,
  இரண்டு: 2,
  moonu: 3,
  three: 3,
  மூணு: 3,
  மூன்று: 3,
  naalu: 4,
  four: 4,
  நாலு: 4,
  நான்கு: 4,
  anju: 5,
  five: 5,
  அஞ்சு: 5,
  ஐந்து: 5,
  arai: 0.5,
  half: 0.5,
  அரை: 0.5,
};

const UNIT_WORD_MAP: Record<string, string> = {
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  கிலோ: 'kg',
  g: 'g',
  gm: 'g',
  gram: 'g',
  grams: 'g',
  கிராம்: 'g',
  l: 'litre',
  litre: 'litre',
  liter: 'litre',
  litres: 'litre',
  லிட்டர்: 'litre',
  ml: 'ml',
  மில்லி: 'ml',
  packet: 'packet',
  packets: 'packet',
  pkt: 'packet',
  pack: 'packet',
  பாக்கெட்: 'packet',
  piece: 'piece',
  pieces: 'piece',
  pcs: 'piece',
  பீஸ்: 'piece',
  bottle: 'bottle',
  bottles: 'bottle',
  பாட்டில்: 'bottle',
  dozen: 'dozen',
  டஜன்: 'dozen',
  bag: 'bag',
  மூட்டை: 'bag',
};

function stripLeadingOrTrailingQtyUnit(phrase: string): {
  cleaned: string;
  qty: number | null;
  unit: string | null;
} {
  const tokens = phrase.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { cleaned: '', qty: null, unit: null };

  let qty: number | null = null;
  let unit: string | null = null;
  const kept: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const lower = raw.toLowerCase();
    const numMatch = raw.match(/^(\d+(?:\.\d+)?)$/);
    const wordNum = QTY_WORD_MAP[lower] ?? QTY_WORD_MAP[raw];
    const unitMatch = UNIT_WORD_MAP[lower] ?? UNIT_WORD_MAP[raw];

    if ((numMatch || wordNum !== undefined) && qty === null) {
      const nextRaw = tokens[i + 1] ?? '';
      const nextLower = nextRaw.toLowerCase();
      const nextUnit = UNIT_WORD_MAP[nextLower] ?? UNIT_WORD_MAP[nextRaw];
      if (nextUnit) {
        qty = numMatch ? Number(numMatch[1]) : wordNum!;
        unit = nextUnit;
        i += 1;
        continue;
      }
    }
    if (unitMatch && qty !== null && unit === null) {
      unit = unitMatch;
      continue;
    }
    kept.push(raw);
  }

  return { cleaned: kept.join(' ').trim(), qty, unit };
}

/**
 * Recognizes spoken/typed brand or product line-correction utterances across Tamil, Tanglish,
 * and English. Returns null for regular additions (including "Yippee noodles oru packet kooda add pannu").
 */
export function parseBrandCorrectionUtterance(
  transcript: string
): ParsedBrandCorrection | null {
  const raw = (transcript || '').trim();
  if (!raw) return null;

  // Guard 1: Payment-only corrections ("GPay illa, cash") are NEVER item replacements
  if (
    /^(?:gpay|upi|cash|rokkam|credit|kadan|ரொக்கம்|யூபிஐ|யுபிஐ|ஜிபே|கடன்)\b/iu.test(raw) &&
    /(?:gpay|upi|cash|rokkam|credit|kadan|ரொக்கம்|யூபிஐ|யுபிஐ|ஜிபே|கடன்)\s*$/iu.test(raw)
  ) {
    return null;
  }

  // Guard 2: Explicit additions ("kooda add pannu", "innoru packet", "add one more")
  // must NEVER be treated as replacing an existing line unless there is an explicit negation swap ("X illa, Y maathu").
  const hasExplicitSwapNegation =
    /(?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|\b(?:illa|illai|ille|vendam|vendaam|venam|venaam)\b)[\s,]+.+/iu.test(
      raw
    );
  if (EXPLICIT_ADDITION_GUARD_RE.test(raw) && !hasExplicitSwapNegation) {
    return null;
  }

  // Pattern A: "<source> illa/vendam/இல்லை/வேண்டாம், <target> [-ku maathu / podu]"
  const negationSwapMatch = raw.match(
    /^(.+?)\s+(?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|illa|illai|ille|vendam|vendaam|venam|venaam)(?:[\s,;]+)(.+)$/iu
  );
  if (negationSwapMatch) {
    const sourceRaw = cleanBrandPhrase(negationSwapMatch[1]);
    const targetCleaned = cleanBrandPhrase(negationSwapMatch[2]);
    const { cleaned: targetName, qty, unit } = stripLeadingOrTrailingQtyUnit(targetCleaned);
    if (sourceRaw && targetName) {
      return {
        sourceQuery: sourceRaw,
        targetQuery: targetName,
        explicitQty: qty,
        explicitUnit: unit,
        isContextual: false,
        rawUtterance: raw,
      };
    }
  }

  // Pattern B: "change/replace/switch <source> to/with <target>"
  const englishSwapMatch = raw.match(
    /^(?:please\s+)?(?:change|replace|switch|swap|update)\s+(?:the\s+)?(.+?)\s+(?:to|with|into)\s+(.+)$/i
  );
  if (englishSwapMatch) {
    const sourceRaw = cleanBrandPhrase(englishSwapMatch[1]);
    const targetCleaned = cleanBrandPhrase(englishSwapMatch[2]);
    const { cleaned: targetName, qty, unit } = stripLeadingOrTrailingQtyUnit(targetCleaned);
    if (sourceRaw && targetName) {
      return {
        sourceQuery: sourceRaw,
        targetQuery: targetName,
        explicitQty: qty,
        explicitUnit: unit,
        isContextual: false,
        rawUtterance: raw,
      };
    }
  }

  // Pattern C: "<source>-ku badhila <target>" / "<source> பதிலா <target>"
  const badhilaMatch = raw.match(/^(.+?)(?:-?(?:ku|kku)|க்கு)?\s+(?:பதிலா|பதிலாக|badhila|badhilaga|instead\s+of)\s+(.+)$/iu);
  if (badhilaMatch) {
    const firstPart = cleanBrandPhrase(badhilaMatch[1]);
    const secondPart = cleanBrandPhrase(badhilaMatch[2]);
    const isInsteadOf = /instead\s+of/i.test(raw);
    const src = isInsteadOf ? secondPart : firstPart;
    const tgtRaw = isInsteadOf ? firstPart : secondPart;
    const { cleaned: targetName, qty, unit } = stripLeadingOrTrailingQtyUnit(tgtRaw);
    if (src && targetName) {
      return {
        sourceQuery: src,
        targetQuery: targetName,
        explicitQty: qty,
        explicitUnit: unit,
        isContextual: false,
        rawUtterance: raw,
      };
    }
  }

  // Pattern D: Contextual brand/product clarification ("Adhu Maggi noodles", "அது மேகி நூடுல்ஸ்",
  // "make it Maggi noodles", "that's Maggi noodles", "idhu Maggi noodles")
  const contextualMatch = raw.match(
    /^(?:அது|அதை|இது|இதை|adhu|athu|adha|atha|idhu|ithu|that(?:'s|\s+is|\s+one)?|make\s+it|it(?:'s|\s+is))\s+(.+)$/iu
  );
  if (contextualMatch) {
    const targetCleaned = cleanBrandPhrase(contextualMatch[1]);
    const { cleaned: targetName, qty, unit } = stripLeadingOrTrailingQtyUnit(targetCleaned);
    // Avoid grabbing price-only answers like "adhu 20 rooba"
    if (
      targetName &&
      !/^\d+(?:\.\d+)?(?:\s*(?:rs|rupees|rooba|roova|ரூபா|ரூபாய்))?$/iu.test(targetName) &&
      !/^(?:cash|upi|gpay|credit|kadan|ரொக்கம்|யூபிஐ|கடன்)$/iu.test(targetName)
    ) {
      return {
        sourceQuery: null,
        targetQuery: targetName,
        explicitQty: qty,
        explicitUnit: unit,
        isContextual: true,
        rawUtterance: raw,
      };
    }
  }

  // Pattern E: "<target>-ku maathu" / "<target> மாத்து" (single-target replace verb)
  if (REPLACE_VERB_RE.test(raw)) {
    const singleReplaceMatch = raw.match(
      /^(.+?)(?:-?(?:ku|kku)|க்கு|ஆக)?\s+(?:மாத்து|மாத்துங்க|மாற்று|மாற்றுங்க|maathu|mathu|maathunga|mathunga|maattru)\s*$/iu
    );
    if (singleReplaceMatch) {
      const targetCleaned = cleanBrandPhrase(singleReplaceMatch[1]);
      const { cleaned: targetName, qty, unit } = stripLeadingOrTrailingQtyUnit(targetCleaned);
      if (targetName && !/^\d/.test(targetName)) {
        return {
          sourceQuery: null,
          targetQuery: targetName,
          explicitQty: qty,
          explicitUnit: unit,
          isContextual: true,
          rawUtterance: raw,
        };
      }
    }
  }

  return null;
}

const GENERIC_STOP_TOKENS = new Set([
  'the',
  'a',
  'an',
  'one',
  'two',
  'packet',
  'pack',
  'kg',
  'g',
  'litre',
  'ml',
  'piece',
  'bottle',
  'item',
  'product',
  'porul',
  'பொருள்',
]);

function extractCategoryTokens(text: string): Set<string> {
  const norm = normalizePhrase(text);
  const latinTokens = (norm.latin || '')
    .split(/\s+/)
    .map((t) => t.replace(/s$/, ''))
    .filter((t) => t.length >= 3 && !GENERIC_STOP_TOKENS.has(t));
  const tamilTokens = (norm.tamil || '')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !GENERIC_STOP_TOKENS.has(t));
  return new Set([...latinTokens, ...tamilTokens]);
}

function lineMatchesQuery(
  line: OpenBillLineRef,
  query: string,
  catalog: CatalogItemRecord[]
): boolean {
  const qNorm = normalizePhrase(query);
  const lineEnNorm = normalizePhrase(line.item);
  const lineTaNorm = normalizePhrase(line.tamil_label || '');

  // 1. Direct normalized text or token containment
  if (qNorm.latin) {
    if (
      lineEnNorm.latin === qNorm.latin ||
      lineEnNorm.latin.includes(qNorm.latin) ||
      qNorm.latin.includes(lineEnNorm.latin)
    ) {
      return true;
    }
  }
  if (qNorm.tamil) {
    if (
      lineTaNorm.tamil === qNorm.tamil ||
      lineTaNorm.tamil.includes(qNorm.tamil) ||
      qNorm.tamil.includes(lineTaNorm.tamil)
    ) {
      return true;
    }
  }

  // 2. Match via catalog lookup (e.g. "Maggie" -> Maggi Noodles catalog item id)
  const qMatch = matchCatalogCandidates(query, catalog);
  if (qMatch.top && qMatch.top.score >= 0.72) {
    if (line.catalog_item_id && line.catalog_item_id === qMatch.top.item.id) {
      return true;
    }
    if (line.item.trim().toLowerCase() === qMatch.top.item.name_en.trim().toLowerCase()) {
      return true;
    }
  }

  // 3. Shared alias on the line's catalog record
  const lineCat = catalog.find(
    (c) =>
      (line.catalog_item_id && c.id === line.catalog_item_id) ||
      c.name_en.trim().toLowerCase() === line.item.trim().toLowerCase()
  );
  if (lineCat) {
    for (const a of lineCat.aliases) {
      const aNorm = normalizePhrase(a.alias);
      if (
        (qNorm.latin && aNorm.latin && (aNorm.latin === qNorm.latin || aNorm.latin.includes(qNorm.latin))) ||
        (qNorm.tamil && aNorm.tamil && (aNorm.tamil === qNorm.tamil || aNorm.tamil.includes(qNorm.tamil)))
      ) {
        return true;
      }
    }
  }

  return false;
}

function lineSharesCategory(
  line: OpenBillLineRef,
  targetQuery: string,
  catalog: CatalogItemRecord[]
): boolean {
  const targetTokens = extractCategoryTokens(targetQuery);
  const targetCatMatch = matchCatalogCandidates(targetQuery, catalog);
  if (targetCatMatch.top && targetCatMatch.top.score >= 0.72) {
    for (const tok of extractCategoryTokens(targetCatMatch.top.item.name_en)) {
      targetTokens.add(tok);
    }
    for (const tok of extractCategoryTokens(targetCatMatch.top.item.name_ta)) {
      targetTokens.add(tok);
    }
  }

  const lineTokens = extractCategoryTokens(`${line.item} ${line.tamil_label || ''}`);
  const lineCat = catalog.find(
    (c) =>
      (line.catalog_item_id && c.id === line.catalog_item_id) ||
      c.name_en.trim().toLowerCase() === line.item.trim().toLowerCase()
  );
  if (lineCat) {
    for (const tok of extractCategoryTokens(`${lineCat.name_en} ${lineCat.name_ta}`)) {
      lineTokens.add(tok);
    }
  }

  for (const tok of targetTokens) {
    if (lineTokens.has(tok)) return true;
  }
  return false;
}

function buildAmbiguousQuestion(candidates: OpenBillLineRef[]): {
  question_ta: string;
  question_en: string;
} {
  const labelsTa = candidates
    .map((c, idx) => `${idx + 1}. ${c.tamil_label || c.item} (${c.qty} ${c.unit})`)
    .join(', ');
  const labelsEn = candidates
    .map((c, idx) => `${idx + 1}. ${c.item} (${c.qty} ${c.unit})`)
    .join(', ');
  return {
    question_ta: `எந்த வரியை மாற்ற வேண்டும்? ${labelsTa}`,
    question_en: `Which bill line should I change? ${labelsEn}`,
  };
}

/**
 * Resolves which existing bill line a brand/product correction refers to.
 * - Explicit target_line_id wins immediately if present on the open bill.
 * - Explicit sourceQuery matches open lines by canonical name, Tamil label, or catalog alias.
 * - Contextual correction (no sourceQuery) matches lines sharing the product category
 *   (e.g. noodles -> generic noodles / Maggi / YiPPee) or the single open line on a 1-item bill.
 * - If 2+ lines qualify, returns `ambiguous` with a short Tamil disambiguation question and
 *   NEVER silently picks one.
 */
export function resolveReplacementTargetLine(
  openLines: OpenBillLineRef[],
  opts: {
    targetLineId?: string | null;
    sourceQuery?: string | null;
    targetQuery: string;
  },
  catalog: CatalogItemRecord[]
): ReplacementTargetResult {
  if (!openLines || openLines.length === 0) {
    return { status: 'no_target' };
  }

  if (opts.targetLineId) {
    const exact = openLines.find((l) => l.id === opts.targetLineId);
    if (exact) return { status: 'resolved', line: exact };
  }

  if (opts.sourceQuery && opts.sourceQuery.trim()) {
    const directMatches = openLines.filter((l) =>
      lineMatchesQuery(l, opts.sourceQuery!, catalog)
    );
    if (directMatches.length === 1) {
      return { status: 'resolved', line: directMatches[0] };
    }
    if (directMatches.length > 1) {
      return {
        status: 'ambiguous',
        candidates: directMatches,
        ...buildAmbiguousQuestion(directMatches),
      };
    }
    // Fall through to category overlap using sourceQuery + targetQuery
    const catMatches = openLines.filter(
      (l) =>
        lineSharesCategory(l, opts.sourceQuery!, catalog) ||
        lineSharesCategory(l, opts.targetQuery, catalog)
    );
    if (catMatches.length === 1) {
      return { status: 'resolved', line: catMatches[0] };
    }
    if (catMatches.length > 1) {
      return {
        status: 'ambiguous',
        candidates: catMatches,
        ...buildAmbiguousQuestion(catMatches),
      };
    }
    return { status: 'no_target' };
  }

  // Contextual correction ("Adhu Maggi noodles")
  const categoryMatches = openLines.filter((l) =>
    lineSharesCategory(l, opts.targetQuery, catalog)
  );
  if (categoryMatches.length === 1) {
    return { status: 'resolved', line: categoryMatches[0] };
  }
  if (categoryMatches.length > 1) {
    return {
      status: 'ambiguous',
      candidates: categoryMatches,
      ...buildAmbiguousQuestion(categoryMatches),
    };
  }

  // If there is only 1 item in the bill (e.g. an unpriced/generic single line), resolve unambiguously
  if (openLines.length === 1) {
    return { status: 'resolved', line: openLines[0] };
  }

  // Otherwise check if there is exactly 1 unpriced/pending line
  const pendingLines = openLines.filter((l) => l.price_unknown);
  if (pendingLines.length === 1) {
    return { status: 'resolved', line: pendingLines[0] };
  }

  return { status: 'no_target' };
}
