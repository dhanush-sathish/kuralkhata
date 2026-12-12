import type pg from 'pg';
import { DEFAULT_SHOP_ID } from '../config.js';
import { areUnitsCompatible, normalizeCanonicalUnit } from './quantityGrammar.js';
import {
  crossScriptConsonantKey,
  crossScriptPhoneticKey,
  hasDevanagariScript,
  hasTamilScript,
  normalizeIndicDigitsAndUnicode,
} from './scriptNormalizer.js';
import { loadTamilLexicon } from './skillLoader.js';

export type CatalogAliasSource = 'seed' | 'learned';
export type CatalogMatchTier = 'high' | 'medium' | 'low';
export type CatalogMatchReason =
  | 'exact_alias'
  | 'normalized_alias'
  | 'phonetic_key'
  | 'edit_distance'
  | 'token_overlap';

export interface CatalogAliasRecord {
  id: number;
  shop_id?: string;
  item_id: number;
  alias: string;
  source: CatalogAliasSource;
  created_at: string;
}

export interface CatalogItemRecord {
  id: number;
  shop_id?: string;
  name_ta: string;
  name_en: string;
  unit: string;
  default_price_inr: number | null;
  default_price_paise: number | null;
  pack_size_milli?: number | null;
  created_at?: string;
  updated_at?: string;
  aliases: CatalogAliasRecord[];
}

export interface CatalogCandidate {
  id: number;
  item: CatalogItemRecord;
  matched_alias: string;
  score: number;
  tier: CatalogMatchTier;
  match_reason: CatalogMatchReason;
}

export interface CatalogMatchResult {
  spoken_phrase: string;
  normalized_phrase: string;
  tier: CatalogMatchTier;
  top: CatalogCandidate | null;
  candidates: CatalogCandidate[];
}

/**
 * Single centralized configuration for deterministic catalog item matching.
 * Pure scoring weights and resolution thresholds (no AI).
 */
export const CATALOG_MATCH_CONFIG = {
  thresholds: {
    high: 0.85,
    medium: 0.58,
    low: 0.35,
  },
  weights: {
    exactRawAlias: 1.0,
    exactNormalizedAlias: 0.96,
    tamilPhoneticExact: 0.9,
    tanglishPhoneticExact: 0.88,
    tokenOverlapMax: 0.86,
    editDistanceBlendCharWeight: 0.55,
    editDistanceBlendPhoneticWeight: 0.45,
    sameInitialBonus: 0.04,
    learnedAliasBonus: 0.02,
    phoneticExactMinCharSim: 0.72,
  },
  limits: {
    topCandidates: 5,
    minFuzzyLength: 3,
    minSubstringLength: 4,
  },
} as const;

const TAMIL_SUFFIX_REGEX = /(?:க்கள்|கள்|க்கு|உக்கு|இல்|உம்|ஐ|ஆல்|ஓடு)$/;

export function normalizeTamilText(input: string): string {
  const nfc = input
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[.,;!?'"`~()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!nfc) return '';

  const tokens = nfc.split(' ').map((tok) => {
    if (!/[\u0B80-\u0BFF]/.test(tok)) return tok.toLowerCase();
    let t = tok;
    const stripped = t.replace(TAMIL_SUFFIX_REGEX, '');
    if (stripped.length >= 2) {
      t = stripped;
    }
    return t
      .replace(/[ணந]/g, 'ன')
      .replace(/[ளழ]/g, 'ல')
      .replace(/ற/g, 'ர')
      .replace(/ஷ/g, 'ச')
      .replace(/ஜ/g, 'ச');
  });

  return tokens.join(' ').trim();
}

export function tamilPhoneticKey(input: string): string {
  const norm = normalizeTamilText(input);
  if (!/[\u0B80-\u0BFF]/.test(norm)) return '';
  return norm
    .replace(/\u0BCD/g, '')
    .replace(/[\u0BBE-\u0BCC]/g, '')
    .replace(/ஆ/g, 'அ')
    .replace(/ஈ/g, 'இ')
    .replace(/ஊ/g, 'உ')
    .replace(/ஏ/g, 'எ')
    .replace(/ஓ/g, 'ஒ')
    .replace(/(.)\1+/g, '$1')
    .replace(/\s+/g, '');
}

export function normalizeTanglishText(input: string): string {
  const ascii = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.,;!?'"`~()[\]{}_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!ascii || /[\u0B80-\u0BFF]/.test(ascii)) return ascii;

  return ascii
    .split(' ')
    .map((word) => {
      let w = word;
      if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) {
        w = w.slice(0, -1);
      }
      return w
        .replace(/ph/g, 'f')
        .replace(/bh/g, 'p')
        .replace(/dh/g, 'd')
        .replace(/th/g, 't')
        .replace(/kh/g, 'k')
        .replace(/gh/g, 'g')
        .replace(/zh/g, 'l')
        .replace(/sh/g, 's')
        .replace(/ch/g, 's')
        .replace(/w/g, 'v')
        .replace(/c(?=[ei])/g, 's')
        .replace(/c/g, 'k')
        .replace(/z/g, 's')
        .replace(/ee/g, 'i')
        .replace(/oo/g, 'u')
        .replace(/aa/g, 'a')
        .replace(/ai/g, 'a')
        .replace(/au/g, 'a')
        .replace(/(.)\1+/g, '$1');
    })
    .join(' ')
    .trim();
}

export function tanglishPhoneticKey(input: string): string {
  const norm = normalizeTanglishText(input);
  if (!norm || /[\u0B80-\u0BFF]/.test(norm)) return '';
  return norm
    .split(' ')
    .map((word) => {
      const unified = word.replace(/d/g, 't').replace(/g/g, 'k').replace(/b/g, 'p');
      if (unified.length <= 2) return unified;
      const head = unified[0];
      const tail = unified.slice(1).replace(/[aeiou]/g, '');
      return `${head}${tail}`.replace(/(.)\1+/g, '$1');
    })
    .join('');
}

