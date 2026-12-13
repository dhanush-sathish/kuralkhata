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
import type { LiveInputTranscriptEvent } from '../utils/liveVoiceController';

export type { LiveInputTranscriptEvent };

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
      event_id?: string;
      items: Array<VoiceParsedItem & { line_id?: string }>;
      customer_name: string | null;
      payment_type: PaymentMode | null;
    }
  | {
      type: 'action';
      action: 'update_item_quantity';
      event_id?: string;
      canonical_item: string;
      quantity: number;
      unit: string;
    }
  | {
      type: 'action';
      action: 'replace_bill_item';
      event_id?: string;
      target_line_id: string;
      target_item?: string | null;
      item: {
        line_id?: string | null;
        canonical_item: string;
        name_ta?: string;
        spoken_alias?: string | null;
        quantity: number;
        unit: string;
        qty_milli?: number;
        display_qty?: string;
        catalog_item_id?: number | null;
        price_unknown?: boolean;
        price_reason?: 'unknown_item' | 'unit_mismatch';
        unit_price_paise?: number;
        amount_paise?: number;
        estimated_unit_price_inr?: number;
        estimated_line_total_inr?: number;
      };
    }
  | {
      type: 'action';
      action: 'clarify_line_replacement';
      event_id?: string;
      replacement_item: string;
      explicit_quantity?: number | null;
      explicit_unit?: string | null;
      question_ta: string;
      question_en: string;
      candidates: Array<{
        line_id: string;
        canonical_item: string;
        name_ta: string;
        quantity: number;
        unit: string;
      }>;
    }
  | {
      type: 'action';
      action: 'clarify_catalog_item';
      event_id?: string;
      line_id?: string;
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
      event_id?: string;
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
      event_id?: string;
      line_id?: string;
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
      event_id?: string;
      line_id?: string | null;
      for_bill_line?: boolean;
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
      item: (VoiceParsedItem & { line_id?: string | null; name_ta?: string; estimated_unit_price_inr?: number; estimated_line_total_inr?: number }) | null;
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

export interface LiveOpenBillItem {
  line_id: string;
  canonical_item: string;
  name_ta?: string;
  quantity: number;
  unit: string;
  catalog_item_id?: number | null;
  price_unknown?: boolean;
}

export interface LiveUiStatePayload {
  confirmationOpen: boolean;
  hasCustomerOrKhata?: boolean;
  customerNameTa?: string | null;
  openItemsCount?: number;
  unpricedCount?: number;
  totalPaise?: number;
  paymentMode?: PaymentMode | null;
  openBillItems?: LiveOpenBillItem[];
}

export interface UseLiveTalkOptions {
  lang?: SpeechLang;
  voiceEnabled?: boolean;
  onAction: (payload: LiveTalkActionPayload) => void;
  onUnavailable: (message: string) => void;
  onModelTranscript?: (text: string) => void;
  onInputTranscript?: (event: LiveInputTranscriptEvent) => void;
  onTurnComplete?: (meta: { tamil_only_violation?: boolean }) => void;
}

export interface LiveTalkControllerCallbacks {
  setConversationActive: (active: boolean) => void;
  setState: (state: ConversationState) => void;
  setTapeWords: (updater: TapeWordToken[] | ((prev: TapeWordToken[]) => TapeWordToken[])) => void;
  setWaveformBars: (bars: number[]) => void;
  setSpeechError: (error: string | null) => void;
}

interface LiveSessionResources {
  id: number;
  disposed: boolean;
  sessionReady: boolean;
  stream: MediaStream | null;
  inputCtx: AudioContext | null;
  outputCtx: AudioContext | null;
  sourceNode: MediaStreamAudioSourceNode | null;
  processorNode: ScriptProcessorNode | null;
  muteGain: GainNode | null;
  ws: WebSocket | null;
  connectTimeout: ReturnType<typeof setTimeout> | null;
  activeSources: Set<AudioBufferSourceNode>;
  nextStartTime: number;
  speechTriggerFrames: number;
  lastBarUpdate: number;
  utteranceSeq: number;
  activeUtteranceId: string | null;
}

function createAudioContextWithFallback(
  AudioCtx: typeof AudioContext,
  preferredSampleRate: number
): AudioContext {
  try {
    return new AudioCtx({ sampleRate: preferredSampleRate });
  } catch {
    return new AudioCtx();
  }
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

function stopSessionPlayback(session: LiveSessionResources): void {
  for (const src of session.activeSources) {
    try {
      src.onended = null;
      src.stop();
    } catch {
      // ignore
    }
  }
  session.activeSources.clear();
  session.nextStartTime = 0;
}

function disposeSessionResources(session: LiveSessionResources): void {
  session.disposed = true;

  if (session.connectTimeout !== null) {
    globalThis.clearTimeout(session.connectTimeout);
    session.connectTimeout = null;
  }

  stopSessionPlayback(session);

  if (session.processorNode) {
    try {
      session.processorNode.onaudioprocess = null;
      session.processorNode.disconnect();
    } catch {
      // ignore
    }
    session.processorNode = null;
  }

  if (session.sourceNode) {
    try {
      session.sourceNode.disconnect();
    } catch {
      // ignore
    }
    session.sourceNode = null;
  }

  if (session.muteGain) {
    try {
      session.muteGain.disconnect();
    } catch {
      // ignore
    }
    session.muteGain = null;
  }

  if (session.stream) {
    stopStreamTracks(session.stream);
    session.stream = null;
  }

  if (session.inputCtx) {
    try {
      void session.inputCtx.close().catch(() => {});
    } catch {
      // ignore
    }
    session.inputCtx = null;
  }

  if (session.outputCtx) {
    try {
      void session.outputCtx.close().catch(() => {});
    } catch {
      // ignore
    }
    session.outputCtx = null;
  }

  if (session.ws) {
    const ws = session.ws;
    session.ws = null;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      const wsCtor =
        typeof WebSocket !== 'undefined'
          ? WebSocket
          : ({ CONNECTING: 0, OPEN: 1 } as Pick<typeof WebSocket, 'CONNECTING' | 'OPEN'>);
      if (ws.readyState === wsCtor.OPEN || ws.readyState === wsCtor.CONNECTING) {
        ws.close();
      }
    } catch {
      // ignore
    }
  }
}

/**
 * Per-session-owned Gemini Live controller used directly by `useLiveTalk`.
 * Exported so regression tests can verify async permission races, resource disposal, and socket ownership.
 */
export function createLiveTalkController(
  initialOptions: UseLiveTalkOptions,
  callbacks: LiveTalkControllerCallbacks
) {
  let voiceEnabled = initialOptions.voiceEnabled ?? true;
  let onAction = initialOptions.onAction;
  let onUnavailable = initialOptions.onUnavailable;
  let onModelTranscript = initialOptions.onModelTranscript;
  let onInputTranscript = initialOptions.onInputTranscript;
  let onTurnComplete = initialOptions.onTurnComplete;

  let sessionSeq = 0;
  let currentSession: LiveSessionResources | null = null;
  let state: ConversationState = 'idle';
  let inputTranscriptAcc = '';
  let utteranceAcc = '';
  let wordSeq = 0;

  const isCurrentSession = (session: LiveSessionResources): boolean =>
    !session.disposed && currentSession === session;

  const updateState = (next: ConversationState) => {
    state = next;
    callbacks.setState(next);
  };

  const resetUiToIdle = (clearTape = false) => {
    inputTranscriptAcc = '';
    utteranceAcc = '';
    callbacks.setConversationActive(false);
    callbacks.setWaveformBars(IDLE_BARS);
    if (clearTape) {
      callbacks.setTapeWords([]);
    }
    updateState('idle');
  };

  const failSession = (session: LiveSessionResources, message = LIVE_UNAVAILABLE_MESSAGE) => {
    const wasCurrent = isCurrentSession(session);
    disposeSessionResources(session);
    if (!wasCurrent) {
      // Stale session failure must NEVER close or alter the current session.
      return;
    }
    currentSession = null;
    resetUiToIdle(false);
    callbacks.setSpeechError(null);
    onUnavailable(message);
  };

  const playAudioChunk = (session: LiveSessionResources, base64Audio: string) => {
    if (!voiceEnabled || !isCurrentSession(session)) return;
    const outCtx = session.outputCtx;
    if (!outCtx) return;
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

    const startAt = Math.max(outCtx.currentTime, session.nextStartTime);
    session.nextStartTime = startAt + buffer.duration;
    session.activeSources.add(src);
    updateState('speaking');

    src.onended = () => {
      session.activeSources.delete(src);
      if (!isCurrentSession(session)) return;
      if (session.activeSources.size === 0) {
        session.nextStartTime = 0;
        if (state === 'speaking') {
          updateState('listening');
        }
      }
    };

    src.start(startAt);
  };

  const pushInputTranscript = (
    session: LiveSessionResources,
    chunk: string,
    isFinal = false,
    endpointReliable = false
  ) => {
    if (!isCurrentSession(session)) return;
    const cleaned = chunk.trim();
    if (!cleaned) return;
    if (!session.activeUtteranceId) {
      session.utteranceSeq += 1;
      session.activeUtteranceId = `s${session.id}-u${session.utteranceSeq}`;
    }
    const utteranceId = session.activeUtteranceId;
    const combined = `${inputTranscriptAcc} ${cleaned}`.trim();
    inputTranscriptAcc = combined;
    const nextUtterance = `${utteranceAcc} ${cleaned}`.trim();
    utteranceAcc = nextUtterance;
    const words = combined.split(/\s+/).filter(Boolean).slice(-MAX_TAPE_WORDS);
    callbacks.setTapeWords(
      words.map((word) => ({
        id: `live-${++wordSeq}-${word}`,
        text: word,
        isFinal: Boolean(isFinal),
      }))
    );
    onInputTranscript?.({
      sessionId: session.id,
      utteranceId,
      chunk: cleaned,
      utterance: nextUtterance,
      isFinal: Boolean(isFinal),
      endpointReliable: Boolean(isFinal && endpointReliable),
    });
    if (isFinal) {
      utteranceAcc = '';
      session.activeUtteranceId = null;
    }
  };

  const invalidatePendingUtterance = () => {
    utteranceAcc = '';
    if (currentSession && !currentSession.disposed) {
      currentSession.utteranceSeq += 1;
      currentSession.activeUtteranceId = null;
    }
  };

  const startSession = async (uiState: LiveUiStatePayload = { confirmationOpen: false }) => {
    if (currentSession && !currentSession.disposed) return;
    if (
      typeof window === 'undefined' ||
      typeof WebSocket === 'undefined' ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      onUnavailable(LIVE_UNAVAILABLE_MESSAGE);
      return;
    }

    const session: LiveSessionResources = {
      id: ++sessionSeq,
      disposed: false,
      sessionReady: false,
      stream: null,
      inputCtx: null,
      outputCtx: null,
      sourceNode: null,
      processorNode: null,
      muteGain: null,
      ws: null,
      connectTimeout: null,
      activeSources: new Set(),
      nextStartTime: 0,
      speechTriggerFrames: 0,
      lastBarUpdate: 0,
      utteranceSeq: 0,
      activeUtteranceId: null,
    };

    currentSession = session;
    inputTranscriptAcc = '';
    utteranceAcc = '';
    callbacks.setTapeWords([]);
    callbacks.setSpeechError(null);
    callbacks.setConversationActive(true);
    updateState('thinking');

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        failSession(session, LIVE_UNAVAILABLE_MESSAGE);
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
      session.stream = stream;
      if (!isCurrentSession(session)) {
        disposeSessionResources(session);
        return;
      }

      const inputCtx = createAudioContextWithFallback(AudioCtx, TARGET_INPUT_RATE);
      session.inputCtx = inputCtx;
      if (!isCurrentSession(session)) {
        disposeSessionResources(session);
        return;
      }

      const outputCtx = createAudioContextWithFallback(AudioCtx, OUTPUT_SAMPLE_RATE);
      session.outputCtx = outputCtx;
      if (!isCurrentSession(session)) {
        disposeSessionResources(session);
        return;
      }

      if (inputCtx.state === 'suspended') {
        try {
          await inputCtx.resume();
        } catch {
          // Checked immediately below via inputCtx.state
        }
        if (!isCurrentSession(session)) {
          disposeSessionResources(session);
          return;
        }
        if (inputCtx.state === 'suspended') {
          failSession(session, LIVE_UNAVAILABLE_MESSAGE);
          return;
        }
      }
      if (outputCtx.state === 'suspended') {
        await outputCtx.resume().catch(() => {});
        if (!isCurrentSession(session)) {
          disposeSessionResources(session);
          return;
        }
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/api/live`);
      session.ws = ws;
      if (!isCurrentSession(session)) {
        disposeSessionResources(session);
        return;
      }

      session.connectTimeout = globalThis.setTimeout(() => {
        if (!isCurrentSession(session)) return;
        if (!session.sessionReady) {
          failSession(session, LIVE_UNAVAILABLE_MESSAGE);
        }
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (!isCurrentSession(session) || session.ws !== ws) return;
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
        if (!isCurrentSession(session) || session.ws !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          session.sessionReady = true;
          if (session.connectTimeout !== null) {
            globalThis.clearTimeout(session.connectTimeout);
            session.connectTimeout = null;
          }
          updateState('listening');
          return;
        }

        if (msg.type === 'error') {
          const errText =
            typeof msg.message === 'string' && msg.message.trim()
              ? msg.message.trim()
              : LIVE_UNAVAILABLE_MESSAGE;
          failSession(session, errText);
          return;
        }

        if (msg.type === 'audio' && typeof msg.audio === 'string') {
          playAudioChunk(session, msg.audio);
          return;
        }

        if (msg.type === 'interrupted') {
          stopSessionPlayback(session);
          if (isCurrentSession(session)) updateState('listening');
          return;
        }

        if (msg.type === 'turn_complete') {
          // Model turn completion does NOT finalize or approve user speech; start a fresh user utterance slot.
          utteranceAcc = '';
          session.activeUtteranceId = null;
          onTurnComplete?.({
            tamil_only_violation: Boolean(msg.tamil_only_violation),
          });
          if (isCurrentSession(session) && session.activeSources.size === 0) {
            updateState('listening');
          }
          return;
        }

        if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
          pushInputTranscript(
            session,
            msg.text,
            msg.is_final === true,
            msg.endpoint_reliable === true
          );
          return;
        }

        if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
          onModelTranscript?.(msg.text);
          return;
        }

        if (msg.type === 'action') {
          updateState('thinking');
          onAction(msg as unknown as LiveTalkActionPayload);
          if (isCurrentSession(session) && session.activeSources.size === 0) {
            updateState('listening');
          }
        }
      };

      ws.onerror = () => {
        if (!isCurrentSession(session) || session.ws !== ws) return;
        failSession(session, LIVE_UNAVAILABLE_MESSAGE);
      };

      ws.onclose = () => {
        if (!isCurrentSession(session) || session.ws !== ws) return;
        failSession(session, LIVE_UNAVAILABLE_MESSAGE);
      };

      const source = inputCtx.createMediaStreamSource(stream);
      session.sourceNode = source;
      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      session.processorNode = processor;
      const muteGain = inputCtx.createGain();
      muteGain.gain.value = 0;
      session.muteGain = muteGain;

      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(inputCtx.destination);

      processor.onaudioprocess = (event) => {
        if (!isCurrentSession(session)) return;
        const socket = session.ws;
        if (!socket || socket.readyState !== WebSocket.OPEN) return;

        const rawChannel = event.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < rawChannel.length; i++) {
          sumSq += rawChannel[i] * rawChannel[i];
        }
        const rms = Math.sqrt(sumSq / Math.max(1, rawChannel.length));

        // Echo prevention + barge-in
        if (state === 'speaking') {
          if (rms > 0.065) {
            session.speechTriggerFrames += 1;
            if (session.speechTriggerFrames >= 2) {
              session.speechTriggerFrames = 0;
              stopSessionPlayback(session);
              updateState('listening');
            } else {
              return;
            }
          } else {
            session.speechTriggerFrames = 0;
            return;
          }
        } else {
          session.speechTriggerFrames = 0;
        }

        const now = Date.now();
        if (now - session.lastBarUpdate > 75) {
          session.lastBarUpdate = now;
          if (state === 'listening') {
            const level = Math.min(1, Math.max(0.16, rms * 6));
            callbacks.setWaveformBars(
              IDLE_BARS.map((base, idx) => {
                const wave = Math.sin(now / 110 + idx * 0.9) * 0.25 + 0.75;
                return Math.min(1, Math.max(0.16, base * 0.35 + level * wave));
              })
            );
          } else {
            callbacks.setWaveformBars(IDLE_BARS);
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
      failSession(session, LIVE_UNAVAILABLE_MESSAGE);
    }
  };

  const endSession = () => {
    const existing = currentSession;
    currentSession = null;
    if (existing) {
      disposeSessionResources(existing);
    }
    resetUiToIdle(true);
  };

  const interruptAndListen = () => {
    if (!currentSession || currentSession.disposed) return;
    stopSessionPlayback(currentSession);
    updateState('listening');
  };

  const sendUiState = (uiState: LiveUiStatePayload) => {
    const session = currentSession;
    const ws = session && !session.disposed ? session.ws : null;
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
          openBillItems: uiState.openBillItems ?? [],
        })
      );
    }
  };

  const sendText = (text: string) => {
    const session = currentSession;
    const ws = session && !session.disposed ? session.ws : null;
    if (ws && ws.readyState === WebSocket.OPEN && text.trim()) {
      ws.send(JSON.stringify({ type: 'text', text: text.trim() }));
    }
  };

  const cleanup = () => {
    const existing = currentSession;
    currentSession = null;
    if (existing) {
      disposeSessionResources(existing);
    }
    resetUiToIdle(false);
  };

  const updateOptions = (next: UseLiveTalkOptions) => {
    voiceEnabled = next.voiceEnabled ?? true;
    onAction = next.onAction;
    onUnavailable = next.onUnavailable;
    onModelTranscript = next.onModelTranscript;
    onInputTranscript = next.onInputTranscript;
    onTurnComplete = next.onTurnComplete;
  };

  return {
    updateOptions,
    startSession,
    endSession,
    interruptAndListen,
    invalidatePendingUtterance,
    sendUiState,
    sendText,
    cleanup,
    getSnapshot: () => ({
      active: Boolean(currentSession && !currentSession.disposed),
      sessionId: currentSession?.id ?? null,
      utteranceId: currentSession?.activeUtteranceId ?? null,
      state,
    }),
  };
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

  const controllerRef = useRef<ReturnType<typeof createLiveTalkController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createLiveTalkController(
      {
        voiceEnabled,
        onAction,
        onUnavailable,
        onModelTranscript,
        onInputTranscript,
        onTurnComplete,
      },
      {
        setConversationActive,
        setState,
        setTapeWords,
        setWaveformBars,
        setSpeechError,
      }
    );
  }
  controllerRef.current.updateOptions({
    voiceEnabled,
    onAction,
    onUnavailable,
    onModelTranscript,
    onInputTranscript,
    onTurnComplete,
  });

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const onHide = () => {
      if (controller.getSnapshot().active) {
        controller.cleanup();
      }
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      controller.cleanup();
    };
  }, []);

  const startSession = useCallback(
    async (uiState: LiveUiStatePayload = { confirmationOpen: false }) => {
      await controllerRef.current?.startSession(uiState);
    },
    []
  );

  const endSession = useCallback(() => {
    controllerRef.current?.endSession();
  }, []);

  const interruptAndListen = useCallback(() => {
    controllerRef.current?.interruptAndListen();
  }, []);

  const sendUiState = useCallback((uiState: LiveUiStatePayload) => {
    controllerRef.current?.sendUiState(uiState);
  }, []);

  const sendText = useCallback((text: string) => {
    controllerRef.current?.sendText(text);
  }, []);

  const invalidatePendingUtterance = useCallback(() => {
    controllerRef.current?.invalidatePendingUtterance();
  }, []);

  const getActiveSessionId = useCallback(
    () => controllerRef.current?.getSnapshot().sessionId ?? null,
    []
  );

  const getCurrentUtteranceId = useCallback(
    () => controllerRef.current?.getSnapshot().utteranceId ?? null,
    []
  );

  return {
    conversationActive,
    state,
    tapeWords,
    waveformBars,
    speechError,
    startSession,
    endSession,
    interruptAndListen,
    invalidatePendingUtterance,
    getActiveSessionId,
    getCurrentUtteranceId,
    sendUiState,
    sendText,
    setTapeWords,
  };
}
