import { GoogleGenAI, ThinkingLevel, Type, type FunctionDeclaration } from '@google/genai';
import {
  type AppConfig,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TRANSCRIBE_MODEL,
  redactSensitiveText,
} from '../config.js';
import type {
  ShopParseContext,
  VoiceCapabilityStatus,
  VoiceHealthReport,
} from '../types.js';
import { validateMatchItemSelection, type CatalogCandidate } from './catalog.js';

const clientCache = new Map<string, GoogleGenAI>();
const liveClientCache = new Map<string, GoogleGenAI>();

export const GEMINI_TIMEOUT_MS = 15_000;
export const GEMINI_TRANSCRIBE_MODEL = DEFAULT_GEMINI_TRANSCRIBE_MODEL;

export function getGeminiClient(apiKey: string): GoogleGenAI {
  const cached = clientCache.get(apiKey);
  if (cached) return cached;
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  clientCache.set(apiKey, ai);
  return ai;
}

/**
 * Gemini Live API requires apiVersion 'v1beta' on @google/genai >= 3.0.0.
 */
export function getGeminiLiveClient(apiKey: string): GoogleGenAI {
  const cached = liveClientCache.get(apiKey);
  if (cached) return cached;
  const ai = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  liveClientCache.set(apiKey, ai);
  return ai;
}

export function buildThinkingConfig(model: string) {
  if (/^gemini-4-/i.test(model)) {
    return { thinkingLevel: ThinkingLevel.LOW };
  }
  if (/^gemini-3/i.test(model)) {
    return { thinkingLevel: ThinkingLevel.MINIMAL };
  }
  return { thinkingBudget: 0 };
}

export const VOICE_PARSE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    transcript: { type: Type.STRING, nullable: true },
    customer_name: { type: Type.STRING, nullable: true },
    is_new_customer: { type: Type.BOOLEAN },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          canonical_item: { type: Type.STRING },
          spoken_alias: { type: Type.STRING },
          quantity: { type: Type.NUMBER },
          unit: { type: Type.STRING },
          explicit_price_inr: { type: Type.NUMBER, nullable: true },
        },
        required: ['canonical_item', 'spoken_alias', 'quantity', 'unit'],
      },
    },
    cancellations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          canonical_item: { type: Type.STRING },
          cancel_all: { type: Type.BOOLEAN },
          quantity_to_remove: { type: Type.NUMBER, nullable: true },
          unit: { type: Type.STRING, nullable: true },
        },
        required: ['canonical_item', 'cancel_all'],
      },
    },
    payment_type: {
      type: Type.STRING,
      enum: ['cash', 'upi', 'credit'],
      nullable: true,
    },
    intent: {
      type: Type.STRING,
      enum: ['sale', 'khata_payment', 'balance_query', 'add_customer'],
    },
    bill_total_inr: { type: Type.NUMBER, nullable: true },
    clarification_question: { type: Type.STRING, nullable: true },
    confidence: { type: Type.NUMBER },
  },
  required: [
    'transcript',
    'customer_name',
    'is_new_customer',
    'items',
    'cancellations',
    'payment_type',
    'intent',
    'clarification_question',
    'confidence',
  ],
};

export function buildContextualPromptText(
  transcript: string,
  shopContext?: ShopParseContext
): string {
  const parts: string[] = [];
  if (shopContext?.priceListItems && shopContext.priceListItems.length > 0) {
    const itemsLine = shopContext.priceListItems
      .map((it) => `${it.canonical} (${it.tamil}, ₹${it.price_inr}/${it.unit})`)
      .join('; ');
    parts.push(`Shop Price List items: ${itemsLine}`);
  }
  if (shopContext?.customerNames && shopContext.customerNames.length > 0) {
    const custLine = shopContext.customerNames
      .map((c) => `${c.name} (${c.name_ta}, ${c.area})`)
      .join('; ');
    parts.push(`Existing customers: ${custLine}`);
  }
  if (transcript.trim()) {
    parts.push(`Browser speech text: ${transcript.trim()}`);
    parts.push(
      'Return the cleaned speech transcript in "transcript" and extract the ledger JSON, fixing misheard words using the Shop Price List and customer names. Set explicit_price_inr on an item ONLY if the speaker explicitly named a rupee price for that item (e.g. "20 ரூபா கொத்தமல்லி"), and set bill_total_inr ONLY if an explicit total was spoken; never invent catalog prices in explicit_price_inr.'
    );
  } else {
    parts.push(
      'Listen to the attached audio recording, transcribe what was said into "transcript", and extract the ledger JSON. Preserve explicit item rupee prices in explicit_price_inr and explicit bill totals in bill_total_inr when spoken; otherwise leave them null.'
    );
  }
  return parts.join('\n');
}

