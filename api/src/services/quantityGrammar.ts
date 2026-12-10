/**
 * Single shared quantity, fraction, unit, and sanity grammar for KuralKhata.
 * Used identically by:
 *  - Deterministic fallback parser (rules mode)
 *  - Post-validation of Gemini outputs
 *  - Live tool validation & unit-normalized cancellations/reductions
 *  - Pricing engine (fixed-precision milli-units)
 */

import { normalizeIndicDigitsAndUnicode } from './scriptNormalizer.js';

export type UnitDimension = 'mass' | 'volume' | 'count';

export const CANONICAL_UNITS = new Set([
  'kg',
  'g',
  'litre',
  'ml',
  'packet',
  'piece',
  'unit',
  'dozen',
  'bag',
  'bottle',
]);

export const SANITY_LIMITS = {
  kg: 50, // > 50 kg (50,000 g) -> Check quantity
  g: 50_000, // > 50,000 g
  litre: 100, // > 100 L (100,000 ml) -> Check quantity
  ml: 100_000,
  piece: 200, // > 200 pieces
  packet: 200,
  bottle: 200,
  unit: 200,
  dozen: 50,
  bag: 20,
} as const;

export const UNIT_SYNONYM_MAP: Record<string, string> = {
  // Mass - kg (includes common STT mishearings like இச்சு / kichu / killo)
  kg: 'kg',
  kgs: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  killo: 'kg',
  kichu: 'kg',
  kicchu: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  'கிலோ': 'kg',
  'கிலோகிராம்': 'kg',
  'கிலோவுக்கு': 'kg',
  'இச்சு': 'kg',
  'किलो': 'kg',
  'किग्रा': 'kg',
  // Mass - g
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  grm: 'g',
  'கிராம்': 'g',
  'கி': 'g',
  'ग्राम': 'g',
  // Volume - litre
  l: 'litre',
  lt: 'litre',
  ltr: 'litre',
  ltrs: 'litre',
  liter: 'litre',
  liters: 'litre',
  litre: 'litre',
  litres: 'litre',
  'லிட்டர்': 'litre',
  'லிட்': 'litre',
  'लीटर': 'litre',
  // Volume - ml
  ml: 'ml',
  millilitre: 'ml',
  milliliter: 'ml',
  'மில்லி': 'ml',
  'மில்லிலிட்டர்': 'ml',
  'மிலி': 'ml',
  // Count - packet / piece / unit / dozen / bag / bottle
  packet: 'packet',
  packets: 'packet',
  pkt: 'packet',
  pkts: 'packet',
  pack: 'packet',
  packs: 'packet',
  pakkettu: 'packet',
  'பாக்கெட்': 'packet',
  'பொட்டலம்': 'packet',
  'पैकेट': 'packet',
  piece: 'piece',
  pieces: 'piece',
  pc: 'piece',
  pcs: 'piece',
  nos: 'piece',
  no: 'piece',
  number: 'piece',
  ennam: 'piece',
  'பீஸ்': 'piece',
  'துண்டு': 'piece',
  'எண்ணம்': 'piece',
  'नग': 'piece',
  unit: 'unit',
  units: 'unit',
  dozen: 'dozen',
  dozens: 'dozen',
  'டஜன்': 'dozen',
  'दर्जन': 'dozen',
  bag: 'bag',
  bags: 'bag',
  mootai: 'bag',
  moottai: 'bag',
  'மூட்டை': 'bag',
  'பை': 'bag',
  'बोरी': 'bag',
  bottle: 'bottle',
  bottles: 'bottle',
  'பாட்டில்': 'bottle',
  'बोतल': 'bottle',
};

/**
 * Compound & simple spoken fractions across Tamil, colloquial Tamil, Tanglish, and Hindi.
 * Sorted longest-first before replacement so "ஒண்ணே முக்கால்" matches before "முக்கால்".
 */
