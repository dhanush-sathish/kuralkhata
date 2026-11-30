import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const clientCache = new Map<string, GoogleGenAI>();
export const GEMINI_TIMEOUT_MS = 4_000;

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
    customer_name: { type: Type.STRING, nullable: true },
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
      enum: ['sale', 'khata_payment', 'balance_query'],
    },
  },
  required: ['items', 'cancellations', 'intent'],
};

export async function generateStrictVoiceParseJson(params: {
  apiKey: string;
  model: string;
  systemInstruction: string;
  transcript: string;
  timeoutMs?: number;
}): Promise<string> {
  const ai = getGeminiClient(params.apiKey);
  const model = params.model || 'gemini-2.5-flash';
  const timeoutMs = params.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Gemini timeout after ${timeoutMs}ms`));
      reject(new Error(`Gemini timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: params.transcript,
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
