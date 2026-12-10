import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioCapturePayload, ConversationState, TapeWordToken } from '../types';
import {
  SILENCE_DEBOUNCE_MS,
  createCaptureSegment,
  isTerminalSpeechError,
  onRecognitionEnd,
  onRecognitionResult,
  onSilenceTimeout,
  type CaptureSegmentState,
} from './speechCaptureState';

export type SpeechLang = 'ta-IN' | 'en-IN';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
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

type SpeechCtor = new () => SpeechRecognitionLike;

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

function isSecureVoiceContext(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return (
    window.location.protocol === 'https:' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]'
  );
}

/** Plays a crisp, calm two-tone chime when the device lacks a Tamil TTS voice. */
export function playGentleChime(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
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

    window.setTimeout(() => {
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
      window.setTimeout(() => resolve({ usedTamilVoice: false }), 750);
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
        window.setTimeout(() => resolve({ usedTamilVoice: false }), 1100);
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
      window.setTimeout(done, 6500);
      window.speechSynthesis.speak(utterance);
    } catch {
      playGentleChime();
      window.setTimeout(() => resolve({ usedTamilVoice: false }), 800);
    }
  });
}

interface UseLiveVoiceOptions {
  lang: SpeechLang;
  voiceEnabled: boolean;
  onFinalUtterance: (transcript: string, confidence: number, audio?: AudioCapturePayload) => void;
}

