import test from 'node:test';
import assert from 'node:assert/strict';
import type { AudioCapturePayload, ConversationState, TapeWordToken } from '../src/types';
import {
  createSpeechConversationController,
  type SpeechRecognitionErrorEventLike,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
} from '../src/hooks/useSpeech';
import { MAX_CONSECUTIVE_SPEECH_ERRORS } from '../src/hooks/speechCaptureState';

interface MockTrack {
  stopCount: number;
  stop: () => void;
}

interface MockStream {
  tracks: MockTrack[];
  getTracks: () => MockTrack[];
}

function createMockStream(trackCount = 1): MockStream {
  const tracks: MockTrack[] = Array.from({ length: trackCount }, () => {
    const track: MockTrack = {
      stopCount: 0,
      stop() {
        track.stopCount += 1;
      },
    };
    return track;
  });
  return {
    tracks,
    getTracks: () => tracks,
  };
}

class MockSpeechRecognition implements SpeechRecognitionLike {
  static instances: MockSpeechRecognition[] = [];
  static throwOnStart = false;

  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onaudiostart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null = null;
  onend: (() => void) | null = null;

  startCount = 0;
  stopCount = 0;
  abortCount = 0;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  start() {
    this.startCount += 1;
    if (MockSpeechRecognition.throwOnStart) {
      throw new Error('recognition start failed');
    }
  }

  stop() {
    this.stopCount += 1;
  }

  abort() {
    this.abortCount += 1;
  }
}

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  static throwOnStart = false;
  static delayStopMs = 0;
  static isTypeSupported = () => true;

  state: 'inactive' | 'recording' = 'inactive';
  mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  stopCount = 0;
  startCount = 0;
  stream: unknown;

  constructor(stream: unknown, opts?: { mimeType?: string }) {
    this.stream = stream;
    this.mimeType = opts?.mimeType || 'audio/webm';
    MockMediaRecorder.instances.push(this);
  }

  start() {
    this.startCount += 1;
    if (MockMediaRecorder.throwOnStart) {
      throw new Error('MediaRecorder start failed');
    }
    this.state = 'recording';
  }

  emitChunk(content = 'audio-bytes') {
    this.ondataavailable?.({ data: new Blob([content], { type: this.mimeType }) });
  }

  stop() {
    this.stopCount += 1;
    this.state = 'inactive';
    const fireStop = () => {
      this.onstop?.();
    };
    if (MockMediaRecorder.delayStopMs > 0) {
      globalThis.setTimeout(fireStop, MockMediaRecorder.delayStopMs);
    } else {
      queueMicrotask(fireStop);
    }
  }
}

function makeResultEvent(transcript: string, isFinal: boolean, confidence = 0.92): SpeechRecognitionEventLike {
  return {
    resultIndex: 0,
    results: [
      {
        isFinal,
        0: { transcript, confidence },
      },
    ],
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

interface EnvConfig {
  withSpeechRecognition?: boolean;
  getUserMedia?: () => Promise<MockStream>;
  withMediaRecorder?: boolean;
  audioContextThrows?: boolean;
}

function installBrowserEnv(cfg: EnvConfig = {}) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder;

  MockSpeechRecognition.instances = [];
  MockSpeechRecognition.throwOnStart = false;
  MockMediaRecorder.instances = [];
  MockMediaRecorder.throwOnStart = false;
  MockMediaRecorder.delayStopMs = 0;

  const mockWindow: Record<string, unknown> = {
    location: { protocol: 'https:', hostname: 'kuralkhata.local' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };

  if (cfg.withSpeechRecognition !== false) {
    mockWindow.SpeechRecognition = MockSpeechRecognition;
  }

  if (cfg.audioContextThrows) {
    mockWindow.AudioContext = class BrokenAudioContext {
      constructor() {
        throw new Error('AudioContext blocked');
      }
    };
  }

  (globalThis as Record<string, unknown>).window = mockWindow;

  const mockNavigator = cfg.getUserMedia
    ? { mediaDevices: { getUserMedia: cfg.getUserMedia } }
    : {};
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: mockNavigator,
  });

  if (cfg.withMediaRecorder !== false) {
    (globalThis as Record<string, unknown>).MediaRecorder = MockMediaRecorder;
  } else {
    delete (globalThis as Record<string, unknown>).MediaRecorder;
  }

  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    if (prevNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    if (prevMediaRecorder === undefined) {
      delete (globalThis as Record<string, unknown>).MediaRecorder;
    } else {
      (globalThis as Record<string, unknown>).MediaRecorder = prevMediaRecorder;
    }
  };
}