export function normalizeDevanagariText(input: string): string {
  return normalizeIndicDigitsAndUnicode(input)
    .replace(/[.,;!?'"`~()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCatalogPhrase(input: string): string {
  const trimmed = normalizeIndicDigitsAndUnicode(input).trim();
  if (!trimmed) return '';
  if (hasTamilScript(trimmed)) {
    return normalizeTamilText(trimmed);
  }
  if (hasDevanagariScript(trimmed)) {
    return normalizeDevanagariText(trimmed);
  }
  return normalizeTanglishText(trimmed);
}

export function levenshteinDistance(a: string, b: string): number {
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

function stringSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  return Math.max(0, 1 - levenshteinDistance(a, b) / maxLen);
}

export function scoreToTier(score: number): CatalogMatchTier {
  if (score >= CATALOG_MATCH_CONFIG.thresholds.high) return 'high';
  if (score >= CATALOG_MATCH_CONFIG.thresholds.medium) return 'medium';
  return 'low';
}

function scoreAliasAgainstPhrase(
  rawPhrase: string,
  normPhrase: string,
  tamilKeyPhrase: string,
  tanglishKeyPhrase: string,
  crossKeyPhrase: string,
  crossConsKeyPhrase: string,
  aliasText: string,
  aliasSource: CatalogAliasSource
): { score: number; reason: CatalogMatchReason } {
  const rawLower = normalizeIndicDigitsAndUnicode(rawPhrase).trim().toLowerCase();
  const aliasLower = normalizeIndicDigitsAndUnicode(aliasText).trim().toLowerCase();
  const learnedBonus = aliasSource === 'learned' ? CATALOG_MATCH_CONFIG.weights.learnedAliasBonus : 0;

  if (rawLower === aliasLower) {
    return { score: CATALOG_MATCH_CONFIG.weights.exactRawAlias, reason: 'exact_alias' };
  }

  const normAlias = normalizeCatalogPhrase(aliasText);
  if (normPhrase && normAlias && normPhrase === normAlias) {
    return {
      score: Math.min(1, CATALOG_MATCH_CONFIG.weights.exactNormalizedAlias + learnedBonus),
      reason: 'normalized_alias',
    };
  }

  const phraseHasTamil = hasTamilScript(rawPhrase);
  const aliasHasTamil = hasTamilScript(aliasText);
  const phraseHasDev = hasDevanagariScript(rawPhrase);
  const aliasHasDev = hasDevanagariScript(aliasText);
  const phraseIsLatin = !phraseHasTamil && !phraseHasDev;
  const aliasIsLatin = !aliasHasTamil && !aliasHasDev;

  if (phraseHasTamil && aliasHasTamil && !phraseHasDev && !aliasHasDev) {
    const aliasTamilKey = tamilPhoneticKey(aliasText);
    const charSim = stringSimilarity(normPhrase, normAlias);
    if (
      tamilKeyPhrase &&
      aliasTamilKey &&
      tamilKeyPhrase === aliasTamilKey &&
      normPhrase.length >= CATALOG_MATCH_CONFIG.limits.minFuzzyLength &&
      charSim >= 0.55
    ) {
      return {
        score: Math.min(1, CATALOG_MATCH_CONFIG.weights.tamilPhoneticExact + learnedBonus),
        reason: 'phonetic_key',
      };
    }

    // Multi-word Tamil duplicate guard (e.g. "கோதுமை மாவு" vs existing "கோதுமை" -> medium clarification)
    const phraseTokens = normPhrase.split(' ').filter((w) => w.length >= 2);
    const aliasTokens = normAlias.split(' ').filter((w) => w.length >= 2);
    if (
      phraseTokens.length > 0 &&
      aliasTokens.length > 0 &&
      phraseTokens.length !== aliasTokens.length
    ) {
      const shorter = phraseTokens.length < aliasTokens.length ? phraseTokens : aliasTokens;
      const longer = phraseTokens.length < aliasTokens.length ? aliasTokens : phraseTokens;
      const shared = shorter.filter((sTok) =>
        longer.some((lTok) => lTok === sTok || (sTok.length >= 3 && stringSimilarity(sTok, lTok) >= 0.85))
      ).length;
      if (shared > 0 && shared === shorter.length) {
        return {
          score: Math.min(0.76, 0.66 + (shared / longer.length) * 0.12 + learnedBonus),
          reason: 'token_overlap',
        };
      }
    }

    if (
      normPhrase.length >= CATALOG_MATCH_CONFIG.limits.minFuzzyLength &&
      normAlias.length >= CATALOG_MATCH_CONFIG.limits.minFuzzyLength
    ) {
      const phonSim = stringSimilarity(tamilKeyPhrase, aliasTamilKey);
      const sameInit =
        charSim >= 0.55 && normPhrase[0] === normAlias[0]
          ? CATALOG_MATCH_CONFIG.weights.sameInitialBonus
          : 0;
      const blended =
        charSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendCharWeight +
        phonSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendPhoneticWeight +
        sameInit +
        learnedBonus;
      return { score: Math.min(0.84, Math.max(0, blended)), reason: 'edit_distance' };
    }

    return { score: 0, reason: 'edit_distance' };
  }

  if (phraseIsLatin && aliasIsLatin) {
    const aliasTanglishKey = tanglishPhoneticKey(aliasText);
    const charSim = stringSimilarity(normPhrase, normAlias);

    if (
      tanglishKeyPhrase &&
      aliasTanglishKey &&
      tanglishKeyPhrase === aliasTanglishKey &&
      normPhrase.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength &&
      charSim >= CATALOG_MATCH_CONFIG.weights.phoneticExactMinCharSim
    ) {
      return {
        score: Math.min(1, CATALOG_MATCH_CONFIG.weights.tanglishPhoneticExact + learnedBonus),
        reason: 'phonetic_key',
      };
    }

    const phraseWords = normPhrase.split(' ').filter(Boolean);
    const aliasWords = normAlias.split(' ').filter(Boolean);
    if (phraseWords.length > 0 && aliasWords.length > 1) {
      const overlap = phraseWords.filter((w) => aliasWords.includes(w)).length;
      if (overlap > 0 && overlap === phraseWords.length) {
        const ratio = overlap / aliasWords.length;
        const score = Math.min(
          CATALOG_MATCH_CONFIG.weights.tokenOverlapMax,
          0.62 + ratio * 0.22 + learnedBonus
        );
        return { score, reason: 'token_overlap' };
      }
    }

    if (
      normPhrase.length >= CATALOG_MATCH_CONFIG.limits.minFuzzyLength &&
      normAlias.length >= CATALOG_MATCH_CONFIG.limits.minFuzzyLength
    ) {
      const phonSim = stringSimilarity(tanglishKeyPhrase, aliasTanglishKey);
      const sameInit =
        charSim >= 0.55 && normPhrase[0] === normAlias[0]
          ? CATALOG_MATCH_CONFIG.weights.sameInitialBonus
          : 0;
      const blended =
        charSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendCharWeight +
        phonSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendPhoneticWeight +
        sameInit +
        learnedBonus;
      return { score: Math.min(0.84, Math.max(0, blended)), reason: 'edit_distance' };
    }

    return { score: 0, reason: 'edit_distance' };
  }

  // Cross-script (Devanagari <-> Tamil <-> Latin) and Devanagari <-> Devanagari phonetic matching
  const crossKeyAlias = crossScriptPhoneticKey(aliasText);
  if (!crossKeyPhrase || !crossKeyAlias) {
    return { score: 0, reason: 'edit_distance' };
  }

  if (
    crossKeyPhrase === crossKeyAlias &&
    crossKeyPhrase.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength
  ) {
    return {
      score: Math.min(1, CATALOG_MATCH_CONFIG.weights.tamilPhoneticExact + learnedBonus),
      reason: 'phonetic_key',
    };
  }

  const foldIndicVoice = (k: string): string =>
    k
      .replace(/g/g, 'k')
      .replace(/d/g, 't')
      .replace(/b/g, 'p')
      .replace(/ai\b/g, 'a')
      .replace(/([a-z])\1+/g, '$1');

  const foldedPhrase = foldIndicVoice(crossKeyPhrase);
  const foldedAlias = foldIndicVoice(crossKeyAlias);
  const crossConsKeyAlias = crossScriptConsonantKey(aliasText);
  const foldedConsPhrase = foldIndicVoice(crossConsKeyPhrase);
  const foldedConsAlias = foldIndicVoice(crossConsKeyAlias);
  const crossSim = stringSimilarity(crossKeyPhrase, crossKeyAlias);
  const foldedSim = stringSimilarity(foldedPhrase, foldedAlias);

  if (
    crossConsKeyPhrase &&
    crossConsKeyAlias &&
    crossConsKeyPhrase === crossConsKeyAlias &&
    crossConsKeyPhrase.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength &&
    crossSim >= 0.84
  ) {
    return {
      score: Math.min(1, CATALOG_MATCH_CONFIG.weights.tanglishPhoneticExact + learnedBonus),
      reason: 'phonetic_key',
    };
  }

  // Only allow Indic voiced/voiceless folding, token-overlap & tight fuzzy matching when Devanagari is involved
  // (preserves strict unknown-word rejection for pure Tamil words like பன்னீர்/குர்குரே/கொத்தமல்லி)
  if (phraseHasDev || aliasHasDev) {
    // e.g. "गोधुमाई" ("godumai") matching learned "गोधुमा" ("godum") or "கோதுமை" ("kotumai")
    if (
      foldedPhrase.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength &&
      foldedAlias.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength &&
      foldedConsPhrase.length >= 3 &&
      foldedConsPhrase === foldedConsAlias &&
      foldedSim >= 0.78
    ) {
      return {
        score: Math.min(1, CATALOG_MATCH_CONFIG.weights.tanglishPhoneticExact + learnedBonus),
        reason: 'phonetic_key',
      };
    }

    const phraseWords = foldedPhrase.split(' ').filter(Boolean);
    const aliasWords = foldedAlias.split(' ').filter(Boolean);
    if (
      phraseWords.length > 0 &&
      aliasWords.length > 0 &&
      phraseWords.length !== aliasWords.length &&
      phraseWords.every((pw) => pw.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength) &&
      aliasWords.every((aw) => aw.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength)
    ) {
      const shorter = phraseWords.length < aliasWords.length ? phraseWords : aliasWords;
      const longer = phraseWords.length < aliasWords.length ? aliasWords : phraseWords;
      const overlap = shorter.filter((sw) =>
        longer.some((lw) => lw === sw || (lw.length >= 4 && stringSimilarity(sw, lw) >= 0.82))
      ).length;
      if (overlap > 0 && overlap === shorter.length) {
        const ratio = overlap / longer.length;
        const score = Math.min(
          0.78,
          0.62 + ratio * 0.22 + learnedBonus
        );
        return { score, reason: 'token_overlap' };
      }
    }

    if (
      crossKeyPhrase.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength &&
      crossKeyAlias.length >= CATALOG_MATCH_CONFIG.limits.minSubstringLength
    ) {
      const consSim = stringSimilarity(foldedConsPhrase, foldedConsAlias);
      const bestCharSim = Math.max(crossSim, foldedSim);
      if (bestCharSim >= 0.72 && consSim >= 0.72) {
        const blended =
          bestCharSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendCharWeight +
          consSim * CATALOG_MATCH_CONFIG.weights.editDistanceBlendPhoneticWeight +
          learnedBonus;
        return { score: Math.min(0.8, Math.max(0, blended)), reason: 'edit_distance' };
      }
    }
  }

  return { score: 0, reason: 'edit_distance' };
}

export function matchCatalogCandidates(
  spokenPhrase: string,
  catalogItems: CatalogItemRecord[],
  limit: number = CATALOG_MATCH_CONFIG.limits.topCandidates
): CatalogMatchResult {
  const trimmed = normalizeIndicDigitsAndUnicode(spokenPhrase).trim();
  const normPhrase = normalizeCatalogPhrase(trimmed);
  const tamilKey = tamilPhoneticKey(trimmed);
  const tanglishKey = tanglishPhoneticKey(trimmed);
  const crossKey = crossScriptPhoneticKey(trimmed);
  const crossConsKey = crossScriptConsonantKey(trimmed);

  if (!trimmed) {
    return {
      spoken_phrase: '',
      normalized_phrase: '',
      tier: 'low',
      top: null,
      candidates: [],
    };
  }

  const scored: CatalogCandidate[] = [];

  for (const item of catalogItems) {
    const aliasPool: Array<{ text: string; source: CatalogAliasSource }> = [
      { text: item.name_en, source: 'seed' },
      { text: item.name_ta, source: 'seed' },
      ...item.aliases.map((a) => ({ text: a.alias, source: a.source })),
    ];

    let bestScore = 0;
    let bestAlias = item.name_en;
    let bestReason: CatalogMatchReason = 'edit_distance';

    for (const candidateAlias of aliasPool) {
      if (!candidateAlias.text.trim()) continue;
      const res = scoreAliasAgainstPhrase(
        trimmed,
        normPhrase,
        tamilKey,
        tanglishKey,
        crossKey,
        crossConsKey,
        candidateAlias.text,
        candidateAlias.source
      );
      if (res.score > bestScore) {
        bestScore = res.score;
        bestAlias = candidateAlias.text;
        bestReason = res.reason;
      }
    }

    const rounded = Math.round(bestScore * 1000) / 1000;
    if (rounded > 0) {
      scored.push({
        id: item.id,
        item,
        matched_alias: bestAlias,
        score: rounded,
        tier: scoreToTier(rounded),
        match_reason: bestReason,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.id - b.id);
  const candidates = scored.slice(0, Math.max(1, limit));
  const top = candidates[0] ?? null;

  return {
    spoken_phrase: trimmed,
    normalized_phrase: normPhrase,
    tier: top ? top.tier : 'low',
    top,
    candidates,
  };
}

export function validateMatchItemSelection(
  rawSelection: unknown,
  suppliedCandidateIds: number[]
): number | 'unknown' | null {
  if (rawSelection === null || rawSelection === undefined) {
    return 'unknown';
  }
  if (typeof rawSelection === 'string') {
    const clean = rawSelection.trim();
    if (!clean || clean.toLowerCase() === 'unknown') {
      return 'unknown';
    }
    if (/^\d+$/.test(clean)) {
      const idNum = Number(clean);
      return suppliedCandidateIds.includes(idNum) ? idNum : null;
    }
    return null;
  }
  if (typeof rawSelection === 'number') {
    return Number.isInteger(rawSelection) && suppliedCandidateIds.includes(rawSelection)
      ? rawSelection
      : null;
  }
  return null;
}

export function buildCatalogFromLexicon(shopId = DEFAULT_SHOP_ID): CatalogItemRecord[] {
  const lex = loadTamilLexicon();
  return lex.items.map((it, idx) => {
    const itemId = idx + 1;
    const seen = new Set<string>();
    const aliases: CatalogAliasRecord[] = [];
    let aliasId = 1;
    for (const raw of [it.canonical, it.tamil, ...it.synonyms]) {
      const trimmed = raw.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      aliases.push({
        id: itemId * 100 + aliasId++,
        shop_id: shopId,
        item_id: itemId,
        alias: trimmed,
        source: 'seed',
        created_at: new Date(0).toISOString(),
      });
    }
    const pricePaise =
      typeof it.defaultPriceInr === 'number' && it.defaultPriceInr > 0
        ? Math.round(it.defaultPriceInr * 100)
        : null;
    return {
      id: itemId,
      shop_id: shopId,
      name_ta: it.tamil,
      name_en: it.canonical,
      unit: it.defaultUnit,
      default_price_inr: it.defaultPriceInr,
      default_price_paise: pricePaise,
      pack_size_milli: it.defaultUnit === 'bag' ? 25000 : null,
      aliases,
    };
  });
}

/**
 * Idempotently seeds shop-scoped `catalog_items` and `item_aliases` from lexicon.json.
 */
export async function seedCatalogFromLexicon(
  pool: pg.Pool,
  shopId = DEFAULT_SHOP_ID
): Promise<void> {
  const lex = loadTamilLexicon();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const it of lex.items) {
      const pricePaise =
        typeof it.defaultPriceInr === 'number' && it.defaultPriceInr > 0
          ? Math.round(it.defaultPriceInr * 100)
          : null;
      const packSizeMilli = it.defaultUnit === 'bag' ? 25000 : null;
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO catalog_items (shop_id, name_ta, name_en, unit, default_price_inr, default_price_paise, pack_size_milli)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (shop_id, LOWER(name_en)) DO NOTHING
         RETURNING id`,
        [shopId, it.tamil, it.canonical, it.defaultUnit, it.defaultPriceInr, pricePaise, packSizeMilli]
      );
      let itemId = inserted.rows[0]?.id;
      if (!itemId) {
        const existing = await client.query<{ id: number }>(
          'SELECT id FROM catalog_items WHERE shop_id = $1 AND LOWER(name_en) = LOWER($2)',
          [shopId, it.canonical]
        );
        itemId = existing.rows[0]?.id;
      }
      if (!itemId) continue;

      const uniqueAliases = Array.from(
        new Set([it.canonical, it.tamil, ...it.synonyms].map((s) => s.trim()).filter(Boolean))
      );
      for (const alias of uniqueAliases) {
        await client.query(
          `INSERT INTO item_aliases (shop_id, item_id, alias, source)
           VALUES ($1, $2, $3, 'seed')
           ON CONFLICT (item_id, LOWER(alias)) DO NOTHING`,
          [shopId, itemId, alias]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function listCatalogItems(
  pool: pg.Pool,
  shopId = DEFAULT_SHOP_ID
): Promise<CatalogItemRecord[]> {
  const [itemsRes, aliasesRes] = await Promise.all([
    pool.query<{
      id: number;
      shop_id?: string;
      name_ta: string;
      name_en: string;
      unit: string;
      default_price_inr: number | null;
      default_price_paise?: number | null;
      pack_size_milli?: number | null;
      created_at: Date | string;
      updated_at?: Date | string;
    }>(
      `SELECT id, shop_id, name_ta, name_en, unit, default_price_inr, default_price_paise, pack_size_milli, created_at, updated_at
       FROM catalog_items
       WHERE shop_id = $1
       ORDER BY id ASC`,
      [shopId]
    ),
    pool.query<{
      id: number;
      shop_id?: string;
      item_id: number;
      alias: string;
      source: CatalogAliasSource;
      created_at: Date | string;
    }>(
      `SELECT id, shop_id, item_id, alias, source, created_at
       FROM item_aliases
       WHERE shop_id = $1
       ORDER BY id ASC`,
      [shopId]
    ),
  ]);

  const aliasesByItem = new Map<number, CatalogAliasRecord[]>();
  for (const row of aliasesRes.rows) {
    const list = aliasesByItem.get(row.item_id) ?? [];
    list.push({
      id: Number(row.id),
      shop_id: row.shop_id ?? shopId,
      item_id: Number(row.item_id),
      alias: row.alias,
      source: row.source,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    });
    aliasesByItem.set(Number(row.item_id), list);
  }

  return itemsRes.rows.map((row) => {
    const priceInr = row.default_price_inr === null ? null : Number(row.default_price_inr);
    const pricePaise =
      row.default_price_paise !== undefined && row.default_price_paise !== null
        ? Number(row.default_price_paise)
        : priceInr !== null
          ? Math.round(priceInr * 100)
          : null;
    return {
      id: Number(row.id),
      shop_id: row.shop_id ?? shopId,
      name_ta: row.name_ta,
      name_en: row.name_en,
      unit: row.unit,
      default_price_inr: priceInr,
      default_price_paise: pricePaise,
      pack_size_milli:
        row.pack_size_milli !== undefined && row.pack_size_milli !== null
          ? Number(row.pack_size_milli)
          : null,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updated_at: row.updated_at
        ? row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at)
        : undefined,
      aliases: aliasesByItem.get(Number(row.id)) ?? [],
    };
  });
}

export async function addCatalogAlias(
  pool: pg.Pool,
  itemId: number,
  alias: string,
  source: CatalogAliasSource = 'learned',
  shopId = DEFAULT_SHOP_ID
): Promise<{ created: boolean; item: CatalogItemRecord; alias: CatalogAliasRecord } | null> {
  const cleanAlias = alias.trim();
  if (!cleanAlias) return null;

  const itemRes = await pool.query<{
    id: number;
    name_ta: string;
    name_en: string;
    unit: string;
    default_price_inr: number | null;
    default_price_paise?: number | null;
    pack_size_milli?: number | null;
    created_at: Date | string;
  }>(
    `SELECT id, name_ta, name_en, unit, default_price_inr, default_price_paise, pack_size_milli, created_at
     FROM catalog_items WHERE id = $1 AND shop_id = $2`,
    [itemId, shopId]
  );
  const itemRow = itemRes.rows[0];
  if (!itemRow) return null;

  const inserted = await pool.query<{
    id: number;
    item_id: number;
    alias: string;
    source: CatalogAliasSource;
    created_at: Date | string;
  }>(
    `INSERT INTO item_aliases (shop_id, item_id, alias, source)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (item_id, LOWER(alias)) DO NOTHING
     RETURNING id, item_id, alias, source, created_at`,
    [shopId, itemId, cleanAlias, source]
  );

  let aliasRow = inserted.rows[0];
  const created = Boolean(aliasRow);
  if (!aliasRow) {
    const existing = await pool.query<{
      id: number;
      item_id: number;
      alias: string;
      source: CatalogAliasSource;
      created_at: Date | string;
    }>(
      'SELECT id, item_id, alias, source, created_at FROM item_aliases WHERE item_id = $1 AND LOWER(alias) = LOWER($2)',
      [itemId, cleanAlias]
    );
    aliasRow = existing.rows[0];
  }

  const allItems = await listCatalogItems(pool, shopId);
  const fullItem = allItems.find((it) => it.id === itemId) ?? {
    id: Number(itemRow.id),
    shop_id: shopId,
    name_ta: itemRow.name_ta,
    name_en: itemRow.name_en,
    unit: itemRow.unit,
    default_price_inr: itemRow.default_price_inr === null ? null : Number(itemRow.default_price_inr),
    default_price_paise:
      itemRow.default_price_paise !== undefined && itemRow.default_price_paise !== null
        ? Number(itemRow.default_price_paise)
        : itemRow.default_price_inr !== null
          ? Math.round(Number(itemRow.default_price_inr) * 100)
          : null,
    pack_size_milli: itemRow.pack_size_milli ?? null,
    aliases: [],
  };

  return {
    created,
    item: fullItem,
    alias: {
      id: Number(aliasRow.id),
      shop_id: shopId,
      item_id: Number(aliasRow.item_id),
      alias: aliasRow.alias,
      source: aliasRow.source,
      created_at:
        aliasRow.created_at instanceof Date
          ? aliasRow.created_at.toISOString()
          : String(aliasRow.created_at),
    },
  };
}

export async function createCatalogItemWithAlias(
  pool: pg.Pool,
  params: {
    name_en: string;
    name_ta?: string;
    unit?: string;
    default_price_inr?: number | null;
    default_price_paise?: number | null;
    pack_size_milli?: number | null;
    alias?: string;
    shop_id?: string;
  }
): Promise<{ created: boolean; item: CatalogItemRecord }> {
  const shopId = params.shop_id || DEFAULT_SHOP_ID;
  const cleanEn = params.name_en.trim();
  const cleanTa = (params.name_ta || cleanEn).trim();
  const unit = (params.unit || 'unit').trim() || 'unit';

  let pricePaise: number | null = null;
  if (
    typeof params.default_price_paise === 'number' &&
    Number.isFinite(params.default_price_paise) &&
    params.default_price_paise > 0
  ) {
    pricePaise = Math.round(params.default_price_paise);
  } else if (
    typeof params.default_price_inr === 'number' &&
    Number.isFinite(params.default_price_inr) &&
    params.default_price_inr > 0
  ) {
    pricePaise = Math.round(params.default_price_inr * 100);
  }
  const priceInr = pricePaise !== null ? Math.max(1, Math.round(pricePaise / 100)) : null;
  const packSizeMilli =
    typeof params.pack_size_milli === 'number' &&
    Number.isFinite(params.pack_size_milli) &&
    params.pack_size_milli > 0
      ? Math.round(params.pack_size_milli)
      : null;

  const inserted = await pool.query<{ id: number }>(
    `INSERT INTO catalog_items (shop_id, name_ta, name_en, unit, default_price_inr, default_price_paise, pack_size_milli)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (shop_id, LOWER(name_en)) DO NOTHING
     RETURNING id`,
    [shopId, cleanTa, cleanEn, unit, priceInr, pricePaise, packSizeMilli]
  );

  let created = Boolean(inserted.rows[0]?.id);
  let itemId = inserted.rows[0]?.id;
  if (!itemId) {
    const existing = await pool.query<{ id: number }>(
      'SELECT id FROM catalog_items WHERE shop_id = $1 AND LOWER(name_en) = LOWER($2)',
      [shopId, cleanEn]
    );
    itemId = existing.rows[0]?.id;
    created = false;
  }

  if (!itemId) {
    throw new Error(`Failed to create catalog item "${cleanEn}"`);
  }

  const aliases = Array.from(
    new Set([cleanEn, cleanTa, params.alias ?? ''].map((s) => s.trim()).filter(Boolean))
  );
  for (const al of aliases) {
    await pool.query(
      `INSERT INTO item_aliases (shop_id, item_id, alias, source)
       VALUES ($1, $2, $3, 'learned')
       ON CONFLICT (item_id, LOWER(alias)) DO NOTHING`,
      [shopId, itemId, al]
    );
  }

  const allItems = await listCatalogItems(pool, shopId);
  const fullItem = allItems.find((it) => it.id === Number(itemId));
  if (!fullItem) {
    throw new Error(`Created catalog item #${itemId} could not be reloaded`);
  }
  return { created, item: fullItem };
}

export async function updateCatalogItemDefaultPrice(
  pool: pg.Pool,
  itemId: number,
  defaultPriceInr: number,
  shopId = DEFAULT_SHOP_ID
): Promise<void> {
  const pricePaise = Math.round(defaultPriceInr * 100);
  const rounded = Math.max(1, Math.round(defaultPriceInr));
  if (!Number.isFinite(pricePaise) || pricePaise <= 0) return;
  await pool.query(
    `UPDATE catalog_items
     SET default_price_inr = $2, default_price_paise = $3, updated_at = NOW()
     WHERE id = $1 AND shop_id = $4 AND (default_price_inr IS NULL OR default_price_inr <= 0)`,
    [itemId, rounded, pricePaise, shopId]
  );
}

/**
 * Updates an existing shop catalog item's name, unit, price (in integer paise), or pack size.
 */
export async function updateCatalogItem(
  pool: pg.Pool,
  shopId: string,
  itemId: number,
  patch: {
    name_ta?: string;
    name_en?: string;
    unit?: string;
    default_price_paise?: number | null;
    default_price_inr?: number | null;
    pack_size_milli?: number | null;
  }
): Promise<CatalogItemRecord | null> {
  const allBefore = await listCatalogItems(pool, shopId);
  const current = allBefore.find((it) => it.id === itemId);
  if (!current) return null;

  const nameTa = patch.name_ta?.trim() || current.name_ta;
  const nameEn = patch.name_en?.trim() || current.name_en;
  const unit = patch.unit?.trim() || current.unit;

  let pricePaise = current.default_price_paise;
  if (patch.default_price_paise !== undefined) {
    pricePaise =
      patch.default_price_paise !== null && patch.default_price_paise > 0
        ? Math.round(patch.default_price_paise)
        : null;
  } else if (patch.default_price_inr !== undefined) {
    pricePaise =
      patch.default_price_inr !== null && patch.default_price_inr > 0
        ? Math.round(patch.default_price_inr * 100)
        : null;
  }
  const priceInr = pricePaise !== null ? Math.max(1, Math.round(pricePaise / 100)) : null;

  const packSizeMilli =
    patch.pack_size_milli !== undefined
      ? patch.pack_size_milli !== null && patch.pack_size_milli > 0
        ? Math.round(patch.pack_size_milli)
        : null
      : current.pack_size_milli ?? null;

  await pool.query(
    `UPDATE catalog_items
     SET name_ta = $2, name_en = $3, unit = $4, default_price_inr = $5, default_price_paise = $6, pack_size_milli = $7, updated_at = NOW()
     WHERE id = $1 AND shop_id = $8`,
    [itemId, nameTa, nameEn, unit, priceInr, pricePaise, packSizeMilli, shopId]
  );

  const allAfter = await listCatalogItems(pool, shopId);
  return allAfter.find((it) => it.id === itemId) ?? null;
}

export async function deleteCatalogItem(
  pool: pg.Pool,
  shopId: string,
  itemId: number
): Promise<boolean> {
  const res = await pool.query(
    'DELETE FROM catalog_items WHERE id = $1 AND shop_id = $2 RETURNING id',
    [itemId, shopId]
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

/**
 * Opt-in previewed import of legacy browser localStorage price lists into server-owned catalog.
 */
export async function importCatalogPrices(
  pool: pg.Pool,
  shopId: string,
  entries: Array<{
    name_en: string;
    name_ta?: string;
    unit?: string;
    price_paise?: number | null;
    price_inr?: number | null;
  }>
): Promise<{ imported: number; updated: number; items: CatalogItemRecord[] }> {
  const existing = await listCatalogItems(pool, shopId);
  const byName = new Map<string, CatalogItemRecord>();
  for (const item of existing) {
    byName.set(item.name_en.trim().toLowerCase(), item);
  }

  let imported = 0;
  let updated = 0;

  for (const raw of entries) {
    const nameEn = (raw.name_en || '').trim();
    if (!nameEn) continue;
    const pricePaise =
      typeof raw.price_paise === 'number' && Number.isFinite(raw.price_paise) && raw.price_paise > 0
        ? Math.round(raw.price_paise)
        : typeof raw.price_inr === 'number' && Number.isFinite(raw.price_inr) && raw.price_inr > 0
          ? Math.round(raw.price_inr * 100)
          : null;
    if (!pricePaise) continue;

    const match = byName.get(nameEn.toLowerCase());
    if (match) {
      await updateCatalogItem(pool, shopId, match.id, {
        name_ta: raw.name_ta?.trim() || match.name_ta,
        unit: raw.unit?.trim() || match.unit,
        default_price_paise: pricePaise,
      });
      updated++;
    } else {
      await createCatalogItemWithAlias(pool, {
        shop_id: shopId,
        name_en: nameEn,
        name_ta: raw.name_ta?.trim() || nameEn,
        unit: raw.unit?.trim() || 'unit',
        default_price_paise: pricePaise,
      });
      imported++;
    }
  }

  const items = await listCatalogItems(pool, shopId);
  return { imported, updated, items };
}

export type CatalogAuditAction =
  | 'create_product'
  | 'update_price'
  | 'add_alias'
  | 'delete_product'
  | 'import_prices';

export interface CatalogAuditEntry {
  id: number;
  shop_id: string;
  catalog_item_id: number | null;
  action: CatalogAuditAction;
  actor: string;
  utterance_id: string | null;
  spoken_phrase: string | null;
  previous_price_paise: number | null;
  new_price_paise: number | null;
  unit: string | null;
  created_at: string;
}

export async function recordCatalogAudit(
  pool: pg.Pool,
  params: {
    shop_id: string;
    catalog_item_id: number | null;
    action: CatalogAuditAction;
    actor?: string;
    utterance_id?: string | null;
    spoken_phrase?: string | null;
    previous_price_paise?: number | null;
    new_price_paise?: number | null;
    unit?: string | null;
  }
): Promise<CatalogAuditEntry | null> {
  try {
    const res = await pool.query<{
      id: number;
      shop_id: string;
      catalog_item_id: number | null;
      action: CatalogAuditAction;
      actor: string;
      utterance_id: string | null;
      spoken_phrase: string | null;
      previous_price_paise: number | null;
      new_price_paise: number | null;
      unit: string | null;
      created_at: Date | string;
    }>(
      `INSERT INTO catalog_audit_log
        (shop_id, catalog_item_id, action, actor, utterance_id, spoken_phrase, previous_price_paise, new_price_paise, unit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, shop_id, catalog_item_id, action, actor, utterance_id, spoken_phrase, previous_price_paise, new_price_paise, unit, created_at`,
      [
        params.shop_id,
        params.catalog_item_id,
        params.action,
        params.actor ?? 'shopkeeper',
        params.utterance_id ?? null,
        params.spoken_phrase ?? null,
        params.previous_price_paise ?? null,
        params.new_price_paise ?? null,
        params.unit ?? null,
      ]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      ...row,
      id: Number(row.id),
      catalog_item_id: row.catalog_item_id === null ? null : Number(row.catalog_item_id),
      previous_price_paise:
        row.previous_price_paise === null ? null : Number(row.previous_price_paise),
      new_price_paise: row.new_price_paise === null ? null : Number(row.new_price_paise),
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  } catch {
    return null;
  }
}

export async function listCatalogAuditLog(
  pool: pg.Pool,
  shopId = DEFAULT_SHOP_ID,
  limit = 50
): Promise<CatalogAuditEntry[]> {
  const res = await pool.query<{
    id: number;
    shop_id: string;
    catalog_item_id: number | null;
    action: CatalogAuditAction;
    actor: string;
    utterance_id: string | null;
    spoken_phrase: string | null;
    previous_price_paise: number | null;
    new_price_paise: number | null;
    unit: string | null;
    created_at: Date | string;
  }>(
    `SELECT id, shop_id, catalog_item_id, action, actor, utterance_id, spoken_phrase, previous_price_paise, new_price_paise, unit, created_at
     FROM catalog_audit_log
     WHERE shop_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [shopId, Math.max(1, Math.min(200, limit))]
  );
  return res.rows.map((row) => ({
    ...row,
    id: Number(row.id),
    catalog_item_id: row.catalog_item_id === null ? null : Number(row.catalog_item_id),
    previous_price_paise:
      row.previous_price_paise === null ? null : Number(row.previous_price_paise),
    new_price_paise: row.new_price_paise === null ? null : Number(row.new_price_paise),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}

/**
 * Normalizes a product's base storage unit for voice-learned catalog entries:
 *  - Weight (g/kg) -> stored per 'kg'
 *  - Volume (ml/litre) -> stored per 'litre'
 *  - Piece/packet/bottle/dozen/bag -> kept as-is
 * Also converts a price quoted in g/ml to per-kg/per-litre paise if needed,
 * and rejects dimension mismatches (e.g., weight item quoted per piece).
 */
export function normalizeProductStorageUnit(params: {
  itemUnit: string;
  priceUnit?: string | null;
  pricePaise: number;
}): { ok: true; storageUnit: string; storagePricePaise: number } | { ok: false; reason: 'unit_mismatch' } {
  const itemCanonical = normalizeCanonicalUnit(params.itemUnit) ?? 'piece';
  const priceCanonical = params.priceUnit
    ? normalizeCanonicalUnit(params.priceUnit) ?? itemCanonical
    : itemCanonical;

  if (!areUnitsCompatible(itemCanonical, priceCanonical, null)) {
    return { ok: false, reason: 'unit_mismatch' };
  }

  if (itemCanonical === 'kg' || itemCanonical === 'g') {
    const storagePricePaise =
      priceCanonical === 'g' ? Math.round(params.pricePaise * 1000) : Math.round(params.pricePaise);
    return { ok: true, storageUnit: 'kg', storagePricePaise };
  }

  if (itemCanonical === 'litre' || itemCanonical === 'ml') {
    const storagePricePaise =
      priceCanonical === 'ml' ? Math.round(params.pricePaise * 1000) : Math.round(params.pricePaise);
    return { ok: true, storageUnit: 'litre', storagePricePaise };
  }

  const keepUnit =
    itemCanonical === 'unit' ? 'piece' : itemCanonical;
  return {
    ok: true,
    storageUnit: keepUnit,
    storagePricePaise: Math.round(params.pricePaise),
  };
}

export const MAX_VOICE_PRODUCT_PRICE_INR = 100_000;

export interface LearnOrUpdateProductResult {
  ok: true;
  created: boolean;
  updated: boolean;
  item: CatalogItemRecord;
  previous_price_paise: number | null;
  new_price_paise: number;
  audit: CatalogAuditEntry | null;
}

export interface LearnOrUpdateProductError {
  ok: false;
  code: 'INVALID_PRICE' | 'UNIT_MISMATCH' | 'INVALID_NAME';
  error: string;
}

/**
 * Server-authoritative voice product learning and price update:
 * - Validates positive price, sanity range (<= ₹1,00,000), and unit compatibility
 * - Stores in shop-scoped catalog_items + item_aliases with integer paise
 * - Records who/when/utterance_id in catalog_audit_log
 * - Never touches earlier committed ledger_entries (immutable snapshots)
 */
export async function learnOrUpdateProductPrice(
  pool: pg.Pool,
  params: {
    shop_id: string;
    name_ta: string;
    name_en?: string;
    spoken_phrases?: string[];
    item_unit: string;
    price_inr?: number | null;
    price_paise?: number | null;
    price_unit?: string | null;
    existing_item_id?: number | null;
    utterance_id?: string | null;
    actor?: string;
  }
): Promise<LearnOrUpdateProductResult | LearnOrUpdateProductError> {
  const nameTa = (params.name_ta || '').trim();
  const nameEn = (params.name_en || nameTa).trim();
  if (!nameTa && !nameEn) {
    return { ok: false, code: 'INVALID_NAME', error: 'Product name is required.' };
  }

  const rawPricePaise =
    typeof params.price_paise === 'number' && Number.isSafeInteger(params.price_paise)
      ? params.price_paise
      : typeof params.price_inr === 'number' && Number.isFinite(params.price_inr)
        ? Math.round(params.price_inr * 100)
        : NaN;

  if (
    !Number.isSafeInteger(rawPricePaise) ||
    rawPricePaise <= 0 ||
    rawPricePaise > MAX_VOICE_PRODUCT_PRICE_INR * 100
  ) {
    return {
      ok: false,
      code: 'INVALID_PRICE',
      error: `Price must be positive and at most ₹${MAX_VOICE_PRODUCT_PRICE_INR}.`,
    };
  }

  const existingCatalog = await listCatalogItems(pool, params.shop_id);
  let target: CatalogItemRecord | undefined =
    typeof params.existing_item_id === 'number'
      ? existingCatalog.find((it) => it.id === params.existing_item_id)
      : undefined;

  if (!target) {
    const cleanEn = nameEn.toLowerCase();
    const cleanTa = nameTa.toLowerCase();
    target = existingCatalog.find(
      (it) =>
        it.name_en.trim().toLowerCase() === cleanEn ||
        it.name_ta.trim().toLowerCase() === cleanTa
    );
  }

  const unitCheck = normalizeProductStorageUnit({
    itemUnit: target ? target.unit : params.item_unit,
    priceUnit: params.price_unit ?? params.item_unit,
    pricePaise: rawPricePaise,
  });

  if (!unitCheck.ok) {
    return {
      ok: false,
      code: 'UNIT_MISMATCH',
      error: `Incompatible unit: cannot price ${target ? target.unit : params.item_unit} using ${params.price_unit ?? params.item_unit}.`,
    };
  }

  const aliasesToSave = Array.from(
    new Set(
      [nameTa, nameEn, ...(params.spoken_phrases ?? [])]
        .map((s) => (s || '').trim())
        .filter(Boolean)
    )
  );
  const primarySpoken = params.spoken_phrases?.[0] ?? nameTa;

  if (target) {
    const previousPricePaise = target.default_price_paise ?? null;
    const updated = await updateCatalogItem(pool, params.shop_id, target.id, {
      default_price_paise: unitCheck.storagePricePaise,
      unit: unitCheck.storageUnit,
    });
    if (!updated) {
      return { ok: false, code: 'INVALID_NAME', error: 'Failed to update catalog item.' };
    }
    for (const al of aliasesToSave) {
      await addCatalogAlias(pool, updated.id, al, 'learned', params.shop_id);
    }
    const reloaded = (await listCatalogItems(pool, params.shop_id)).find(
      (it) => it.id === updated.id
    ) ?? updated;
    const audit = await recordCatalogAudit(pool, {
      shop_id: params.shop_id,
      catalog_item_id: reloaded.id,
      action: 'update_price',
      actor: params.actor ?? 'shopkeeper',
      utterance_id: params.utterance_id ?? null,
      spoken_phrase: primarySpoken,
      previous_price_paise: previousPricePaise,
      new_price_paise: unitCheck.storagePricePaise,
      unit: unitCheck.storageUnit,
    });
    return {
      ok: true,
      created: false,
      updated: true,
      item: reloaded,
      previous_price_paise: previousPricePaise,
      new_price_paise: unitCheck.storagePricePaise,
      audit,
    };
  }

  const createdRes = await createCatalogItemWithAlias(pool, {
    shop_id: params.shop_id,
    name_en: nameEn,
    name_ta: nameTa || nameEn,
    unit: unitCheck.storageUnit,
    default_price_paise: unitCheck.storagePricePaise,
    alias: primarySpoken,
  });

  for (const al of aliasesToSave) {
    await addCatalogAlias(pool, createdRes.item.id, al, 'learned', params.shop_id);
  }

  const reloaded = (await listCatalogItems(pool, params.shop_id)).find(
    (it) => it.id === createdRes.item.id
  ) ?? createdRes.item;

  const audit = await recordCatalogAudit(pool, {
    shop_id: params.shop_id,
    catalog_item_id: reloaded.id,
    action: 'create_product',
    actor: params.actor ?? 'shopkeeper',
    utterance_id: params.utterance_id ?? null,
    spoken_phrase: primarySpoken,
    previous_price_paise: null,
    new_price_paise: unitCheck.storagePricePaise,
    unit: unitCheck.storageUnit,
  });

  return {
    ok: true,
    created: true,
    updated: false,
    item: reloaded,
    previous_price_paise: null,
    new_price_paise: unitCheck.storagePricePaise,
    audit,
  };
}

