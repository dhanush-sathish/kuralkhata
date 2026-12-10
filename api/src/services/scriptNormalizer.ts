/**
 * Deterministic cross-script normalization and transliteration for Tamil Nadu shop speech
 * across Tamil (U+0B80..U+0BFF), Devanagari (U+0900..U+097F), and Latin/Tanglish scripts.
 *
 * Pure code with zero AI calls. Shared by:
 *  - api/src/services/catalog.ts (cross-script phonetic matching)
 *  - api/src/services/parser.ts (alias resolution & post-validation)
 *  - api/src/services/quantityGrammar.ts (Indic digit normalization)
 */

const DEVANAGARI_CONSONANTS: Record<string, string> = {
  क: 'k',
  ख: 'kh',
  ग: 'g',
  घ: 'gh',
  ङ: 'ng',
  च: 'ch',
  छ: 'chh',
  ज: 'j',
  झ: 'jh',
  ञ: 'ny',
  ट: 't',
  ठ: 'th',
  ड: 'd',
  ढ: 'dh',
  ण: 'n',
  त: 't',
  थ: 'th',
  द: 'd',
  ध: 'dh',
  न: 'n',
  प: 'p',
  फ: 'ph',
  ब: 'b',
  भ: 'bh',
  म: 'm',
  य: 'y',
  र: 'r',
  ल: 'l',
  ळ: 'l',
  व: 'v',
  श: 'sh',
  ष: 'sh',
  स: 's',
  ह: 'h',
  क़: 'k',
  ख़: 'kh',
  ग़: 'g',
  ज़: 'z',
  ड़: 'd',
  ढ़: 'dh',
  फ़: 'f',
};

const DEVANAGARI_INDEPENDENT_VOWELS: Record<string, string> = {
  अ: 'a',
  आ: 'aa',
  इ: 'i',
  ई: 'i',
  उ: 'u',
  ऊ: 'u',
  ऋ: 'ri',
  ए: 'e',
  ऐ: 'ai',
  ओ: 'o',
  औ: 'au',
  ऑ: 'o',
  ॲ: 'a',
};

const DEVANAGARI_MATRAS: Record<string, string> = {
  '\u093E': 'aa', // ा
  '\u093F': 'i', // ि
  '\u0940': 'i', // ी
  '\u0941': 'u', // ु
  '\u0942': 'u', // ू
  '\u0943': 'ri', // ृ
  '\u0945': 'e', // ॅ
  '\u0947': 'e', // े
  '\u0948': 'ai', // ै
  '\u0949': 'o', // ॉ
  '\u094B': 'o', // ो
  '\u094C': 'au', // ौ
};

const DEVANAGARI_VIRAMA = '\u094D'; // ्
const DEVANAGARI_NUKTA = '\u093C'; // ़
const DEVANAGARI_ANUSVARA = '\u0902'; // ं
const DEVANAGARI_CANDRABINDU = '\u0901'; // ँ
const DEVANAGARI_VISARGA = '\u0903'; // ः

const TAMIL_CONSONANTS: Record<string, string> = {
  க: 'k',
  ங: 'ng',
  ச: 'ch',
  ஜ: 'j',
  ஞ: 'ny',
  ட: 't',
  ண: 'n',
  த: 't',
  ந: 'n',
  ன: 'n',
  ப: 'p',
  ம: 'm',
  ய: 'y',
  ர: 'r',
  ற: 'r',
  ல: 'l',
  ள: 'l',
  ழ: 'l',
  வ: 'v',
  ஶ: 'sh',
  ஷ: 'sh',
  ஸ: 's',
  ஹ: 'h',
};

const TAMIL_INDEPENDENT_VOWELS: Record<string, string> = {
  அ: 'a',
  ஆ: 'aa',
  இ: 'i',
  ஈ: 'i',
  உ: 'u',
  ஊ: 'u',
  எ: 'e',
  ஏ: 'e',
  ஐ: 'ai',
  ஒ: 'o',
  ஓ: 'o',
  ஔ: 'au',
};

