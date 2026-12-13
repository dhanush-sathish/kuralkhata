import test from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationState, TapeWordToken } from '../src/types';
import { createLiveTalkController, type LiveTalkActionPayload } from '../src/hooks/useLiveTalk';

interface MockTrack {
  stopCount: number;
  stop: () => void;
}

interface MockStream {
  id: string;
  tracks: MockTrack[];
  getTracks: () => MockTrack[];
}

function createMockStream(id: string, trackCount = 1): MockStream {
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
    id,
    tracks,
    getTracks: () => tracks,
  };
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  closeCount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closeCount += 1;
    this.readyState = MockWebSocket.CLOSED;
  }
}

class MockScriptProcessor {
  static instances: MockScriptProcessor[] = [];
  onaudioprocess: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null = null;
  disconnected = false;

  constructor() {
    MockScriptProcessor.instances.push(this);
  }

  connect() {}

  disconnect() {
    this.disconnected = true;
  }

  emitAudioFrame(sampleVal = 0.25) {
    const samples = new Float32Array(2048);
    samples.fill(sampleVal);
    this.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () => samples,
      },
    });
  }
}

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  static nextResumePromise: (() => Promise<void>) | null = null;
  static throwOnCreateProcessor = false;
  static rejectExplicitSampleRates = false;
  static remainSuspendedOnResume = false;
  static rejectResume = false;

  sampleRate: number;
  state: 'running' | 'suspended' | 'closed' = 'running';
  currentTime = 0;
  destination = {};
  closeCount = 0;
  resumeCount = 0;

  constructor(opts?: { sampleRate?: number }) {
    if (MockAudioContext.rejectExplicitSampleRates && opts?.sampleRate !== undefined) {
      throw new Error(`Unsupported sampleRate ${opts.sampleRate}`);
    }
    this.sampleRate = opts?.sampleRate ?? 48000;
    if (
      MockAudioContext.nextResumePromise ||
      MockAudioContext.remainSuspendedOnResume ||
      MockAudioContext.rejectResume
    ) {
      this.state = 'suspended';
    }
    MockAudioContext.instances.push(this);
  }

  async resume() {
    this.resumeCount += 1;
    if (MockAudioContext.rejectResume) {
      throw new Error('NotAllowedError: AudioContext resume blocked');
    }
    if (MockAudioContext.nextResumePromise) {
      const fn = MockAudioContext.nextResumePromise;
      MockAudioContext.nextResumePromise = null;
      await fn();
    }
    if (this.state === 'suspended' && !MockAudioContext.remainSuspendedOnResume) {
      this.state = 'running';
    }
  }

  async close() {
    this.closeCount += 1;
    this.state = 'closed';
  }

  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }

  createScriptProcessor() {
    if (MockAudioContext.throwOnCreateProcessor) {
      throw new Error('ScriptProcessor init failed');
    }
    return new MockScriptProcessor();
  }

  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }
}

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function installLiveBrowserEnv(getUserMedia: () => Promise<MockStream>) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWebSocket = (globalThis as Record<string, unknown>).WebSocket;

  MockWebSocket.instances = [];
  MockAudioContext.instances = [];
  MockAudioContext.nextResumePromise = null;
  MockAudioContext.throwOnCreateProcessor = false;
  MockAudioContext.rejectExplicitSampleRates = false;
  MockAudioContext.remainSuspendedOnResume = false;
  MockAudioContext.rejectResume = false;
  MockScriptProcessor.instances = [];

  (globalThis as Record<string, unknown>).window = {
    location: { protocol: 'https:', host: 'kuralkhata.local' },
    AudioContext: MockAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: { getUserMedia },
    },
  });

  (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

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
    if (prevWebSocket === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocket;
    } else {
      (globalThis as Record<string, unknown>).WebSocket = prevWebSocket;
    }
  };
}

