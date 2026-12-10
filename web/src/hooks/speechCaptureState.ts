/**
 * Pure, deterministic speech capture endpointing state machine.
 * Prevents two real-world browser Web Speech API failure modes:
 *  1. Browser emits interim text on Android Chrome / code-mixed speech and fires `onend`
 *     without ever setting `isFinal: true`, causing restart loops that wipe buffered speech.
 *  2. Speaker pauses naturally without the browser finalizing, so a silence debounce timer
 *     commits the buffered utterance cleanly and avoids double-submitting.
 */

export const SILENCE_DEBOUNCE_MS = 1400;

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
