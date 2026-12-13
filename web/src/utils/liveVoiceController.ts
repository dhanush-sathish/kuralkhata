import type { PaymentMode } from '../types';

export type FlowStage =
  | 'idle'
  | 'listening'
  | 'understanding'
  | 'review'
  | 'saving'
  | 'saved'
  | 'pending_unknown';

export const TAMIL_FLOW_STATUS: Record<FlowStage, string> = {
  idle: 'தயார்',
  listening: 'கேட்கிறேன்',
  understanding: 'புரிந்துகொள்கிறேன்',
  review: 'சரிபார்க்கவும்',
  saving: 'சேமிக்கிறேன்',
  saved: 'சேமிக்கப்பட்டது',
  pending_unknown: 'நிலுவையில்',
};

export function getTamilFlowStatus(stage: FlowStage): string {
  return TAMIL_FLOW_STATUS[stage];
}

export function hasLatinLetters(text: string): boolean {
  return /[A-Za-z]/.test(text);
}

function normalizeIndicDigits(input: string): string {
  const map: Record<string, string> = {
    '०': '0',
    '१': '1',
    '२': '2',
    '३': '3',
    '४': '4',
    '५': '5',
    '६': '6',
    '७': '7',
    '८': '8',
    '९': '9',
    '௦': '0',
    '௧': '1',
    '௨': '2',
    '௩': '3',
    '௪': '4',
    '௫': '5',
    '௬': '6',
    '௭': '7',
    '௮': '8',
    '௯': '9',
  };
  return (input || '').replace(/[०-९௦-௯]/g, (ch) => map[ch] ?? ch);
}

function formatPaiseShort(paise: number): string {
  const safe = Math.max(0, Math.round(paise));
  return safe % 100 === 0 ? String(safe / 100) : (safe / 100).toFixed(2);
}

const UPI_RE =
  /(?:யூபிஐ|யுபிஐ|ஜி\s*பே|ஜிபே|கூகுள்\s*பே|ஃபோன்\s*பே|போன்\s*பே|ஆன்லைன்|க்யூஆர்|यूपीआई|जीपे|गूगल\s*पे|फोन\s*पे|\b(?:upi|gpay|g\s*pay|google\s*pay|phonepe|phone\s*pe|paytm|online|qr|scan)\b)/iu;

const CASH_RE =
  /(?:ரொக்கம்|ரொக்கம|ரொக்கமா|கேஷ்|காசு|கைக்காசு|பணம்|नकद|नगद|कैश|\b(?:cash|rokkam|kaasu|kasu)\b)/iu;

const CREDIT_RE =
  /(?:கடன்|கடன|பற்று|கணக்குல|கணக்கில்|கணக்கில|காதா|உதார்|उधार|खाता|\b(?:credit|kadan|khata|udhar|udhaar|account|later|kanakku|kanakkula)\b)/iu;

