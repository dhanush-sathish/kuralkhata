/**
 * Pure Tamil speech helper, number/currency verbalizer, Tamil-only output validator,
 * and deterministic voice command matchers for KuralKhata Live mode.
 *
 * Non-negotiable rules:
 *  - Every helper reply emitted by KuralKhata MUST be pure Tamil script (ZERO Latin letters [A-Za-z]).
 *  - Units, payment modes, and numbers are spoken in natural counter Tamil words.
 *  - Pure code with zero network/DB side effects so it is 100% unit-testable.
 */

import type { PaymentMode } from '../types.js';
import { normalizeIndicDigitsAndUnicode } from './scriptNormalizer.js';

const UNITS_TA = [
  'பூஜ்யம்',
  'ஒன்று',
  'இரண்டு',
  'மூன்று',
  'நான்கு',
  'ஐந்து',
  'ஆறு',
  'ஏழு',
  'எட்டு',
  'ஒன்பது',
];

const TEENS_TA = [
  'பத்து',
  'பதினொன்று',
  'பன்னிரண்டு',
  'பதின்மூன்று',
  'பதினான்கு',
  'பதினைந்து',
  'பதினாறு',
  'பதினேழு',
  'பதினெட்டு',
  'பத்தொன்பது',
];

const TENS_EXACT_TA: Record<number, string> = {
  10: 'பத்து',
  20: 'இருபது',
  30: 'முப்பது',
  40: 'நாற்பது',
  50: 'ஐம்பது',
  60: 'அறுபது',
  70: 'எழுபது',
  80: 'எண்பது',
  90: 'தொண்ணூறு',
};

const TENS_PREFIX_TA: Record<number, string> = {
  20: 'இருபத்து',
  30: 'முப்பத்து',
  40: 'நாற்பத்து',
  50: 'ஐம்பத்து',
  60: 'அறுபத்து',
  70: 'எழுபத்து',
  80: 'எண்பத்து',
  90: 'தொண்ணூற்று',
};

const HUNDREDS_EXACT_TA: Record<number, string> = {
  1: 'நூறு',
  2: 'இருநூறு',
  3: 'முன்னூறு',
  4: 'நானூறு',
  5: 'ஐநூறு',
  6: 'அறுநூறு',
  7: 'எழுநூறு',
  8: 'எண்ணூறு',
  9: 'தொள்ளாயிரம்',
};

const HUNDREDS_PREFIX_TA: Record<number, string> = {
  1: 'நூற்று',
  2: 'இருநூற்று',
  3: 'முன்னூற்று',
  4: 'நானூற்று',
  5: 'ஐநூற்று',
  6: 'அறுநூற்று',
  7: 'எழுநூற்று',
  8: 'எண்ணூற்று',
  9: 'தொள்ளாயிரத்து',
};

const THOUSANDS_EXACT_TA: Record<number, string> = {
  1: 'ஆயிரம்',
  2: 'இரண்டாயிரம்',
  3: 'மூவாயிரம்',
  4: 'நான்காயிரம்',
  5: 'ஐந்தாயிரம்',
  6: 'ஆறாயிரம்',
  7: 'ஏழாயிரம்',
  8: 'எட்டாயிரம்',
  9: 'ஒன்பதாயிரம்',
};

const THOUSANDS_PREFIX_TA: Record<number, string> = {
  1: 'ஆயிரத்து',
  2: 'இரண்டாயிரத்து',
  3: 'மூவாயிரத்து',
  4: 'நான்காயிரத்து',
  5: 'ஐந்தாயிரத்து',
  6: 'ஆறாயிரத்து',
  7: 'ஏழாயிரத்து',
  8: 'எட்டாயிரத்து',
  9: 'ஒன்பதாயிரத்து',
};