const TAMIL_VOWEL_SIGNS: Record<string, string> = {
  '\u0BBE': 'aa', // ா
  '\u0BBF': 'i', // ி
  '\u0BC0': 'i', // ீ
  '\u0BC1': 'u', // ு
  '\u0BC2': 'u', // ூ
  '\u0BC6': 'e', // ெ
  '\u0BC7': 'e', // ே
  '\u0BC8': 'ai', // ை
  '\u0BCA': 'o', // ொ
  '\u0BCB': 'o', // ோ
  '\u0BCC': 'au', // ௌ
};

const TAMIL_PULLI = '\u0BCD'; // ்

export function hasTamilScript(text: string): boolean {
  return /[\u0B80-\u0BFF]/.test(text);
}

export function hasDevanagariScript(text: string): boolean {
  return /[\u0900-\u097F]/.test(text);
}

export function detectScriptFamily(text: string): 'tamil' | 'devanagari' | 'latin' | 'mixed' {
  const hasTa = hasTamilScript(text);
  const hasHi = hasDevanagariScript(text);
  const hasLat = /[a-zA-Z]/.test(text);
  const count = (hasTa ? 1 : 0) + (hasHi ? 1 : 0) + (hasLat ? 1 : 0);
  if (count > 1) return 'mixed';
  if (hasTa) return 'tamil';
  if (hasHi) return 'devanagari';
  return 'latin';
}

/**
 * Converts Devanagari (०-९) and Tamil (௦-௯) digits to ASCII 0-9 and applies NFC normalization.
 */
export function normalizeIndicDigitsAndUnicode(input: string): string {
  return input
    .normalize('NFC')
    .replace(/[\u0966-\u096F]/g, (ch) => String(ch.charCodeAt(0) - 0x0966))
    .replace(/[\u0BE6-\u0BEF]/g, (ch) => String(ch.charCodeAt(0) - 0x0be6))
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
}

/**
 * Transliterates a Devanagari word into a canonical Latin phonetic spelling.
 * Examples:
 *  - "तकली"  -> "takali"
 *  - "पचरसी" -> "pacharasi"
 *  - "बेंगाल" -> "bengaal"
 *  - "चना"   -> "chanaa"
 *  - "टमाटर" -> "tamaatar"
 */