function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function blobToBase64(blob: Blob): Promise<string | null> {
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
  const [fallbackLangUsed, setFallbackLangUsed] = useState(false);

  const activeRef = useRef(false);
  const stateRef = useRef<ConversationState>('idle');
  const langRef = useRef<SpeechLang>(lang);
  const voiceEnabledRef = useRef(voiceEnabled);
  const onFinalRef = useRef(onFinalUtterance);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const silenceTimerRef = useRef<number | null>(null);
  const captureSegRef = useRef<CaptureSegmentState>(createCaptureSegment());
  const wordSeqRef = useRef(0);
  const finalBufferRef = useRef('');
  const interimBufferRef = useRef('');

  // Web Audio AnalyserNode + MediaRecorder refs (safely optional on Android Chrome)
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const mediaMimeTypeRef = useRef<string>('audio/webm');
  const segmentStartedAtRef = useRef<number>(0);
  const submittedSegmentRef = useRef<boolean>(false);
  const rafRef = useRef<number | null>(null);
  const analyserActiveRef = useRef(false);

  langRef.current = lang;
  voiceEnabledRef.current = voiceEnabled;
  onFinalRef.current = onFinalUtterance;

  const updateState = useCallback((next: ConversationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const checkVoices = () => setHasTamilVoice(hasTamilSpeechVoice());
    checkVoices();
    window.speechSynthesis.onvoiceschanged = checkVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
    };
  }, []);

  const hasApi = Boolean(getSpeechRecognitionCtor());
  const hasMediaRecorder =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined';
  const secureOk = isSecureVoiceContext();
  const micSupported = (hasApi || hasMediaRecorder) && secureOk;

  let disabledReason: string | null = null;
  if (typeof window !== 'undefined') {
    if (!secureOk) {
      disabledReason =
        'மைக் HTTPS அல்லது localhost-இல் மட்டுமே வேலை செய்யும். கீழே தட்டச்சு செய்யலாம். (Mic needs HTTPS/localhost; typed input works below.)';
    } else if (!hasApi && !hasMediaRecorder) {
      disabledReason =
        'இந்த உலாவியில் குரல் உள்ளீடு இல்லை. கீழே தட்டச்சு செய்யலாம். (Voice input unavailable here; typed input works below.)';
    }
  }

  const pushTapeWords = useCallback((finalStr: string, interimStr: string) => {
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

    // Enforce hard DOM cap of max 12 word elements
    setTapeWords(combined.slice(-MAX_TAPE_WORDS));
  }, []);

  const pulseWaveformFromSpeech = useCallback((intensity = 0.85) => {
    if (analyserActiveRef.current) return;
    setWaveformBars(
      IDLE_BARS.map((base, idx) => {
        const wave = Math.sin(Date.now() / 110 + idx * 0.9) * 0.35 + 0.55;
        return Math.min(1, Math.max(0.18, base * 0.4 + wave * intensity));
      })
    );
  }, []);

  const stopRecorderSilently = useCallback(() => {
    const rec = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    mediaChunksRef.current = [];
    if (rec && rec.state !== 'inactive') {
      try {
        rec.onstop = null;
        rec.ondataavailable = null;
        rec.stop();
      } catch {
        // ignore
      }
    }
  }, []);

  const startRecorderSegment = useCallback(() => {
    if (!audioStreamRef.current || typeof MediaRecorder === 'undefined') return;
    stopRecorderSilently();
    try {
      const mimeType = pickSupportedAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(audioStreamRef.current, { mimeType })
        : new MediaRecorder(audioStreamRef.current);
      mediaMimeTypeRef.current = recorder.mimeType || mimeType || 'audio/webm';
      mediaChunksRef.current = [];
      segmentStartedAtRef.current = Date.now();
      submittedSegmentRef.current = false;
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          mediaChunksRef.current.push(ev.data);
        }
      };
      recorder.start(250);
      mediaRecorderRef.current = recorder;
    } catch {
      mediaRecorderRef.current = null;
      mediaChunksRef.current = [];
      segmentStartedAtRef.current = 0;
    }
  }, [stopRecorderSilently]);

  const harvestRecordedAudio = useCallback(async (): Promise<AudioCapturePayload | undefined> => {
    const rec = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (!rec) return undefined;

    const mimeType = (rec.mimeType || mediaMimeTypeRef.current || 'audio/webm').split(';')[0];
    if (rec.state === 'inactive') {
      const chunks = mediaChunksRef.current.splice(0);
      if (chunks.length === 0) return undefined;
      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size === 0 || blob.size > 3_500_000) return undefined;
      const base64 = await blobToBase64(blob);
      return base64 ? { base64, mimeType } : undefined;
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = async () => {
        if (settled) return;
        settled = true;
        const chunks = mediaChunksRef.current.splice(0);
        if (chunks.length === 0) {
          resolve(undefined);
          return;
        }
        const blob = new Blob(chunks, { type: mimeType });
        if (blob.size === 0 || blob.size > 3_500_000) {
          resolve(undefined);
          return;
        }
        const base64 = await blobToBase64(blob);
        resolve(base64 ? { base64, mimeType } : undefined);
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
      window.setTimeout(() => {
        void finish();
      }, 300);
    });
  }, []);

  const stopAudioAnalyser = useCallback(() => {
    analyserActiveRef.current = false;
    stopRecorderSilently();
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((t) => t.stop());
      audioStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    setWaveformBars(IDLE_BARS);
  }, [stopRecorderSilently]);

  /**
   * Attempts to attach Web Audio AnalyserNode + MediaRecorder for real mic bars and Gemini audio.
   * On Android Chrome where getUserMedia can conflict with SpeechRecognition,
   * fails silently and falls back to browser speech text only.
   */
  const tryStartAudioAnalyser = useCallback(async () => {
    if (analyserActiveRef.current) return;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!activeRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        audioStreamRef.current = stream;
        if (stateRef.current === 'listening') {
          startRecorderSegment();
        }
        return;
      }
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);

      audioStreamRef.current = stream;
      audioCtxRef.current = ctx;
      analyserRef.current = analyser;
      analyserActiveRef.current = true;
      if (stateRef.current === 'listening') {
        startRecorderSegment();
      }

      const freqData = new Uint8Array(analyser.frequencyBinCount);
      let lastFrame = 0;

      const tick = (ts: number) => {
        if (!analyserActiveRef.current || !analyserRef.current) return;
        if (ts - lastFrame > 75) {
          lastFrame = ts;
          if (stateRef.current === 'listening') {
            analyserRef.current.getByteFrequencyData(freqData);
            const bars: number[] = [];
            for (let b = 0; b < 9; b++) {
              const bin = freqData[Math.min(freqData.length - 1, b * 2 + 1)] ?? 0;
              bars.push(Math.min(1, Math.max(0.16, bin / 190)));
            }
            setWaveformBars(bars);
          } else {
            setWaveformBars(IDLE_BARS);
          }
        }
        rafRef.current = window.requestAnimationFrame(tick);
      };
      rafRef.current = window.requestAnimationFrame(tick);
    } catch {
      // Safe Android Chrome fallback: browser speech text only, recognition events drive waveform bars
      analyserActiveRef.current = false;
    }
  }, [startRecorderSegment]);

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
  }, []);

  const stopRecognitionOnly = useCallback(() => {
    clearSilenceTimer();
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    try {
      recognitionRef.current?.abort();
    } catch {
      // ignore
    }
    recognitionRef.current = null;
  }, [clearSilenceTimer]);

  const commitCapturedSegment = useCallback(
    (utterance: string, confidence: number, recToStop?: SpeechRecognitionLike | null) => {
      clearSilenceTimer();
      if (restartTimerRef.current !== null) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      finalBufferRef.current = '';
      interimBufferRef.current = '';
      setInterimText('');
      submittedSegmentRef.current = true;
      if (recToStop) {
        try {
          recToStop.stop();
        } catch {
          // ignore
        }
      }
      updateState('thinking');
      void harvestRecordedAudio().then((audio) => {
        onFinalRef.current(utterance, confidence, audio);
      });
    },
    [clearSilenceTimer, harvestRecordedAudio, updateState]
  );

  const startRecognitionCycle = useCallback(
    (overrideLang?: SpeechLang) => {
      if (!activeRef.current || !micSupported) return;
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) return;

      stopRecognitionOnly();
      setSpeechError(null);
      captureSegRef.current = createCaptureSegment();
      finalBufferRef.current = '';
      interimBufferRef.current = '';
      setInterimText('');
      updateState('listening');
      startRecorderSegment();

      const rec = new Ctor();
      const targetLang = overrideLang ?? (fallbackLangUsed ? 'en-IN' : langRef.current);
      rec.lang = targetLang;
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onaudiostart = () => pulseWaveformFromSpeech(0.55);
      rec.onspeechstart = () => pulseWaveformFromSpeech(0.95);

      rec.onresult = (event) => {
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

        const transition = onRecognitionResult(captureSegRef.current, {
          finalText: finalStr,
          interimText: interim,
          confidence,
        });
        captureSegRef.current = transition.next;

        if (transition.shouldSubmitNow) {
          pushTapeWords(transition.utterance, '');
          commitCapturedSegment(transition.utterance, transition.confidence, rec);
          return;
        }

        finalBufferRef.current = transition.next.finalText;
        interimBufferRef.current = transition.next.interimText;
        setInterimText(transition.next.interimText || transition.next.finalText);
        pushTapeWords(transition.next.finalText, transition.next.interimText);
        pulseWaveformFromSpeech(transition.next.interimText ? 0.92 : 0.78);

        if (transition.shouldArmSilenceTimer) {
          clearSilenceTimer();
          silenceTimerRef.current = window.setTimeout(() => {
            silenceTimerRef.current = null;
            if (!activeRef.current || stateRef.current !== 'listening') return;
            const timed = onSilenceTimeout(captureSegRef.current);
            captureSegRef.current = timed.next;
            if (timed.shouldSubmit) {
              commitCapturedSegment(timed.utterance, timed.confidence, rec);
            }
          }, SILENCE_DEBOUNCE_MS);
        }
      };

      rec.onerror = (ev) => {
        if (!activeRef.current) return;

        if (ev.error === 'language-not-supported' && targetLang !== 'en-IN') {
          setFallbackLangUsed(true);
          restartTimerRef.current = window.setTimeout(() => {
            if (activeRef.current && stateRef.current === 'listening') {
              startRecognitionCycle('en-IN');
            }
          }, 250);
          return;
        }

        if (isTerminalSpeechError(ev.error)) {
          activeRef.current = false;
          setConversationActive(false);
          clearSilenceTimer();
          updateState('idle');
          stopAudioAnalyser();
          setSpeechError(
            ev.error === 'audio-capture'
              ? 'மைக்ரோஃபோன் கிடைக்கவில்லை. கீழே தட்டச்சு செய்யலாம். (No microphone detected; use typed input below.)'
              : 'மைக் அனுமதி மறுக்கப்பட்டது. கீழே தட்டச்சு செய்யலாம். (Mic permission denied; use typed input below.)'
          );
          return;
        }

        // Recoverable errors (no-speech, network): flush uncommitted speech if present, else restart cleanly
        if (ev.error !== 'aborted' && activeRef.current && stateRef.current === 'listening') {
          const endAction = onRecognitionEnd(captureSegRef.current);
          captureSegRef.current = endAction.next;
          if (endAction.shouldSubmit) {
            commitCapturedSegment(endAction.utterance, endAction.confidence);
            return;
          }
          restartTimerRef.current = window.setTimeout(() => {
            if (activeRef.current && stateRef.current === 'listening') {
              startRecognitionCycle();
            }
          }, 320);
        }
      };

      rec.onend = () => {
        clearSilenceTimer();
        if (!activeRef.current || stateRef.current !== 'listening') return;
        const endAction = onRecognitionEnd(captureSegRef.current);
        captureSegRef.current = endAction.next;
        if (endAction.shouldSubmit) {
          commitCapturedSegment(endAction.utterance, endAction.confidence);
          return;
        }
        if (endAction.shouldRestart) {
          restartTimerRef.current = window.setTimeout(() => {
            if (activeRef.current && stateRef.current === 'listening') {
              startRecognitionCycle();
            }
          }, 260);
        }
      };

      recognitionRef.current = rec;
      try {
        rec.start();
      } catch {
        restartTimerRef.current = window.setTimeout(() => {
          if (activeRef.current && stateRef.current === 'listening') {
            startRecognitionCycle();
          }
        }, 450);
      }
    },
    [
      clearSilenceTimer,
      commitCapturedSegment,
      fallbackLangUsed,
      micSupported,
      pulseWaveformFromSpeech,
      pushTapeWords,
      startRecorderSegment,
      stopAudioAnalyser,
      stopRecognitionOnly,
      updateState,
    ]
  );

  const startConversation = useCallback(() => {
    if (!micSupported) {
      setSpeechError(disabledReason);
      return;
    }
    stopSpeaking();
    activeRef.current = true;
    setConversationActive(true);
    setTapeWords([]);
    setSpeechError(null);
    updateState('listening');
    if (hasApi) {
      startRecognitionCycle();
    } else {
      startRecorderSegment();
    }
    void tryStartAudioAnalyser();
  }, [
    disabledReason,
    hasApi,
    micSupported,
    startRecognitionCycle,
    startRecorderSegment,
    tryStartAudioAnalyser,
    updateState,
  ]);

  const endConversationWithAudio = useCallback(async (): Promise<{
    text: string;
    audio?: AudioCapturePayload;
  } | null> => {
    activeRef.current = false;
    setConversationActive(false);
    stopSpeaking();
    stopRecognitionOnly();

    const bufferedText = `${finalBufferRef.current} ${interimBufferRef.current}`.trim();
    finalBufferRef.current = '';
    interimBufferRef.current = '';
    setInterimText('');

    const hadUncommittedSegment =
      !submittedSegmentRef.current &&
      (Boolean(bufferedText) ||
        (segmentStartedAtRef.current > 0 && Date.now() - segmentStartedAtRef.current >= 250));

    let audio: AudioCapturePayload | undefined;
    if (hadUncommittedSegment) {
      submittedSegmentRef.current = true;
      audio = await harvestRecordedAudio();
    }

    stopAudioAnalyser();
    setTapeWords([]);
    updateState('idle');

    if (!bufferedText && !audio) return null;
    return { text: bufferedText, audio };
  }, [harvestRecordedAudio, stopAudioAnalyser, stopRecognitionOnly, updateState]);

  const endConversation = useCallback(() => {
    activeRef.current = false;
    setConversationActive(false);
    stopSpeaking();
    stopRecognitionOnly();
    stopAudioAnalyser();
    finalBufferRef.current = '';
    interimBufferRef.current = '';
    setInterimText('');
    setTapeWords([]);
    updateState('idle');
  }, [stopAudioAnalyser, stopRecognitionOnly, updateState]);

  /** Tapping pill while speaking cancels TTS and listens immediately (barge-in). */
  const interruptAndListen = useCallback(() => {
    stopSpeaking();
    if (!activeRef.current) {
      startConversation();
      return;
    }
    if (hasApi) {
      startRecognitionCycle();
    } else {
      updateState('listening');
      startRecorderSegment();
    }
  }, [hasApi, startConversation, startRecognitionCycle, startRecorderSegment, updateState]);

  /** Pauses listening to avoid echo, speaks short Tamil reply, then resumes listening automatically. */
  const speakAndResume = useCallback(
    async (taText: string, enText: string) => {
      stopRecognitionOnly();
      updateState('speaking');
      const textToSpeak = langRef.current === 'en-IN' ? enText : taText;
      await speakReplyAsync(textToSpeak, langRef.current, voiceEnabledRef.current);

      if (activeRef.current && stateRef.current === 'speaking') {
        if (hasApi) {
          startRecognitionCycle();
        } else {
          updateState('listening');
          startRecorderSegment();
        }
      } else if (!activeRef.current) {
        updateState('idle');
      }
    },
    [hasApi, startRecognitionCycle, startRecorderSegment, stopRecognitionOnly, updateState]
  );

  /** Discard current utterance from the X button on the dark pill. */
  const discardUtterance = useCallback(() => {
    clearSilenceTimer();
    captureSegRef.current = createCaptureSegment();
    finalBufferRef.current = '';
    interimBufferRef.current = '';
    setInterimText('');
    setTapeWords([]);
    stopRecorderSilently();
    stopSpeaking();
    if (activeRef.current) {
      if (hasApi) {
        startRecognitionCycle();
      } else {
        updateState('listening');
        startRecorderSegment();
      }
    } else {
      updateState('idle');
    }
  }, [clearSilenceTimer, hasApi, startRecognitionCycle, startRecorderSegment, stopRecorderSilently, updateState]);

  /** Commit current interim utterance immediately from the tick button on the dark pill. */
  const flushCurrentUtterance = useCallback((): string | null => {
    const text = `${finalBufferRef.current} ${interimBufferRef.current}`.trim();
    if (!text) return null;
    stopRecognitionOnly();
    captureSegRef.current = { ...createCaptureSegment(), submitted: true };
    finalBufferRef.current = '';
    interimBufferRef.current = '';
    setInterimText('');
    updateState('thinking');
    return text;
  }, [stopRecognitionOnly, updateState]);

  const flushCurrentUtteranceWithAudio = useCallback(async (): Promise<{
    text: string;
    audio?: AudioCapturePayload;
  } | null> => {
    const text = `${finalBufferRef.current} ${interimBufferRef.current}`.trim();
    stopRecognitionOnly();
    captureSegRef.current = { ...createCaptureSegment(), submitted: true };
    finalBufferRef.current = '';
    interimBufferRef.current = '';
    setInterimText('');
    updateState('thinking');
    submittedSegmentRef.current = true;
    const audio = await harvestRecordedAudio();
    if (!text && !audio) {
      updateState(activeRef.current ? 'listening' : 'idle');
      return null;
    }
    return { text, audio };
  }, [harvestRecordedAudio, stopRecognitionOnly, updateState]);

  /** Mark matching item words on the Bill Tape as detached when they drop into the live bill. */
  const markTapeDetached = useCallback(() => {
    setTapeWords((prev) => prev.map((w) => ({ ...w, isFinal: true, detached: true })));
  }, []);

  /**
   * Streams a scripted utterance word-by-word through the exact Bill Tape visual
   * (used by window.kuralkhataSay for automated ?demo=1 demos).
   */
  const streamWordsToTape = useCallback(
    async (utterance: string): Promise<void> => {
      const tokens = utterance.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return;

      updateState('listening');
      setTapeWords([]);
      const acc: TapeWordToken[] = [];

      for (let i = 0; i < tokens.length; i++) {
        const word = tokens[i];
        const tokenId = `demo-${++wordSeqRef.current}`;

        // Show as lighter interim word first
        const interimEntry: TapeWordToken = { id: tokenId, text: word, isFinal: false };
        setTapeWords([...acc, interimEntry].slice(-MAX_TAPE_WORDS));
        setInterimText(tokens.slice(0, i + 1).join(' '));
        pulseWaveformFromSpeech(0.85 + (i % 3) * 0.05);

        await new Promise((r) => window.setTimeout(r, 95));

        // Finalize word to crisp dark ink
        acc.push({ id: tokenId, text: word, isFinal: true });
        setTapeWords(acc.slice(-MAX_TAPE_WORDS));
        await new Promise((r) => window.setTimeout(r, 65));
      }

      setInterimText('');
      setWaveformBars(IDLE_BARS);
      updateState('thinking');
    },
    [pulseWaveformFromSpeech, updateState]
  );

  useEffect(() => {
    const forceStopMic = () => {
      if (!activeRef.current) return;
      activeRef.current = false;
      setConversationActive(false);
      stopSpeaking();
      stopRecognitionOnly();
      stopAudioAnalyser();
      updateState('idle');
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        forceStopMic();
      }
    };
    window.addEventListener('pagehide', forceStopMic);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', forceStopMic);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      activeRef.current = false;
      stopSpeaking();
      stopRecognitionOnly();
      stopAudioAnalyser();
    };
  }, [stopAudioAnalyser, stopRecognitionOnly, updateState]);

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
    markTapeDetached,
    streamWordsToTape,
    setState: updateState,
    setTapeWords,
  };
}