function integerToTamilWords(n: number): string {
  const safe = Math.floor(Math.abs(n));
  if (safe === 0) return UNITS_TA[0];
  if (safe < 10) return UNITS_TA[safe];
  if (safe < 20) return TEENS_TA[safe - 10];
  if (safe < 100) {
    const tens = Math.floor(safe / 10) * 10;
    const rem = safe % 10;
    if (rem === 0) return TENS_EXACT_TA[tens];
    return `${TENS_PREFIX_TA[tens]} ${UNITS_TA[rem]}`;
  }
  if (safe < 1000) {
    const hundreds = Math.floor(safe / 100);
    const rem = safe % 100;
    if (rem === 0) return HUNDREDS_EXACT_TA[hundreds];
    return `${HUNDREDS_PREFIX_TA[hundreds]} ${integerToTamilWords(rem)}`;
  }
  if (safe < 100000) {
    const thousands = Math.floor(safe / 1000);
    const rem = safe % 1000;
    if (thousands < 10) {
      if (rem === 0) return THOUSANDS_EXACT_TA[thousands];
      return `${THOUSANDS_PREFIX_TA[thousands]} ${integerToTamilWords(rem)}`;
    }
    const lead = integerToTamilWords(thousands);
    if (rem === 0) return `${lead} ஆயிரம்`;
    return `${lead} ஆயிரத்து ${integerToTamilWords(rem)}`;
  }
  const lakhs = Math.floor(safe / 100000);
  const rem = safe % 100000;
  const lakhWord = lakhs === 1 ? 'ஒரு லட்சம்' : `${integerToTamilWords(lakhs)} லட்சம்`;
  if (rem === 0) return lakhWord;
  return `${lakhs === 1 ? 'ஒரு லட்சத்து' : `${integerToTamilWords(lakhs)} லட்சத்து`} ${integerToTamilWords(rem)}`;
}

/**
 * Converts a non-negative number (including common shop fractions 0.25, 0.5, 0.75, 1.5, 2.5)
 * to natural spoken Tamil words with zero digits or Latin letters.
 */
export function numberToTamilWords(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'பூஜ்யம்';
  const rounded = Math.round(value * 100) / 100;
  const whole = Math.floor(rounded);
  const frac = Math.round((rounded - whole) * 100);

  if (frac === 0) return integerToTamilWords(whole);
  if (whole === 0 && frac === 25) return 'கால்';
  if (whole === 0 && frac === 50) return 'அரை';
  if (whole === 0 && frac === 75) return 'முக்கால்';
  if (whole === 1 && frac === 50) return 'ஒன்றரை';
  if (whole === 2 && frac === 50) return 'இரண்டரை';
  if (whole === 3 && frac === 50) return 'மூன்றரை';
  if (whole === 4 && frac === 50) return 'நான்கரை';
  if (whole === 5 && frac === 50) return 'ஐந்தரை';
  if (frac === 50) return `${integerToTamilWords(whole)} அரை`;
  if (frac === 25) return `${integerToTamilWords(whole)} கால்`;
  if (frac === 75) return `${integerToTamilWords(whole)} முக்கால்`;

  return `${integerToTamilWords(whole)} புள்ளி ${integerToTamilWords(frac)}`;
}

/**
 * Converts integer paise to spoken Tamil rupees (e.g. 6000 -> "அறுபது ரூபாய்", 12000 -> "நூற்று இருபது ரூபாய்").
 */
export function paiseToTamilRupees(paise: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(paise) ? paise : 0));
  const wholeRupees = Math.floor(safe / 100);
  const remPaise = safe % 100;
  if (remPaise === 0) {
    return `${integerToTamilWords(wholeRupees)} ரூபாய்`;
  }
  if (wholeRupees === 0) {
    return `${integerToTamilWords(remPaise)} பைசா`;
  }
  return `${integerToTamilWords(wholeRupees)} ரூபாய் ${integerToTamilWords(remPaise)} பைசா`;
}

export function unitToTamilWord(unit: string): string {
  const clean = (unit || '').trim().toLowerCase();
  switch (clean) {
    case 'kg':
    case 'kilo':
    case 'kilogram':
      return 'கிலோ';
    case 'g':
    case 'gm':
    case 'gram':
    case 'grams':
      return 'கிராம்';
    case 'litre':
    case 'liter':
    case 'l':
    case 'ltr':
      return 'லிட்டர்';
    case 'ml':
    case 'millilitre':
    case 'milliliter':
      return 'மில்லி';
    case 'packet':
    case 'pack':
    case 'pkt':
      return 'பாக்கெட்';
    case 'bottle':
      return 'பாட்டில்';
    case 'dozen':
      return 'டஜன்';
    case 'bag':
      return 'மூட்டை';
    case 'piece':
    case 'pcs':
    case 'unit':
    default:
      return 'பீஸ்';
  }
}