function createHarness(lang: 'ta-IN' | 'en-IN' = 'ta-IN') {
  const ui = {
    conversationActive: false,
    state: 'idle' as ConversationState,
    interimText: '',
    tapeWords: [] as TapeWordToken[],
    waveformBars: [] as number[],
    speechError: null as string | null,
    fallbackLangUsed: false,
    stateHistory: [] as ConversationState[],
    submissions: [] as Array<{ transcript: string; confidence: number; audio?: AudioCapturePayload }>,
  };

  const controller = createSpeechConversationController(
    {
      lang,
      voiceEnabled: false,
      onFinalUtterance: (transcript, confidence, audio) => {
        ui.submissions.push({ transcript, confidence, audio });
      },
    },
    {
      setConversationActive: (v) => {
        ui.conversationActive = v;
      },
      setState: (s) => {
        ui.state = s;
        ui.stateHistory.push(s);
      },
      setInterimText: (t) => {
        ui.interimText = t;
      },
      setTapeWords: (updater) => {
        ui.tapeWords = typeof updater === 'function' ? updater(ui.tapeWords) : updater;
      },
      setWaveformBars: (bars) => {
        ui.waveformBars = bars;
      },
      setSpeechError: (err) => {
        ui.speechError = err;
      },
      setFallbackLangUsed: (used) => {
        ui.fallbackLangUsed = used;
      },
    }
  );

  return { controller, ui };
}