function createHarness() {
  const ui = {
    conversationActive: false,
    state: 'idle' as ConversationState,
    tapeWords: [] as TapeWordToken[],
    waveformBars: [] as number[],
    speechError: null as string | null,
    unavailableCalls: [] as string[],
    actions: [] as LiveTalkActionPayload[],
    inputEvents: [] as Array<{
      sessionId: number;
      utteranceId: string;
      chunk: string;
      utterance: string;
      isFinal: boolean;
      endpointReliable: boolean;
    }>,
    turnCompletes: 0,
  };

  const controller = createLiveTalkController(
    {
      voiceEnabled: true,
      onAction: (payload) => ui.actions.push(payload),
      onUnavailable: (msg) => ui.unavailableCalls.push(msg),
      onInputTranscript: (event) => ui.inputEvents.push(event),
      onTurnComplete: () => {
        ui.turnCompletes += 1;
      },
    },
    {
      setConversationActive: (v) => {
        ui.conversationActive = v;
      },
      setState: (s) => {
        ui.state = s;
      },
      setTapeWords: (u) => {
        ui.tapeWords = typeof u === 'function' ? u(ui.tapeWords) : u;
      },
      setWaveformBars: (b) => {
        ui.waveformBars = b;
      },
      setSpeechError: (e) => {
        ui.speechError = e;
      },
    }
  );

  return { controller, ui };
}

test('Live On -> Off -> On: newer getUserMedia resolves first, then older resolves, then Off leaves zero tracks/sockets open', async () => {
  const pendingResolvers: Array<(s: MockStream) => void> = [];
  const restore = installLiveBrowserEnv(
    () =>
      new Promise<MockStream>((resolve) => {
        pendingResolvers.push(resolve);
      })
  );

  try {
    const { controller, ui } = createHarness();

    // 1. Live On (#1)
    const p1 = controller.startSession({ confirmationOpen: false });
    assert.equal(pendingResolvers.length, 1);

    // 2. Live Off
    controller.endSession();
    assert.equal(ui.state, 'idle');

    // 3. Live On (#2)
    const p2 = controller.startSession({ confirmationOpen: false });
    assert.equal(pendingResolvers.length, 2);

    const stream1 = createMockStream('s1', 2);
    const stream2 = createMockStream('s2', 2);

    // 4. Resolve newer (#2) FIRST
    pendingResolvers[1](stream2);
    await p2;
    await flushMicrotasks();

    assert.equal(MockWebSocket.instances.length, 1, 'only newer session should open a socket');
    const ws2 = MockWebSocket.instances[0];
    ws2.open();
    ws2.emitMessage({ type: 'ready' });
    assert.equal(ui.state, 'listening');
    assert.equal(ui.conversationActive, true);
    assert.equal(MockScriptProcessor.instances.length, 1);

    // Capture processor callback before Off to verify late audio frames do nothing
    const proc2 = MockScriptProcessor.instances[0];
    const savedOnAudioProcess2 = proc2.onaudioprocess;

    // 5. Now resolve OLDER (#1) SECOND (stale!)
    pendingResolvers[0](stream1);
    await p1;
    await flushMicrotasks();

    // Stale stream1 MUST be stopped immediately and must NOT open a socket or disrupt session #2
    assert.ok(
      stream1.tracks.every((tr) => tr.stopCount === 1),
      'older stale stream1 tracks must be stopped immediately'
    );
    assert.equal(MockWebSocket.instances.length, 1, 'stale start #1 must NOT open a second WebSocket');
    assert.equal(ws2.closeCount, 0, 'stale start #1 must NOT close active session #2 socket');
    assert.equal(ui.state, 'listening', 'active session #2 must remain listening');
    assert.equal(ui.unavailableCalls.length, 0);

    // Session #2 can still stream frames while active
    const sentBeforeFrame = ws2.sent.length;
    proc2.emitAudioFrame(0.3);
    assert.equal(ws2.sent.length, sentBeforeFrame + 1);

    // 6. Final Toggle Off
    controller.endSession();
    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);

    // Every acquired track across BOTH starts must be stopped, all sockets closed
    assert.ok(stream1.tracks.every((tr) => tr.stopCount === 1));
    assert.ok(stream2.tracks.every((tr) => tr.stopCount === 1));
    assert.ok(MockWebSocket.instances.every((ws) => ws.readyState === MockWebSocket.CLOSED && ws.closeCount >= 1));

    // Late audio frame after Off must NOT send anything
    const sentAfterOff = ws2.sent.length;
    savedOnAudioProcess2?.({
      inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.5) },
    });
    assert.equal(ws2.sent.length, sentAfterOff, 'no audio frames may be sent after final Off');
  } finally {
    restore();
  }
});

