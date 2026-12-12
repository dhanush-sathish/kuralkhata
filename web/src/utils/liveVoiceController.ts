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

/**
 * Application-controlled payment mode matcher.
 * Shopkeeper can speak Tamil, Tanglish, Hindi, or English.
 */
export function matchSpokenPaymentMode(
  transcript: string,
  allowCredit: boolean
): PaymentMode | null {
  const raw = (transcript || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  const upiPatterns = [
    /யூபிஐ/u,
    /யுபிஐ/u,
    /ஜி\s*பே/u,
    /ஜிபே/u,
    /கூகுள்\s*பே/u,
    /ஃபோன்\s*பே/u,
    /போன்\s*பே/u,
    /ஆன்லைன்/u,
    /க்யூஆர்/u,
    /यूपीआई/u,
    /जीपे/u,
    /गूगल\s*पे/u,
    /फोन\s*पे/u,
    /\b(upi|gpay|g\s*pay|google\s*pay|phonepe|phone\s*pe|paytm|online|qr|scan)\b/i,
  ];
  if (upiPatterns.some((re) => re.test(raw) || re.test(lower))) {
    return 'upi';
  }

  const cashPatterns = [
    /ரொக்கம்/u,
    /ரொக்கம/u,
    /கேஷ்/u,
    /காசு/u,
    /கைக்காசு/u,
    /பணம்/u,
    /नकद/u,
    /कैश/u,
    /\b(cash|rokkam|kaasu|kasu)\b/i,
  ];
  if (cashPatterns.some((re) => re.test(raw) || re.test(lower))) {
    return 'cash';
  }

  if (allowCredit) {
    const creditPatterns = [
      /கடன்/u,
      /கடன/u,
      /பற்று/u,
      /கணக்குல/u,
      /கணக்கில்/u,
      /காதா/u,
      /உதார்/u,
      /उधार/u,
      /खाता/u,
      /\b(credit|kadan|khata|udhar|udhaar|account|later)\b/i,
    ];
    if (creditPatterns.some((re) => re.test(raw) || re.test(lower))) {
      return 'credit';
    }
  }

  return null;
}

export type SpokenApprovalResult = 'approve' | 'reject' | 'unclear';

/**
 * Application-controlled voice approval matcher for an open confirmation sheet.
 * Rejections always take precedence over approvals.
 */
export function matchSpokenApproval(transcript: string): SpokenApprovalResult {
  const raw = (transcript || '').trim();
  if (!raw) return 'unclear';
  const lower = raw.toLowerCase();

  const rejectPatterns = [
    /வேண்டாம்/u,
    /வேணாம்/u,
    /இல்லை/u,
    /இல்ல/u,
    /நிறுத்து/u,
    /நிறுத்துங்க/u,
    /ரத்து/u,
    /விட்டுடு/u,
    /மாற்று/u,
    /மாத்து/u,
    /தவறு/u,
    /தப்பு/u,
    /नहीं/u,
    /मत/u,
    /रुको/u,
    /\b(no|nope|cancel|stop|dont|don't|wait|wrong|change|venda|vendam|vena|venam|illa|illai)\b/i,
  ];
  if (rejectPatterns.some((re) => re.test(raw) || re.test(lower))) {
    return 'reject';
  }

  const approvePatterns = [
    /ஆமா/u,
    /ஆமாம்/u,
    /ஆம்/u,
    /சரி/u,
    /சேமி/u,
    /சேமிங்க/u,
    /சேமித்துடு/u,
    /சேமிக்கவும்/u,
    /உறுதி/u,
    /ஓகே/u,
    /போடு/u,
    /போடுங்க/u,
    /हाँ/u,
    /हां/u,
    /ठीक/u,
    /सेव/u,
    /\b(yes|yeah|ok|okay|save|confirm|done|aama|aamam|sari|seri|podu|semi)\b/i,
  ];
  if (approvePatterns.some((re) => re.test(raw) || re.test(lower))) {
    return 'approve';
  }

  return 'unclear';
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
  liveUnavailableFallback:
    'நேரலை இணைப்பு இப்போது இல்லை. கீழே கைமுறை உள்ளீடு பயன்படுத்தவும். உங்கள் பில் பாதுகாப்பாக உள்ளது.',
  unpricedBlocksReview: 'விலை தேவை உள்ள பொருளுக்கு முதலில் விலை சொல்லவும்.',
} as const;
