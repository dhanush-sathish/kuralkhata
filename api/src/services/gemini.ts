import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { DEFAULT_GEMINI_MODEL } from '../config.js';
import type { ShopParseContext } from '../types.js';

const clientCache = new Map<string, GoogleGenAI>();
export const GEMINI_TIMEOUT_MS = 5_000;
export const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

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
      'Return the cleaned speech transcript in "transcript" and extract the ledger JSON, fixing misheard words using the Shop Price List and customer names.'
    );
  } else {
    parts.push(
      'Listen to the attached audio recording, transcribe what was said into "transcript", and extract the ledger JSON.'
    );
  }
  return parts.join('\n');
}

export async function transcribeAudioWithGemini(params: {
  apiKey: string;
  audioBase64: string;
  audioMimeType: string;
  timeoutMs?: number;
}): Promise<string> {
  const ai = getGeminiClient(params.apiKey);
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
        model: GEMINI_TRANSCRIBE_MODEL,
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
  const timeoutMs = params.timeoutMs ?? 2_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini health check timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini health check timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: 'Reply with OK',
        config: {
          thinkingConfig: buildThinkingConfig(model),
          abortSignal: controller.signal,
        },
      }),
      timeoutPromise,
    ]);
    const txt = (response.text ?? '').trim();
    return {
      key_set: true,
      ok: Boolean(txt),
      status: txt ? 'ok' : 'error',
      error: txt ? null : 'Empty response from Gemini',
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg.replaceAll(params.apiKey, '[REDACTED]');
    const isTimeout = /timeout|abort/i.test(safeMsg);
    return {
      key_set: true,
      ok: false,
      status: isTimeout ? 'timeout' : 'error',
      error: safeMsg,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
