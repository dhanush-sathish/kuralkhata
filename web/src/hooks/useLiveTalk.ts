import { useCallback, useEffect, useRef, useState } from 'react';
import { getAuthToken } from '../api/client';
import type {
  CatalogSuggestionInfo,
  ConversationState,
  CustomerCandidate,
  PaymentMode,
  TapeWordToken,
  VoiceParsedCancellation,
  VoiceParsedItem,
} from '../types';
import type { SpeechLang } from './useSpeech';

export const LIVE_UNAVAILABLE_MESSAGE = 'Live talk is not available right now';
const MAX_TAPE_WORDS = 12;
const IDLE_BARS = [0.22, 0.3, 0.42, 0.52, 0.38, 0.5, 0.4, 0.28, 0.2];
const TARGET_INPUT_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const CONNECT_TIMEOUT_MS = 8000;

export type LiveTalkActionPayload =
  | {
      type: 'action';
      action: 'add_items';
      items: VoiceParsedItem[];
      customer_name: string | null;
      payment_type: PaymentMode | null;
    }
  | {
      type: 'action';
      action: 'update_item_quantity';
      canonical_item: string;
      quantity: number;
      unit: string;
    }
  | {
      type: 'action';
      action: 'clarify_catalog_item';
      reason: 'confirm_catalog_suggestion' | 'confirm_new_catalog_item';
      spoken_phrase: string;
      quantity: number;
      unit: string;
      explicit_price_inr: number | null;
      suggestion: CatalogSuggestionInfo | null;
      candidates: Array<{
        id: number;
        name_en: string;
        name_ta: string;
        unit: string;
        default_price_inr: number | null;
        default_price_paise?: number | null;
        score: number;
      }>;
    }
  | {
      type: 'action';
      action: 'cancel_items';
      cancellations: VoiceParsedCancellation[];
    }
  | {
      type: 'action';
      action: 'disambiguate_customer';
      candidates: CustomerCandidate[];
    }
  | {
      type: 'action';
      action: 'select_customer';
      customer: {
        id: number;
        name: string;
        name_ta: string;
        area: string;
        balance_paise?: number;
        balance_inr: number;
      };
      intent: 'credit' | 'repayment' | 'balance_query';
      amount_inr?: number | null;
      payment_mode?: PaymentMode;
      balance_paise?: number;
      balance_inr?: number;
      message_ta?: string;
      message_en?: string;
    }
  | {
      type: 'action';
      action: 'add_customer';
      customer_name: string;
      customer_name_ta?: string;
      area: string;
      standalone?: boolean;
    }
  | {
      type: 'action';
      action: 'propose_reversal';
      entry_id: number;
    }
  | {
      type: 'action';
      action: 'preview_whatsapp_reminder';
      customer: {
        id: number;
        name: string;
        name_ta: string;
        area: string;
        balance_paise?: number;
        balance_inr: number;
      };
      message_ta: string;
      message_en: string;
      whatsapp_url: string | null;
    }
  | {
      type: 'action';
      action: 'propose_new_product';
      spoken_phrase: string;
      name_ta: string;
      name_en: string;
      quantity: number;
      unit: string;
      price_unknown: boolean;
      status_ta: string;
    }
  | {
      type: 'action';
      action: 'product_learned';
      created: boolean;
      updated: boolean;
      is_correction?: boolean;
      spoken_phrase: string;
      catalog_item: {
        id: number;
        name_ta: string;
        name_en: string;
        unit: string;
        default_price_paise: number | null;
        default_price_inr: number | null;
      };
      item: VoiceParsedItem | null;
      audit_id?: number | null;
    }
  | {
      type: 'action';
      action: 'request_payment_method';
      offer_credit: boolean;
      total_paise: number;
    }
  | {
      type: 'action';
      action: 'set_payment_mode';
      payment_mode: PaymentMode;
    }
  | {
      type: 'action';
      action: 'request_save';
      payment_type?: PaymentMode | null;
      customer_name?: string | null;
      bill_total_inr?: number | null;
    }
  | {
      type: 'action';
      action: 'cancel_save';
    };

export interface LiveUiStatePayload {
  confirmationOpen: boolean;
  hasCustomerOrKhata?: boolean;
  customerNameTa?: string | null;
  openItemsCount?: number;
  unpricedCount?: number;
  totalPaise?: number;
  paymentMode?: PaymentMode | null;
}

