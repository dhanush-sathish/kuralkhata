import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  FunctionResponseScheduling,
  type LiveConnectParameters,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { DEFAULT_GEMINI_LIVE_MODEL, loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { seedDemoDataOnce } from '../src/db/seed.js';
import { configureLedgerService } from '../src/services/ledger.js';
import { LIVE_UNAVAILABLE_MESSAGE, attachLiveWebSocketServer } from '../src/services/live.js';

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: Buffer) => {
      cleanup();
      resolve(JSON.parse(data.toString()) as Record<string, unknown>);
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

test('WS /api/live rejects cleanly with unavailable message when GEMINI_API_KEY is missing', async () => {
  const baseConfig = loadConfig();
  const noKeyConfig = { ...baseConfig, geminiApiKey: '' };
  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, noKeyConfig.shopTimezone);
  configureLedgerService({
    pool,
    shopName: noKeyConfig.shopName,
    timezone: noKeyConfig.shopTimezone,
  });

  const app = createApp({ pool, config: noKeyConfig, isReady: () => true });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, { pool, config: noKeyConfig });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
    const firstMsg = await nextMessage(ws);
    assert.equal(firstMsg.type, 'error');
    assert.equal(firstMsg.message, LIVE_UNAVAILABLE_MESSAGE);
    await new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
    });
  } finally {
    await liveWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => {});
  }
});

test('WS /api/live bridges 16kHz audio, relays 24kHz audio + interruption, and enforces ConfirmSheet before save', async () => {
  const baseConfig = loadConfig();
  const liveConfig = {
    ...baseConfig,
    geminiApiKey: 'test-live-key',
    geminiLiveModel: 'gemini-3.8-live',
  };
  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, liveConfig.shopTimezone);
  configureLedgerService({
    pool,
    shopName: liveConfig.shopName,
    timezone: liveConfig.shopTimezone,
  });

  let capturedConnectParams: LiveConnectParameters | null = null;
  const sentRealtimeInputs: unknown[] = [];
  const sentToolResponses: Array<{
    functionResponses?: Array<{
      id?: string;
      name?: string;
      response?: Record<string, unknown>;
      scheduling?: FunctionResponseScheduling;
    }>;
  }> = [];

  const mockSession = {
    sendRealtimeInput(input: unknown) {
      sentRealtimeInputs.push(input);
    },
    sendToolResponse(resp: unknown) {
      sentToolResponses.push(resp as (typeof sentToolResponses)[number]);
    },
    close() {
      // no-op
    },
  } as unknown as Session;

  const app = createApp({ pool, config: liveConfig, isReady: () => true });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config: liveConfig,
    connectLiveFn: async (params) => {
      capturedConnectParams = params;
      return mockSession;
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (buf) => {
      messages.push(JSON.parse(buf.toString()) as Record<string, unknown>);
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.send(JSON.stringify({ type: 'setup', lang: 'ta-IN', price_items: [] }));

    await new Promise<void>((resolve) => {
      const check = () => {
        if (messages.some((m) => m.type === 'ready')) return resolve();
        setTimeout(check, 10);
      };
      check();
    });

    assert.ok(capturedConnectParams);
    const params = capturedConnectParams as LiveConnectParameters;
    assert.equal(params.model, DEFAULT_GEMINI_LIVE_MODEL);
    assert.equal((params.config as { thinkingConfig?: unknown })?.thinkingConfig, undefined);

    // Send 16kHz PCM audio chunk from browser
    ws.send(JSON.stringify({ type: 'audio', audio: 'AAECAw==' }));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sentRealtimeInputs[0], {
      audio: { data: 'AAECAw==', mimeType: 'audio/pcm;rate=16000' },
    });

    // Simulate Gemini tool calls & audio/interruptions
    const onmessage = params.callbacks?.onmessage;
    assert.ok(onmessage);

    // 1. Silent add_items while customer & shopkeeper are still talking
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'call-1',
            name: 'add_items',
            args: {
              items: [{ canonical_item: 'perppu', spoken_alias: 'perppu', quantity: 1, unit: 'kg' }],
              should_confirm_now: false,
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    const addAction = messages.find((m) => m.type === 'action' && m.action === 'add_items');
    assert.ok(addAction);
    assert.equal((addAction.items as Array<{ canonical_item: string }>)[0]?.canonical_item, 'toor dal');
    assert.equal(
      sentToolResponses[0]?.functionResponses?.[0]?.scheduling,
      FunctionResponseScheduling.SILENT
    );

    // 2. Ambiguous Murugan select_customer triggers street disambiguation & spoken question
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'call-2',
            name: 'select_customer',
            args: { customer_name: 'Murugan', intent: 'credit' },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 30));
    const disambigAction = messages.find(
      (m) => m.type === 'action' && m.action === 'disambiguate_customer'
    );
    assert.ok(disambigAction);
    assert.equal((disambigAction.candidates as unknown[]).length, 2);
    assert.equal(
      sentToolResponses[1]?.functionResponses?.[0]?.scheduling,
      FunctionResponseScheduling.WHEN_IDLE
    );

    // 3. Premature confirm_save(true) BEFORE ConfirmSheet opens must emit request_save first
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'call-3', name: 'confirm_save', args: { confirm: true } }],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    const reqSaveAction = messages.find((m) => m.type === 'action' && m.action === 'request_save');
    assert.ok(reqSaveAction);
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'confirm_save'), false);

    // 4. Subsequent confirm_save(true) AFTER ConfirmSheet opened executes save
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'call-4', name: 'confirm_save', args: { confirm: true } }],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(messages.some((m) => m.type === 'action' && m.action === 'confirm_save'));

    // 5. Relay 24kHz audio and interruption signal
    onmessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: '//8A' } }] },
        interrupted: true,
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(messages.some((m) => m.type === 'audio' && m.audio === '//8A'));
    assert.ok(messages.some((m) => m.type === 'interrupted'));

    ws.close();
  } finally {
    await liveWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => {});
  }
});