test('network error followed by onend schedules exactly ONE restart (no duplicate recognizer)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restore = installBrowserEnv({ withSpeechRecognition: true, withMediaRecorder: false });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();

    assert.equal(MockSpeechRecognition.instances.length, 1);
    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);

    const rec1 = MockSpeechRecognition.instances[0];
    rec1.onerror?.({ error: 'network' });
    rec1.onend?.();

    // Advance past both old 260ms and 320ms windows and well beyond
    t.mock.timers.tick(260);
    assert.equal(MockSpeechRecognition.instances.length, 1, 'must not restart early at 260ms from onend');

    t.mock.timers.tick(60); // 320ms total
    assert.equal(MockSpeechRecognition.instances.length, 2, 'must restart exactly once at 320ms');

    t.mock.timers.tick(1000);
    assert.equal(MockSpeechRecognition.instances.length, 2, 'must not spawn a duplicate recognizer');
    assert.equal(ui.state, 'listening');
    assert.equal(ui.submissions.length, 0);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('late callbacks from a replaced or intentionally aborted recognizer are ignored before touching buffers or timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restore = installBrowserEnv({ withSpeechRecognition: true, withMediaRecorder: false });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();

    const rec1 = MockSpeechRecognition.instances[0];
    // Capture callback references before teardown detaches them (simulating queued browser events)
    const staleOnResult = rec1.onresult;
    const staleOnError = rec1.onerror;
    const staleOnEnd = rec1.onend;

    // Trigger single retry to replace rec1 with rec2
    rec1.onerror?.({ error: 'network' });
    t.mock.timers.tick(320);
    assert.equal(MockSpeechRecognition.instances.length, 2);

    const rec2 = MockSpeechRecognition.instances[1];
    rec2.onresult?.(makeResultEvent('1 kilo sugar', false));
    assert.equal(ui.interimText, '1 kilo sugar');

    // Late callbacks from old rec1 must NOT touch rec2's buffers, timers, or submissions
    staleOnResult?.(makeResultEvent('stale ghost item', true));
    staleOnError?.({ error: 'network' });
    staleOnEnd?.();

    assert.equal(ui.submissions.length, 0, 'late final result from old recognizer must be ignored');
    assert.equal(ui.interimText, '1 kilo sugar', 'active recognizer interim buffer must stay intact');
    assert.equal(MockSpeechRecognition.instances.length, 2, 'late error/end must not restart recognizer');

    // Now abort intentionally via endConversation and fire late events from rec2
    const staleRec2Result = rec2.onresult;
    const staleRec2End = rec2.onend;
    controller.endConversation();
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);

    staleRec2Result?.(makeResultEvent('post-abort ghost', true));
    staleRec2End?.();
    t.mock.timers.tick(2000);

    assert.equal(ui.submissions.length, 0);
    assert.equal(ui.state, 'idle');
    assert.equal(MockSpeechRecognition.instances.length, 2);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('language-not-supported retries once in en-IN without duplicate restart, and stops cleanly if en-IN also fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restore = installBrowserEnv({ withSpeechRecognition: true, withMediaRecorder: false });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();

    const rec1 = MockSpeechRecognition.instances[0];
    assert.equal(rec1.lang, 'ta-IN');

    rec1.onerror?.({ error: 'language-not-supported' });
    rec1.onend?.();

    t.mock.timers.tick(250);
    assert.equal(MockSpeechRecognition.instances.length, 2);
    const rec2 = MockSpeechRecognition.instances[1];
    assert.equal(rec2.lang, 'en-IN');
    assert.equal(ui.fallbackLangUsed, true);

    t.mock.timers.tick(500);
    assert.equal(MockSpeechRecognition.instances.length, 2, 'onend must not schedule a duplicate restart');

    // If en-IN also fails with language-not-supported, stop cleanly with a recovery message
    rec2.onerror?.({ error: 'language-not-supported' });
    rec2.onend?.();
    t.mock.timers.tick(1000);

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.ok(ui.speechError && ui.speechError.length > 0);
    assert.equal(MockSpeechRecognition.instances.length, 2);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('repeated recoverable failures are bounded, release tracks, show retry error, and allow manual retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = createMockStream(2);
  const restore = installBrowserEnv({
    withSpeechRecognition: true,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    assert.equal(MockSpeechRecognition.instances.length, 1);

    for (let attempt = 0; attempt < MAX_CONSECUTIVE_SPEECH_ERRORS; attempt++) {
      const current = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
      current.onerror?.({ error: 'network' });
      current.onend?.();
      t.mock.timers.tick(400);
    }

    assert.equal(
      MockSpeechRecognition.instances.length,
      MAX_CONSECUTIVE_SPEECH_ERRORS,
      'must stop restarting once repeated error bound is reached'
    );
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.ok(ui.speechError && /Retry/i.test(ui.speechError));
    assert.ok(
      stream.tracks.every((tr) => tr.stopCount === 1),
      'all acquired audio tracks must be released on repeated failure'
    );

    // No further retries after advancing timers
    t.mock.timers.tick(5000);
    assert.equal(MockSpeechRecognition.instances.length, MAX_CONSECUTIVE_SPEECH_ERRORS);

    // Usable retry action restarts cleanly
    controller.startConversation();
    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);
    assert.equal(ui.speechError, null);
    assert.equal(MockSpeechRecognition.instances.length, MAX_CONSECUTIVE_SPEECH_ERRORS + 1);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('preserves usable interim text or recorded audio before replacing a segment on network error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = createMockStream(1);
  const restore = installBrowserEnv({
    withSpeechRecognition: true,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    // Case A: buffered interim text preserved on network error
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    const rec1 = MockSpeechRecognition.instances[0];
    rec1.onresult?.(makeResultEvent('அரை கிலோ தக்காளி', false));
    rec1.onerror?.({ error: 'network' });
    rec1.onend?.();
    await flushMicrotasks();

    assert.equal(ui.submissions.length, 1);
    assert.equal(ui.submissions[0].transcript, 'அரை கிலோ தக்காளி');
    assert.equal(ui.state, 'thinking');
    controller.endConversation();

    // Case B: recorded audio preserved when browser STT fails with network error before producing text
    const { controller: c2, ui: ui2 } = createHarness('ta-IN');
    c2.startConversation();
    await flushMicrotasks();

    const recAudio = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    const mediaRec = MockMediaRecorder.instances[MockMediaRecorder.instances.length - 1];
    assert.ok(mediaRec, 'companion MediaRecorder should be active');
    mediaRec.emitChunk('recorded-tamil-speech');

    recAudio.onerror?.({ error: 'network' });
    recAudio.onend?.();
    await flushMicrotasks(16);

    assert.equal(ui2.submissions.length, 1, 'usable recorded audio must be submitted instead of dropped');
    assert.equal(ui2.submissions[0].transcript, '');
    assert.ok(ui2.submissions[0].audio?.base64, 'audio payload must be attached');
    assert.equal(ui2.state, 'thinking');

    c2.cleanup();
  } finally {
    restore();
  }
});

test('recorder-only mode: permission denied never enters listening and shows specific recovery message', async () => {
  let rejectPermission!: (err: Error) => void;
  const permissionPromise = new Promise<MockStream>((_res, rej) => {
    rejectPermission = rej;
  });

  const restore = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    getUserMedia: () => permissionPromise,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();

    // Must NOT enter listening while permission prompt is pending
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.stateHistory.includes('listening'), false);

    const deniedErr = new Error('Permission denied');
    deniedErr.name = 'NotAllowedError';
    rejectPermission(deniedErr);
    await flushMicrotasks();

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.stateHistory.includes('listening'), false, 'must never enter listening on denial');
    assert.ok(ui.speechError && /permission denied/i.test(ui.speechError));
    assert.equal(MockMediaRecorder.instances.length, 0);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('recorder-only mode: missing device and recorder startup failure release tracks and return to idle', async () => {
  // 1. Missing device (NotFoundError)
  const restoreMissing = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    getUserMedia: async () => {
      const err = new Error('No mic');
      err.name = 'NotFoundError';
      throw err;
    },
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.ok(ui.speechError && /No microphone found/i.test(ui.speechError));
    controller.cleanup();
  } finally {
    restoreMissing();
  }

  // 2. Recorder startup failure after getUserMedia succeeds -> must release acquired tracks!
  const stream = createMockStream(2);
  const restoreRecFail = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    MockMediaRecorder.throwOnStart = true;
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.stateHistory.includes('listening'), false);
    assert.ok(ui.speechError && /audio recording/i.test(ui.speechError));
    assert.ok(
      stream.tracks.every((tr) => tr.stopCount === 1),
      'acquired stream tracks must be stopped when MediaRecorder fails to start'
    );
    controller.cleanup();
  } finally {
    restoreRecFail();
  }
});