const RAW_SPOKEN_FRACTION_ENTRIES: Array<[string, number]> = [
  // 1.75 (ஒண்ணே முக்கால் / ஒன்றே முக்கால்)
  ['ஒண்ணே முக்கால்', 1.75],
  ['ஒன்றே முக்கால்', 1.75],
  ['ஒன்னே முக்கால்', 1.75],
  ['ஒண்ணேமுக்கால்', 1.75],
  ['ஒன்றேமுக்கால்', 1.75],
  ['onnae mukkaal', 1.75],
  ['onne mukkaal', 1.75],
  ['onnae mukkal', 1.75],
  ['onne mukkal', 1.75],
  ['onre mukkaal', 1.75],
  ['onre mukkal', 1.75],
  ['paune do', 1.75],
  ['पौने दो', 1.75],

  // 1.25 (ஒண்ணே கால் / ஒன்றே கால் / सवा)
  ['ஒண்ணே கால்', 1.25],
  ['ஒன்றே கால்', 1.25],
  ['ஒன்னே கால்', 1.25],
  ['ஒண்ணேகால்', 1.25],
  ['ஒன்றேகால்', 1.25],
  ['onnae kaal', 1.25],
  ['onne kaal', 1.25],
  ['onnae kal', 1.25],
  ['onne kal', 1.25],
  ['onre kaal', 1.25],
  ['onre kal', 1.25],
  ['sawa', 1.25],
  ['sava', 1.25],
  ['सवा', 1.25],

  // 1.5 (ஒண்ணரை / ஒன்றரை / ஒன்னரை / डेढ़)
  ['ஒண்ணரை', 1.5],
  ['ஒன்றரை', 1.5],
  ['ஒன்னரை', 1.5],
  ['ஒண்ணு அரை', 1.5],
  ['ஒன்று அரை', 1.5],
  ['onnara', 1.5],
  ['onnarai', 1.5],
  ['ondrai', 1.5],
  ['ondrarai', 1.5],
  ['onrarai', 1.5],
  ['derh', 1.5],
  ['dedh', 1.5],
  ['डेढ़', 1.5],
  ['डेढ', 1.5],

  // 2.75
  ['ரெண்டே முக்கால்', 2.75],
  ['இரண்டே முக்கால்', 2.75],
  ['ரெண்டேமுக்கால்', 2.75],
  ['இரண்டேமுக்கால்', 2.75],
  ['rendae mukkaal', 2.75],
  ['rende mukkaal', 2.75],
  ['rendae mukkal', 2.75],
  ['rende mukkal', 2.75],
  ['paune teen', 2.75],
  ['पौने तीन', 2.75],

  // 2.25
  ['ரெண்டே கால்', 2.25],
  ['இரண்டே கால்', 2.25],
  ['ரெண்டேகால்', 2.25],
  ['இரண்டேகால்', 2.25],
  ['rendae kaal', 2.25],
  ['rende kaal', 2.25],
  ['rendae kal', 2.25],
  ['rende kal', 2.25],
  ['sawa do', 2.25],
  ['सवा दो', 2.25],

  // 2.5 (ரெண்டரை / இரண்டரை / ढाई)
  ['ரெண்டரை', 2.5],
  ['இரண்டரை', 2.5],
  ['ரெண்டு அரை', 2.5],
  ['rendarai', 2.5],
  ['rendara', 2.5],
  ['irandarai', 2.5],
  ['dhai', 2.5],
  ['dhaai', 2.5],
  ['ढाई', 2.5],
  ['अढाई', 2.5],

  // 3.75 / 3.25 / 3.5
  ['மூணே முக்கால்', 3.75],
  ['மூன்றே முக்கால்', 3.75],
  ['மூணேமுக்கால்', 3.75],
  ['moonu mukkaal', 3.75],
  ['moonae mukkaal', 3.75],
  ['moone mukkal', 3.75],
  ['மூணே கால்', 3.25],
  ['மூன்றே கால்', 3.25],
  ['மூணேகால்', 3.25],
  ['moonae kaal', 3.25],
  ['moone kaal', 3.25],
  ['moone kal', 3.25],
  ['மூணரை', 3.5],
  ['மூன்றரை', 3.5],
  ['moonarai', 3.5],
  ['moonara', 3.5],
  ['sadhe teen', 3.5],
  ['साढ़े तीन', 3.5],

  // 4.x
  ['நாலே முக்கால்', 4.75],
  ['நான்கே முக்கால்', 4.75],
  ['naalae mukkaal', 4.75],
  ['naale mukkal', 4.75],
  ['நாலே கால்', 4.25],
  ['நான்கே கால்', 4.25],
  ['naalae kaal', 4.25],
  ['naale kaal', 4.25],
  ['நாலரை', 4.5],
  ['நான்கரை', 4.5],
  ['naalarai', 4.5],
  ['nalarai', 4.5],

  // 5.x
  ['அஞ்சே முக்கால்', 5.75],
  ['ஐந்தே முக்கால்', 5.75],
  ['anjae mukkaal', 5.75],
  ['anje mukkal', 5.75],
  ['அஞ்சே கால்', 5.25],
  ['ஐந்தே கால்', 5.25],
  ['anjae kaal', 5.25],
  ['anje kaal', 5.25],
  ['அஞ்சரை', 5.5],
  ['ஐந்தரை', 5.5],
  ['anjarai', 5.5],
  ['anjara', 5.5],

  // 6.5 .. 10.5
  ['ஆறரை', 6.5],
  ['aararai', 6.5],
  ['ஏழரை', 7.5],
  ['ezharai', 7.5],
  ['எட்டரை', 8.5],
  ['ettarai', 8.5],
  ['ஒன்பதரை', 9.5],
  ['onpatharai', 9.5],
  ['பத்தரை', 10.5],
  ['patharai', 10.5],

  // English compound fractions
  ['one and a half', 1.5],
  ['one and half', 1.5],
  ['two and a half', 2.5],
  ['two and half', 2.5],
  ['three and a half', 3.5],
  ['three and half', 3.5],
  ['three-quarter', 0.75],
  ['three-quarters', 0.75],
  ['three quarter', 0.75],
  ['three quarters', 0.75],
  ['a half', 0.5],
  ['a quarter', 0.25],

  // Simple fractions: 0.75, 0.5, 0.25
  ['முக்கால்', 0.75],
  ['முக்கா', 0.75],
  ['mukkaal', 0.75],
  ['mukkal', 0.75],
  ['mukaal', 0.75],
  ['pauna', 0.75],
  ['paund', 0.75],
  ['पौना', 0.75],
  ['பவுன்', 0.75],
  ['3/4', 0.75],

  ['அரை', 0.5],
  ['அர', 0.5],
  ['arai', 0.5],
  ['ara', 0.5],
  ['half', 0.5],
  ['aadha', 0.5],
  ['adha', 0.5],
  ['आधा', 0.5],
  ['आधे', 0.5],
  ['1/2', 0.5],

  ['கால்', 0.25],
  ['கா', 0.25],
  ['kaal', 0.25],
  ['kal', 0.25],
  ['quarter', 0.25],
  ['paav', 0.25],
  ['pao', 0.25],
  ['पाव', 0.25],
  ['1/4', 0.25],
];