export async function transcribeAudioWithGemini(params: {
  apiKey: string;
  model?: string;
  audioBase64: string;
  audioMimeType: string;
  timeoutMs?: number;
}): Promise<string> {
  const ai = getGeminiClient(params.apiKey);
  const model = params.model || DEFAULT_GEMINI_TRANSCRIBE_MODEL;
  const timeoutMs = params.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini transcribe timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini transcribe timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: params.audioMimeType,
                data: params.audioBase64,
              },
            },
            {
              text: 'Transcribe this Tamil, Tanglish, Hindi, or English grocery shop audio accurately.',
            },
          ],
        },
        config: {
          abortSignal: controller.signal,
        },
      }),
      timeoutPromise,
    ]);
    return (response.text ?? '').trim();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function generateStrictVoiceParseJson(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  transcript: string;
  audioBase64?: string;
  audioMimeType?: string;
  shopContext?: ShopParseContext;
  timeoutMs?: number;
}): Promise<string> {
  const ai = getGeminiClient(params.apiKey);
  const model = params.model || DEFAULT_GEMINI_MODEL;
  const timeoutMs = params.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const promptText = buildContextualPromptText(params.transcript, params.shopContext);
  const contentParts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];

  if (params.audioBase64 && params.audioMimeType) {
    contentParts.push({
      inlineData: {
        mimeType: params.audioMimeType,
        data: params.audioBase64,
      },
    });
  }
  contentParts.push({ text: promptText });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: { parts: contentParts },
        config: {
          systemInstruction: params.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: VOICE_PARSE_RESPONSE_SCHEMA,
          thinkingConfig: buildThinkingConfig(model),
          abortSignal: controller.signal,
        },
      }),
      timeoutPromise,
    ]);
    return (response.text ?? '').trim();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const MATCH_ITEM_TOOL: FunctionDeclaration = {
  name: 'match_item',
  description:
    'Disambiguate a spoken Tamil/Tanglish/English grocery phrase against the supplied catalog candidate IDs. You MUST return chosen_id as one of the supplied candidate_ids or "unknown". Never invent a new ID or guess an unrelated product.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      spoken_phrase: {
        type: Type.STRING,
        description: 'The raw spoken item phrase from the shopkeeper or customer',
      },
      candidate_ids: {
        type: Type.ARRAY,
        items: { type: Type.INTEGER },
        description: 'The supplied catalog candidate IDs to choose from',
      },
      chosen_id: {
        type: Type.STRING,
        description: 'Either the exact integer ID from candidate_ids as a string (e.g. "4") or "unknown"',
      },
    },
    required: ['spoken_phrase', 'candidate_ids', 'chosen_id'],
  },
};

export interface GeminiMatchItemResult {
  chosenId: number | 'unknown' | null;
  rejectedInvalid: boolean;
  rawSelection: unknown;
}