test('recorder-only mode: Stop while permission is pending stops tracks on late resolve and stays idle', async () => {
  let resolvePermission!: (stream: MockStream) => void;
  const permissionPromise = new Promise<MockStream>((res) => {
    resolvePermission = res;
  });

  const restore = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    getUserMedia: () => permissionPromise,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);

    // User taps Stop while permission prompt is still open
    const stoppedPayload = await controller.endConversationWithAudio();
    assert.equal(stoppedPayload, null);

    // Permission resolves afterwards
    const stream = createMockStream(2);
    resolvePermission(stream);
    await flushMicrotasks();

    assert.ok(
      stream.tracks.every((tr) => tr.stopCount === 1),
      'late-resolved stream tracks must be stopped immediately after Stop'
    );
    assert.equal(MockMediaRecorder.instances.length, 0, 'recorder must not start after Stop');
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.stateHistory.includes('listening'), false);
    assert.equal(ui.speechError, null);

    controller.cleanup();
  } finally {
    restore();
  }
});

test('recorder-only mode: enters listening only after getUserMedia + MediaRecorder succeed, and releases tracks on stop', async () => {
  let resolvePermission!: (stream: MockStream) => void;
  const permissionPromise = new Promise<MockStream>((res) => {
    resolvePermission = res;
  });
  const stream = createMockStream(1);

  const restore = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    audioContextThrows: true, // optional analyser failure must NOT break recorder-only capture
    getUserMedia: () => permissionPromise,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    assert.equal(ui.state, 'idle', 'must stay idle until capture actually starts');
    assert.equal(ui.conversationActive, false);

    resolvePermission(stream);
    await flushMicrotasks();

    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);
    assert.equal(ui.speechError, null);
    assert.equal(MockMediaRecorder.instances.length, 1);

    MockMediaRecorder.instances[0].emitChunk('voice-order');
    const captured = await controller.endConversationWithAudio();
    assert.ok(captured && captured.audio?.base64, 'recorded audio should be harvested on stop');
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.ok(stream.tracks.every((tr) => tr.stopCount === 1), 'tracks must be released after stop');

    controller.cleanup();
  } finally {
    restore();
  }
});

test('optional analyser failure preserves working browser SpeechRecognition path', async () => {
  const stream = createMockStream(1);
  const restore = installBrowserEnv({
    withSpeechRecognition: true,
    withMediaRecorder: true,
    audioContextThrows: true,
    getUserMedia: async () => stream,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);
    assert.equal(ui.speechError, null);
    assert.equal(controller.getSnapshot().analyserActive, false);

    // Browser SpeechRecognition still works end-to-end
    const rec1 = MockSpeechRecognition.instances[0];
    rec1.onresult?.(makeResultEvent('1 kilo sugar', true));
    await flushMicrotasks(12);

    assert.equal(ui.submissions.length, 1);
    assert.equal(ui.submissions[0].transcript, '1 kilo sugar');

    controller.cleanup();
    assert.ok(stream.tracks.every((tr) => tr.stopCount === 1));
  } finally {
    restore();
  }
});

