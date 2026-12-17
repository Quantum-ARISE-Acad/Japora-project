/**
 * Modular local Ollama adapter (configured for Qwen 3.5 4B by default).
 *
 * Kept in its own self-contained file so Japora can run local Qwen 3.5
 * (`think: false` non-thinking mode for fast commerce replies, JSON generation,
 * and native vision product matching) while keeping 100% of Google Gemini's
 * existing implementation intact.
 *
 * Switching back to Gemini requires only setting `JAPORA_AI_PROVIDER="gemini"`
 * (or removing the `OLLAMA_*` / `JAPORA_AI_PROVIDER` env variables).
 */

import { logger } from "./logger";

export type OllamaMessage = {
  role: "system" | "user" | "assistant";
  content: string;
  /** Raw base64-encoded images (without `data:image/...;base64,` prefix) for Qwen 3.5 native vision. */
  images?: string[];
};

export type OllamaResult = {
  text: string | null;
  modelUsed?: string;
  error?: string;
};

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen3.5:4b";
const DEFAULT_TEXT_TIMEOUT_MS = 15_000;

/**
 * True when local Ollama / Qwen is active:
 * - `JAPORA_AI_PROVIDER="ollama"` forces Ollama ON.
 * - `JAPORA_AI_PROVIDER="gemini"` (or `"anthropic"` / `"openai"` / `"disabled"`) forces Ollama OFF.
 * - Otherwise, setting `OLLAMA_MODEL` or `OLLAMA_BASE_URL` activates Ollama automatically.
 */
export function isOllamaEnabled(): boolean {
  const explicit = (process.env.JAPORA_AI_PROVIDER || "").trim().toLowerCase();
  if (explicit === "ollama" || explicit === "qwen") return true;
  if (explicit === "gemini" || explicit === "anthropic" || explicit === "openai" || explicit === "disabled") {
    return false;
  }
  return Boolean((process.env.OLLAMA_MODEL || "").trim() || (process.env.OLLAMA_BASE_URL || "").trim());
}

export function getOllamaConfig(): {
  baseUrl: string;
  model: string;
  think: boolean;
} {
  const baseUrl = ((process.env.OLLAMA_BASE_URL || "").trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
  const model = (process.env.OLLAMA_MODEL || "").trim() || DEFAULT_OLLAMA_MODEL;
  // Thinking mode is explicitly OFF by default for Qwen 3.5 speed and webhook responsiveness.
  const think = (process.env.OLLAMA_THINK || "").trim().toLowerCase() === "true";
  return { baseUrl, model, think };
}

/**
 * Defensive sanitizer: removes any `<think>...</think>` blocks if an older
 * Ollama build still emits reasoning tags despite `think: false`.
 */
export function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

/**
 * Call Ollama's native `/api/chat` endpoint with `think: false` (non-thinking mode),
 * supporting multi-turn chat, structured JSON (`format: "json"`), and Qwen 3.5 vision (`images`).
 */
export async function ollamaGenerateDetailed(opts: {
  system?: string;
  messages: OllamaMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  json?: boolean;
  timeoutMs?: number;
}): Promise<OllamaResult> {
  const { baseUrl, model, think } = getOllamaConfig();
  const ctrl = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TEXT_TIMEOUT_MS;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  const fullMessages: OllamaMessage[] = [
    ...(opts.system ? [{ role: "system" as const, content: opts.system }] : []),
    ...opts.messages,
  ];

  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        think,
        stream: false,
        ...(opts.json ? { format: "json" } : {}),
        messages: fullMessages,
        options: {
          temperature: opts.temperature ?? 0.6,
          num_predict: opts.maxOutputTokens ?? 380,
        },
      }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const error = `Ollama (${model}) HTTP ${res.status}: ${errBody.slice(0, 260)}`;
      logger.warn("llm.ollama_http_error", { model, status: res.status });
      return { text: null, error };
    }

    const data = (await res.json()) as {
      model?: string;
      message?: { content?: string };
      error?: string;
    };

    if (data.error) {
      return { text: null, error: `Ollama (${model}): ${data.error.slice(0, 260)}` };
    }

    const cleaned = stripThinkingBlocks(data.message?.content || "");
    if (!cleaned) {
      return { text: null, error: `Ollama (${model}) returned an empty answer.` };
    }

    return { text: cleaned, modelUsed: data.model || model };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const error = `Ollama (${model}) connection/timeout error at ${baseUrl}: ${msg}`;
    logger.warn("llm.ollama_failed", { model, baseUrl, error: msg });
    return { text: null, error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live diagnostic probe for Dashboard -> WhatsApp Assistant when running local Qwen / Ollama.
 */
export async function checkOllamaHealth(
  shopName: string,
  locale: "fr" | "en" = "fr",
): Promise<{
  ok: boolean;
  modelUsed: string;
  baseUrl: string;
  sampleReply?: string;
  error?: string;
}> {
  const { baseUrl, model } = getOllamaConfig();
  const isEn = locale === "en";
  const res = await ollamaGenerateDetailed({
    system: isEn
      ? `You are the AI assistant for ${shopName}. Reply in one short sentence in English.`
      : `Tu es l'assistant IA de ${shopName}. Réponds en une phrase courte en français.`,
    messages: [
      {
        role: "user",
        content: isEn
          ? "Say hello to confirm you are working."
          : "Dis bonjour pour confirmer que tu fonctionnes.",
      },
    ],
    maxOutputTokens: 80,
    timeoutMs: 12_000,
  });

  if (res.text) {
    return {
      ok: true,
      modelUsed: res.modelUsed || model,
      baseUrl,
      sampleReply: res.text,
    };
  }
  return {
    ok: false,
    modelUsed: model,
    baseUrl,
    error: res.error || `Ollama (${model}) unreachable at ${baseUrl}.`,
  };
}