interface UseLiveTalkOptions {
  lang?: SpeechLang;
  voiceEnabled?: boolean;
  onAction: (payload: LiveTalkActionPayload) => void;
  onUnavailable: (message: string) => void;
  onModelTranscript?: (text: string) => void;
  onInputTranscript?: (chunk: string, utterance: string) => void;
  onTurnComplete?: (meta: { tamil_only_violation?: boolean }) => void;
}

function downsampleToTarget(
  input: Float32Array,
  inputRate: number,
  targetRate: number
): Float32Array {
  if (!inputRate || inputRate === targetRate || inputRate < targetRate) {
    return input;
  }
  const ratio = inputRate / targetRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    result[i] = s0 + (s1 - s0) * frac;
  }
  return result;
}

function float32ToInt16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToFloat32Pcm(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLen = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = byteLen / 2;
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = view.getInt16(i * 2, true) / 32768;
  }
  return floats;
}

export function useLiveTalk({
  voiceEnabled = true,
  onAction,
  onUnavailable,
  onModelTranscript,
  onInputTranscript,
  onTurnComplete,
}: UseLiveTalkOptions) {
  const [conversationActive, setConversationActive] = useState(false);
  const [state, setState] = useState<ConversationState>('idle');
  const [tapeWords, setTapeWords] = useState<TapeWordToken[]>([]);
  const [waveformBars, setWaveformBars] = useState<number[]>(IDLE_BARS);
  const [speechError, setSpeechError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);
  const muteGainRef = useRef<GainNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const connectTimeoutRef = useRef<number | null>(null);
  const lastBarUpdateRef = useRef<number>(0);
  const speechTriggerFramesRef = useRef<number>(0);
  const inputTranscriptAccRef = useRef<string>('');
  const utteranceAccRef = useRef<string>('');
  const wordSeqRef = useRef<number>(0);

  const activeRef = useRef(false);
  const stateRef = useRef<ConversationState>('idle');
  const manualStopRef = useRef(false);
  const voiceEnabledRef = useRef<boolean>(voiceEnabled);
  const onActionRef = useRef(onAction);
  const onUnavailableRef = useRef(onUnavailable);
  const onModelTranscriptRef = useRef(onModelTranscript);
  const onInputTranscriptRef = useRef(onInputTranscript);
  const onTurnCompleteRef = useRef(onTurnComplete);

  voiceEnabledRef.current = voiceEnabled;
  onActionRef.current = onAction;
  onUnavailableRef.current = onUnavailable;
  onModelTranscriptRef.current = onModelTranscript;
  onInputTranscriptRef.current = onInputTranscript;
  onTurnCompleteRef.current = onTurnComplete;

  const updateState = useCallback((next: ConversationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const stopPlaybackQueue = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        // ignore
      }
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  }, []);

  const teardownSession = useCallback(() => {
    activeRef.current = false;
    if (connectTimeoutRef.current !== null) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }

    stopPlaybackQueue();

    if (processorNodeRef.current) {
      try {
        processorNodeRef.current.onaudioprocess = null;
        processorNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      processorNodeRef.current = null;
    }
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceNodeRef.current = null;
    }
    if (muteGainRef.current) {
      try {
        muteGainRef.current.disconnect();
      } catch {
        // ignore
      }
      muteGainRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      void inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    if (outputAudioCtxRef.current) {
      void outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }

    inputTranscriptAccRef.current = '';
    utteranceAccRef.current = '';
    setConversationActive(false);
    setWaveformBars(IDLE_BARS);
    updateState('idle');
  }, [stopPlaybackQueue, updateState]);

  const failAndFallback = useCallback(
    (message = LIVE_UNAVAILABLE_MESSAGE) => {
      if (manualStopRef.current) return;
      manualStopRef.current = true;
      teardownSession();
      setSpeechError(null);
      onUnavailableRef.current(message);
    },
    [teardownSession]
  );

  const playAudioChunk = useCallback(
    (base64Audio: string) => {
      if (!voiceEnabledRef.current) return;
      const outCtx = outputAudioCtxRef.current;
      if (!outCtx || !activeRef.current) return;
      if (outCtx.state === 'suspended') {
        void outCtx.resume().catch(() => {});
      }

      const samples = base64ToFloat32Pcm(base64Audio);
      if (samples.length === 0) return;

      const buffer = outCtx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);

      const src = outCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(outCtx.destination);

      const startAt = Math.max(outCtx.currentTime, nextStartTimeRef.current);
      nextStartTimeRef.current = startAt + buffer.duration;
      activeSourcesRef.current.add(src);
      updateState('speaking');

      src.onended = () => {
        activeSourcesRef.current.delete(src);
        if (activeSourcesRef.current.size === 0 && activeRef.current) {
          nextStartTimeRef.current = 0;
          if (stateRef.current === 'speaking') {
            updateState('listening');
          }
        }
      };

      src.start(startAt);
    },
    [updateState]
  );

  const pushInputTranscript = useCallback((chunk: string) => {
    const cleaned = chunk.trim();
    if (!cleaned) return;
    const combined = `${inputTranscriptAccRef.current} ${cleaned}`.trim();
    inputTranscriptAccRef.current = combined;
    const nextUtterance = `${utteranceAccRef.current} ${cleaned}`.trim();
    utteranceAccRef.current = nextUtterance;
    const words = combined.split(/\s+/).filter(Boolean).slice(-MAX_TAPE_WORDS);
    setTapeWords(
      words.map((word) => ({
        id: `live-${++wordSeqRef.current}-${word}`,
        text: word,
        isFinal: true,
      }))
    );
    onInputTranscriptRef.current?.(cleaned, nextUtterance);
  }, []);

  const startSession = useCallback(
    async (uiState: LiveUiStatePayload = { confirmationOpen: false }) => {
      if (activeRef.current) return;
      if (
        typeof window === 'undefined' ||
        typeof WebSocket === 'undefined' ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        onUnavailableRef.current(LIVE_UNAVAILABLE_MESSAGE);
        return;
      }

      manualStopRef.current = false;
      activeRef.current = true;
      inputTranscriptAccRef.current = '';
      utteranceAccRef.current = '';
      setTapeWords([]);
      setSpeechError(null);
      setConversationActive(true);
      updateState('thinking');

      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          failAndFallback(LIVE_UNAVAILABLE_MESSAGE);
          return;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (!activeRef.current || manualStopRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const inputCtx = new AudioCtx({ sampleRate: TARGET_INPUT_RATE });
        const outputCtx = new AudioCtx({ sampleRate: OUTPUT_SAMPLE_RATE });
        if (inputCtx.state === 'suspended') await inputCtx.resume().catch(() => {});
        if (outputCtx.state === 'suspended') await outputCtx.resume().catch(() => {});

        streamRef.current = stream;
        inputAudioCtxRef.current = inputCtx;
        outputAudioCtxRef.current = outputCtx;

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/api/live`);
        wsRef.current = ws;

        let sessionReady = false;
        connectTimeoutRef.current = window.setTimeout(() => {
          if (!sessionReady && activeRef.current) {
            failAndFallback(LIVE_UNAVAILABLE_MESSAGE);
          }
        }, CONNECT_TIMEOUT_MS);

        ws.onopen = () => {
          if (!activeRef.current || manualStopRef.current) return;
          ws.send(
            JSON.stringify({
              type: 'setup',
              lang: 'ta-IN',
              confirmationOpen: Boolean(uiState.confirmationOpen),
              ui_state: uiState,
              auth_token: getAuthToken(),
            })
          );
        };

        ws.onmessage = (ev) => {
          if (!activeRef.current || manualStopRef.current) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          } catch {
            return;
          }

          if (msg.type === 'ready') {
            sessionReady = true;
            if (connectTimeoutRef.current !== null) {
              window.clearTimeout(connectTimeoutRef.current);
              connectTimeoutRef.current = null;
            }
            updateState('listening');
            return;
          }

          if (msg.type === 'error') {
            const errText =
              typeof msg.message === 'string' && msg.message.trim()
                ? msg.message.trim()
                : LIVE_UNAVAILABLE_MESSAGE;
            failAndFallback(errText);
            return;
          }

          if (msg.type === 'audio' && typeof msg.audio === 'string') {
            playAudioChunk(msg.audio);
            return;
          }

          if (msg.type === 'interrupted') {
            stopPlaybackQueue();
            if (activeRef.current) updateState('listening');
            return;
          }

          if (msg.type === 'turn_complete') {
            utteranceAccRef.current = '';
            onTurnCompleteRef.current?.({
              tamil_only_violation: Boolean(msg.tamil_only_violation),
            });
            if (activeSourcesRef.current.size === 0 && activeRef.current) {
              updateState('listening');
            }
            return;
          }

          if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
            pushInputTranscript(msg.text);
            return;
          }

          if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
            onModelTranscriptRef.current?.(msg.text);
            return;
          }

          if (msg.type === 'action') {
            updateState('thinking');
            onActionRef.current(msg as unknown as LiveTalkActionPayload);
            if (activeSourcesRef.current.size === 0 && activeRef.current) {
              updateState('listening');
            }
          }
        };

        ws.onerror = () => {
          failAndFallback(LIVE_UNAVAILABLE_MESSAGE);
        };

        ws.onclose = () => {
          if (!manualStopRef.current) {
            failAndFallback(LIVE_UNAVAILABLE_MESSAGE);
          }
        };

        const source = inputCtx.createMediaStreamSource(stream);
        const processor = inputCtx.createScriptProcessor(2048, 1, 1);
        const muteGain = inputCtx.createGain();
        muteGain.gain.value = 0;

        source.connect(processor);
        processor.connect(muteGain);
        muteGain.connect(inputCtx.destination);

        sourceNodeRef.current = source;
        processorNodeRef.current = processor;
        muteGainRef.current = muteGain;

        processor.onaudioprocess = (event) => {
          if (!activeRef.current || manualStopRef.current) return;
          const socket = wsRef.current;
          if (!socket || socket.readyState !== WebSocket.OPEN) return;

          const rawChannel = event.inputBuffer.getChannelData(0);
          let sumSq = 0;
          for (let i = 0; i < rawChannel.length; i++) {
            sumSq += rawChannel[i] * rawChannel[i];
          }
          const rms = Math.sqrt(sumSq / Math.max(1, rawChannel.length));

          // Echo prevention + barge-in:
          // While helper audio is playing, pause streaming mic frames so speaker echo cannot
          // trigger false approvals or duplicate items, unless shopkeeper clearly barges in.
          if (stateRef.current === 'speaking') {
            if (rms > 0.065) {
              speechTriggerFramesRef.current += 1;
              if (speechTriggerFramesRef.current >= 2) {
                speechTriggerFramesRef.current = 0;
                stopPlaybackQueue();
                updateState('listening');
              } else {
                return;
              }
            } else {
              speechTriggerFramesRef.current = 0;
              return;
            }
          } else {
            speechTriggerFramesRef.current = 0;
          }

          const now = Date.now();
          if (now - lastBarUpdateRef.current > 75) {
            lastBarUpdateRef.current = now;
            if (stateRef.current === 'listening') {
              const level = Math.min(1, Math.max(0.16, rms * 6));
              setWaveformBars(
                IDLE_BARS.map((base, idx) => {
                  const wave = Math.sin(now / 110 + idx * 0.9) * 0.25 + 0.75;
                  return Math.min(1, Math.max(0.16, base * 0.35 + level * wave));
                })
              );
            } else {
              setWaveformBars(IDLE_BARS);
            }
          }

          const resampled = downsampleToTarget(
            rawChannel,
            inputCtx.sampleRate,
            TARGET_INPUT_RATE
          );
          const audioBase64 = float32ToInt16Base64(resampled);
          socket.send(JSON.stringify({ type: 'audio', audio: audioBase64 }));
        };
      } catch {
        failAndFallback(LIVE_UNAVAILABLE_MESSAGE);
      }
    },
    [
      failAndFallback,
      playAudioChunk,
      pushInputTranscript,
      stopPlaybackQueue,
      updateState,
    ]
  );

  const endSession = useCallback(() => {
    manualStopRef.current = true;
    teardownSession();
    setTapeWords([]);
  }, [teardownSession]);

  const interruptAndListen = useCallback(() => {
    stopPlaybackQueue();
    if (activeRef.current) {
      updateState('listening');
    }
  }, [stopPlaybackQueue, updateState]);

  const sendUiState = useCallback((uiState: LiveUiStatePayload) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'ui_state',
          confirmationOpen: Boolean(uiState.confirmationOpen),
          hasCustomerOrKhata: Boolean(uiState.hasCustomerOrKhata),
          customerNameTa: uiState.customerNameTa ?? null,
          openItemsCount: uiState.openItemsCount ?? 0,
          unpricedCount: uiState.unpricedCount ?? 0,
          totalPaise: uiState.totalPaise ?? 0,
          paymentMode: uiState.paymentMode ?? null,
        })
      );
    }
  }, []);

  const sendText = useCallback((text: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && text.trim()) {
      ws.send(JSON.stringify({ type: 'text', text: text.trim() }));
    }
  }, []);

  useEffect(() => {
    const onHide = () => {
      if (activeRef.current) {
        manualStopRef.current = true;
        teardownSession();
      }
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      manualStopRef.current = true;
      teardownSession();
    };
  }, [teardownSession]);

  return {
    conversationActive,
    state,
    tapeWords,
    waveformBars,
    speechError,
    startSession,
    endSession,
    interruptAndListen,
    sendUiState,
    sendText,
    setTapeWords,
  };
}