export function paymentModeToTamilWord(mode: PaymentMode): string {
  if (mode === 'upi') return 'யூபிஐ';
  if (mode === 'credit') return 'கடன்';
  return 'ரொக்கம்';
}

export function formatTamilQuantityPhrase(qty: number, unit: string): string {
  const unitTa = unitToTamilWord(unit);
  if (qty === 1) return `ஒரு ${unitTa}`;
  return `${numberToTamilWords(qty)} ${unitTa}`;
}

export interface TamilOnlyValidationResult {
  ok: boolean;
  latinMatches: string[];
  digitMatches: string[];
}

/**
 * Validates that a helper reply transcript contains ZERO Latin letters ([A-Za-z]).
 * Also reports any ASCII digits separately for diagnostics.
 */
export function assertTamilOnlyTranscript(text: string): TamilOnlyValidationResult {
  const latinMatches = text.match(/[A-Za-z]+/g) ?? [];
  const digitMatches = text.match(/[0-9]+/g) ?? [];
  return {
    ok: latinMatches.length === 0,
    latinMatches,
    digitMatches,
  };
}

/**
 * Strips Latin words from a dynamic item/customer display label if we must speak it in pure Tamil.
 * Prefers `nameTa` if it contains Tamil script; falls back to generic Tamil noun ("இந்தப் பொருள்").
 */