export async function matchItemWithGemini(params: {
  apiKey: string;
  model?: string;
  spokenPhrase: string;
  candidates: CatalogCandidate[];
  timeoutMs?: number;
  generateFn?: (args: {
    model: string;
    contents: string;
    candidates: CatalogCandidate[];
    signal: AbortSignal;
  }) => Promise<{ chosen_id?: unknown } | null>;
}): Promise<GeminiMatchItemResult> {
  const candidateIds = params.candidates.map((c) => c.id);
  if (!params.apiKey || candidateIds.length === 0 || !params.spokenPhrase.trim()) {
    return { chosenId: null, rejectedInvalid: false, rawSelection: null };
  }

  const model = params.model || DEFAULT_GEMINI_MODEL;
  const timeoutMs = params.timeoutMs ?? 4_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini match_item timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini match_item timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const candidateLines = params.candidates
    .map((c) => {
      const aliases = c.item.aliases
        .slice(0, 8)
        .map((a) => a.alias)
        .join(', ');
      return `- id=${c.id}: ${c.item.name_en} (${c.item.name_ta}, ${c.item.unit}) | score=${c.score} | aliases=[${aliases}]`;
    })
    .join('\n');

  const prompt = [
    `Spoken grocery phrase: "${params.spokenPhrase.trim()}"`,
    `Supplied candidate_ids: [${candidateIds.join(', ')}]`,
    'Candidates:',
    candidateLines,
    'Call match_item with chosen_id set ONLY to one of the supplied candidate_ids or "unknown" if none clearly matches.',
  ].join('\n');

  try {
    if (params.generateFn) {
      const mocked = await Promise.race([
        params.generateFn({
          model,
          contents: prompt,
          candidates: params.candidates,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      const raw = mocked?.chosen_id;
      const validated = validateMatchItemSelection(raw, candidateIds);
      return {
        chosenId: validated,
        rejectedInvalid: validated === null,
        rawSelection: raw,
      };
    }

    const ai = getGeminiClient(params.apiKey);
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction:
            'You are a strict Tamil/Tanglish grocery item matcher. Always call the match_item tool. Pick chosen_id ONLY from the provided candidate_ids, or "unknown" if uncertain. Never guess.',
          tools: [{ functionDeclarations: [MATCH_ITEM_TOOL] }],
          thinkingConfig: buildThinkingConfig(model),
          abortSignal: controller.signal,
        },
      }),
      timeoutPromise,
    ]);

    const fc = response.functionCalls?.find((call) => call.name === 'match_item');
    const rawFromFc = fc?.args ? (fc.args as Record<string, unknown>).chosen_id : undefined;

    let rawSelection: unknown = rawFromFc;
    if (rawSelection === undefined) {
      const text = (response.text ?? '').trim();
      if (text === 'unknown' || /^\d+$/.test(text)) {
        rawSelection = text;
      } else {
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]) as { chosen_id?: unknown };
            rawSelection = parsed.chosen_id;
          } catch {
            rawSelection = undefined;
          }
        }
      }
    }

    if (rawSelection === undefined) {
      return { chosenId: null, rejectedInvalid: false, rawSelection: null };
    }

    const validated = validateMatchItemSelection(rawSelection, candidateIds);
    return {
      chosenId: validated,
      rejectedInvalid: validated === null,
      rawSelection,
    };
  } catch {
    return { chosenId: null, rejectedInvalid: false, rawSelection: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface VoiceHealthCacheEntry {
  keyHash: string;
  expiresAt: number;
  report: VoiceHealthReport;
}

let cachedVoiceHealth: VoiceHealthCacheEntry | null = null;
const VOICE_HEALTH_CACHE_TTL_MS = 30_000;

async function checkSingleModelAvailability(params: {
  ai: GoogleGenAI;
  model: string;
  apiKey: string;
  timeoutMs: number;
  requireLiveBidi?: boolean;
}): Promise<{ model: string; status: VoiceCapabilityStatus; detail: string }> {
  const { ai, model, apiKey, timeoutMs, requireLiveBidi } = params;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error('timeout'));
      reject(new Error('timeout'));
    }, timeoutMs);
  });

  try {
    const info = await Promise.race([
      ai.models.get({
        model,
        config: { abortSignal: controller.signal },
      }),
      timeoutPromise,
    ]);
    if (!info || !info.name) {
      return {
        model,
        status: 'model unavailable',
        detail: 'Model not returned by provider',
      };
    }
    if (requireLiveBidi && Array.isArray(info.supportedActions) && info.supportedActions.length > 0) {
      const supportsBidi = info.supportedActions.some((act) =>
        /bidiGenerateContent|realtime|live/i.test(String(act))
      );
      if (!supportsBidi) {
        return {
          model,
          status: 'model unavailable',
          detail: 'Model does not advertise live bidirectional streaming',
        };
      }
    }
    return {
      model,
      status: 'ready',
      detail: 'Verified available',
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const safe = redactSensitiveText(raw, [apiKey]);
    if (/timeout|abort/i.test(safe)) {
      return {
        model,
        status: 'timeout',
        detail: 'Timed out verifying model availability',
      };
    }
    return {
      model,
      status: 'model unavailable',
      detail: 'Configured model unavailable or rejected',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Verifies parse, transcription, and Live model availability on startup and via GET /api/health/voice.
 * Never leaks API keys, stack traces, or raw provider errors.
 */
export async function verifyVoiceModelsHealth(
  config: Pick<
    AppConfig,
    'geminiApiKey' | 'geminiParseModel' | 'geminiTranscribeModel' | 'geminiLiveModel'
  >,
  opts: { refresh?: boolean; timeoutMs?: number } = {}
): Promise<VoiceHealthReport> {
  const parseModel = config.geminiParseModel || DEFAULT_GEMINI_MODEL;
  const transcribeModel = config.geminiTranscribeModel || DEFAULT_GEMINI_TRANSCRIBE_MODEL;
  const liveModel = config.geminiLiveModel || DEFAULT_GEMINI_LIVE_MODEL;

  if (!config.geminiApiKey) {
    return {
      parse: { model: parseModel, status: 'key not set', detail: 'GEMINI_API_KEY not configured' },
      transcribe: {
        model: transcribeModel,
        status: 'key not set',
        detail: 'GEMINI_API_KEY not configured',
      },
      live: { model: liveModel, status: 'key not set', detail: 'GEMINI_API_KEY not configured' },
      checked_at: new Date().toISOString(),
      fallback_active: true,
    };
  }

  const cacheKey = `${parseModel}|${transcribeModel}|${liveModel}|${config.geminiApiKey.length}`;
  if (!opts.refresh && cachedVoiceHealth && cachedVoiceHealth.keyHash === cacheKey && cachedVoiceHealth.expiresAt > Date.now()) {
    return cachedVoiceHealth.report;
  }

  const timeoutMs = opts.timeoutMs ?? 4_000;
  const ai = getGeminiClient(config.geminiApiKey);
  const liveAi = getGeminiLiveClient(config.geminiApiKey);

  const [parseRes, transcribeRes, liveRes] = await Promise.all([
    checkSingleModelAvailability({ ai, model: parseModel, apiKey: config.geminiApiKey, timeoutMs }),
    checkSingleModelAvailability({
      ai,
      model: transcribeModel,
      apiKey: config.geminiApiKey,
      timeoutMs,
    }),
    checkSingleModelAvailability({
      ai: liveAi,
      model: liveModel,
      apiKey: config.geminiApiKey,
      timeoutMs,
      requireLiveBidi: true,
    }),
  ]);

  const report: VoiceHealthReport = {
    parse: parseRes,
    transcribe: transcribeRes,
    live: liveRes,
    checked_at: new Date().toISOString(),
    fallback_active: parseRes.status !== 'ready',
  };

  cachedVoiceHealth = {
    keyHash: cacheKey,
    expiresAt: Date.now() + VOICE_HEALTH_CACHE_TTL_MS,
    report,
  };

  return report;
}

export async function probeGeminiHealth(params: {
  apiKey: string;
  model: string;
  timeoutMs?: number;
}): Promise<{
  key_set: boolean;
  ok: boolean;
  status: 'ok' | 'key_not_set' | 'timeout' | 'error';
  error: string | null;
}> {
  if (!params.apiKey) {
    return {
      key_set: false,
      ok: false,
      status: 'key_not_set',
      error: null,
    };
  }

  const ai = getGeminiClient(params.apiKey);
  const model = params.model || DEFAULT_GEMINI_MODEL;
  const timeoutMs = params.timeoutMs ?? 3_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini health check timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini health check timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const info = await Promise.race([
      ai.models.get({
        model,
        config: { abortSignal: controller.signal },
      }),
      timeoutPromise,
    ]);
    const ok = Boolean(info && info.name);
    return {
      key_set: true,
      ok,
      status: ok ? 'ok' : 'error',
      error: ok ? null : 'Configured Gemini model unavailable',
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSensitiveText(rawMsg, [params.apiKey]);
    const isTimeout = /timeout|abort/i.test(safeMsg);
    return {
      key_set: true,
      ok: false,
      status: isTimeout ? 'timeout' : 'error',
      error: isTimeout ? 'Model check timed out' : 'Gemini model unavailable',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
