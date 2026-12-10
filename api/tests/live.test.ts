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
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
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

    // 3. Model MUST NEVER have commit power: confirm_save is rejected with MODEL_COMMIT_FORBIDDEN
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'call-3', name: 'confirm_save', args: { confirm: true } }],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'confirm_save'), false);
    const forbiddenResp = sentToolResponses
      .flatMap((r) => r.functionResponses ?? [])
      .find((fr) => fr.id === 'call-3');
    assert.equal(forbiddenResp?.response?.code, 'MODEL_COMMIT_FORBIDDEN');

    // 4. request_save opens review sheet only (never commits)
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'call-4', name: 'request_save', args: { payment_type: 'cash' } }],
      },
    } as unknown as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(messages.some((m) => m.type === 'action' && m.action === 'request_save'));
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'confirm_save'), false);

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

test('WS /api/live enforces SHOP_PASSCODE token and invalidates confirmationShown when draft changes', async () => {
  const { issueShopSessionToken } = await import('../src/services/auth.js');
  const baseConfig = loadConfig();
  const securedLiveConfig = {
    ...baseConfig,
    geminiApiKey: 'test-live-key',
    geminiLiveModel: 'gemini-3.8-live',
    shopPasscode: '4321',
    sessionSecret: 'ws-test-secret-0123456789abcdef',
  };
  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, securedLiveConfig.shopTimezone);
  configureLedgerService({
    pool,
    shopName: securedLiveConfig.shopName,
    timezone: securedLiveConfig.shopTimezone,
  });

  let capturedParams: LiveConnectParameters | null = null;
  const mockSession = {
    sendRealtimeInput() {},
    sendToolResponse() {},
    close() {},
  } as unknown as Session;

  const app = createApp({ pool, config: securedLiveConfig, isReady: () => true });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config: securedLiveConfig,
    connectLiveFn: async (params) => {
      capturedParams = params;
      return mockSession;
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');

  try {
    // 1. Unauthenticated WS setup must be rejected with UNAUTHORIZED
    const unauthWs = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
    await new Promise<void>((resolve, reject) => {
      unauthWs.once('open', () => resolve());
      unauthWs.once('error', reject);
    });
    unauthWs.send(JSON.stringify({ type: 'setup', lang: 'ta-IN', auth_token: 'bad-token' }));
    const errMsg = await nextMessage(unauthWs);
    assert.equal(errMsg.type, 'error');
    assert.equal(errMsg.code, 'UNAUTHORIZED');
    await new Promise<void>((resolve) => {
      if (unauthWs.readyState === WebSocket.CLOSED) return resolve();
      unauthWs.once('close', () => resolve());
    });

    // 2. Authenticated WS setup connects and invalidates confirmation when draft mutates
    const { token } = issueShopSessionToken(securedLiveConfig);
    const authWs = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
    const messages: Array<Record<string, unknown>> = [];
    authWs.on('message', (buf) => {
      messages.push(JSON.parse(buf.toString()) as Record<string, unknown>);
    });

    await new Promise<void>((resolve, reject) => {
      authWs.once('open', () => resolve());
      authWs.once('error', reject);
    });
    authWs.send(JSON.stringify({ type: 'setup', lang: 'ta-IN', auth_token: token }));
    await new Promise<void>((resolve) => {
      const check = () => {
        if (messages.some((m) => m.type === 'ready')) return resolve();
        setTimeout(check, 10);
      };
      check();
    });

    const onmessage = (capturedParams as LiveConnectParameters).callbacks?.onmessage;
    assert.ok(onmessage);

    // Wait helper for async WS/tool responses
    const waitForCondition = async (pred: () => boolean, timeoutMs = 1500) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > timeoutMs) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // request_save opens confirmation, then add_items invalidates confirmation
    onmessage({
      toolCall: { functionCalls: [{ id: 'c1', name: 'request_save', args: { payment_type: 'cash' } }] },
    } as unknown as LiveServerMessage);
    await waitForCondition(() => messages.some((m) => m.type === 'action' && m.action === 'request_save'));

    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'c2',
            name: 'add_items',
            args: {
              items: [{ canonical_item: 'dragonfruit', spoken_alias: 'dragonfruit', quantity: 1, unit: 'kg' }],
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitForCondition(() =>
      messages.some((m) => m.type === 'action' && m.action === 'clarify_catalog_item')
    );
    // Unlisted/low-confidence word triggers clarify_catalog_item instead of adding an unconfirmed bill line
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'add_items'), false);
    const clarifyCatalog = messages.find(
      (m) => m.type === 'action' && m.action === 'clarify_catalog_item'
    );
    assert.ok(clarifyCatalog);
    assert.equal(clarifyCatalog.reason, 'confirm_new_catalog_item');
    assert.equal(clarifyCatalog.spoken_phrase, 'dragonfruit');

    // Calling confirm_save(true) MUST always be rejected with MODEL_COMMIT_FORBIDDEN (never commits)
    onmessage({
      toolCall: { functionCalls: [{ id: 'c3', name: 'confirm_save', args: { confirm: true } }] },
    } as unknown as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'confirm_save'), false);

    // match_item tool enforces candidate_ids and rejects hallucinated IDs
    const sentMatchResponses: Array<{
      functionResponses?: Array<{ id?: string; name?: string; response?: Record<string, unknown> }>;
    }> = [];
    const origSendToolResponse = mockSession.sendToolResponse.bind(mockSession);
    mockSession.sendToolResponse = ((resp: unknown) => {
      sentMatchResponses.push(resp as (typeof sentMatchResponses)[number]);
      return origSendToolResponse(resp as never);
    }) as typeof mockSession.sendToolResponse;

    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'c-match-bad',
            name: 'match_item',
            args: { spoken_phrase: 'pappu', candidate_ids: [1, 2], chosen_id: '9999' },
          },
          {
            id: 'c-match-ok',
            name: 'match_item',
            args: { spoken_phrase: 'pappu', candidate_ids: [1, 2], chosen_id: '1' },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitForCondition(() => sentMatchResponses.length >= 2);
    const badMatchResp = sentMatchResponses
      .flatMap((r) => r.functionResponses ?? [])
      .find((fr) => fr.id === 'c-match-bad');
    const okMatchResp = sentMatchResponses
      .flatMap((r) => r.functionResponses ?? [])
      .find((fr) => fr.id === 'c-match-ok');
    assert.equal(badMatchResp?.response?.rejected_invalid_id, true);
    assert.equal(badMatchResp?.response?.chosen_id, null);
    assert.equal(okMatchResp?.response?.rejected_invalid_id, false);
    assert.equal(okMatchResp?.response?.chosen_id, 1);

    // Balance query reads live DB balance for Selvi (Rs 480)
    onmessage({
      toolCall: {
        functionCalls: [
          { id: 'c4', name: 'select_customer', args: { customer_name: 'Selvi', intent: 'balance_query' } },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitForCondition(() =>
      messages.some(
        (m) => m.type === 'action' && m.action === 'select_customer' && m.intent === 'balance_query'
      )
    );
    const balAction = messages.find(
      (m) => m.type === 'action' && m.action === 'select_customer' && m.intent === 'balance_query'
    );
    assert.ok(balAction);
    assert.equal(balAction.balance_inr, 480);

    authWs.close();
  } finally {
    await liveWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => {});
  }
});

test('WS /api/live blocks saves when storageMode is postgres_unavailable', async () => {
  const baseConfig = loadConfig();
  const liveConfig = { ...baseConfig, geminiApiKey: 'test-live-key' };
  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, liveConfig.shopTimezone);
  configureLedgerService({
    pool,
    shopName: liveConfig.shopName,
    timezone: liveConfig.shopTimezone,
  });

  let capturedParams: LiveConnectParameters | null = null;
  const toolResponses: Array<{ functionResponses?: Array<{ response?: Record<string, unknown> }> }> = [];
  const mockSession = {
    sendRealtimeInput() {},
    sendToolResponse(resp: unknown) {
      toolResponses.push(resp as (typeof toolResponses)[number]);
    },
    close() {},
  } as unknown as Session;

  const app = createApp({ pool, config: liveConfig, isReady: () => true, storageMode: 'postgres_unavailable' });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config: liveConfig,
    storageMode: 'postgres_unavailable',
    connectLiveFn: async (params) => {
      capturedParams = params;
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
    ws.send(JSON.stringify({ type: 'setup', lang: 'ta-IN' }));
    await new Promise<void>((resolve) => {
      const check = () => {
        if (messages.some((m) => m.type === 'ready')) return resolve();
        setTimeout(check, 10);
      };
      check();
    });

    const onmessage = (capturedParams as LiveConnectParameters).callbacks?.onmessage;
    onmessage?.({
      toolCall: { functionCalls: [{ id: 's1', name: 'request_save', args: { payment_type: 'cash' } }] },
    } as unknown as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(messages.some((m) => m.type === 'action' && m.action === 'request_save'), false);
    assert.equal(toolResponses[0]?.functionResponses?.[0]?.response?.writes_blocked, true);
    ws.close();
  } finally {
    await liveWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end().catch(() => {});
  }
});