const NEGATION_RE =
  /(?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|அல்ல|नहीं|नही|मत|\b(?:illa|illai|ille|vendam|vendaam|venam|venaam|no|not|dont|don't|nahi|nahin|mat)\b)/iu;

const REMAINDER_RE =
  /(?:மீதி|மிச்சம்|பாக்கி|बाकी|\b(?:meedhi|medi|micham|mitcham|baaki|baki|balance|remaining|rest)\b)/iu;

const SPOKEN_AMOUNT_WORDS: Array<[RegExp, number]> = [
  [/(?:ஆயிரம்|\bthousand\b|हजार|हज़ार)/iu, 1000],
  [/(?:ஐநூறு|\bfive\s*hundred\b|पांच\s*सौ|पाँच\s*सौ)/iu, 500],
  [/(?:நானூறு|\bfour\s*hundred\b|चार\s*सौ)/iu, 400],
  [/(?:முன்னூறு|\bthree\s*hundred\b|तीन\s*सौ)/iu, 300],
  [/(?:இருநூறு|\btwo\s*hundred\b|दो\s*सौ)/iu, 200],
  [/(?:நூற்று\s*ஐம்பது|\bone\s*fifty\b|डेढ़\s*सौ)/iu, 150],
  [/(?:நூறு|\bhundred\b|सौ)/iu, 100],
  [/(?:ஐம்பது|\bfifty\b|पचास)/iu, 50],
  [/(?:நாற்பது|\bforty\b|चालीस)/iu, 40],
  [/(?:முப்பது|\bthirty\b|तीस)/iu, 30],
  [/(?:இருபது|\btwenty\b|बीस)/iu, 20],
  [/(?:பத்து|\bten\b|दस)/iu, 10],
];

function extractClausePaise(clause: string): number | null {
  const digitMatch = clause.match(/(?:₹|rs\.?|rupees?)?\s*(\d{1,6}(?:\.\d{1,2})?)/i);
  if (digitMatch) {
    const val = Number(digitMatch[1]);
    if (Number.isFinite(val) && val > 0 && val <= 100_000) {
      return Math.round(val * 100);
    }
  }
  for (const [rx, inr] of SPOKEN_AMOUNT_WORDS) {
    if (rx.test(clause)) {
      return Math.round(inr * 100);
    }
  }
  return null;
}

function splitPaymentClauses(rawNormalized: string): string[] {
  const base = rawNormalized
    // Break before remainder keywords even without comma ("100 GPay meedhi kadan")
    .replace(
      /\s+(?=(?:மீதி|மிச்சம்|பாக்கி|बाकी|meedhi|medi|micham|mitcham|baaki|baki|balance|remaining|rest)\b)/giu,
      ' , '
    )
    // Break after a negation when another clause follows ("GPay illa cash" -> "GPay illa , cash")
    .replace(
      /((?:இல்லை|இல்ல|வேண்டாம்|வேணாம்|அல்ல|नहीं|नही|मत|\b(?:illa|illai|ille|vendam|vendaam|venam|venaam|no|not|nahi|nahin|mat)\b))\s+(?=\S)/giu,
      '$1 , '
    );

  return base
    .split(/[,;.\n|]+/g)
    .map((part) => part.trim())
    .filter(Boolean);
}

function detectModesInClause(clause: string): PaymentMode[] {
  const found: Array<{ mode: PaymentMode; idx: number }> = [];
  const upiM = UPI_RE.exec(clause);
  if (upiM) found.push({ mode: 'upi', idx: upiM.index });
  const cashM = CASH_RE.exec(clause);
  if (cashM) found.push({ mode: 'cash', idx: cashM.index });
  const creditM = CREDIT_RE.exec(clause);
  if (creditM) found.push({ mode: 'credit', idx: creditM.index });
  found.sort((a, b) => a.idx - b.idx);
  return found.map((f) => f.mode);
}

export interface ResolvePaymentOptions {
  allowCredit: boolean;
  billTotalPaise?: number;
  openingBalancePaise?: number;
  hasCustomer?: boolean;
}

export interface SplitPaymentReviewDetails {
  paidCashPaise: number;
  paidUpiPaise: number;
  paidTotalPaise: number;
  creditRemainder: boolean;
  billTotalPaise: number;
  openingBalancePaise: number;
  totalPayablePaise: number;
  remainingDuePaise: number;
  missingCustomer: boolean;
  summaryTa: string;
  summaryEn: string;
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
  | ({ kind: 'split_unsupported' } & SplitPaymentReviewDetails);

/**
 * Deterministic payment resolver supporting:
 * - Negated corrections ("GPay illa, cash" -> cash; "Cash illa, GPay" -> upi)
 * - Partial & split settlements ("100 GPay, meedhi kadan", "50 cash, 100 GPay")
 *   with exact integer-paise arithmetic and opening balance counted at most once.
 * Never silently marks a full bill paid from a single keyword inside a split/negated phrase.
 */
export function resolveSpokenPayment(
  transcript: string,
  options: ResolvePaymentOptions
): SpokenPaymentResolution {
  const normalized = normalizeIndicDigits(transcript).trim();
  if (!normalized) return { kind: 'none' };

  const clauses = splitPaymentClauses(normalized);
  const negatedModes = new Set<PaymentMode>();
  const positiveModes = new Set<PaymentMode>();
  const mentionedModes = new Set<PaymentMode>();

  let paidCashPaise = 0;
  let paidUpiPaise = 0;
  let hasCreditRemainder = false;
  let hasExplicitPaidAmount = false;

  for (const clause of clauses) {
    const modes = detectModesInClause(clause);
    const isNegated = NEGATION_RE.test(clause);
    const isRemainder = REMAINDER_RE.test(clause);
    const amountPaise = extractClausePaise(clause);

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
      if (isRemainder && mode === 'credit') {
        hasCreditRemainder = true;
      }
    } else if (modes.length > 1) {
      // Multiple positive modes inside one clause (e.g. "50 cash 100 gpay" without comma)
      for (const mode of modes) {
        positiveModes.add(mode);
      }
      // Best-effort per-mode amount extraction using order of numbers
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
      } else if (amountPaise && amountPaise > 0) {
        if (modes[0] === 'cash') {
          paidCashPaise += amountPaise;
          hasExplicitPaidAmount = true;
        } else if (modes[0] === 'upi') {
          paidUpiPaise += amountPaise;
          hasExplicitPaidAmount = true;
        }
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
    const missingCustomer = creditRemainder && !options.hasCustomer;

    const partsTa: string[] = [];
    const partsEn: string[] = [];
    if (paidCashPaise > 0) {
      partsTa.push(`ரொக்கம் ₹${formatPaiseShort(paidCashPaise)}`);
      partsEn.push(`Cash ₹${formatPaiseShort(paidCashPaise)}`);
    }
    if (paidUpiPaise > 0) {
      partsTa.push(`யூபிஐ ₹${formatPaiseShort(paidUpiPaise)}`);
      partsEn.push(`UPI ₹${formatPaiseShort(paidUpiPaise)}`);
    }
    if (creditRemainder) {
      partsTa.push(`மீதி பாக்கி ₹${formatPaiseShort(remainingDuePaise)}`);
      partsEn.push(`Remaining due ₹${formatPaiseShort(remainingDuePaise)}`);
    }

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
      missingCustomer,
      summaryTa:
        partsTa.length > 0
          ? `பகுதி/கலப்பு கட்டணம் (${partsTa.join(' + ')}) ஒரே பதிவில் ஆதரிக்கப்படவில்லை. கீழே உள்ள விருப்பத்தைத் தேர்வு செய்யவும்.`
          : 'பகுதி/கலப்பு கட்டணம் ஒரே பதிவில் ஆதரிக்கப்படவில்லை. கீழே உள்ள விருப்பத்தைத் தேர்வு செய்யவும்.',
      summaryEn:
        partsEn.length > 0
          ? `Split/partial payment (${partsEn.join(' + ')}) is not supported in a single bill entry. Choose a supported option below.`
          : 'Split/partial payment is not supported in a single bill entry. Choose a supported option below.',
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
    return {
      kind: 'single',
      mode,
      negatedModes: Array.from(negatedModes),
    };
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
 * Application-controlled payment mode matcher.
 * Delegates to resolveSpokenPayment so negated and split phrases never mis-resolve.
 */
export function matchSpokenPaymentMode(
  transcript: string,
  allowCredit: boolean
): PaymentMode | null {
  const resolved = resolveSpokenPayment(transcript, { allowCredit });
  return resolved.kind === 'single' ? resolved.mode : null;
}

export type SpokenApprovalResult = 'approve' | 'reject' | 'unclear';

const APPROVAL_REJECT_RE =
  /(?:வேண்டாம்|வேணாம்|இல்லை|இல்ல|நிறுத்து|நிறுத்துங்க|ரத்து|விட்டுடு|மாற்று|மாத்து|மாத்துங்க|ஆனா|ஆனால்|தவறு|தப்பு|குறை|குறைங்க|நீக்கு|நீக்குங்க|கேன்சல்|नहीं|नही|मत|रुको|रुक|कैंसल|बदलो|बदल|हटाओ|गलत|कम|लेकिन|\b(?:no|nope|cancel|stop|dont|don't|wait|wrong|change|edit|modify|update|remove|delete|reduce|less|more|instead|but|aana|aanaa|anaa|venda|vendam|vendaam|vena|venam|venaam|illa|illai|ille|maathu|mathu|maathunga|mathunga|maattru|niruthu|niruththu|rathu|rattu|thappu|thavaru|nahi|nahin|mat|ruko|galat|badlo|hatao|quantity|qty|weight|price|rate)\b)/iu;

const CORE_AFFIRMATIVE_TOKENS = new Set([
  // Tamil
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
  // Hindi
  'हाँ',
  'हां',
  'ठीक',
  'सेव',
  // Tanglish & English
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

const AFFIRMATIVE_FILLER_TOKENS = new Set([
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

const EXPLICIT_SAVE_VERB_RE =
  /(?:சேமி|சேமிங்க|சேமிச்சிடு|சேமிச்சிரு|சேமிச்சுரு|சேமித்துடு|சேமிக்கவும்|போடு|போடுங்க|सेव|\b(?:save|confirm|semi|seminga|semichidu|semithudu|samichuru|samichiru|semichuru|semichiru|samichidunga|semichidunga|samichu|semichu|podu|podunga)\b)/iu;

export function hasExplicitSaveCommand(transcript: string): boolean {
  const clean = normalizeIndicDigits(transcript).trim().toLowerCase();
  if (!clean) return false;
  if (APPROVAL_REJECT_RE.test(clean) || NEGATION_RE.test(clean)) return false;
  return EXPLICIT_SAVE_VERB_RE.test(clean);
}

/**
 * Application-controlled voice approval matcher for an open confirmation sheet.
 * - Tamil, Tanglish, Hindi, and English negations/corrections ALWAYS take priority.
 * - Approval requires a clear STANDALONE affirmative (1-4 tokens, all affirmative/polite fillers).
 *   Partial or compound phrases with extra words ("sari arai kilo", "seri aana quantity maathu",
 *   "save panna vendaam") NEVER approve.
 */
export function matchSpokenApproval(transcript: string): SpokenApprovalResult {
  const clean = normalizeIndicDigits(transcript)
    .trim()
    .toLowerCase()
    .replace(/[.,!?।\-–—:;/()"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return 'unclear';

  if (APPROVAL_REJECT_RE.test(clean)) {
    return 'reject';
  }

  const tokens = clean.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) {
    return 'unclear';
  }

  let hasCoreAffirmative = false;
  for (const tok of tokens) {
    if (CORE_AFFIRMATIVE_TOKENS.has(tok)) {
      hasCoreAffirmative = true;
    } else if (!AFFIRMATIVE_FILLER_TOKENS.has(tok)) {
      return 'unclear';
    }
  }

  return hasCoreAffirmative ? 'approve' : 'unclear';
}

export function isTotalOrFinishCommand(transcript: string): boolean {
  const raw = (transcript || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  const patterns = [
    /மொத்தம்/u,
    /டோட்டல்/u,
    /முடிச்சிடு/u,
    /முடிச்சிரு/u,
    /முடிஞ்சது/u,
    /பில்\s*போடு/u,
    /பில்\s*எவ்வளவு/u,
    /கணக்கு\s*போடு/u,
    /எவ்வளவு\s*ஆச்சு/u,
    /எவ்வளவு\s*ஆயிற்று/u,
    /कुल\s*कितना/u,
    /बिल\s*बनाओ/u,
    /\b(total|bill\s*podu|bill\s*please|finish|done\s*billing|motham|moththam|mudichidu|mudinjathu)\b/i,
  ];
  return patterns.some((re) => re.test(raw) || re.test(lower));
}

export interface LiveInputTranscriptEvent {
  sessionId: number;
  utteranceId: string;
  chunk: string;
  utterance: string;
  isFinal: boolean;
  endpointReliable: boolean;
}

export interface LiveVoiceSnapshot {
  activeSessionId: number | null;
  openDraftKey: string | null;
  approvedDraftKey: string | null;
  submitLocked: boolean;
  rowCount: number;
  hasUnpriced: boolean;
  awaitingPaymentMethod: boolean;
  offerCreditOnPayment: boolean;
  hasCustomer: boolean;
  billTotalPaise: number;
  openingBalancePaise: number;
}

export type LiveVoiceDecisionEffect =
  | { effect: 'caption_only' }
  | { effect: 'ignored_stale_session' }
  | { effect: 'ignored_consumed' }
  | { effect: 'ignored_invalidated' }
  | { effect: 'ignored_draft_changed' }
  | { effect: 'ignored_locked' }
  | { effect: 'commit_draft'; draftKey: string; utteranceId: string }
  | { effect: 'cancel_draft'; utteranceId: string }
  | { effect: 'prompt_unclear'; fallbackToTap: boolean; utteranceId: string }
  | { effect: 'blocked_unpriced'; utteranceId: string }
  | { effect: 'select_payment_and_review'; mode: PaymentMode; autoCommit?: boolean; utteranceId: string }
  | { effect: 'split_payment_review'; resolution: SplitPaymentReviewDetails; utteranceId: string }
  | {
      effect: 'clarify_payment';
      reason: 'negated_only' | 'ambiguous_modes' | 'credit_needs_customer';
      utteranceId: string;
    }
  | { effect: 'ask_payment_method'; allowCredit: boolean; utteranceId: string }
  | { effect: 'noop' };

export interface LiveVoiceCoordinator {
  handleInputTranscript: (
    event: LiveInputTranscriptEvent,
    snapshot: LiveVoiceSnapshot
  ) => LiveVoiceDecisionEffect;
  consumeUtterance: (utteranceId: string | null | undefined) => boolean;
  isUtteranceConsumed: (utteranceId: string | null | undefined) => boolean;
  invalidatePendingSpeech: () => void;
  resetUnclearCount: () => void;
  getUnclearCount: () => number;
}

/**
 * Shared state coordinator for live spoken payment & approval decisions.
 * Enforces:
 * 1. Partial/incremental chunks and unreliable endpoints update captions ONLY — never commit.
 * 2. Decisions apply ONLY to the same live session and the same open draft ID/version that
 *    existed when the utterance started.
 * 3. Per-utterance consumed flag prevents double submission from provider action + transcript.
 * 4. Unclear fragments from the same utterance are counted at most once.
 * 5. Draft edits, cancel, or reconnect invalidate any in-flight utterance immediately.
 */
export function createLiveVoiceCoordinator(): LiveVoiceCoordinator {
  const utteranceBindings = new Map<string, { sessionId: number; draftKey: string | null }>();
  const consumedUtterances = new Set<string>();
  const invalidatedUtterances = new Set<string>();
  const unclearCountedUtterances = new Set<string>();
  let unclearCount = 0;

  const trimBounded = <T>(setOrMap: Set<T> | Map<string, unknown>) => {
    if (setOrMap.size > 200) {
      const firstKey = setOrMap.keys().next().value;
      if (firstKey !== undefined) {
        (setOrMap as Set<unknown>).delete(firstKey);
      }
    }
  };

  return {
    handleInputTranscript(event, snapshot): LiveVoiceDecisionEffect {
      const cleaned = (event.utterance || '').trim();
      if (!cleaned) return { effect: 'noop' };

      if (snapshot.activeSessionId !== null && event.sessionId !== snapshot.activeSessionId) {
        return { effect: 'ignored_stale_session' };
      }

      if (invalidatedUtterances.has(event.utteranceId)) {
        return { effect: 'ignored_invalidated' };
      }

      if (!utteranceBindings.has(event.utteranceId)) {
        utteranceBindings.set(event.utteranceId, {
          sessionId: event.sessionId,
          draftKey: snapshot.openDraftKey,
        });
        trimBounded(utteranceBindings);
      }

      // Incremental captions or providers without reliable user endpoint NEVER commit or resolve payment
      if (!event.isFinal || !event.endpointReliable) {
        return { effect: 'caption_only' };
      }

      if (consumedUtterances.has(event.utteranceId)) {
        return { effect: 'ignored_consumed' };
      }

      const binding = utteranceBindings.get(event.utteranceId);
      if (!binding || binding.sessionId !== event.sessionId) {
        return { effect: 'ignored_stale_session' };
      }

      // 1. Open confirmation draft review
      if (snapshot.openDraftKey) {
        if (binding.draftKey !== snapshot.openDraftKey) {
          // Speech started before this draft opened or before it was edited to a new version
          return { effect: 'ignored_draft_changed' };
        }
        if (snapshot.submitLocked || snapshot.approvedDraftKey === snapshot.openDraftKey) {
          return { effect: 'ignored_locked' };
        }

        const decision = matchSpokenApproval(cleaned);
        if (decision === 'approve') {
          consumedUtterances.add(event.utteranceId);
          trimBounded(consumedUtterances);
          unclearCount = 0;
          return {
            effect: 'commit_draft',
            draftKey: snapshot.openDraftKey,
            utteranceId: event.utteranceId,
          };
        }
        if (decision === 'reject') {
          consumedUtterances.add(event.utteranceId);
          trimBounded(consumedUtterances);
          unclearCount = 0;
          return {
            effect: 'cancel_draft',
            utteranceId: event.utteranceId,
          };
        }

        if (cleaned.length >= 2) {
          if (!unclearCountedUtterances.has(event.utteranceId)) {
            unclearCountedUtterances.add(event.utteranceId);
            trimBounded(unclearCountedUtterances);
            unclearCount += 1;
          }
          return {
            effect: 'prompt_unclear',
            fallbackToTap: unclearCount >= 2,
            utteranceId: event.utteranceId,
          };
        }
        return { effect: 'noop' };
      }

      // 2. Payment resolution on finalized utterance while bill has rows
      if (snapshot.rowCount > 0) {
        const allowCredit = snapshot.offerCreditOnPayment || snapshot.hasCustomer;
        const shouldResolvePayment =
          snapshot.awaitingPaymentMethod || isTotalOrFinishCommand(cleaned);

        if (shouldResolvePayment) {
          if (snapshot.hasUnpriced) {
            return { effect: 'blocked_unpriced', utteranceId: event.utteranceId };
          }

          const resolution = resolveSpokenPayment(cleaned, {
            allowCredit,
            billTotalPaise: snapshot.billTotalPaise,
            openingBalancePaise: snapshot.openingBalancePaise,
            hasCustomer: snapshot.hasCustomer,
          });

          if (resolution.kind === 'split_unsupported') {
            consumedUtterances.add(event.utteranceId);
            trimBounded(consumedUtterances);
            return {
              effect: 'split_payment_review',
              resolution,
              utteranceId: event.utteranceId,
            };
          }

          if (resolution.kind === 'single') {
            consumedUtterances.add(event.utteranceId);
            trimBounded(consumedUtterances);
            const autoCommit =
              (resolution.mode === 'cash' || resolution.mode === 'upi') &&
              hasExplicitSaveCommand(cleaned);
            return {
              effect: 'select_payment_and_review',
              mode: resolution.mode,
              autoCommit,
              utteranceId: event.utteranceId,
            };
          }

          if (resolution.kind === 'clarify') {
            consumedUtterances.add(event.utteranceId);
            trimBounded(consumedUtterances);
            return {
              effect: 'clarify_payment',
              reason: resolution.reason,
              utteranceId: event.utteranceId,
            };
          }

          if (!snapshot.awaitingPaymentMethod && isTotalOrFinishCommand(cleaned)) {
            consumedUtterances.add(event.utteranceId);
            trimBounded(consumedUtterances);
            return {
              effect: 'ask_payment_method',
              allowCredit,
              utteranceId: event.utteranceId,
            };
          }
        }
      }

      return { effect: 'noop' };
    },

    consumeUtterance(utteranceId) {
      if (!utteranceId) return false;
      if (consumedUtterances.has(utteranceId)) return false;
      consumedUtterances.add(utteranceId);
      trimBounded(consumedUtterances);
      return true;
    },

    isUtteranceConsumed(utteranceId) {
      if (!utteranceId) return false;
      return consumedUtterances.has(utteranceId);
    },

    invalidatePendingSpeech() {
      for (const uttId of utteranceBindings.keys()) {
        invalidatedUtterances.add(uttId);
        trimBounded(invalidatedUtterances);
      }
      utteranceBindings.clear();
      unclearCount = 0;
      unclearCountedUtterances.clear();
    },

    resetUnclearCount() {
      unclearCount = 0;
      unclearCountedUtterances.clear();
    },

    getUnclearCount() {
      return unclearCount;
    },
  };
}

export const LIVE_TAMIL_MESSAGES = {
  ready: 'நேரலை தயார். பேசத் தொடங்குங்கள்.',
  askSave: 'சேமிக்கவா?',
  askSaveFallbackTap: 'தெளிவாக இல்லை. திரையில் சேமி பொத்தானை அழுத்தவும்.',
  cancelledReview: 'சரி, விட்டுவிட்டேன்.',
  saved: 'சேமிக்கப்பட்டது.',
  saving: 'சேமிக்கிறேன்...',
  pendingUnknown: 'சேமிப்பு நிலை தெளிவாக இல்லை. மீண்டும் சரிபார்க்கவும்.',
  askPaymentCashUpi: 'ரொக்கமா, யூபிஐயா?',
  askPaymentCashUpiCredit: 'ரொக்கமா, யூபிஐயா, கடனா?',
  askCustomerForCredit: 'கடன் பதிவுக்கு வாடிக்கையாளரைத் தேர்வு செய்யவும்.',
  splitPaymentNotice:
    'பகுதி அல்லது கலப்பு கட்டணம் ஒரே பதிவில் ஆதரிக்கப்படவில்லை. கீழே உள்ள விருப்பத்தைத் தேர்வு செய்யவும்.',
  liveUnavailableFallback:
    'நேரலை இணைப்பு இப்போது இல்லை. கீழே கைமுறை உள்ளீடு பயன்படுத்தவும். உங்கள் பில் பாதுகாப்பாக உள்ளது.',
  unpricedBlocksReview: 'விலை தேவை உள்ள பொருளுக்கு முதலில் விலை சொல்லவும்.',
} as const;
