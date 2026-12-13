import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioCapturePayload, ConversationState, TapeWordToken } from '../types';
import {
  MAX_CONSECUTIVE_SPEECH_ERRORS,
  SILENCE_DEBOUNCE_MS,
  classifyMediaCaptureError,
  createCaptureSegment,
  formatLanguageUnsupportedMessage,
  formatRecorderStartFailureMessage,
  formatRepeatedSpeechFailureMessage,
  getCombinedSegmentText,
  isTerminalSpeechError,
  onRecognitionEnd,
  onRecognitionResult,
  onSilenceTimeout,
  type CaptureSegmentState,
} from './speechCaptureState';

export type SpeechLang = 'ta-IN' | 'en-IN';

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onaudiostart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type SpeechCtor = new () => SpeechRecognitionLike;

interface ActiveRecorderBundle {
  id: number;
  recorder: MediaRecorder;
  mimeType: string;
  chunks: Blob[];
  startedAt: number;
  closed: boolean;
}

const MAX_TAPE_WORDS = 12;
const IDLE_BARS = [0.22, 0.3, 0.42, 0.52, 0.38, 0.5, 0.4, 0.28, 0.2];

function getSpeechRecognitionCtor(): SpeechCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function hasMediaRecorderSupport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

function isSecureVoiceContext(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location?.hostname || '';
  return (
    window.location?.protocol === 'https:' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]'
  );
}

function getDisabledReason(secureOk: boolean, hasApi: boolean, hasMediaRecorder: boolean): string | null {
  if (typeof window === 'undefined') return null;
  if (!secureOk) {
    return 'மைக் HTTPS அல்லது localhost-இல் மட்டுமே வேலை செய்யும். கீழே தட்டச்சு செய்யலாம். (Mic needs HTTPS/localhost; typed input works below.)';
  }
  if (!hasApi && !hasMediaRecorder) {
    return 'இந்த உலாவியில் குரல் உள்ளீடு இல்லை. கீழே தட்டச்சு செய்யலாம். (Voice input unavailable here; typed input works below.)';
  }
  return null;
}

/** Plays a crisp, calm two-tone chime when the device lacks a Tamil TTS voice. */
export function playGentleChime(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [523.25, 659.25];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.09);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.09, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.18);
    });

    globalThis.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 450);
  } catch {
    // Ignore audio context restriction errors
  }
}

export function hasTamilSpeechVoice(): boolean {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return false;
  try {
    const voices = window.speechSynthesis.getVoices();
    return voices.some((v) => v.lang.toLowerCase().startsWith('ta'));
  } catch {
    return false;
  }
}

export function stopSpeaking(): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // ignore
  }
}

export function speakReplyAsync(
  text: string,
  lang: SpeechLang,
  voiceEnabled: boolean
): Promise<{ usedTamilVoice: boolean }> {
  return new Promise((resolve) => {
    if (!voiceEnabled || !text.trim() || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (voiceEnabled && text.trim()) {
        playGentleChime();
      }
      globalThis.setTimeout(() => resolve({ usedTamilVoice: false }), 750);
      return;
    }

    try {
      window.speechSynthesis.cancel();
      const voices = window.speechSynthesis.getVoices();
      const tamilVoice = voices.find((v) => v.lang.toLowerCase().startsWith('ta'));
      const enInVoice = voices.find((v) => v.lang.toLowerCase().startsWith('en-in'));

      // If Tamil is requested and device has no Tamil voice, show large text + chime instead of garbled English TTS
      if (lang === 'ta-IN' && !tamilVoice) {
        playGentleChime();
        globalThis.setTimeout(() => resolve({ usedTamilVoice: false }), 1100);
        return;
      }

      const utterance = new SpeechSynthesisUtterance(text);
      if (lang === 'ta-IN' && tamilVoice) {
        utterance.voice = tamilVoice;
        utterance.lang = tamilVoice.lang;
      } else if (enInVoice) {
        utterance.voice = enInVoice;
        utterance.lang = enInVoice.lang;
      } else {
        utterance.lang = 'en-IN';
      }
      utterance.rate = 0.98;

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({ usedTamilVoice: Boolean(tamilVoice && lang === 'ta-IN') });
      };

      utterance.onend = done;
      utterance.onerror = done;
      globalThis.setTimeout(done, 6500);
      window.speechSynthesis.speak(utterance);
    } catch {
      playGentleChime();
      globalThis.setTimeout(() => resolve({ usedTamilVoice: false }), 800);
    }
  });
}

interface UseLiveVoiceOptions {
  lang: SpeechLang;
  voiceEnabled: boolean;
  onFinalUtterance: (transcript: string, confidence: number, audio?: AudioCapturePayload) => void;
}

export interface SpeechControllerCallbacks {
  setConversationActive: (active: boolean) => void;
  setState: (state: ConversationState) => void;
  setInterimText: (text: string) => void;
  setTapeWords: (updater: TapeWordToken[] | ((prev: TapeWordToken[]) => TapeWordToken[])) => void;
  setWaveformBars: (bars: number[]) => void;
  setSpeechError: (error: string | null) => void;
  setFallbackLangUsed?: (used: boolean) => void;
}

