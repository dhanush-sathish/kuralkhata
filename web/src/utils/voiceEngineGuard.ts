/**
 * Single primary billing mic mutual-exclusion & transcript deduplication guard.
 *
 * Enforces:
 * 1. At most ONE voice capture engine (`live` OR `browser`) is ever active.
 * 2. Starting any engine stops & releases the previous engine first.
 * 3. Rapid start/stop cycles invalidate stale async initializations via generation tokens.
 * 4. Failures move cleanly to `failure` without infinite auto-retries and preserve the bill.
 * 5. One spoken final transcript is never processed by both engines.
 */

export type BillingMicEngine = 'none' | 'live' | 'browser';
export type BillingMicVisualState =
  | 'ready'
  | 'connecting'
  | 'listening'
  | 'stopped'
  | 'failure';

export interface BillingMicLabelSpec {
  ta: string;
  en: string;
  actionTa: string;
  actionEn: string;
  engineBadgeTa: string | null;
}

export const BILLING_MIC_LABELS: Record<BillingMicVisualState, BillingMicLabelSpec> = {
  ready: {
    ta: 'தயார்',
    en: 'Ready',
    actionTa: 'பேசத் தொடங்கு',
    actionEn: 'Start',
    engineBadgeTa: null,
  },
  connecting: {
    ta: 'இணைக்கிறது...',
    en: 'Connecting...',
    actionTa: 'நிறுத்து',
    actionEn: 'Stop',
    engineBadgeTa: null,
  },
  listening: {
    ta: 'கேட்கிறேன்',
    en: 'Listening',
    actionTa: 'நிறுத்து',
    actionEn: 'Stop',
    engineBadgeTa: null,
  },
  stopped: {
    ta: 'நிறுத்தப்பட்டது',
    en: 'Stopped',
    actionTa: 'மீண்டும் பேசு',
    actionEn: 'Start again',
    engineBadgeTa: null,
  },
  failure: {
    ta: 'இணைப்பு இல்லை',
    en: 'Unavailable',
    actionTa: 'மீண்டும் முயற்சி',
    actionEn: 'Retry',
    engineBadgeTa: null,
  },
};

export function getBillingMicLabel(
  state: BillingMicVisualState,
  engine: BillingMicEngine
): BillingMicLabelSpec {
  const base = BILLING_MIC_LABELS[state];
  if (engine === 'browser') {
    return {
      ...base,
      engineBadgeTa: 'உலாவி குரல் · Browser mic',
    };
  }
  return base;
}

export interface VoiceEngineGuard {
  getState: () => {
    activeEngine: BillingMicEngine;
    visualState: BillingMicVisualState;
    generation: number;
    fallbackActive: boolean;
    lastFailureReason: string | null;
  };
  beginStart: (
    targetEngine: Exclude<BillingMicEngine, 'none'>,
    stopActiveEngines: () => void
  ) => { generation: number; engine: Exclude<BillingMicEngine, 'none'> };
  markListening: (generation: number, engine: Exclude<BillingMicEngine, 'none'>) => boolean;
  markStopped: (stopActiveEngines?: () => void) => void;
  markFailure: (
    generation: number | null,
    reason: string,
    opts?: { enableFallback?: boolean }
  ) => void;
  shouldProcessTranscript: (
    engine: Exclude<BillingMicEngine, 'none'>,
    transcript: string,
    nowMs?: number
  ) => boolean;
}

const TRANSCRIPT_DEDUPE_WINDOW_MS = 3500;

function normalizeTranscriptKey(raw: string): string {
  return (raw || '')
    .trim()
    .toLowerCase()
    .replace(/[.,!?।\-–—:;/()"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createVoiceEngineGuard(): VoiceEngineGuard {
  let activeEngine: BillingMicEngine = 'none';
  let visualState: BillingMicVisualState = 'ready';
  let generation = 0;
  let fallbackActive = false;
  let lastFailureReason: string | null = null;
  const recentTranscripts = new Map<string, { engine: BillingMicEngine; ts: number }>();

  return {
    getState() {
      return {
        activeEngine,
        visualState,
        generation,
        fallbackActive,
        lastFailureReason,
      };
    },

    beginStart(targetEngine, stopActiveEngines) {
      // Bump generation first so any pending async start from prior tap becomes stale immediately
      generation += 1;
      const currentGen = generation;
      // Always stop & release any prior engine BEFORE starting the new one
      stopActiveEngines();
      activeEngine = targetEngine;
      visualState = targetEngine === 'live' ? 'connecting' : 'listening';
      fallbackActive = targetEngine === 'browser';
      lastFailureReason = null;
      return { generation: currentGen, engine: targetEngine };
    },

    markListening(gen, engine) {
      if (gen !== generation || activeEngine !== engine) {
        return false;
      }
      visualState = 'listening';
      return true;
    },

    markStopped(stopActiveEngines) {
      generation += 1;
      stopActiveEngines?.();
      activeEngine = 'none';
      visualState = 'stopped';
      fallbackActive = false;
    },

    markFailure(gen, reason, opts) {
      if (gen !== null && gen !== generation) {
        return;
      }
      generation += 1;
      activeEngine = 'none';
      visualState = 'failure';
      lastFailureReason = reason;
      fallbackActive = Boolean(opts?.enableFallback);
    },

    shouldProcessTranscript(engine, transcript, nowMs = Date.now()) {
      const key = normalizeTranscriptKey(transcript);
      if (!key) return false;

      // Prune old entries
      for (const [k, entry] of recentTranscripts.entries()) {
        if (nowMs - entry.ts > TRANSCRIPT_DEDUPE_WINDOW_MS) {
          recentTranscripts.delete(k);
        }
      }

      const existing = recentTranscripts.get(key);
      if (existing && nowMs - existing.ts <= TRANSCRIPT_DEDUPE_WINDOW_MS) {
        // Already processed within dedupe window (especially across Live + browser fallback)
        return false;
      }

      recentTranscripts.set(key, { engine, ts: nowMs });
      return true;
    },
  };
}