test('Live On -> Off -> On: older getUserMedia resolves first, then newer resolves, then Off leaves zero tracks/sockets open', async () => {
  const pendingResolvers: Array<(s: MockStream) => void> = [];
  const restore = installLiveBrowserEnv(
    () =>
      new Promise<MockStream>((resolve) => {
        pendingResolvers.push(resolve);
      })
  );

  try {
    const { controller, ui } = createHarness();

    const p1 = controller.startSession({ confirmationOpen: false });
    controller.endSession();
    const p2 = controller.startSession({ confirmationOpen: false });
    assert.equal(pendingResolvers.length, 2);

    const stream1 = createMockStream('s1', 2);
    const stream2 = createMockStream('s2', 2);

    // Resolve OLDER (#1) FIRST
    pendingResolvers[0](stream1);
    await p1;
    await flushMicrotasks();

    assert.ok(stream1.tracks.every((tr) => tr.stopCount === 1), 'stale stream1 stopped immediately');
    assert.equal(MockWebSocket.instances.length, 0, 'stale start #1 must not open a socket');
    assert.equal(ui.conversationActive, true, 'newer start #2 must remain active while pending');

    // Resolve NEWER (#2) SECOND
    pendingResolvers[1](stream2);
    await p2;
    await flushMicrotasks();

    assert.equal(MockWebSocket.instances.length, 1);
    const ws2 = MockWebSocket.instances[0];
    ws2.open();
    ws2.emitMessage({ type: 'ready' });
    assert.equal(ui.state, 'listening');

    // Final Toggle Off
    controller.endSession();
    assert.ok(stream1.tracks.every((tr) => tr.stopCount === 1));
    assert.ok(stream2.tracks.every((tr) => tr.stopCount === 1));
    assert.ok(MockWebSocket.instances.every((ws) => ws.readyState === MockWebSocket.CLOSED));
    assert.equal(ui.unavailableCalls.length, 0);
  } finally {
    restore();
  }
});

test('Live disposes partially initialized resources on cancellation during AudioContext.resume() and on mid-init exceptions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const streamA = createMockStream('sA', 2);
  let resolveResume!: () => void;
  let callIndex = 0;
  const streamB = createMockStream('sB', 2);

  const restore = installLiveBrowserEnv(async () => {
    callIndex += 1;
    return callIndex === 1 ? streamA : streamB;
  });

  try {
    const { controller, ui } = createHarness();

    // Case 1: Cancelled while awaiting inputCtx.resume()
    MockAudioContext.nextResumePromise = () =>
      new Promise<void>((res) => {
        resolveResume = res;
      });
    const pA = controller.startSession({ confirmationOpen: false });
    await flushMicrotasks();

    // Toggle Off while AudioContext.resume() is pending
    controller.endSession();
    resolveResume();
    await pA;
    await flushMicrotasks();

    assert.ok(streamA.tracks.every((tr) => tr.stopCount === 1), 'streamA tracks must be stopped');
    assert.ok(
      MockAudioContext.instances.every((ctx) => ctx.closeCount >= 1),
      'partially created AudioContexts must be closed on cancel'
    );
    assert.equal(MockWebSocket.instances.length, 0, 'no socket should open after cancel during resume');

    // Case 2: Exception thrown after stream, AudioContexts, and WebSocket were already created
    MockAudioContext.throwOnCreateProcessor = true;
    await controller.startSession({ confirmationOpen: false });
    await flushMicrotasks();

    assert.ok(streamB.tracks.every((tr) => tr.stopCount === 1), 'streamB tracks disposed on exception');
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(MockWebSocket.instances[0].readyState, MockWebSocket.CLOSED, 'socket closed on exception');
    assert.equal(ui.state, 'idle');
    assert.equal(ui.unavailableCalls.length, 1);

    // Connect timeout must have been cleared on disposal (no second onUnavailable callback)
    t.mock.timers.tick(10_000);
    assert.equal(ui.unavailableCalls.length, 1);
  } finally {
    restore();
  }
});

