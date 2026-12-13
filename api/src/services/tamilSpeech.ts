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

const UPI_PAYMENT_RE =
  /(?:யூபிஐ|யுபிஐ|ஜி\s*பே|ஜிபே|கூகுள்\s*பே|ஃபோன்\s*பே|போன்\s*பே|பேடிஎம்|ஆன்லைன்|க்யூஆர்|यूपीआई|जीपे|गूगल\s*पे|फोन\s*पे|\b(?:upi|gpay|g\s*pay|google\s*pay|phonepe|phone\s*pe|paytm|online|qr|scan)\b)/iu;

const CASH_PAYMENT_RE =
  /(?:ரொக்கம்|ரொக்கம|ரொக்கமா|கேஷ்|காசு|கைக்காசு|பணம்|नकद|नगद|कैश|\b(?:cash|rokkam|kaasu|kasu)\b)/iu;

const CREDIT_PAYMENT_RE =
  /(?:கடன்|கடன|பற்று|கணக்கு|கணக்கில்|கணக்கில|கணக்குல|காதா|உதார்|उधार|खाता|\b(?:credit|kadan|khata|udhar|udhaar|account|later|kanakku|kanakkula)\b)/iu;

const PAYMENT_NEGATION_RE =
  /(?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|அல்ல|नहीं|नही|मत|\b(?:illa|illai|ille|vendam|vendaam|venam|venaam|no|not|dont|don't|nahi|nahin|mat)\b)/iu;

const PAYMENT_REMAINDER_RE =
  /(?:மீதி|மிச்சம்|பாக்கி|बाकी|\b(?:meedhi|medi|micham|mitcham|baaki|baki|balance|remaining|rest)\b)/iu;

export interface ResolveSpokenPaymentOptions {
  allowCredit: boolean;
  billTotalPaise?: number;
  openingBalancePaise?: number;
  hasCustomer?: boolean;
}

export type SpokenPaymentResolution =
  | { kind: 'none' }
  | {
      kind: 'clarify';
      reason: 'negated_only' | 'ambiguous_modes' | 'credit_needs_customer';
      negatedModes: PaymentMode[];
      mentionedModes: PaymentMode[];
    }
  | {
      kind: 'single';
      mode: PaymentMode;
      negatedModes: PaymentMode[];
    }
  | {
      kind: 'split_unsupported';
      paidCashPaise: number;
      paidUpiPaise: number;
      paidTotalPaise: number;
      creditRemainder: boolean;
      billTotalPaise: number;
      openingBalancePaise: number;
      totalPayablePaise: number;
      remainingDuePaise: number;
      missingCustomer: boolean;
    };

function splitPaymentClauses(rawNormalized: string): string[] {
  const base = rawNormalized
    .replace(
      /\s+(?=(?:மீதி|மிச்சம்|பாக்கி|बाकी|meedhi|medi|micham|mitcham|baaki|baki|balance|remaining|rest)\b)/giu,
      ' , '
    )
    .replace(
      /((?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|அல்ல|नहीं|नही|मत|\b(?:illa|illai|ille|vendam|vendaam|venam|venaam|no|not|nahi|nahin|mat)\b))\s+(?=\S)/giu,
      '$1 , '
    );
  return base
    .split(/[,;.\n|]+/g)
    .map((p) => p.trim())
    .filter(Boolean);
}

function detectModesInPaymentClause(clause: string): PaymentMode[] {
  const found: Array<{ mode: PaymentMode; idx: number }> = [];
  const upiM = UPI_PAYMENT_RE.exec(clause);
  if (upiM) found.push({ mode: 'upi', idx: upiM.index });
  const cashM = CASH_PAYMENT_RE.exec(clause);
  if (cashM) found.push({ mode: 'cash', idx: cashM.index });
  const creditM = CREDIT_PAYMENT_RE.exec(clause);
  if (creditM) found.push({ mode: 'credit', idx: creditM.index });
  found.sort((a, b) => a.idx - b.idx);
  return found.map((f) => f.mode);
}

/**
 * Deterministic payment resolver with negated-mode handling and paise-exact split/partial detection.
 */
export function resolveSpokenPayment(
  transcript: string,
  options: ResolveSpokenPaymentOptions
): SpokenPaymentResolution {
  const clean = normalizeIndicDigitsAndUnicode(transcript).trim();
  if (!clean) return { kind: 'none' };

  const clauses = splitPaymentClauses(clean);
  const negatedModes = new Set<PaymentMode>();
  const positiveModes = new Set<PaymentMode>();
  const mentionedModes = new Set<PaymentMode>();

  let paidCashPaise = 0;
  let paidUpiPaise = 0;
  let hasCreditRemainder = false;
  let hasExplicitPaidAmount = false;

  for (const clause of clauses) {
    const modes = detectModesInPaymentClause(clause);
    const isNegated = PAYMENT_NEGATION_RE.test(clause);
    const isRemainder = PAYMENT_REMAINDER_RE.test(clause);
    const amountInr = parseSpokenRupeeAmount(clause);
    const amountPaise = amountInr && amountInr > 0 ? Math.round(amountInr * 100) : null;

    for (const m of modes) mentionedModes.add(m);

    if (isNegated) {
      for (const m of modes) negatedModes.add(m);
      continue;
    }

    if (isRemainder && (modes.includes('credit') || modes.length === 0)) {
      hasCreditRemainder = true;
      if (modes.includes('credit')) positiveModes.add('credit');
      continue;
    }

    if (modes.length === 1) {
      const mode = modes[0];
      positiveModes.add(mode);
      if (amountPaise && amountPaise > 0) {
        if (mode === 'cash') {
          paidCashPaise += amountPaise;
          hasExplicitPaidAmount = true;
        } else if (mode === 'upi') {
          paidUpiPaise += amountPaise;
          hasExplicitPaidAmount = true;
        }
      }
    } else if (modes.length > 1) {
      for (const mode of modes) positiveModes.add(mode);
      const allNums = Array.from(clause.matchAll(/(\d{1,6}(?:\.\d{1,2})?)/g)).map((m) =>
        Math.round(Number(m[1]) * 100)
      );
      if (allNums.length >= 2) {
        modes.forEach((mode, idx) => {
          const val = allNums[idx];
          if (!val || val <= 0) return;
          if (mode === 'cash') {
            paidCashPaise += val;
            hasExplicitPaidAmount = true;
          } else if (mode === 'upi') {
            paidUpiPaise += val;
            hasExplicitPaidAmount = true;
          }
        });
      }
    }
  }

  const billTotalPaise = Math.max(0, Math.round(options.billTotalPaise ?? 0));
  const openingBalancePaise = Math.max(0, Math.round(options.openingBalancePaise ?? 0));
  const totalPayablePaise = openingBalancePaise + billTotalPaise;
  const paidTotalPaise = paidCashPaise + paidUpiPaise;

  const isSplitOrPartial =
    positiveModes.size > 1 ||
    (hasCreditRemainder && (positiveModes.has('cash') || positiveModes.has('upi') || paidTotalPaise > 0)) ||
    (hasExplicitPaidAmount &&
      paidTotalPaise > 0 &&
      ((billTotalPaise > 0 && paidTotalPaise < billTotalPaise) ||
        (totalPayablePaise > 0 && paidTotalPaise < totalPayablePaise && openingBalancePaise > 0)));

  if (isSplitOrPartial) {
    const remainingDuePaise = Math.max(0, totalPayablePaise - paidTotalPaise);
    const creditRemainder =
      hasCreditRemainder ||
      positiveModes.has('credit') ||
      (totalPayablePaise > 0 && paidTotalPaise < totalPayablePaise);
    return {
      kind: 'split_unsupported',
      paidCashPaise,
      paidUpiPaise,
      paidTotalPaise,
      creditRemainder,
      billTotalPaise,
      openingBalancePaise,
      totalPayablePaise,
      remainingDuePaise,
      missingCustomer: creditRemainder && !options.hasCustomer,
    };
  }

  if (positiveModes.size === 1) {
    const [mode] = Array.from(positiveModes);
    if (mode === 'credit' && !options.allowCredit) {
      return {
        kind: 'clarify',
        reason: 'credit_needs_customer',
        negatedModes: Array.from(negatedModes),
        mentionedModes: Array.from(mentionedModes),
      };
    }
    return { kind: 'single', mode, negatedModes: Array.from(negatedModes) };
  }

  if (negatedModes.size > 0) {
    return {
      kind: 'clarify',
      reason: 'negated_only',
      negatedModes: Array.from(negatedModes),
      mentionedModes: Array.from(mentionedModes),
    };
  }

  return { kind: 'none' };
}

/**
 * Deterministic application-controlled spoken payment-mode matcher.
 * Delegates to resolveSpokenPayment so negated and split phrases never mis-resolve.
 */
export function matchSpokenPaymentMode(
  transcript: string,
  allowCredit = false
): PaymentMode | null {
  const res = resolveSpokenPayment(transcript, { allowCredit });
  return res.kind === 'single' ? res.mode : null;
}

export type SpokenApprovalDecision = 'approve' | 'reject' | 'unclear';

const SERVER_APPROVAL_REJECT_RE =
  /(?:வேண்டாம்|வேணாம்|இல்லை|இல்ல|நிறுத்து|நிறுத்துங்க|ரத்து|விட்டுடு|மாற்று|மாத்து|மாத்துங்க|ஆனா|ஆனால்|தவறு|தப்பு|குறை|குறைங்க|நீக்கு|நீக்குங்க|கேன்சல்|नहीं|नही|मत|रुको|रुक|कैंसल|बदलो|बदल|हटाओ|गलत|कम|लेकिन|\b(?:no|nope|cancel|stop|dont|don't|wait|wrong|change|edit|modify|update|remove|delete|reduce|less|more|instead|but|aana|aanaa|anaa|venda|vendam|vendaam|vena|venam|venaam|illa|illai|ille|maathu|mathu|maathunga|mathunga|maattru|niruthu|niruththu|rathu|rattu|thappu|thavaru|nahi|nahin|mat|ruko|galat|badlo|hatao|quantity|qty|weight|price|rate)\b)/iu;

const SERVER_CORE_AFFIRMATIVES = new Set([
  'ஆமா',
  'ஆமாம்',
  'ஆமாங்க',
  'ஆம்',
  'சரி',
  'சரிங்க',
  'சேமி',
  'சேமிங்க',
  'சேமித்துடு',
  'சேமிச்சிடு',
  'சேமிச்சிடுங்க',
  'சேமிச்சிரு',
  'சேமிச்சுரு',
  'சேமிச்சிருங்க',
  'சேமிச்சுக்கோ',
  'சேமிக்கவும்',
  'சேமிக்கலாம்',
  'சேமிக்கவா',
  'உறுதி',
  'போடு',
  'போடுங்க',
  'ஓகே',
  'हाँ',
  'हां',
  'ठीक',
  'सेव',
  'yes',
  'yeah',
  'yep',
  'ok',
  'okay',
  'save',
  'confirm',
  'done',
  'aam',
  'aama',
  'aamam',
  'aamaam',
  'aamanga',
  'sari',
  'seri',
  'saringa',
  'seringa',
  'semi',
  'seminga',
  'semichidu',
  'semithudu',
  'samichuru',
  'samichiru',
  'semichuru',
  'semichiru',
  'samichidunga',
  'semichidunga',
  'samichu',
  'semichu',
  'semikava',
  'semikkava',
  'seivunga',
  'podu',
  'podunga',
  'ha',
  'haan',
  'theek',
  'thik',
]);

const SERVER_AFFIRMATIVE_FILLERS = new Set([
  'anna',
  'akka',
  'ji',
  'sir',
  'please',
  'panna',
  'pannu',
  'pannunga',
  'hai',
  'he',
  'அண்ணா',
  'அக்கா',
  'பண்ணு',
  'பண்ணுங்க',
  'செய்யுங்க',
  'செய்',
  'जी',
  // Payment mode words paired with explicit save ("UPI samichuru", "cash save")
  'upi',
  'gpay',
  'cash',
  'rokkam',
  'யூபிஐ',
  'யுபிஐ',
  'ஜிபே',
  'ரொக்கம்',
]);

/**
 * Application-controlled voice approval matcher.
 * Used ONLY while ConfirmSheet is open for the exact draft version.
 * Rejections and corrections always take priority; approval requires a standalone affirmative.
 */
export function matchSpokenApproval(transcript: string): SpokenApprovalDecision {
  const clean = normalizeIndicDigitsAndUnicode(transcript)
    .trim()
    .toLowerCase()
    .replace(/[.,!?।\-–—:;/()"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return 'unclear';

  if (SERVER_APPROVAL_REJECT_RE.test(clean)) {
    return 'reject';
  }

  const tokens = clean.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) {
    return 'unclear';
  }

  let hasCore = false;
  for (const tok of tokens) {
    if (SERVER_CORE_AFFIRMATIVES.has(tok)) {
      hasCore = true;
    } else if (!SERVER_AFFIRMATIVE_FILLERS.has(tok)) {
      return 'unclear';
    }
  }

  return hasCore ? 'approve' : 'unclear';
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