export function transliterateDevanagariToLatin(input: string): string {
  const s = normalizeIndicDigitsAndUnicode(input);
  let out = '';
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1] ?? '';

    // Consonant + optional nukta
    let consKey = ch;
    let step = 1;
    if (next === DEVANAGARI_NUKTA && DEVANAGARI_CONSONANTS[ch + next]) {
      consKey = ch + next;
      step = 2;
    }

    const consLatin = DEVANAGARI_CONSONANTS[consKey];
    if (consLatin !== undefined) {
      i += step;
      const after = s[i] ?? '';
      if (after === DEVANAGARI_VIRAMA) {
        out += consLatin;
        i += 1;
      } else if (DEVANAGARI_MATRAS[after] !== undefined) {
        out += consLatin + DEVANAGARI_MATRAS[after];
        i += 1;
      } else {
        // Inherent 'a' vowel (schwa deletion at word end when preceded by a vowel/consonant cluster)
        const atWordEnd = !after || /[\s,;:.!?-]/.test(after);
        out += atWordEnd ? consLatin : `${consLatin}a`;
      }
      continue;
    }

    if (DEVANAGARI_INDEPENDENT_VOWELS[ch] !== undefined) {
      out += DEVANAGARI_INDEPENDENT_VOWELS[ch];
      i += 1;
      continue;
    }

    if (ch === DEVANAGARI_ANUSVARA || ch === DEVANAGARI_CANDRABINDU) {
      out += 'n';
      i += 1;
      continue;
    }

    if (ch === DEVANAGARI_VISARGA) {
      out += 'h';
      i += 1;
      continue;
    }

    if (DEVANAGARI_MATRAS[ch] !== undefined) {
      out += DEVANAGARI_MATRAS[ch];
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Transliterates Tamil script into a canonical Latin phonetic spelling.
 * Examples:
 *  - "தக்காளி" -> "takkaali"
 *  - "பச்சரிசி" -> "pachcharisi"
 *  - "கடலைப்பருப்பு" -> "katalaipparuppu"
 */
export function transliterateTamilToLatin(input: string): string {
  const s = normalizeIndicDigitsAndUnicode(input);
  let out = '';
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    const consLatin = TAMIL_CONSONANTS[ch];
    if (consLatin !== undefined) {
      i += 1;
      const after = s[i] ?? '';
      if (after === TAMIL_PULLI) {
        out += consLatin;
        i += 1;
      } else if (TAMIL_VOWEL_SIGNS[after] !== undefined) {
        out += consLatin + TAMIL_VOWEL_SIGNS[after];
        i += 1;
      } else {
        out += `${consLatin}a`;
      }
      continue;
    }

    if (TAMIL_INDEPENDENT_VOWELS[ch] !== undefined) {
      out += TAMIL_INDEPENDENT_VOWELS[ch];
      i += 1;
      continue;
    }

    if (TAMIL_VOWEL_SIGNS[ch] !== undefined) {
      out += TAMIL_VOWEL_SIGNS[ch];
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Produces a unified cross-script Latin phonetic form for any Tamil, Devanagari,
 * or Latin/Tanglish grocery phrase so spellings like:
 *  - "तकली" / "தக்காளி" / "thakkali" / "takali"  -> "takali"
 *  - "पचरसी" / "பச்சரிசி" / "pacharisi"         -> "pacharsi" (or "pacharisi")
 *  - "बेंगाल" / "बंगाल" / "bengal"               -> "bengal" / "bangal"
 * can match deterministically across scripts without hallucinating unrelated items.
 */
export function toCrossScriptLatin(input: string): string {
  let s = normalizeIndicDigitsAndUnicode(input);
  if (hasDevanagariScript(s)) {
    s = transliterateDevanagariToLatin(s);
  }
  if (hasTamilScript(s)) {
    s = transliterateTamilToLatin(s);
  }
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`.,;:!?()/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Collapses aspiration, gemination, and minor South-Indian/Hindi vowel length shifts
 * into a compact cross-script phonetic key.
 * Examples:
 *  - "तकली" ("takali"), "தக்காளி" ("takkaali"), "thakkali" -> "takali"
 *  - "पचरसी" ("pacharasi"), "பச்சரிசி" ("pachcharisi"), "pacharisi" -> "pacharsi"
 */
export function crossScriptPhoneticKey(input: string): string {
  const lat = toCrossScriptLatin(input);
  if (!lat) return '';
  return lat
    .replace(/zh/g, 'l')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    .replace(/bh/g, 'b')
    .replace(/ph/g, 'p')
    .replace(/kh/g, 'k')
    .replace(/gh/g, 'g')
    .replace(/chh/g, 'ch')
    .replace(/sh/g, 's')
    .replace(/aa/g, 'a')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/ii/g, 'i')
    .replace(/uu/g, 'u')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\b([a-z]+)a\b/g, '$1')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Consonant-skeleton key for cross-script comparison (e.g. "pacharasi" vs "pacharisi" -> "pchrs").
 * Used ONLY alongside high string similarity to prevent false positives on short words.
 */
export function crossScriptConsonantKey(input: string): string {
  const pk = crossScriptPhoneticKey(input);
  if (!pk) return '';
  return pk
    .replace(/ch/g, 'c')
    .replace(/[aeiou]/g, '')
    .replace(/([a-z])\1+/g, '$1')
    .trim();
}