test('Live falls back to native AudioContext sample rate (48kHz) when 16kHz constructor throws and downsamples PCM cleanly', async () => {
  const stream = createMockStream('s-native-rate', 1);
  const restore = installLiveBrowserEnv(async () => stream);

  try {
    MockAudioContext.rejectExplicitSampleRates = true;
    const { controller, ui } = createHarness();

    await controller.startSession({ confirmationOpen: false });
    await flushMicrotasks();

    assert.equal(ui.unavailableCalls.length, 0, 'native sample rate fallback must succeed');
    assert.equal(MockAudioContext.instances.length, 2);
    assert.equal(MockAudioContext.instances[0].sampleRate, 48000);
    assert.equal(MockWebSocket.instances.length, 1);

    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.emitMessage({ type: 'ready' });
    assert.equal(ui.state, 'listening');

    const proc = MockScriptProcessor.instances[0];
    const before = ws.sent.length;
    proc.emitAudioFrame(0.25);
    assert.equal(ws.sent.length, before + 1);
    const frameMsg = JSON.parse(ws.sent[ws.sent.length - 1]) as { type: string; audio: string };
    assert.equal(frameMsg.type, 'audio');
    // 2048 samples at 48kHz -> ~683 samples at 16kHz -> ~1366 bytes of Int16 PCM
    const pcmByteLen = Buffer.from(frameMsg.audio, 'base64').byteLength;
    assert.ok(pcmByteLen > 1200 && pcmByteLen < 1500, `expected downsampled 16kHz PCM, got ${pcmByteLen} bytes`);

    controller.endSession();
    assert.ok(stream.tracks.every((tr) => tr.stopCount === 1));
    assert.ok(MockAudioContext.instances.every((ctx) => ctx.closeCount >= 1));
  } finally {
    restore();
  }
});

test('Live fails cleanly and disposes tracks/contexts when input AudioContext remains suspended or mic permission is denied', async () => {
  const streamSuspended = createMockStream('s-suspended', 2);
  let call = 0;
  const restore = installLiveBrowserEnv(async () => {
    call += 1;
    if (call === 1) return streamSuspended;
    throw new DOMException('Permission denied', 'NotAllowedError');
  });

  try {
    const { controller, ui } = createHarness();

    // Case 1: AudioContext remains suspended after resume()
    MockAudioContext.remainSuspendedOnResume = true;
    await controller.startSession({ confirmationOpen: false });
    await flushMicrotasks();

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.unavailableCalls.length, 1);
    assert.ok(streamSuspended.tracks.every((tr) => tr.stopCount === 1), 'tracks stopped on suspended ctx');
    assert.ok(MockAudioContext.instances.every((ctx) => ctx.closeCount >= 1), 'contexts closed');
    assert.equal(MockWebSocket.instances.length, 0, 'socket must not open for dead suspended context');

    // Case 2: Denied mic permission triggers fallback with zero fake recognition
    MockAudioContext.remainSuspendedOnResume = false;
    await controller.startSession({ confirmationOpen: false });
    await flushMicrotasks();

    assert.equal(ui.state, 'idle');
    assert.equal(ui.conversationActive, false);
    assert.equal(ui.unavailableCalls.length, 2);
    assert.equal(ui.inputEvents.length, 0, 'denied mic must never emit fake transcripts');
  } finally {
    restore();
  }
});

test('Live incremental input_transcript keeps isFinal=false and model turn_complete never fabricates user approval', async () => {
  const stream = createMockStream('s-transcript', 1);
  const restore = installLiveBrowserEnv(async () => stream);

  try {
    const { controller, ui } = createHarness();
    await controller.startSession({ confirmationOpen: true });
    await flushMicrotasks();

    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.emitMessage({ type: 'ready' });

    // Partial chunk without finished/endpoint_reliable
    ws.emitMessage({ type: 'input_transcript', text: 'sari', is_final: false, endpoint_reliable: false });
    assert.equal(ui.inputEvents.length, 1);
    assert.equal(ui.inputEvents[0].isFinal, false);
    assert.equal(ui.inputEvents[0].endpointReliable, false);
    assert.equal(ui.tapeWords[0]?.isFinal, false);

    // Model turn_complete must NOT emit another input event or fake approval
    ws.emitMessage({ type: 'turn_complete' });
    assert.equal(ui.turnCompletes, 1);
    assert.equal(ui.inputEvents.length, 1, 'turn_complete must never emit a finalized user transcript');

    // Next user utterance gets a brand new utteranceId
    ws.emitMessage({
      type: 'input_transcript',
      text: 'aam, seminga',
      is_final: true,
      endpoint_reliable: true,
    });
    assert.equal(ui.inputEvents.length, 2);
    assert.notEqual(ui.inputEvents[1].utteranceId, ui.inputEvents[0].utteranceId);
    assert.equal(ui.inputEvents[1].isFinal, true);
    assert.equal(ui.inputEvents[1].endpointReliable, true);

    controller.endSession();
  } finally {
    restore();
  }
});