export function safeTamilSpokenLabel(nameTa?: string | null, fallbackTa = 'இந்தப் பொருள்'): string {
  const raw = (nameTa || '').trim();
  if (raw && !/[A-Za-z]/.test(raw)) {
    return raw;
  }
  const stripped = raw.replace(/[A-Za-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped || fallbackTa;
}

/**
 * Canonical Tamil-only phrase bank matching KuralKhata counter speech rules.
 * Every returned string is guaranteed to contain zero Latin letters.
 */
export const TAMIL_PHRASE_BANK = {
  askNewProductPrice(productNameTa: string, unit: string): string {
    const label = safeTamilSpokenLabel(productNameTa);
    const unitTa = unitToTamilWord(unit);
    return `இது புதிய பொருள். ${label}, ஒரு ${unitTa} விலை எவ்வளவு?`;
  },
  askPriceAgain(productNameTa: string): string {
    const label = safeTamilSpokenLabel(productNameTa);
    return `${label} விலை சொல்லுங்கள், அப்போதுதான் சேர்க்க முடியும்.`;
  },
  confirmProductLearned(productNameTa: string, unit: string, pricePaise: number): string {
    const label = safeTamilSpokenLabel(productNameTa);
    const unitTa = unitToTamilWord(unit);
    return `${label}, ${unitTa} ${paiseToTamilRupees(pricePaise)}. சேர்த்துவிட்டேன்.`;
  },
  confirmPriceUpdated(productNameTa: string, unit: string, pricePaise: number): string {
    const label = safeTamilSpokenLabel(productNameTa);
    const unitTa = unitToTamilWord(unit);
    return `சரி, ${label} ${unitTa} ${paiseToTamilRupees(pricePaise)} என மாற்றினேன்.`;
  },
  askUnitMismatch(productNameTa: string, catalogUnit: string, spokenUnit: string): string {
    const label = safeTamilSpokenLabel(productNameTa);
    return `${label} ${unitToTamilWord(catalogUnit)} கணக்கில் உள்ளது. ${unitToTamilWord(spokenUnit)} விலை எவ்வளவு?`;
  },
  askDuplicateClarification(existingNameTa: string, spokenLabelTa: string): string {
    const existing = safeTamilSpokenLabel(existingNameTa);
    const spoken = safeTamilSpokenLabel(spokenLabelTa);
    return `${existing} வேண்டும்மா, அல்லது புதிய பொருள் ${spoken} சேர்க்கவா?`;
  },
  askPaymentMethod(totalPaise: number, offerCredit = false): string {
    const totalTa = paiseToTamilRupees(totalPaise);
    if (offerCredit) {
      return `மொத்தம் ${totalTa}. ரொக்கமா, யூபிஐயா, கடனா?`;
    }
    return `மொத்தம் ${totalTa}. ரொக்கமா, யூபிஐயா?`;
  },
  askSaveConfirmation(totalPaise: number, mode: PaymentMode, customerNameTa?: string | null): string {
    const totalTa = paiseToTamilRupees(totalPaise);
    const modeTa = paymentModeToTamilWord(mode);
    if (mode === 'credit' && customerNameTa) {
      const cust = safeTamilSpokenLabel(customerNameTa, 'வாடிக்கையாளர்');
      return `${cust} கணக்கில் ${totalTa}, ${modeTa}. சேமிக்கவா?`;
    }
    return `${totalTa}, ${modeTa}. சேமிக்கவா?`;
  },
  repeatSaveConfirmation(): string {
    return 'சேமிக்கவா?';
  },
  askTapSaveFallback(): string {
    return 'தெளிவாக இல்லை. திரையில் சேமி பொத்தானை அழுத்தவும்.';
  },
  saved(): string {
    return 'சேமிக்கப்பட்டது.';
  },
  cancelled(): string {
    return 'சரி, விட்டுவிட்டேன்.';
  },
  pendingUnknown(): string {
    return 'நிலுவையில் உள்ளது. சிறிது நேரத்தில் சரிபார்க்கவும்.';
  },
  dbOffline(): string {
    return 'தரவுத்தளம் இணைப்பில் இல்லை. இப்போது சேமிக்க முடியாது.';
  },
  askWhichCustomerStreet(candidates: Array<{ name_ta: string; area: string }>): string {
    const labels = candidates
      .slice(0, 3)
      .map((c) => safeTamilSpokenLabel(c.name_ta, 'வாடிக்கையாளர்'))
      .join(', ');
    return `எந்த தெரு ${labels}?`;
  },
  stateCustomerBalance(nameTa: string, balancePaise: number): string {
    const label = safeTamilSpokenLabel(nameTa, 'வாடிக்கையாளர்');
    return `${label} பாக்கி ${paiseToTamilRupees(balancePaise)}.`;
  },
} as const;

/**
 * Deterministic application-controlled spoken payment-mode matcher.
 * Matches Tamil, Tanglish, Hindi, and English payment phrases.
 */
export function matchSpokenPaymentMode(
  transcript: string,
  allowCredit = false
): PaymentMode | null {
  const clean = normalizeIndicDigitsAndUnicode(transcript).trim().toLowerCase();
  if (!clean) return null;

  // UPI
  if (
    /(?:யூபிஐ|யுபிஐ|ஜிபே|ஜி\s*பே|போன்பே|பேடிஎம்|ஆன்லைன்|\bupi\b|\bgpay\b|g\s*pay|google\s*pay|phonepe|phone\s*pe|paytm|\bonline\b|यूपीआई|जीपे|गूगल\s*पे)/i.test(
      clean
    )
  ) {
    return 'upi';
  }

  // Cash
  if (
    /(?:ரொக்கம்|ரொக்கமா|காசு|கேஷ்|பணம்|\bcash\b|\bkaasu\b|\brokkam\b|नकद|कैश|नगद)/i.test(clean)
  ) {
    return 'cash';
  }

  // Credit / Khata (only if caller allows credit or customer/khata was explicitly mentioned)
  if (
    allowCredit &&
    /(?:கடன்|கணக்கு|கணக்கில்|கணக்கில|காதா|\bcredit\b|\bkhata\b|\bkadan\b|\baccount\b|उधार|खाता)/i.test(
      clean
    )
  ) {
    return 'credit';
  }

  return null;
}

export type SpokenApprovalDecision = 'approve' | 'reject' | 'unclear';

/**
 * Application-controlled voice approval matcher.
 * Used ONLY while ConfirmSheet is open for the exact draft version.
 * Rejects negatives first so "ஆமா வேண்டாம்" never approves!
 */
export function matchSpokenApproval(transcript: string): SpokenApprovalDecision {
  const clean = normalizeIndicDigitsAndUnicode(transcript)
    .trim()
    .toLowerCase()
    .replace(/[.,!?।]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return 'unclear';

  // Rejections ALWAYS win if present anywhere in the utterance
  if (
    /(?:வேண்டாம்|வேணாம்|இல்லை|இல்ல|நிறுத்து|நிறுத்துங்க|ரத்து|மாற்று|மாத்து|\bno\b|\bnope\b|\bcancel\b|\bstop\b|\bwait\b|\bvendam\b|\bvenaam\b|\billa\b|\billai\b|नहीं|मत|रुको|कैंसल)/i.test(
      clean
    )
  ) {
    return 'reject';
  }

  // Deliberate affirmatives
  if (
    /(?:^|\s)(?:ஆமா|ஆமாம்|ஆம்|சரி|சரிங்க|சேமி|சேமிங்க|சேமிச்சிடு|உறுதி|போடு|போடுங்க|ஓகே|ok|okay|yes|save|confirm|aama|aamam|aam|sari|seri|ha|haan|हाँ|हां|ठीक)(?:\s|$)/i.test(
      clean
    )
  ) {
    return 'approve';
  }

  return 'unclear';
}

/**
 * Checks whether the shopkeeper asked for the total / to finish the bill.
 */
export function isTotalOrFinishCommand(transcript: string): boolean {
  const clean = normalizeIndicDigitsAndUnicode(transcript).trim().toLowerCase();
  if (!clean) return false;
  return /(?:மொத்தம்|எவ்வளவு|முடிச்சிடு|முடிச்சிரு|முடிஞ்சுது|பில்\s*போடு|bill\s*போடு|பில்லு|total|finish|done|bill\s*please|कुल\s*कितना|बिल\s*बनाओ|motham|evvalavu|mudichidu)/i.test(
    clean
  );
}

const SPOKEN_NUMBER_WORDS: Array<[RegExp, number]> = [
  [/(?:ஆயிரம்|\bthousand\b|हजार|हज़ार)/i, 1000],
  [/(?:ஐநூறு|five\s*hundred|पांच\s*सौ|पाँच\s*सौ)/i, 500],
  [/(?:நானூறு|four\s*hundred|चार\s*सौ)/i, 400],
  [/(?:முன்னூறு|three\s*hundred|तीन\s*सौ)/i, 300],
  [/(?:இருநூறு|two\s*hundred|दो\s*सौ)/i, 200],
  [/(?:நூற்று\s*ஐம்பது|one\s*fifty|150|डेढ़\s*सौ)/i, 150],
  [/(?:நூற்று\s*இருபது|one\s*twenty|120)/i, 120],
  [/(?:நூறு|\bhundred\b|सौ)/i, 100],
  [/(?:தொண்ணூறு|\bninety\b|नब्बे)/i, 90],
  [/(?:எண்பது|\beighty\b|अस्सी)/i, 80],
  [/(?:எழுபத்து\s*ஐந்து|seventy\s*five|पचहत्तर)/i, 75],
  [/(?:எழுபது|\bseventy\b|सत्तर)/i, 70],
  [/(?:அறுபத்து\s*ஐந்து|sixty\s*five|पैंसठ)/i, 65],
  [/(?:அறுபது|\bsixty\b|साठ)/i, 60],
  [/(?:ஐம்பத்து\s*ஐந்து|fifty\s*five|पचपन)/i, 55],
  [/(?:ஐம்பது|\bfifty\b|पचास)/i, 50],
  [/(?:நாற்பத்து\s*ஐந்து|forty\s*five|पैंतालीस)/i, 45],
  [/(?:நாற்பது|\bforty\b|चालीस)/i, 40],
  [/(?:முப்பத்து\s*ஐந்து|thirty\s*five|पैंतीस)/i, 35],
  [/(?:முப்பது|\bthirty\b|तीस)/i, 30],
  [/(?:இருபத்து\s*ஐந்து|twenty\s*five|पच्चीस)/i, 25],
  [/(?:இருபது|\btwenty\b|बीस)/i, 20],
  [/(?:பதினைந்து|\bfifteen\b|पंद्रह)/i, 15],
  [/(?:பன்னிரண்டு|\btwelve\b|बारह)/i, 12],
  [/(?:பத்து|\bten\b|दस)/i, 10],
];

/**
 * Extracts a positive rupee price spoken in Tamil, Hindi, English, or digits.
 */
export function parseSpokenRupeeAmount(transcript: string): number | null {
  const norm = normalizeIndicDigitsAndUnicode(transcript).trim();
  if (!norm) return null;

  const digitMatch = norm.match(/\b(\d{1,5}(?:\.\d{1,2})?)\b/);
  if (digitMatch) {
    const val = Number(digitMatch[1]);
    if (Number.isFinite(val) && val > 0 && val <= 100_000) {
      return val;
    }
  }

  for (const [rx, val] of SPOKEN_NUMBER_WORDS) {
    if (rx.test(norm)) return val;
  }

  return null;
}