test('tick racing with final result and onend submits a single spoken command at most once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = createMockStream(1);
  const restore = installBrowserEnv({
    withSpeechRecognition: true,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    // Race A: onresult(final) wins while MediaRecorder.stop() is async, then user taps Tick before harvest completes
    MockMediaRecorder.delayStopMs = 50;
    const { controller: cA, ui: uiA } = createHarness('ta-IN');
    cA.startConversation();
    await flushMicrotasks();

    const recA = MockSpeechRecognition.instances[0];
    const mediaRecA = MockMediaRecorder.instances[0];
    mediaRecA.emitChunk('audio-a');

    recA.onresult?.(makeResultEvent('2 kg rice', true));
    // Tick tapped right as final fires (before 50ms MediaRecorder.onstop finishes!)
    const tickFlushA = await cA.flushCurrentUtteranceWithAudio();
    assert.equal(tickFlushA, null, 'tick must NOT double-submit when final already claimed segment');

    t.mock.timers.tick(60);
    await flushMicrotasks(12);
    assert.equal(uiA.submissions.length, 1, 'total submissions must be exactly 1');
    assert.equal(uiA.submissions[0].transcript, '2 kg rice');
    cA.cleanup();

    // Race B: User taps Tick FIRST on interim text while late onresult(final) + onend fire before harvest finishes
    const { controller: cB, ui: uiB } = createHarness('ta-IN');
    cB.startConversation();
    await flushMicrotasks();

    const recB = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    const mediaRecB = MockMediaRecorder.instances[MockMediaRecorder.instances.length - 1];
    mediaRecB.emitChunk('audio-b');
    const savedOnResultB = recB.onresult;
    const savedOnEndB = recB.onend;

    recB.onresult?.(makeResultEvent('1 kg paruppu', false));
    const tickPromiseB = cB.flushCurrentUtteranceWithAudio();

    // Late final + end fire during async audio harvest
    savedOnResultB?.(makeResultEvent('1 kg paruppu', true));
    savedOnEndB?.();

    t.mock.timers.tick(60);
    const tickFlushB = await tickPromiseB;
    await flushMicrotasks(12);

    assert.ok(tickFlushB !== null, 'tick flush should return the single captured payload');
    assert.equal(tickFlushB.text, '1 kg paruppu');
    assert.equal(uiB.submissions.length, 0, 'late final/end must NOT also trigger onFinalUtterance');
    cB.cleanup();

    // Race C: onend with buffered interim text fires right before Tick
    const { controller: cC, ui: uiC } = createHarness('ta-IN');
    cC.startConversation();
    await flushMicrotasks();

    const recC = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    recC.onresult?.(makeResultEvent('half kilo thakkali', false));
    recC.onend?.();
    const tickFlushC = await cC.flushCurrentUtteranceWithAudio();
    assert.equal(tickFlushC, null, 'tick must NOT double-submit after onend flushed interim text');

    t.mock.timers.tick(60);
    await flushMicrotasks(12);
    assert.equal(uiC.submissions.length, 1);
    assert.equal(uiC.submissions[0].transcript, 'half kilo thakkali');
    cC.cleanup();
  } finally {
    restore();
  }
});