function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function blobToBase64(blob: Blob): Promise<string | null> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve) => {
      try {
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const commaIdx = result.indexOf(',');
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : null);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      } catch {
        resolve(null);
      }
    });
  }
  if (typeof blob.arrayBuffer === 'function' && typeof btoa === 'function') {
    return blob
      .arrayBuffer()
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin);
      })
      .catch(() => null);
  }
  return Promise.resolve(null);
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  } catch {
    // ignore
  }
}

function detachRecognitionHandlers(rec: SpeechRecognitionLike | null): void {
  if (!rec) return;
  rec.onaudiostart = null;
  rec.onspeechstart = null;
  rec.onresult = null;
  rec.onerror = null;
  rec.onend = null;
}

/**
 * Stateful speech + MediaRecorder conversation controller used directly by `useLiveVoiceConversation`.
 * Exported so regression tests can exercise the exact recognition, timer, permission, recorder isolation, and flush callbacks.
 */
export function createSpeechConversationController(
  initialOptions: UseLiveVoiceOptions,
  callbacks: SpeechControllerCallbacks
) {
  let lang: SpeechLang = initialOptions.lang;
  let voiceEnabled = initialOptions.voiceEnabled;
  let onFinalUtterance = initialOptions.onFinalUtterance;

  let active = false;
  let state: ConversationState = 'idle';
  let fallbackLangUsed = false;

  // Monotonic tokens prevent stale callbacks, double restarts, cross-recorder chunk leakage, and post-stop races.
  let sessionToken = 0;
  let recognitionCycleId = 0;
  let recorderSeq = 0;
  let submissionGeneration = 0;
  let activeSubmissionId = 0;
  let recognition: SpeechRecognitionLike | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;

  let captureSeg: CaptureSegmentState = createCaptureSegment();
  let wordSeq = 0;
  let finalBuffer = '';
  let interimBuffer = '';
  let speechDetectedInCycle = false;
  let consecutiveErrorCount = 0;
  let segmentSubmitted = false;
  let submissionInFlight = false;
  let pendingMicRequest = false;

  // Web Audio AnalyserNode + per-recorder isolated bundle
  let audioStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let activeRecorder: ActiveRecorderBundle | null = null;
  let rafId: number | null = null;
  let analyserActive = false;

  const updateState = (next: ConversationState) => {
    state = next;
    callbacks.setState(next);
  };

  const resetFallbackLang = () => {
    if (fallbackLangUsed) {
      fallbackLangUsed = false;
      callbacks.setFallbackLangUsed?.(false);
    }
  };

  const invalidateInFlightSubmissions = () => {
    submissionGeneration += 1;
    submissionInFlight = false;
  };

  const clearSilenceTimer = () => {
    if (silenceTimer !== null) {
      globalThis.clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  };

  const clearRestartTimer = () => {
    if (restartTimer !== null) {
      globalThis.clearTimeout(restartTimer);
      restartTimer = null;
    }
  };

  const pushTapeWords = (finalStr: string, interimStr: string) => {
    const finalTokens = finalStr
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const interimTokens = interimStr
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const combined: TapeWordToken[] = [];
    finalTokens.forEach((word, idx) => {
      combined.push({
        id: `f-${idx}-${word}`,
        text: word,
        isFinal: true,
      });
    });
    interimTokens.forEach((word, idx) => {
      combined.push({
        id: `i-${finalTokens.length + idx}-${word}`,
        text: word,
        isFinal: false,
      });
    });

    callbacks.setTapeWords(combined.slice(-MAX_TAPE_WORDS));
  };

  const pulseWaveformFromSpeech = (intensity = 0.85) => {
    if (analyserActive) return;
    callbacks.setWaveformBars(
      IDLE_BARS.map((base, idx) => {
        const wave = Math.sin(Date.now() / 110 + idx * 0.9) * 0.35 + 0.55;
        return Math.min(1, Math.max(0.18, base * 0.4 + wave * intensity));
      })
    );
  };

  const disposeRecorderBundle = (bundle: ActiveRecorderBundle | null) => {
    if (!bundle) return;
    bundle.closed = true;
    bundle.chunks = [];
    const rec = bundle.recorder;
    try {
      rec.onstop = null;
      rec.ondataavailable = null;
      if (rec.state !== 'inactive') {
        rec.stop();
      }
    } catch {
      // ignore
    }
  };

  const stopRecorderSilently = () => {
    const bundle = activeRecorder;
    activeRecorder = null;
    disposeRecorderBundle(bundle);
  };

  const startRecorderSegment = (resetSubmissionLock = false): boolean => {
    if (!audioStream || typeof MediaRecorder === 'undefined') return false;
    stopRecorderSilently();
    try {
      const mimeType = pickSupportedAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(audioStream, { mimeType })
        : new MediaRecorder(audioStream);
      const bundle: ActiveRecorderBundle = {
        id: ++recorderSeq,
        recorder,
        mimeType: recorder.mimeType || mimeType || 'audio/webm',
        chunks: [],
        startedAt: Date.now(),
        closed: false,
      };
      if (resetSubmissionLock) {
        segmentSubmitted = false;
      }
      recorder.ondataavailable = (ev) => {
        if (bundle.closed) return;
        if (ev.data && ev.data.size > 0) {
          bundle.chunks.push(ev.data);
        }
      };
      recorder.start(250);
      activeRecorder = bundle;
      return true;
    } catch {
      activeRecorder = null;
      return false;
    }
  };

  const hasUsableRecordedAudio = (bundle: ActiveRecorderBundle | null = activeRecorder): boolean => {
    if (!bundle || bundle.closed) return false;
    return bundle.chunks.some((chunk) => chunk && chunk.size > 0);
  };

  const hasRecordedAudioCandidate = (bundle: ActiveRecorderBundle | null = activeRecorder): boolean => {
    if (!bundle || bundle.closed) return false;
    return (
      bundle.chunks.some((chunk) => chunk && chunk.size > 0) ||
      (bundle.startedAt > 0 && Date.now() - bundle.startedAt >= 250)
    );
  };

  /**
   * Detaches and harvests ONLY the given recorder bundle's private chunk buffer.
   * Never reads from or clears any replacement recorder started afterwards.
   */
  const harvestRecorderBundle = async (
    bundle: ActiveRecorderBundle | null
  ): Promise<AudioCapturePayload | undefined> => {
    if (!bundle || bundle.closed) return undefined;
    if (activeRecorder === bundle) {
      activeRecorder = null;
    }

    const rec = bundle.recorder;
    const mimeType = (rec.mimeType || bundle.mimeType || 'audio/webm').split(';')[0];

    const encodeOwnedChunks = async (): Promise<AudioCapturePayload | undefined> => {
      bundle.closed = true;
      rec.onstop = null;
      rec.ondataavailable = null;
      const chunks = bundle.chunks.splice(0);
      if (chunks.length === 0) return undefined;
      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size === 0 || blob.size > 3_500_000) return undefined;
      const base64 = await blobToBase64(blob);
      return base64 ? { base64, mimeType } : undefined;
    };

    if (rec.state === 'inactive') {
      return encodeOwnedChunks();
    }

    return new Promise((resolve) => {
      let settled = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = async () => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          globalThis.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        const payload = await encodeOwnedChunks();
        resolve(payload);
      };

      // Final dataavailable chunk belongs strictly to this bundle's private chunk array.
      rec.ondataavailable = (ev) => {
        if (bundle.closed) return;
        if (ev.data && ev.data.size > 0) {
          bundle.chunks.push(ev.data);
        }
      };
      rec.onstop = () => {
        void finish();
      };
      try {
        rec.stop();
      } catch {
        void finish();
        return;
      }
      fallbackTimer = globalThis.setTimeout(() => {
        void finish();
      }, 300);
    });
  };

  const stopAnalyserOnly = () => {
    analyserActive = false;
    if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    analyser = null;
    callbacks.setWaveformBars(IDLE_BARS);
  };

  const stopAudioAnalyser = () => {
    stopRecorderSilently();
    stopAnalyserOnly();
    stopStreamTracks(audioStream);
    audioStream = null;
  };

  const attachOptionalAnalyser = (stream: MediaStream) => {
    if (analyserActive || typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    let createdCtx: AudioContext | null = null;
    try {
      createdCtx = new AudioCtx();
      const source = createdCtx.createMediaStreamSource(stream);
      const nextAnalyser = createdCtx.createAnalyser();
      nextAnalyser.fftSize = 64;
      nextAnalyser.smoothingTimeConstant = 0.72;
      source.connect(nextAnalyser);

      audioCtx = createdCtx;
      analyser = nextAnalyser;
      analyserActive = true;

      if (typeof window.requestAnimationFrame === 'function') {
        const freqData = new Uint8Array(nextAnalyser.frequencyBinCount);
        let lastFrame = 0;

        const tick = (ts: number) => {
          if (!analyserActive || !analyser) return;
          if (ts - lastFrame > 75) {
            lastFrame = ts;
            if (state === 'listening') {
              analyser.getByteFrequencyData(freqData);
              const bars: number[] = [];
              for (let b = 0; b < 9; b++) {
                const bin = freqData[Math.min(freqData.length - 1, b * 2 + 1)] ?? 0;
                bars.push(Math.min(1, Math.max(0.16, bin / 190)));
              }
              callbacks.setWaveformBars(bars);
            } else {
              callbacks.setWaveformBars(IDLE_BARS);
            }
          }
          rafId = window.requestAnimationFrame(tick);
        };
        rafId = window.requestAnimationFrame(tick);
      }
    } catch {
      // Optional analyser failure must never break working speech recognition or MediaRecorder.
      analyserActive = false;
      analyser = null;
      if (createdCtx) {
        void createdCtx.close().catch(() => {});
      }
    }
  };

  const teardownRecognition = () => {
    recognitionCycleId += 1;
    clearSilenceTimer();
    clearRestartTimer();
    const oldRec = recognition;
    recognition = null;
    if (oldRec) {
      detachRecognitionHandlers(oldRec);
      try {
        oldRec.abort();
      } catch {
        // ignore
      }
    }
  };

  const failAndStop = (errorMessage: string) => {
    active = false;
    pendingMicRequest = false;
    sessionToken += 1;
    invalidateInFlightSubmissions();
    callbacks.setConversationActive(false);
    teardownRecognition();
    stopAudioAnalyser();
    finalBuffer = '';
    interimBuffer = '';
    captureSeg = createCaptureSegment();
    callbacks.setInterimText('');
    updateState('idle');
    callbacks.setSpeechError(errorMessage);
  };

  const claimSegmentForSubmission = (): boolean => {
    if (segmentSubmitted) return false;
    segmentSubmitted = true;
    captureSeg = { ...captureSeg, submitted: true };
    return true;
  };

  const commitCapturedSegment = (
    utterance: string,
    confidence: number,
    recToStop?: SpeechRecognitionLike | null
  ) => {
    if (!claimSegmentForSubmission()) return;

    recognitionCycleId += 1;
    clearSilenceTimer();
    clearRestartTimer();
    consecutiveErrorCount = 0;
    finalBuffer = '';
    interimBuffer = '';
    callbacks.setInterimText('');

    if (recToStop) {
      detachRecognitionHandlers(recToStop);
      if (recognition === recToStop) {
        recognition = null;
      }
      try {
        recToStop.stop();
      } catch {
        // ignore
      }
    } else {
      teardownRecognition();
    }

    const ownedRecorder = activeRecorder;
    activeRecorder = null;
    const myGeneration = submissionGeneration;
    const mySubmissionId = ++activeSubmissionId;

    submissionInFlight = true;
    updateState('thinking');
    void harvestRecorderBundle(ownedRecorder)
      .then((audio) => {
        if (myGeneration !== submissionGeneration || activeSubmissionId !== mySubmissionId) {
          return;
        }
        submissionInFlight = false;
        onFinalUtterance(utterance, confidence, audio);
      })
      .catch(() => {
        if (myGeneration !== submissionGeneration || activeSubmissionId !== mySubmissionId) {
          return;
        }
        submissionInFlight = false;
        onFinalUtterance(utterance, confidence, undefined);
      });
  };

  /**
   * Optional companion stream/analyser/recorder when browser SpeechRecognition is active.
   * Failures here are strictly isolated so working SpeechRecognition is preserved.
   */
  const tryStartOptionalCompanionAudio = async (expectedSessionToken: number) => {
    if (audioStream) {
      if (state === 'listening' && !activeRecorder) {
        startRecorderSegment(false);
      }
      attachOptionalAnalyser(audioStream);
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active || sessionToken !== expectedSessionToken) {
        stopStreamTracks(stream);
        return;
      }
      audioStream = stream;
      let recorderStarted = false;
      if (state === 'listening' && !segmentSubmitted) {
        recorderStarted = startRecorderSegment(false);
      }
      attachOptionalAnalyser(stream);
      // If neither analyser nor recorder is usable, release tracks so mic indicator does not leak.
      if (!analyserActive && !recorderStarted && state === 'listening') {
        stopStreamTracks(stream);
        audioStream = null;
      }
    } catch {
      // Safe Android Chrome / denied-optional-analyser fallback: keep SpeechRecognition running.
      analyserActive = false;
    }
  };

  /**
   * Recorder-only startup path (when SpeechRecognition is absent).
   * Enters 'listening' ONLY after getUserMedia AND MediaRecorder succeed.
   */
  const startRecorderOnlyCapture = async (expectedSessionToken: number): Promise<boolean> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      if (sessionToken === expectedSessionToken && active) {
        failAndStop(formatRecorderStartFailureMessage());
      }
      return false;
    }

    let acquiredStream: MediaStream | null = null;
    try {
      if (audioStream) {
        acquiredStream = audioStream;
      } else {
        acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    } catch (err) {
      pendingMicRequest = false;
      if (!active || sessionToken !== expectedSessionToken) {
        return false;
      }
      const classified = classifyMediaCaptureError(err);
      failAndStop(classified.message);
      return false;
    }

    pendingMicRequest = false;

    // Handle Stop called while permission prompt was pending.
    if (!active || sessionToken !== expectedSessionToken) {
      if (acquiredStream !== audioStream) {
        stopStreamTracks(acquiredStream);
      } else {
        stopAudioAnalyser();
      }
      return false;
    }

    audioStream = acquiredStream;
    const recorderStarted = startRecorderSegment(true);
    if (!recorderStarted) {
      failAndStop(formatRecorderStartFailureMessage());
      return false;
    }

    // Optional analyser failure must NOT abort a working MediaRecorder capture.
    attachOptionalAnalyser(acquiredStream);

    callbacks.setConversationActive(true);
    updateState('listening');
    return true;
  };

  const scheduleRestart = (
    delayMs: number,
    expectedSessionToken: number,
    overrideLang?: SpeechLang
  ) => {
    clearRestartTimer();
    restartTimer = globalThis.setTimeout(() => {
      restartTimer = null;
      if (!active || sessionToken !== expectedSessionToken || state !== 'listening') return;
      startRecognitionCycle(overrideLang);
    }, delayMs);
  };

  const startRecognitionCycle = (overrideLang?: SpeechLang): boolean => {
    const Ctor = getSpeechRecognitionCtor();
    const secureOk = isSecureVoiceContext();
    if (!active || !secureOk || !Ctor) return false;

    // Preserve usable uncommitted text or recorded audio before replacing an active segment.
    if (recognition !== null && !segmentSubmitted) {
      const buffered = getCombinedSegmentText(captureSeg) || `${finalBuffer} ${interimBuffer}`.trim();
      if (buffered) {
        commitCapturedSegment(buffered, captureSeg.confidence, recognition);
        return false;
      }
      if (speechDetectedInCycle && hasUsableRecordedAudio()) {
        commitCapturedSegment('', 0.85, recognition);
        return false;
      }
    }

    teardownRecognition();

    const cycleId = ++recognitionCycleId;
    const mySessionToken = sessionToken;
    let cycleHandled = false;

    callbacks.setSpeechError(null);
    captureSeg = createCaptureSegment();
    finalBuffer = '';
    interimBuffer = '';
    speechDetectedInCycle = false;
    segmentSubmitted = false;
    callbacks.setInterimText('');

    const rec = new Ctor();
    const targetLang = overrideLang ?? (fallbackLangUsed ? 'en-IN' : lang);
    rec.lang = targetLang;
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    const isCurrentCycle = () => recognitionCycleId === cycleId && recognition === rec;

    rec.onaudiostart = () => {
      if (!isCurrentCycle()) return;
      pulseWaveformFromSpeech(0.55);
    };

    rec.onspeechstart = () => {
      if (!isCurrentCycle()) return;
      speechDetectedInCycle = true;
      consecutiveErrorCount = 0;
      pulseWaveformFromSpeech(0.95);
    };

    rec.onresult = (event) => {
      if (!isCurrentCycle() || cycleHandled || segmentSubmitted) return;

      let interim = '';
      let finalStr = '';
      let confidence = 0.88;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const alt = res[0];
        if (res.isFinal) {
          finalStr += `${alt.transcript} `;
          if (typeof alt.confidence === 'number' && alt.confidence > 0) {
            confidence = alt.confidence;
          }
        } else {
          interim += `${alt.transcript} `;
        }
      }

      if (finalStr.trim() || interim.trim()) {
        speechDetectedInCycle = true;
        consecutiveErrorCount = 0;
      }

      const transition = onRecognitionResult(captureSeg, {
        finalText: finalStr,
        interimText: interim,
        confidence,
      });
      captureSeg = transition.next;

      if (transition.shouldSubmitNow) {
        cycleHandled = true;
        pushTapeWords(transition.utterance, '');
        commitCapturedSegment(transition.utterance, transition.confidence, rec);
        return;
      }

      finalBuffer = transition.next.finalText;
      interimBuffer = transition.next.interimText;
      callbacks.setInterimText(transition.next.interimText || transition.next.finalText);
      pushTapeWords(transition.next.finalText, transition.next.interimText);
      pulseWaveformFromSpeech(transition.next.interimText ? 0.92 : 0.78);

      if (transition.shouldArmSilenceTimer) {
        clearSilenceTimer();
        silenceTimer = globalThis.setTimeout(() => {
          silenceTimer = null;
          if (!isCurrentCycle() || cycleHandled || !active || state !== 'listening') return;
          const timed = onSilenceTimeout(captureSeg);
          captureSeg = timed.next;
          if (timed.shouldSubmit) {
            cycleHandled = true;
            commitCapturedSegment(timed.utterance, timed.confidence, rec);
          }
        }, SILENCE_DEBOUNCE_MS);
      }
    };

    rec.onerror = (ev) => {
      if (!isCurrentCycle() || cycleHandled) return;
      if (!active) return;

      // Intentional aborts already bumped recognitionCycleId; external aborts defer to onend.
      if (ev.error === 'aborted') return;

      cycleHandled = true;
      clearSilenceTimer();

      // Always preserve buffered speech before replacing or failing a cycle.
      const endAction = onRecognitionEnd(captureSeg);
      captureSeg = endAction.next;
      if (endAction.shouldSubmit) {
        commitCapturedSegment(endAction.utterance, endAction.confidence, rec);
        return;
      }

      if (ev.error === 'language-not-supported') {
        if (targetLang !== 'en-IN') {
          fallbackLangUsed = true;
          callbacks.setFallbackLangUsed?.(true);
          if (active && state === 'listening') {
            scheduleRestart(250, mySessionToken, 'en-IN');
          }
          return;
        }
        failAndStop(formatLanguageUnsupportedMessage());
        return;
      }

      if (isTerminalSpeechError(ev.error)) {
        failAndStop(
          ev.error === 'audio-capture'
            ? 'மைக்ரோஃபோன் கிடைக்கவில்லை. கீழே தட்டச்சு செய்யலாம். (No microphone detected; tap Retry or use typed input below.)'
            : 'மைக் அனுமதி மறுக்கப்பட்டது. கீழே தட்டச்சு செய்யலாம். (Mic permission denied; allow access and tap Retry, or use typed input below.)'
        );
        return;
      }

      // Preserve recorded audio captured before a network/recognition error instead of discarding it.
      if (ev.error !== 'no-speech' && hasUsableRecordedAudio()) {
        commitCapturedSegment('', 0.85, rec);
        return;
      }

      if (ev.error === 'no-speech') {
        if (active && state === 'listening') {
          scheduleRestart(260, mySessionToken);
        }
        return;
      }

      // Recoverable errors (e.g. network): bound retries to avoid infinite restart loops.
      consecutiveErrorCount += 1;
      if (consecutiveErrorCount >= MAX_CONSECUTIVE_SPEECH_ERRORS) {
        failAndStop(formatRepeatedSpeechFailureMessage());
        return;
      }

      if (active && state === 'listening') {
        scheduleRestart(320, mySessionToken);
      }
    };

    rec.onend = () => {
      if (!isCurrentCycle() || cycleHandled) return;
      cycleHandled = true;
      clearSilenceTimer();

      if (!active || state !== 'listening') return;
      const endAction = onRecognitionEnd(captureSeg);
      captureSeg = endAction.next;
      if (endAction.shouldSubmit) {
        commitCapturedSegment(endAction.utterance, endAction.confidence, rec);
        return;
      }
      if (speechDetectedInCycle && hasUsableRecordedAudio()) {
        commitCapturedSegment('', 0.85, rec);
        return;
      }
      if (endAction.shouldRestart) {
        scheduleRestart(260, mySessionToken);
      }
    };

    recognition = rec;
    try {
      rec.start();
      callbacks.setConversationActive(true);
      updateState('listening');
      if (audioStream) {
        startRecorderSegment(false);
      }
      return true;
    } catch {
      cycleHandled = true;
      recognitionCycleId += 1;
      detachRecognitionHandlers(rec);
      recognition = null;
      consecutiveErrorCount += 1;
      if (consecutiveErrorCount >= MAX_CONSECUTIVE_SPEECH_ERRORS) {
        failAndStop(formatRepeatedSpeechFailureMessage());
        return false;
      }
      callbacks.setConversationActive(true);
      updateState('listening');
      scheduleRestart(450, mySessionToken);
      return false;
    }
  };

  const startConversation = () => {
    const hasApi = Boolean(getSpeechRecognitionCtor());
    const hasMediaRecorder = hasMediaRecorderSupport();
    const secureOk = isSecureVoiceContext();
    const supported = (hasApi || hasMediaRecorder) && secureOk;

    if (!supported) {
      callbacks.setSpeechError(getDisabledReason(secureOk, hasApi, hasMediaRecorder));
      return;
    }
    if (pendingMicRequest) {
      return;
    }

    stopSpeaking();
    invalidateInFlightSubmissions();
    resetFallbackLang();
    consecutiveErrorCount = 0;
    callbacks.setTapeWords([]);
    callbacks.setSpeechError(null);
    active = true;
    const myToken = ++sessionToken;

    if (hasApi) {
      const started = startRecognitionCycle();
      if (started || active) {
        void tryStartOptionalCompanionAudio(myToken);
      }
    } else {
      // Recorder-only mode: do NOT enter 'listening' until getUserMedia + MediaRecorder succeed.
      pendingMicRequest = true;
      void startRecorderOnlyCapture(myToken);
    }
  };

  const endConversationWithAudio = async (): Promise<{
    text: string;
    audio?: AudioCapturePayload;
  } | null> => {
    active = false;
    pendingMicRequest = false;
    sessionToken += 1;
    callbacks.setConversationActive(false);
    stopSpeaking();
    teardownRecognition();

    const bufferedText =
      `${finalBuffer} ${interimBuffer}`.trim() || getCombinedSegmentText(captureSeg);
    finalBuffer = '';
    interimBuffer = '';
    callbacks.setInterimText('');

    const hasApi = Boolean(getSpeechRecognitionCtor());
    const ownedRecorder = activeRecorder;
    const hasAudioDuration = hasRecordedAudioCandidate(ownedRecorder);
    const hasUncommittedAudio = hasApi
      ? Boolean(bufferedText) || (speechDetectedInCycle && hasAudioDuration)
      : hasAudioDuration;

    const shouldHarvest = !segmentSubmitted && (Boolean(bufferedText) || hasUncommittedAudio);

    let audio: AudioCapturePayload | undefined;
    if (shouldHarvest && claimSegmentForSubmission()) {
      activeRecorder = null;
      const myGeneration = submissionGeneration;
      const mySubmissionId = ++activeSubmissionId;
      submissionInFlight = true;
      audio = await harvestRecorderBundle(ownedRecorder);
      if (myGeneration !== submissionGeneration || activeSubmissionId !== mySubmissionId) {
        return null;
      }
      submissionInFlight = false;
    }

    stopAudioAnalyser();
    captureSeg = createCaptureSegment();
    callbacks.setTapeWords([]);
    updateState('idle');

    if (!bufferedText && !audio) return null;
    return { text: bufferedText, audio };
  };

  const endConversation = () => {
    active = false;
    pendingMicRequest = false;
    sessionToken += 1;
    invalidateInFlightSubmissions();
    callbacks.setConversationActive(false);
    stopSpeaking();
    teardownRecognition();
    stopAudioAnalyser();
    finalBuffer = '';
    interimBuffer = '';
    captureSeg = createCaptureSegment();
    callbacks.setInterimText('');
    callbacks.setTapeWords([]);
    updateState('idle');
  };

  const resumeListeningAfterPause = () => {
    const hasApi = Boolean(getSpeechRecognitionCtor());
    if (hasApi) {
      startRecognitionCycle();
      return;
    }
    if (audioStream) {
      const ok = startRecorderSegment(true);
      if (ok) {
        callbacks.setConversationActive(true);
        updateState('listening');
      } else {
        failAndStop(formatRecorderStartFailureMessage());
      }
      return;
    }
    pendingMicRequest = true;
    void startRecorderOnlyCapture(sessionToken);
  };

  const interruptAndListen = () => {
    stopSpeaking();
    if (!active) {
      startConversation();
      return;
    }
    resumeListeningAfterPause();
  };

  const speakAndResume = async (taText: string, enText: string) => {
    teardownRecognition();
    updateState('speaking');
    const textToSpeak = lang === 'en-IN' ? enText : taText;
    await speakReplyAsync(textToSpeak, lang, voiceEnabled);

    if (active && state === 'speaking') {
      resumeListeningAfterPause();
    } else if (!active) {
      updateState('idle');
    }
  };

  const discardUtterance = () => {
    invalidateInFlightSubmissions();
    clearSilenceTimer();
    clearRestartTimer();
    captureSeg = createCaptureSegment();
    finalBuffer = '';
    interimBuffer = '';
    speechDetectedInCycle = false;
    segmentSubmitted = false;
    callbacks.setInterimText('');
    callbacks.setTapeWords([]);
    stopRecorderSilently();
    stopSpeaking();
    if (active) {
      resumeListeningAfterPause();
    } else {
      updateState('idle');
    }
  };

  const flushCurrentUtterance = (): string | null => {
    if (segmentSubmitted || submissionInFlight) return null;
    const text = `${finalBuffer} ${interimBuffer}`.trim() || getCombinedSegmentText(captureSeg);
    if (!text) return null;
    if (!claimSegmentForSubmission()) return null;
    teardownRecognition();
    finalBuffer = '';
    interimBuffer = '';
    callbacks.setInterimText('');
    updateState('thinking');
    return text;
  };

  const flushCurrentUtteranceWithAudio = async (): Promise<{
    text: string;
    audio?: AudioCapturePayload;
  } | null> => {
    if (segmentSubmitted || submissionInFlight) return null;

    const text = `${finalBuffer} ${interimBuffer}`.trim() || getCombinedSegmentText(captureSeg);
    const hasApi = Boolean(getSpeechRecognitionCtor());
    const ownedRecorder = activeRecorder;
    const hasRecordedCandidate = hasRecordedAudioCandidate(ownedRecorder);
    const hasAudioToFlush = hasApi ? speechDetectedInCycle && hasRecordedCandidate : hasRecordedCandidate;

    if (!text && !hasAudioToFlush) {
      return null;
    }

    if (!claimSegmentForSubmission()) return null;
    teardownRecognition();
    activeRecorder = null;
    finalBuffer = '';
    interimBuffer = '';
    callbacks.setInterimText('');

    const myGeneration = submissionGeneration;
    const mySubmissionId = ++activeSubmissionId;
    submissionInFlight = true;
    updateState('thinking');

    const audio = await harvestRecorderBundle(ownedRecorder);
    if (myGeneration !== submissionGeneration || activeSubmissionId !== mySubmissionId) {
      return null;
    }
    submissionInFlight = false;

    if (!text && !audio) {
      segmentSubmitted = false;
      captureSeg = createCaptureSegment();
      if (!active) {
        updateState('idle');
        return null;
      }
      // Recover cleanly: start a replacement recorder/recognizer BEFORE displaying 'listening'.
      if (hasApi) {
        startRecognitionCycle();
      } else {
        const restarted = startRecorderSegment(true);
        if (restarted) {
          callbacks.setConversationActive(true);
          updateState('listening');
        } else {
          failAndStop(formatRecorderStartFailureMessage());
        }
      }
      return null;
    }
    return { text, audio };
  };

  const markTapeDetached = () => {
    callbacks.setTapeWords((prev) => prev.map((w) => ({ ...w, isFinal: true, detached: true })));
  };

  const streamWordsToTape = async (utterance: string): Promise<void> => {
    const tokens = utterance.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return;

    updateState('listening');
    callbacks.setTapeWords([]);
    const acc: TapeWordToken[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const word = tokens[i];
      const tokenId = `demo-${++wordSeq}`;

      const interimEntry: TapeWordToken = { id: tokenId, text: word, isFinal: false };
      callbacks.setTapeWords([...acc, interimEntry].slice(-MAX_TAPE_WORDS));
      callbacks.setInterimText(tokens.slice(0, i + 1).join(' '));
      pulseWaveformFromSpeech(0.85 + (i % 3) * 0.05);

      await new Promise((r) => globalThis.setTimeout(r, 95));

      acc.push({ id: tokenId, text: word, isFinal: true });
      callbacks.setTapeWords(acc.slice(-MAX_TAPE_WORDS));
      await new Promise((r) => globalThis.setTimeout(r, 65));
    }

    callbacks.setInterimText('');
    callbacks.setWaveformBars(IDLE_BARS);
    updateState('thinking');
  };

  const forceStopMic = () => {
    if (!active && !pendingMicRequest) return;
    endConversation();
  };

  const cleanup = () => {
    active = false;
    pendingMicRequest = false;
    sessionToken += 1;
    invalidateInFlightSubmissions();
    stopSpeaking();
    teardownRecognition();
    stopAudioAnalyser();
  };

  const updateOptions = (next: UseLiveVoiceOptions) => {
    if (next.lang !== lang) {
      lang = next.lang;
      resetFallbackLang();
    }
    voiceEnabled = next.voiceEnabled;
    onFinalUtterance = next.onFinalUtterance;
  };

  return {
    updateOptions,
    startConversation,
    endConversation,
    endConversationWithAudio,
    interruptAndListen,
    speakAndResume,
    discardUtterance,
    flushCurrentUtterance,
    flushCurrentUtteranceWithAudio,
    markTapeDetached,
    streamWordsToTape,
    setState: updateState,
    setTapeWords: callbacks.setTapeWords,
    hasPendingSubmission: () => submissionInFlight,
    forceStopMic,
    cleanup,
    getSnapshot: () => ({
      active,
      state,
      fallbackLangUsed,
      consecutiveErrorCount,
      pendingMicRequest,
      segmentSubmitted,
      submissionInFlight,
      hasAudioStream: Boolean(audioStream),
      hasMediaRecorder: Boolean(activeRecorder && !activeRecorder.closed),
      analyserActive,
    }),
  };
}