export const SPOKEN_FRACTION_ENTRIES: Array<[string, number]> = [
  ...RAW_SPOKEN_FRACTION_ENTRIES,
].sort((a, b) => b[0].length - a[0].length);

/**
 * Whole spoken numbers in Tamil, Tanglish, English, and Hindi up to 1000+.
 */
export const SPOKEN_NUMBER_WORDS: Record<string, number> = {
  // 1..10 Tamil & Tanglish & Hindi & English
  'ஒரு': 1,
  'ஒன்று': 1,
  'ஒண்ணு': 1,
  'ஒன்னு': 1,
  oru: 1,
  onnu: 1,
  onru: 1,
  one: 1,
  ek: 1,
  'एक': 1,

  'இரண்டு': 2,
  'ரெண்டு': 2,
  'இரு': 2,
  rendu: 2,
  irandu: 2,
  two: 2,
  do: 2,
  'दो': 2,

  'மூன்று': 3,
  'மூணு': 3,
  moonu: 3,
  moondru: 3,
  three: 3,
  teen: 3,
  'तीन': 3,

  'நான்கு': 4,
  'நாலு': 4,
  naalu: 4,
  nalu: 4,
  nangu: 4,
  four: 4,
  chaar: 4,
  char: 4,
  'चार': 4,

  'ஐந்து': 5,
  'அஞ்சு': 5,
  'அஞ்சி': 5,
  anju: 5,
  anji: 5,
  aindhu: 5,
  five: 5,
  paanch: 5,
  panch: 5,
  'पाँच': 5,
  'पांच': 5,

  'ஆறு': 6,
  aaru: 6,
  aru: 6,
  six: 6,
  cheh: 6,
  chhe: 6,
  'छह': 6,

  'ஏழு': 7,
  ezhu: 7,
  yelu: 7,
  elu: 7,
  seven: 7,
  saat: 7,
  'सात': 7,

  'எட்டு': 8,
  ettu: 8,
  eight: 8,
  aath: 8,
  'आठ': 8,

  'ஒன்பது': 9,
  'ஒம்பது': 9,
  onbadhu: 9,
  ombadhu: 9,
  nine: 9,
  nau: 9,
  'नौ': 9,

  'பத்து': 10,
  paththu: 10,
  pathu: 10,
  ten: 10,
  das: 10,
  'दस': 10,

  // 11..19
  'பதினொன்று': 11,
  'பதினொண்ணு': 11,
  eleven: 11,
  'பன்னிரண்டு': 12,
  'பன்னெண்டு': 12,
  twelve: 12,
  'பதிமூன்று': 13,
  'பதிமூணு': 13,
  thirteen: 13,
  'பதினான்கு': 14,
  'பதினாலு': 14,
  fourteen: 14,
  'பதினைந்து': 15,
  'பதினஞ்சு': 15,
  fifteen: 15,
  'பதினாறு': 16,
  sixteen: 16,
  'பதினேழு': 17,
  seventeen: 17,
  'பதினெட்டு': 18,
  eighteen: 18,
  'பத்தொன்பது': 19,
  nineteen: 19,

  // Tens 20..90
  'இருபது': 20,
  'இருவது': 20,
  irupadhu: 20,
  iruvadhu: 20,
  twenty: 20,
  bees: 20,
  'बीस': 20,

  'இருபத்தைந்து': 25,
  'இருபத்தஞ்சு': 25,
  'இருவத்தஞ்சு': 25,
  'முப்பது': 30,
  muppadhu: 30,
  thirty: 30,
  'நாற்பது': 40,
  'நாப்பது': 40,
  naappadhu: 40,
  forty: 40,
  'ஐம்பது': 50,
  'அம்பது': 50,
  aimbadhu: 50,
  ambadhu: 50,
  fifty: 50,
  pachaas: 50,
  'पचास': 50,
  'அறுபது': 60,
  'அறுவது': 60,
  arupadhu: 60,
  sixty: 60,
  'எழுபது': 70,
  'எழுவது': 70,
  ezhupadhu: 70,
  seventy: 70,
  'எண்பது': 80,
  'எம்பது': 80,
  enbadhu: 80,
  eighty: 80,
  'தொண்ணூறு': 90,
  thonnooru: 90,
  ninety: 90,

  // Hundreds 100..900
  'நூறு': 100,
  'நூற்றி': 100,
  'நூத்தி': 100,
  nooru: 100,
  noothi: 100,
  hundred: 100,
  sau: 100,
  'सौ': 100,

  'நூற்றைம்பது': 150,
  'நூத்தம்பது': 150,
  'இருநூறு': 200,
  'இருநூற்றி': 200,
  'இருநூத்தி': 200,
  irunooru: 200,
  'இருநூற்றைம்பது': 250,
  'இருநூத்தம்பது': 250,
  'முன்னூறு': 300,
  'முன்னூற்றி': 300,
  munnooru: 300,
  'நானூறு': 400,
  'நானூற்றி': 400,
  naanooru: 400,
  'ஐநூறு': 500,
  'ஐந்நூறு': 500,
  'அஞ்நூறு': 500,
  ainooru: 500,
  'அறுநூறு': 600,
  'எழுநூறு': 700,
  'எண்ணூறு': 800,
  'தொள்ளாயிரம்': 900,
  'ஆயிரம்': 1000,
  'ஆயிரத்தி': 1000,
  aayiram: 1000,
  thousand: 1000,
  hazaar: 1000,
  'हज़ार': 1000,
  'हजार': 1000,
};