test('Priority 2: recorder isolation & submission identity prevent cross-recorder audio bleed on discard/restart, while preserving intentional end-and-submit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const stream = createMockStream(1);
  const restore = installBrowserEnv({
    withSpeechRecognition: true,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    MockMediaRecorder.delayStopMs = 50;
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    // Recorder A captures audio-A and recognizer A emits final transcript A with a 50 ms stop delay.
    const recA = MockSpeechRecognition.instances[0];
    const mediaRecA = MockMediaRecorder.instances[0];
    assert.ok(recA && mediaRecA);
    mediaRecA.emitChunk('audio-A');

    recA.onresult?.(makeResultEvent('transcript A', true));
    // Recorder A's stop is now pending for 50 ms. Immediately discard A and start B.
    controller.discardUtterance();
    await flushMicrotasks();

    assert.equal(MockSpeechRecognition.instances.length, 2, 'discard should start recognizer B');
    assert.equal(MockMediaRecorder.instances.length, 2, 'discard should start replacement recorder B');
    const recB = MockSpeechRecognition.instances[1];
    const mediaRecB = MockMediaRecorder.instances[1];

    // Deliver a chunk to recorder B BEFORE recorder A finishes its delayed stop!
    mediaRecB.emitChunk('audio-B');

    // Now advance past recorder A's 50 ms delayed stop.
    t.mock.timers.tick(60);
    await flushMicrotasks(16);

    // Stale submission A must be completely invalidated — never paired with audio-B or emitted.
    assert.equal(ui.submissions.length, 0, 'discarded submission A must NOT emit after delayed stop');

    // Recorder B must still have its own isolated audio-B available for its own submission!
    recB.onresult?.(makeResultEvent('transcript B', true));
    t.mock.timers.tick(60);
    await flushMicrotasks(16);

    assert.equal(ui.submissions.length, 1, 'only submission B must fire');
    assert.equal(ui.submissions[0].transcript, 'transcript B');
    assert.ok(ui.submissions[0].audio?.base64, 'submission B must include its own audio');
    const decodedB = Buffer.from(ui.submissions[0].audio!.base64, 'base64').toString('utf8');
    assert.equal(decodedB, 'audio-B', 'submission B must carry exact bytes of audio-B (no cross-bleed)');

    // Cleanup during an in-flight harvest must also invalidate stale completion.
    controller.interruptAndListen();
    await flushMicrotasks();
    const recC = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    const mediaRecC = MockMediaRecorder.instances[MockMediaRecorder.instances.length - 1];
    mediaRecC.emitChunk('audio-C');
    recC.onresult?.(makeResultEvent('transcript C', true));
    controller.cleanup();
    t.mock.timers.tick(60);
    await flushMicrotasks(16);
    assert.equal(ui.submissions.length, 1, 'cleanup must invalidate stale in-flight completion');

    // Intentional end-and-submit (endConversationWithAudio) preserves exact-once submission with its own audio.
    const { controller: cEnd, ui: uiEnd } = createHarness('ta-IN');
    cEnd.startConversation();
    await flushMicrotasks();
    const recEnd = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    const mediaRecEnd = MockMediaRecorder.instances[MockMediaRecorder.instances.length - 1];
    mediaRecEnd.emitChunk('audio-end');
    recEnd.onresult?.(makeResultEvent('2 kg rice', false));

    const endPromise = cEnd.endConversationWithAudio();
    t.mock.timers.tick(60);
    const endPayload = await endPromise;
    await flushMicrotasks(12);

    assert.ok(endPayload !== null, 'intentional end-and-submit must return the buffered capture');
    assert.equal(endPayload.text, '2 kg rice');
    assert.ok(endPayload.audio?.base64);
    assert.equal(Buffer.from(endPayload.audio!.base64, 'base64').toString('utf8'), 'audio-end');
    assert.equal(uiEnd.submissions.length, 0, 'end-and-submit must not also double-emit via onFinalUtterance');
    assert.equal(uiEnd.state, 'idle');
    cEnd.cleanup();
  } finally {
    restore();
  }
});