export function useLiveVoiceConversation({
  lang,
  voiceEnabled,
  onFinalUtterance,
}: UseLiveVoiceOptions) {
  const [conversationActive, setConversationActive] = useState(false);
  const [state, setState] = useState<ConversationState>('idle');
  const [interimText, setInterimText] = useState('');
  const [tapeWords, setTapeWords] = useState<TapeWordToken[]>([]);
  const [waveformBars, setWaveformBars] = useState<number[]>(IDLE_BARS);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [hasTamilVoice, setHasTamilVoice] = useState<boolean>(() => hasTamilSpeechVoice());
  const [, setFallbackLangUsed] = useState(false);

  const controllerRef = useRef<ReturnType<typeof createSpeechConversationController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSpeechConversationController(
      { lang, voiceEnabled, onFinalUtterance },
      {
        setConversationActive,
        setState,
        setInterimText,
        setTapeWords,
        setWaveformBars,
        setSpeechError,
        setFallbackLangUsed,
      }
    );
  }
  controllerRef.current.updateOptions({ lang, voiceEnabled, onFinalUtterance });

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const checkVoices = () => setHasTamilVoice(hasTamilSpeechVoice());
    checkVoices();
    window.speechSynthesis.onvoiceschanged = checkVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const onPageHide = () => controller.forceStopMic();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        controller.forceStopMic();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      controller.cleanup();
    };
  }, []);

  const hasApi = Boolean(getSpeechRecognitionCtor());
  const hasMediaRecorder = hasMediaRecorderSupport();
  const secureOk = isSecureVoiceContext();
  const micSupported = (hasApi || hasMediaRecorder) && secureOk;
  const disabledReason = getDisabledReason(secureOk, hasApi, hasMediaRecorder);

  const startConversation = useCallback(() => {
    controllerRef.current?.startConversation();
  }, []);

  const endConversation = useCallback(() => {
    controllerRef.current?.endConversation();
  }, []);

  const endConversationWithAudio = useCallback(async () => {
    if (!controllerRef.current) return null;
    return controllerRef.current.endConversationWithAudio();
  }, []);

  const interruptAndListen = useCallback(() => {
    controllerRef.current?.interruptAndListen();
  }, []);

  const speakAndResume = useCallback(async (taText: string, enText: string) => {
    if (!controllerRef.current) return;
    await controllerRef.current.speakAndResume(taText, enText);
  }, []);

  const discardUtterance = useCallback(() => {
    controllerRef.current?.discardUtterance();
  }, []);

  const flushCurrentUtterance = useCallback((): string | null => {
    return controllerRef.current?.flushCurrentUtterance() ?? null;
  }, []);

  const flushCurrentUtteranceWithAudio = useCallback(async () => {
    if (!controllerRef.current) return null;
    return controllerRef.current.flushCurrentUtteranceWithAudio();
  }, []);

  const markTapeDetached = useCallback(() => {
    controllerRef.current?.markTapeDetached();
  }, []);

  const streamWordsToTape = useCallback(async (utterance: string) => {
    if (!controllerRef.current) return;
    await controllerRef.current.streamWordsToTape(utterance);
  }, []);

  const setVoiceState = useCallback((next: ConversationState) => {
    controllerRef.current?.setState(next);
  }, []);

  const hasPendingSubmission = useCallback(() => {
    return controllerRef.current?.hasPendingSubmission() ?? false;
  }, []);

  return {
    conversationActive,
    state,
    interimText,
    tapeWords,
    waveformBars,
    speechError,
    micSupported,
    disabledReason,
    hasTamilVoice,
    startConversation,
    endConversation,
    endConversationWithAudio,
    interruptAndListen,
    speakAndResume,
    discardUtterance,
    flushCurrentUtterance,
    flushCurrentUtteranceWithAudio,
    hasPendingSubmission,
    markTapeDetached,
    streamWordsToTape,
    setState: setVoiceState,
    setTapeWords,
  };
}