/**
 * Normalizes a spoken or written unit string to canonical unit name, or returns null.
 */
export function normalizeCanonicalUnit(rawUnit: unknown): string | null {
  if (typeof rawUnit !== 'string') return null;
  const trimmed = rawUnit.trim();
  if (!trimmed) return null;
  const direct = UNIT_SYNONYM_MAP[trimmed] ?? UNIT_SYNONYM_MAP[trimmed.toLowerCase()];
  if (direct && CANONICAL_UNITS.has(direct)) return direct;
  return null;
}

export function getUnitDimension(unit: string): UnitDimension {
  if (unit === 'kg' || unit === 'g') return 'mass';
  if (unit === 'litre' || unit === 'ml') return 'volume';
  return 'count';
}

/**
 * Converts a quantity + canonical unit to integer fixed-precision milli-units.
 * - Mass: base unit is grams (`1 kg = 1000`, `1.75 kg = 1750`, `250 g = 250`)
 * - Volume: base unit is millilitres (`1 litre = 1000`, `500 ml = 500`)
 * - Count: scaled by 1000 (`1 piece = 1000`, `0.5 dozen = 6000` pieces or `500` milli-dozens)
 */
export function toMilliUnits(qty: number, unit: string): number {
  const canonical = normalizeCanonicalUnit(unit) ?? 'unit';
  if (canonical === 'kg' || canonical === 'litre') {
    return Math.round(qty * 1000);
  }
  if (canonical === 'g' || canonical === 'ml') {
    return Math.round(qty);
  }
  return Math.round(qty * 1000);
}