test('Priority 3A: recorder-only empty tick harvest starts replacement recorder before listening, supports second recording, or fails to idle with Retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const stream = createMockStream(1);
  const restore = installBrowserEnv({
    withSpeechRecognition: false,
    withMediaRecorder: true,
    getUserMedia: async () => stream,
  });
  try {
    const { controller, ui } = createHarness('ta-IN');
    controller.startConversation();
    await flushMicrotasks();

    assert.equal(ui.state, 'listening');
    assert.equal(MockMediaRecorder.instances.length, 1);

    // Advance >= 250ms with NO chunks emitted -> tick harvests empty audio.
    t.mock.timers.tick(300);
    const emptyHarvest = await controller.flushCurrentUtteranceWithAudio();
    await flushMicrotasks();

    assert.equal(emptyHarvest, null, 'empty harvest should return null');
    assert.equal(MockMediaRecorder.instances.length, 2, 'must start a replacement recorder BEFORE entering listening');
    assert.equal(MockMediaRecorder.instances[1].state, 'recording');
    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);
    assert.equal(ui.speechError, null);

    // Second recording succeeds and returns exact payload bytes!
    MockMediaRecorder.instances[1].emitChunk('second-take-bytes');
    const secondHarvest = await controller.flushCurrentUtteranceWithAudio();
    await flushMicrotasks();

    assert.ok(secondHarvest && secondHarvest.audio?.base64, 'second recording should succeed after empty harvest recovery');
    assert.equal(
      Buffer.from(secondHarvest.audio!.base64, 'base64').toString('utf8'),
      'second-take-bytes'
    );

    // Now test failure to start replacement recorder on empty harvest -> must return to idle with actionable Retry!
    controller.interruptAndListen();
    await flushMicrotasks();
    assert.equal(MockMediaRecorder.instances.length, 3);
    t.mock.timers.tick(300);

    MockMediaRecorder.throwOnStart = true;
    const failedRecovery = await controller.flushCurrentUtteranceWithAudio();
    await flushMicrotasks();

    assert.equal(failedRecovery, null);
    assert.equal(ui.state, 'idle', 'must return to idle if replacement recorder cannot start');
    assert.equal(ui.conversationActive, false);
    assert.ok(ui.speechError && /audio recording/i.test(ui.speechError));
    assert.ok(stream.tracks.every((tr) => tr.stopCount === 1), 'tracks must be released on recovery failure');

    controller.cleanup();
  } finally {
    restore();
  }
});

test('Priority 4: language fallback resets on fresh conversation start and on explicit language change while staying bounded per session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restore = installBrowserEnv({ withSpeechRecognition: true, withMediaRecorder: false });
  try {
    const { controller, ui } = createHarness('ta-IN');

    // Session 1: ta-IN fails with language-not-supported -> falls back to en-IN.
    controller.startConversation();
    const rec1 = MockSpeechRecognition.instances[0];
    assert.equal(rec1.lang, 'ta-IN');

    rec1.onerror?.({ error: 'language-not-supported' });
    rec1.onend?.();
    t.mock.timers.tick(250);

    assert.equal(MockSpeechRecognition.instances.length, 2);
    const rec2 = MockSpeechRecognition.instances[1];
    assert.equal(rec2.lang, 'en-IN');
    assert.equal(ui.fallbackLangUsed, true);

    // End session 1, then start a fresh session with ta-IN still selected -> must retry ta-IN!
    controller.endConversation();
    controller.startConversation();

    assert.equal(MockSpeechRecognition.instances.length, 3);
    const rec3 = MockSpeechRecognition.instances[2];
    assert.equal(rec3.lang, 'ta-IN');
    assert.equal(ui.fallbackLangUsed, false);
    assert.deepEqual(
      MockSpeechRecognition.instances.map((r) => r.lang),
      ['ta-IN', 'en-IN', 'ta-IN']
    );

    // Trigger fallback again in session 2 -> en-IN, then verify explicit language change resets fallbackLangUsed.
    rec3.onerror?.({ error: 'language-not-supported' });
    rec3.onend?.();
    t.mock.timers.tick(250);
    assert.equal(MockSpeechRecognition.instances.length, 4);
    assert.equal(MockSpeechRecognition.instances[3].lang, 'en-IN');
    assert.equal(ui.fallbackLangUsed, true);

    controller.updateOptions({
      lang: 'en-IN',
      voiceEnabled: false,
      onFinalUtterance: () => {},
    });
    assert.equal(ui.fallbackLangUsed, false, 'explicit language change must reset fallbackLangUsed');

    controller.updateOptions({
      lang: 'ta-IN',
      voiceEnabled: false,
      onFinalUtterance: () => {},
    });
    controller.interruptAndListen();
    const rec5 = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    assert.equal(rec5.lang, 'ta-IN', 'switching back to ta-IN must use ta-IN rather than stuck en-IN');

    // Within a single session, fallback remains bounded (ta-IN -> en-IN -> stops with error).
    rec5.onerror?.({ error: 'language-not-supported' });
    rec5.onend?.();
    t.mock.timers.tick(250);
    const rec6 = MockSpeechRecognition.instances[MockSpeechRecognition.instances.length - 1];
    assert.equal(rec6.lang, 'en-IN');

    rec6.onerror?.({ error: 'language-not-supported' });
    rec6.onend?.();
    t.mock.timers.tick(500);
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.ok(ui.speechError && ui.speechError.length > 0);

    controller.cleanup();
  } finally {
    restore();
  }
});

