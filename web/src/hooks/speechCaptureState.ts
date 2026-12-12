/**
 * Pure, deterministic speech capture endpointing state machine.
 * Prevents two real-world browser Web Speech API failure modes:
 *  1. Browser emits interim text on Android Chrome / code-mixed speech and fires `onend`
 *     without ever setting `isFinal: true`, causing restart loops that wipe buffered speech.
 *  2. Speaker pauses naturally without the browser finalizing, so a silence debounce timer
 *     commits the buffered utterance cleanly and avoids double-submitting.
 */

export const SILENCE_DEBOUNCE_MS = 1400;
export const MAX_CONSECUTIVE_SPEECH_ERRORS = 3;

export interface CaptureSegmentState {
  finalText: string;
  interimText: string;
  confidence: number;
  submitted: boolean;
}

export function createCaptureSegment(): CaptureSegmentState {
  return {
    finalText: '',
    interimText: '',
    confidence: 0.88,
    submitted: false,
  };
}

export function getCombinedSegmentText(seg: CaptureSegmentState): string {
  return `${seg.finalText} ${seg.interimText}`.trim();
}

export function isTerminalSpeechError(errorCode: string): boolean {
  return (
    errorCode === 'not-allowed' ||
    errorCode === 'service-not-allowed' ||
    errorCode === 'audio-capture'
  );
}

export function formatRepeatedSpeechFailureMessage(): string {
  return 'குரல் இணைப்பு மீண்டும் தோல்வியடைந்தது. மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Voice capture failed repeatedly. Tap Retry or type below.)';
}

export function formatLanguageUnsupportedMessage(): string {
  return 'இந்த உலாவியில் குரல் மொழி ஆதரவு இல்லை. மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Speech language is unsupported in this browser. Retry or type below.)';
}

export function formatRecorderStartFailureMessage(): string {
  return 'குரல் பதிவு தொடங்க முடியவில்லை. மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Could not start audio recording. Tap Retry or type below.)';
}

export function classifyMediaCaptureError(err: unknown): {
  kind: 'permission_denied' | 'device_missing' | 'device_busy' | 'unknown';
  message: string;
} {
  const name =
    err && typeof err === 'object' && 'name' in err && typeof (err as { name: unknown }).name === 'string'
      ? (err as { name: string }).name
      : '';

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return {
      kind: 'permission_denied',
      message:
        'மைக் அனுமதி மறுக்கப்பட்டது. உலாவி அமைப்பில் அனுமதித்து மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Mic permission denied. Allow mic access and tap Retry, or type below.)',
    };
  }

  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return {
      kind: 'device_missing',
      message:
        'மைக்ரோஃபோன் கிடைக்கவில்லை. மைக் இணைத்து மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (No microphone found. Connect a mic and tap Retry, or type below.)',
    };
  }

  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      kind: 'device_busy',
      message:
        'மைக் வேறு செயலியில் பயன்பாட்டில் உள்ளது. மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Microphone is busy or unreadable. Tap Retry or type below.)',
    };
  }

  return {
    kind: 'unknown',
    message:
      'மைக் தொடங்க முடியவில்லை. மீண்டும் முயற்சிக்கவும் அல்லது கீழே தட்டச்சு செய்யவும். (Could not access microphone. Tap Retry or type below.)',
  };
}

export function onRecognitionResult(
  seg: CaptureSegmentState,
  input: { finalText: string; interimText: string; confidence?: number }
): {
  next: CaptureSegmentState;
  shouldSubmitNow: boolean;
  shouldArmSilenceTimer: boolean;
  utterance: string;
  confidence: number;
} {
  if (seg.submitted) {
    return {
      next: seg,
      shouldSubmitNow: false,
      shouldArmSilenceTimer: false,
      utterance: '',
      confidence: seg.confidence,
    };
  }

  const cleanFinal = input.finalText.trim();
  const cleanInterim = input.interimText.trim();
  const nextConfidence =
    typeof input.confidence === 'number' && input.confidence > 0 ? input.confidence : seg.confidence;

  const mergedFinal = cleanFinal
    ? `${seg.finalText} ${cleanFinal}`.trim()
    : seg.finalText;

  if (cleanFinal) {
    const utterance = `${mergedFinal} ${cleanInterim}`.trim() || mergedFinal;
    return {
      next: {
        finalText: '',
        interimText: '',
        confidence: nextConfidence,
        submitted: true,
      },
      shouldSubmitNow: true,
      shouldArmSilenceTimer: false,
      utterance,
      confidence: nextConfidence,
    };
  }

  const next: CaptureSegmentState = {
    finalText: mergedFinal,
    interimText: cleanInterim,
    confidence: nextConfidence,
    submitted: false,
  };

  return {
    next,
    shouldSubmitNow: false,
    shouldArmSilenceTimer: Boolean(getCombinedSegmentText(next)),
    utterance: '',
    confidence: nextConfidence,
  };
}

export function onSilenceTimeout(seg: CaptureSegmentState): {
  next: CaptureSegmentState;
  shouldSubmit: boolean;
  utterance: string;
  confidence: number;
} {
  if (seg.submitted) {
    return { next: seg, shouldSubmit: false, utterance: '', confidence: seg.confidence };
  }
  const utterance = getCombinedSegmentText(seg);
  if (!utterance) {
    return { next: seg, shouldSubmit: false, utterance: '', confidence: seg.confidence };
  }
  return {
    next: {
      finalText: '',
      interimText: '',
      confidence: seg.confidence,
      submitted: true,
    },
    shouldSubmit: true,
    utterance,
    confidence: seg.confidence,
  };
}

export function onRecognitionEnd(seg: CaptureSegmentState): {
  next: CaptureSegmentState;
  shouldSubmit: boolean;
  shouldRestart: boolean;
  utterance: string;
  confidence: number;
} {
  if (seg.submitted) {
    return {
      next: seg,
      shouldSubmit: false,
      shouldRestart: false,
      utterance: '',
      confidence: seg.confidence,
    };
  }
  const utterance = getCombinedSegmentText(seg);
  if (utterance) {
    return {
      next: {
        finalText: '',
        interimText: '',
        confidence: seg.confidence,
        submitted: true,
      },
      shouldSubmit: true,
      shouldRestart: false,
      utterance,
      confidence: seg.confidence,
    };
  }
  return {
    next: seg,
    shouldSubmit: false,
    shouldRestart: true,
    utterance: '',
    confidence: seg.confidence,
  };
}