/**
 * Checks if a spoken/requested unit can be converted to a catalog item's base unit.
 * - Exact unit match -> compatible
 * - g <-> kg -> compatible
 * - ml <-> litre -> compatible
 * - bag/packet <-> kg/g/litre/ml -> compatible ONLY when catalogItem has configured pack_size_milli > 0
 * - Incompatible dimensions (e.g. kg vs litre, kg vs piece) -> NOT compatible
 */
export function areUnitsCompatible(
  catalogUnitRaw: string,
  spokenUnitRaw: string,
  packSizeMilli?: number | null
): boolean {
  const c = normalizeCanonicalUnit(catalogUnitRaw);
  const s = normalizeCanonicalUnit(spokenUnitRaw);
  if (!c || !s) return false;
  if (c === s) return true;
  if ((c === 'kg' && s === 'g') || (c === 'g' && s === 'kg')) return true;
  if ((c === 'litre' && s === 'ml') || (c === 'ml' && s === 'litre')) return true;
  if (
    typeof packSizeMilli === 'number' &&
    Number.isFinite(packSizeMilli) &&
    packSizeMilli > 0
  ) {
    const isPack = (u: string) => u === 'bag' || u === 'packet';
    const isMeasurable = (u: string) => u === 'kg' || u === 'g' || u === 'litre' || u === 'ml';
    if ((isPack(c) && isMeasurable(s)) || (isMeasurable(c) && isPack(s))) {
      return true;
    }
  }
  return false;
}

/**
 * Formats a quantity + unit cleanly, showing both canonical & base unit for fractional kg/litre.
 * Examples:
 *  - (1.75, 'kg') -> "1 3/4 kg = 1750 g"
 *  - (0.75, 'kg') -> "3/4 kg = 750 g"
 *  - (1.5, 'kg')  -> "1 1/2 kg = 1500 g"
 *  - (500, 'g')   -> "500 g"
 *  - (10, 'kg')   -> "10 kg"
 *  - (1.25, 'litre') -> "1 1/4 litre = 1250 ml"
 */
export function formatCanonicalDisplayQty(qty: number, unit: string): string {
  const u = normalizeCanonicalUnit(unit) ?? unit;
  const rounded = Math.round(qty * 1000) / 1000;

  if (u === 'g' || u === 'ml') {
    const intBase = Math.round(rounded);
    if (intBase >= 1000 && intBase % 250 === 0) {
      const bigUnit = u === 'g' ? 'kg' : 'litre';
      return `${formatMixedFraction(intBase / 1000)} ${bigUnit} = ${intBase} ${u}`;
    }
    return `${intBase} ${u}`;
  }

  if (u === 'kg' || u === 'litre') {
    const baseUnit = u === 'kg' ? 'g' : 'ml';
    const baseVal = Math.round(rounded * 1000);
    if (!Number.isInteger(rounded)) {
      return `${formatMixedFraction(rounded)} ${u} = ${baseVal} ${baseUnit}`;
    }
    return `${rounded} ${u}`;
  }

  return `${formatMixedFraction(rounded)} ${u}`;
}

function formatMixedFraction(value: number): string {
  const whole = Math.floor(value);
  const frac = Math.round((value - whole) * 1000) / 1000;
  let fracStr = '';
  if (Math.abs(frac - 0.25) < 0.005) fracStr = '1/4';
  else if (Math.abs(frac - 0.5) < 0.005) fracStr = '1/2';
  else if (Math.abs(frac - 0.75) < 0.005) fracStr = '3/4';
  else if (frac > 0.001) return String(Math.round(value * 1000) / 1000);

  if (whole === 0 && fracStr) return fracStr;
  if (whole > 0 && fracStr) return `${whole} ${fracStr}`;
  return String(whole);
}

/**
 * Checks whether a parsed quantity exceeds shop sanity limits
 * (>50 kg, >100 L, >200 pieces/packets/bottles/units, >50 dozen, >20 bags).
 */
export function checkQuantitySanity(
  qty: number,
  unit: string
): { needsCheck: boolean; warning: string | null } {
  const u = normalizeCanonicalUnit(unit) ?? 'unit';
  if (u === 'kg' && qty > SANITY_LIMITS.kg) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} kg is unusually large (over ${SANITY_LIMITS.kg} kg). Tap to confirm.`,
    };
  }
  if (u === 'g' && qty > SANITY_LIMITS.g) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} g (${Math.round(qty / 10) / 100} kg) is unusually large. Tap to confirm.`,
    };
  }
  if (u === 'litre' && qty > SANITY_LIMITS.litre) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} litre is unusually large (over ${SANITY_LIMITS.litre} L). Tap to confirm.`,
    };
  }
  if (u === 'ml' && qty > SANITY_LIMITS.ml) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} ml is unusually large. Tap to confirm.`,
    };
  }
  if (
    (u === 'piece' || u === 'packet' || u === 'bottle' || u === 'unit') &&
    qty > SANITY_LIMITS.piece
  ) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} ${u} is unusually large (over ${SANITY_LIMITS.piece}). Tap to confirm.`,
    };
  }
  if (u === 'dozen' && qty > SANITY_LIMITS.dozen) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} dozen is unusually large (over ${SANITY_LIMITS.dozen}). Tap to confirm.`,
    };
  }
  if (u === 'bag' && qty > SANITY_LIMITS.bag) {
    return {
      needsCheck: true,
      warning: `Check quantity: ${qty} bags is unusually large (over ${SANITY_LIMITS.bag}). Tap to confirm.`,
    };
  }
  return { needsCheck: false, warning: null };
}

/**
 * Performs unit-normalized subtraction for reductions/cancellations.
 * Example:
 *  - current = 1 kg, remove = 250 g -> { qty: 750, unit: 'g', removedAll: false }
 *  - current = 2 kg, remove = 1 kg  -> { qty: 1, unit: 'kg', removedAll: false }
 *  - current = 500 g, remove = 500 g -> { qty: 0, unit: 'g', removedAll: true }
 */
export function subtractQuantitiesNormalized(
  currentQty: number,
  currentUnitRaw: string,
  removeQty: number,
  removeUnitRaw?: string | null
): { qty: number; unit: string; removedAll: boolean; incompatible?: boolean } {
  const curUnit = normalizeCanonicalUnit(currentUnitRaw) ?? currentUnitRaw;
  const remUnit = removeUnitRaw ? normalizeCanonicalUnit(removeUnitRaw) ?? removeUnitRaw : curUnit;

  if (curUnit === remUnit) {
    const next = Math.round((currentQty - removeQty) * 1000) / 1000;
    if (next <= 0.0005) {
      return { qty: 0, unit: curUnit, removedAll: true };
    }
    return { qty: next, unit: curUnit, removedAll: false };
  }

  // Mass conversion: kg <-> g
  if ((curUnit === 'kg' || curUnit === 'g') && (remUnit === 'kg' || remUnit === 'g')) {
    const curGrams = curUnit === 'kg' ? Math.round(currentQty * 1000) : Math.round(currentQty);
    const remGrams = remUnit === 'kg' ? Math.round(removeQty * 1000) : Math.round(removeQty);
    const leftGrams = curGrams - remGrams;
    if (leftGrams <= 0) {
      return { qty: 0, unit: curUnit, removedAll: true };
    }
    if (leftGrams < 1000) {
      return { qty: leftGrams, unit: 'g', removedAll: false };
    }
    return { qty: Math.round((leftGrams / 1000) * 1000) / 1000, unit: 'kg', removedAll: false };
  }

  // Volume conversion: litre <-> ml
  if ((curUnit === 'litre' || curUnit === 'ml') && (remUnit === 'litre' || remUnit === 'ml')) {
    const curMl = curUnit === 'litre' ? Math.round(currentQty * 1000) : Math.round(currentQty);
    const remMl = remUnit === 'litre' ? Math.round(removeQty * 1000) : Math.round(removeQty);
    const leftMl = curMl - remMl;
    if (leftMl <= 0) {
      return { qty: 0, unit: curUnit, removedAll: true };
    }
    if (leftMl < 1000) {
      return { qty: leftMl, unit: 'ml', removedAll: false };
    }
    return { qty: Math.round((leftMl / 1000) * 1000) / 1000, unit: 'litre', removedAll: false };
  }

  return { qty: currentQty, unit: curUnit, removedAll: false, incompatible: true };
}

/**
 * Replaces spoken Tamil, Tanglish, Hindi, and English compound fractions & numbers
 * with standard numeric strings while preserving surrounding text and punctuation.
 */
export function normalizeSpokenQuantities(
  input: string,
  extraNumberMap?: Record<string, number>,
  extraFractionEntries?: Array<[string, number]>
): string {
  let text = normalizeIndicDigitsAndUnicode(input).replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');

  // Merge built-in grammar with any custom lexicon fractions (longest-first)
  const mergedFractions = new Map<string, number>();
  for (const [k, v] of SPOKEN_FRACTION_ENTRIES) mergedFractions.set(k, v);
  if (extraFractionEntries) {
    for (const [k, v] of extraFractionEntries) {
      if (!mergedFractions.has(k)) mergedFractions.set(k, v);
    }
  }
  const sortedFractions = Array.from(mergedFractions.entries()).sort(
    (a, b) => b[0].length - a[0].length
  );

  for (const [phrase, val] of sortedFractions) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAscii = /^[a-zA-Z0-9/\s-]+$/.test(phrase);
    const pattern = isAscii
      ? new RegExp(`(?<![a-zA-Z0-9])${escaped}(?![a-zA-Z0-9])`, 'gi')
      : new RegExp(`(?:^|(?<=[\\s,;]))${escaped}(?=$|[\\s,;.,!?])`, 'g');
    text = text.replace(pattern, ` ${val} `);
  }

  // Merge whole number lookup
  const numberValues: Record<string, number> = {
    ...SPOKEN_NUMBER_WORDS,
    ...(extraNumberMap ?? {}),
  };

  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let i = 0;

  const lookupNum = (rawTok: string): number | undefined => {
    const cleaned = rawTok.replace(/^[₹.,;]+|[.,;!?]+$/g, '');
    if (!cleaned) return undefined;
    const lower = cleaned.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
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
      } else if (
        current === 1 &&
        j === i + 1 &&
        (tokens[i].replace(/[,;!?]+$/g, '') === 'ஒரு' ||
          tokens[i].replace(/[,;!?]+$/g, '').toLowerCase() === 'oru') &&
        val >= 10 &&
        val < 100
      ) {
        // Colloquial "ஒரு இருபது ரூபா" = "about 20 rupees", not 21
        current = val;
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

/**
 * Detects the shopkeeper's primary language per utterance for polite short replies.
 */
export function detectUtteranceLanguage(text: string): 'ta' | 'hi' | 'en' | 'tanglish' {
  const trimmed = text.trim();
  if (!trimmed) return 'ta';
  if (/[\u0B80-\u0BFF]/.test(trimmed)) return 'ta';
  if (/[\u0900-\u097F]/.test(trimmed)) return 'hi';
  if (
    /\b(arisi|paruppu|sarkarai|sakkarai|thakkali|vengayam|paal|thayir|kadan|baakki|kanakla|podu|kuduthaanga|thandhaanga|vendam|sari|anna|akka|kaal|arai|mukkaal|onnara)\b/i.test(
      trimmed
    )
  ) {
    return 'tanglish';
  }
  return 'en';
}

/**
 * Only returns respectful address ('அண்ணா' or 'அக்கா') if the shopkeeper themselves used it.
 */
export function detectRespectfulAddress(text: string): 'அண்ணா' | 'அக்கா' | null {
  if (/அக்கா|\bakka\b/i.test(text)) return 'அக்கா';
  if (/அண்ணா|\banna\b/i.test(text)) return 'அண்ணா';
  return null;
}
