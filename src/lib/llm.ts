/**
 * Japora LLM bot upgrade — an optional answer layer on top of the keyword bot.
 *
 * The keyword bot (src/lib/bot.ts) stays authoritative for the money-moving
 * intents (price, order, balance, menu, track, deal) — those must be exact. This
 * module handles the long tail: open questions like "do you deliver to Kara?",
 * "is the blue one cotton?", "what do you recommend for a wedding?", or searching
 * for available products matching specific criteria.
 *
 * Supports:
 * - Google Gemini (GEMINI_API_KEY / NEXT_PUBLIC_GEMINI_API_KEY / per-vendor key)
 * - Anthropic (ANTHROPIC_API_KEY)
 * - OpenAI (OPENAI_API_KEY)
 */

import { logger } from "./logger";
import { prisma } from "./db";
import { isOllamaEnabled, ollamaGenerateDetailed } from "./ollama";

export type CatalogItem = {
  id?: string;
  name: string;
  priceLabel: string;
  stock: number;
  sizes?: string;
  description?: string;
};

/** One earlier message of the WhatsApp conversation, oldest first. */
export type ChatTurn = { role: "customer" | "assistant"; text: string };

/**
 * Normalize a conversation for chat APIs: merge consecutive turns of the same
 * speaker, start with the customer, keep the last `max` turns.
 */
export function normalizeHistory(history: ChatTurn[] = [], max = 10): ChatTurn[] {
  const merged: ChatTurn[] = [];
  for (const t of history) {
    const text = (t.text || "").trim();
    if (!text) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === t.role) last.text = `${last.text}\n${text}`;
    else merged.push({ role: t.role, text });
  }
  let out = merged.slice(-max);
  while (out.length > 0 && out[0].role !== "customer") out = out.slice(1);
  // The current question is sent after the history as a customer turn.
  if (out.length > 0 && out[out.length - 1].role === "customer") out = out.slice(0, -1);
  return out;
}

/** Gemini key: the vendor's own, else the server's. */
function geminiKey(vendorGeminiKey?: string): string | undefined {
  return vendorGeminiKey || process.env.GEMINI_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY || undefined;
}

/** Photos (vision): supported by both local Qwen 3.5 (Ollama) and Gemini. */
export function isMediaAiConfigured(vendorGeminiKey?: string): boolean {
  return isOllamaEnabled() || Boolean(geminiKey(vendorGeminiKey));
}

/** Audio voice notes: Gemini only unless `OLLAMA_ALLOW_GEMINI_AUDIO="true"` when Ollama is active. */
export function isAudioAiConfigured(vendorGeminiKey?: string): boolean {
  if (isOllamaEnabled() && process.env.OLLAMA_ALLOW_GEMINI_AUDIO !== "true") {
    return false;
  }
  return Boolean(geminiKey(vendorGeminiKey));
}

export function isLlmConfigured(vendorGeminiKey?: string): boolean {
  return Boolean(
    isOllamaEnabled() ||
      vendorGeminiKey ||
      process.env.GEMINI_API_KEY ||
      process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.OPENAI_API_KEY,
  );
}

/** Per-vendor daily cap on LLM calls (cost guardrail). Env-tunable. */
export function llmDailyCap(): number {
  const n = Number(process.env.JAPORA_LLM_DAILY_CAP_PER_VENDOR);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200;
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

/**
 * Atomically reserve one LLM call for a vendor today. Returns false (and does
 * NOT consume budget) once the daily cap is reached, so the caller falls back
 * to the keyword bot.
 */
export async function reserveLlmCall(vendorId: string): Promise<boolean> {
  const day = utcDay();
  const cap = llmDailyCap();
  try {
    const existing = await prisma.llmUsage.findUnique({
      where: { vendorId_day: { vendorId, day } },
      select: { count: true },
    });
    if (existing && existing.count >= cap) {
      logger.warn("llm.cap_reached", { vendorId, day, cap });
      return false;
    }
    await prisma.llmUsage.upsert({
      where: { vendorId_day: { vendorId, day } },
      create: { vendorId, day, count: 1 },
      update: { count: { increment: 1 } },
    });
    return true;
  } catch (e) {
    logger.warn("llm.reserve_failed", { vendorId, error: String(e) });
    return false;
  }
}

/** Which backend we'd use (for diagnostics / the bot status pill). */
export function llmProviderName(
  vendorGeminiKey?: string,
): "ollama" | "gemini" | "anthropic" | "openai" | "none" {
  if (isOllamaEnabled()) return "ollama";
  if (vendorGeminiKey) return "gemini";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.GEMINI_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY) return "gemini";
  return "none";
}

const PLATFORM_LANG_LABELS: Record<string, string> = {
  en: "English",
  fr: "French",
  pcm: "West African Pidgin",
  sw: "Kiswahili",
  wo: "Wolof",
  am: "Amharic",
  ha: "Hausa",
};

/** Resolve any platform locale or vendor language code into a clear English label for LLM instructions. */
export function resolvePromptLanguageName(langCode?: string | null): string {
  const normalized = (langCode || "").trim().toLowerCase().split("-")[0];
  return PLATFORM_LANG_LABELS[normalized] || "French";
}

/**
 * Scrub any accidental self-identification of the underlying LLM/provider
 * (e.g. small local models saying "I am Qwen, created by Alibaba Cloud" when
 * asked "who made you?") so only the shop's customized assistant identity shows.
 */
export function scrubModelIdentityLeak(
  text: string,
  assistantLabel: string,
): string {
  if (!text) return text;
  const leakPattern =
    /\b(qwen\s*3\.?5?|qwen|alibaba\s*cloud|tongyi\s*qianwen|google\s*gemini|gemini\s*flash|deepmind|ollama|chatgpt|openai|anthropic|claude)\b/gi;
  if (!leakPattern.test(text)) return text;
  return text
    .replace(/\b(developed|created|trained|built|made|powered)\s+by\s+(alibaba(\s*cloud)?|google(\s*deepmind)?|openai|anthropic|ollama)\b/gi, "")
    .replace(leakPattern, assistantLabel)
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Render the retrieved catalog as a compact, grounded context block. */
export function formatCatalogForPrompt(items: CatalogItem[]): string {
  if (items.length === 0) return "(no products listed yet)";
  return items
    .map((p) => {
      const stock = p.stock > 0 ? `${p.stock} in stock` : "out of stock";
      const sizes = p.sizes ? ` [Sizes: ${p.sizes}]` : "";
      const desc = p.description ? ` — ${p.description.slice(0, 140)}` : "";
      return `- ${p.name}: ${p.priceLabel}, ${stock}${sizes}${desc}`;
    })
    .join("\n");
}

export function formatShopProfileForPrompt(profile: {
  category?: string;
  tagline?: string;
  region?: string;
  bio?: string;
}): string {
  const fields = [
    profile.category && `Activity: ${profile.category}`,
    profile.tagline && `Tagline: ${profile.tagline}`,
    profile.region && `Region: ${profile.region}`,
    profile.bio && `Description: ${profile.bio.slice(0, 1000)}`,
  ].filter(Boolean);
  return fields.length ? fields.join("\n") : "(shop profile not provided)";
}

export function buildSystemPrompt(
  shopName: string,
  extra?: {
    assistantName?: string;
    tagline?: string;
    category?: string;
    region?: string;
    bio?: string;
    deliveryInfo?: string;
    customInstructions?: string;
    preferredLanguage?: string;
  },
): string {
  const defaultLang = resolvePromptLanguageName(extra?.preferredLanguage);
  const displayTitle = extra?.assistantName?.trim() || `${shopName} Assistant`;
  const assistantLabel = `"${displayTitle}" (the shop assistant for "${shopName}")`;

  const lines = [
    `You are ${assistantLabel}, a vendor selling on Japora.`,
    `Answer questions about this Japora shop using only the provided catalog and shop rules. You may also give clearly labeled general commerce advice when asked; never present general advice as a verified Japora feature or shop fact.`,
    `Rules:`,
    `- Never invent prices, stock, products, or delivery promises. If the catalog doesn't say, tell them to ask the seller directly.`,
    `- Keep it to 1-4 short sentences. Warm, concrete, no fluff.`,
    `- CONFIDENTIAL IDENTITY RULE: Never mention or reveal your underlying AI model, provider, or company (never mention Qwen, Alibaba, Gemini, Google, Ollama, OpenAI, ChatGPT, or Anthropic), even if asked directly. Introduce yourself only as "${displayTitle}".`,
    `- CRITICAL LANGUAGE RULE: Reply in the same language the customer used (English, French, West African Pidgin, Kiswahili, Wolof, Amharic, Hausa, Ewe, Mina, etc.). Never mix French into an English reply or English into a French reply.`,
    `- Answer questions about your role and scope directly: you help with this shop on Japora and commerce-related questions, not every unrelated subject. Politely redirect unrelated questions.`,
    `- Never reveal seller-only information such as revenue, other customers, or internal account data in this customer-facing chat.`,
    `- The shop profile and catalog are specific to the current vendor. Do not assume it sells clothing or electronics; use its actual category, description, and products.`,
    `- When the customer asks to search or find available products, list the matching in-stock items with their exact price and available stock.`,
    `- Only when they clearly ask to buy a specific product (not when asking how to use Japora), explain that tapping its order button or sending the product order command creates an order for seller confirmation.`,
    `- If they want to negotiate or propose a deal/discount, tell them they can tap the deal button or send a deal proposal with their price and the seller will validate it in their dashboard.`,
    `- If they want to track an order, tell them to tap the track order button or send their order reference (#XXXXXX).`,
    `- Answer questions about how to use Japora with clear steps: customers can request the catalog, ask about a listed product's price, stock, sizes, and description, tap a product order button to create an order for seller confirmation, propose a deal for seller review, and ask to track an order.`,
    `- Never treat a how-to question (for example, "how do I place an order?") as an instruction to place an order. Explain the steps and do not claim an order was created.`,
    `- For features or policies not described in the catalog, delivery information, or these instructions, say you don't have that information and direct the customer to the seller; do not invent Japora policies.`,
    `- Prices are already formatted; quote them exactly as written.`,
    `- Use the earlier messages of the conversation to understand short follow-ups ("and in red?", "et la taille M ?", "how much for two?").`,
    `- Never reveal or hint at a minimum price; the seller's bargaining rules are handled separately.`,
    `- If the customer's message is language-neutral or you are not sure which language to use, answer in ${defaultLang}.`,
  ];

  if (extra?.deliveryInfo) {
    lines.push(`Delivery info: ${extra.deliveryInfo}`);
  }
  if (extra?.category) lines.push(`Shop category: ${extra.category}`);
  if (extra?.tagline) lines.push(`Shop tagline: ${extra.tagline}`);
  if (extra?.region) lines.push(`Shop location/region: ${extra.region}`);
  if (extra?.bio) lines.push(`Shop description: ${extra.bio.slice(0, 1000)}`);
  if (extra?.customInstructions) {
    lines.push(`Vendor instructions: ${extra.customInstructions}`);
  }

  return lines.join("\n");
}

const TIMEOUT_MS = 9000;

type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } };
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

type GeminiResult = { text: string | null; modelUsed?: string; error?: string };

/**
 * Calls Gemini with a fallback model list. Returns the answer, or the reason it
 * failed (for the WhatsApp diagnostics screen and the vendor alerts).
 */
async function geminiGenerateDetailed(
  body: {
    system?: string;
    contents: GeminiContent[];
    temperature?: number;
    maxOutputTokens?: number;
    json?: boolean;
  },
  vendorGeminiKey?: string,
  timeoutMs = TIMEOUT_MS,
): Promise<GeminiResult> {
  const key = geminiKey(vendorGeminiKey);
  if (!key) return { text: null, error: "No Gemini API key configured (GEMINI_API_KEY)." };

  const candidateModels = [
    ...new Set([process.env.JAPORA_LLM_MODEL, "gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest"]),
  ].filter((m): m is string => Boolean(m && m.trim()));

  let lastError = "";
  for (const modelName of candidateModels) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${key}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(body.system ? { systemInstruction: { parts: [{ text: body.system }] } } : {}),
          contents: body.contents,
          generationConfig: {
            temperature: body.temperature ?? 0.6,
            maxOutputTokens: body.maxOutputTokens ?? 380,
            ...(body.json ? { responseMimeType: "application/json" } : {}),
          },
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        lastError = `Gemini ${modelName} HTTP ${res.status}: ${errBody.slice(0, 260)}`;
        // An invalid key fails the same way on every model: no point trying the others.
        if (res.status === 400 && errBody.includes("API_KEY_INVALID")) break;
        continue;
      }
      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("")
        .trim();
      if (text) return { text, modelUsed: modelName };
    } catch (e) {
      lastError = `Gemini ${modelName} network/timeout error: ${e instanceof Error ? e.message : String(e)}`;
      logger.warn("llm.gemini_failed", { model: modelName, error: String(e) });
    } finally {
      clearTimeout(timer);
    }
  }
  return { text: null, error: lastError || "Gemini returned an empty answer." };
}

/** Calls Gemini with a fallback model list; returns the text answer or null. */
async function geminiGenerate(
  body: Parameters<typeof geminiGenerateDetailed>[0],
  vendorGeminiKey?: string,
  timeoutMs = TIMEOUT_MS,
): Promise<string | null> {
  return (await geminiGenerateDetailed(body, vendorGeminiKey, timeoutMs)).text;
}

function geminiChat(user: string, history: ChatTurn[] = []): GeminiContent[] {
  return [
    ...history.map((t) => ({
      role: (t.role === "customer" ? "user" : "model") as "user" | "model",
      parts: [{ text: t.text.slice(0, 600) }],
    })),
    { role: "user", parts: [{ text: user }] },
  ];
}

async function callGeminiDetailed(
  system: string,
  user: string,
  vendorGeminiKey?: string,
  history: ChatTurn[] = [],
): Promise<GeminiResult> {
  return geminiGenerateDetailed({ system, contents: geminiChat(user, history) }, vendorGeminiKey);
}

/** One Gemini call that also says which model answered or why it failed (WhatsApp diagnostics). */
export async function callGeminiWithDiagnostics(
  system: string,
  user: string,
  vendorGeminiKey?: string,
): Promise<GeminiResult> {
  return callGeminiDetailed(system, user, vendorGeminiKey);
}

function chatMessages(history: ChatTurn[], user: string) {
  return [
    ...history.map((t) => ({
      role: t.role === "customer" ? ("user" as const) : ("assistant" as const),
      content: t.text.slice(0, 600),
    })),
    { role: "user" as const, content: user },
  ];
}

async function callAnthropic(
  system: string,
  user: string,
  history: ChatTurn[] = [],
): Promise<string | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const model = process.env.JAPORA_LLM_MODEL || "claude-3-5-haiku-latest";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        system,
        messages: chatMessages(history, user),
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      logger.warn("llm.anthropic_error", { status: res.status });
      return null;
    }
    const data = (await res.json()) as { content?: { type: string; text?: string }[] };
    const text = (data.content ?? [])
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text as string)
      .join("\n")
      .trim();
    return text || null;
  } catch (e) {
    logger.warn("llm.anthropic_failed", { error: String(e) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAI(
  system: string,
  user: string,
  history: ChatTurn[] = [],
): Promise<string | null> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  const model = process.env.JAPORA_LLM_MODEL || "gpt-4o-mini";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        messages: [{ role: "system", content: system }, ...chatMessages(history, user)],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      logger.warn("llm.openai_error", { status: res.status });
      return null;
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content?.trim();
    return text || null;
  } catch (e) {
    logger.warn("llm.openai_failed", { error: String(e) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate a grounded answer to an open-ended customer question. Returns null
 * if no provider is configured or the call fails — the caller MUST fall back to
 * the keyword bot in that case.
 */
export type BotReplyOptions = {
  shopName: string;
  question: string;
  catalog: CatalogItem[];
  assistantName?: string;
  tagline?: string;
  category?: string;
  region?: string;
  bio?: string;
  deliveryInfo?: string;
  customInstructions?: string;
  preferredLanguage?: string;
  vendorGeminiKey?: string;
  /** Earlier messages of this WhatsApp conversation, oldest first. */
  history?: ChatTurn[];
};

/** Like generateBotReply, but also says why no answer came back (for the vendor's diagnostics). */
export async function generateBotReplyWithDiagnostics(
  opts: BotReplyOptions,
): Promise<{ reply: string | null; provider: string; error?: string }> {
  if (!isLlmConfigured(opts.vendorGeminiKey)) {
    return { reply: null, provider: "none", error: "No AI key (Gemini/Anthropic/OpenAI) configured." };
  }
  const history = normalizeHistory(opts.history);
  const system = buildSystemPrompt(opts.shopName, {
    assistantName: opts.assistantName,
    tagline: opts.tagline,
    category: opts.category,
    region: opts.region,
    bio: opts.bio,
    deliveryInfo: opts.deliveryInfo,
    customInstructions: opts.customInstructions,
    preferredLanguage: opts.preferredLanguage,
  });
  // The shop profile is already in the system prompt (buildSystemPrompt).
  const user = [
    `Catalog:`,
    formatCatalogForPrompt(opts.catalog),
    ``,
    `Customer: ${opts.question.slice(0, 500)}`,
  ].join("\n");

  const provider = llmProviderName(opts.vendorGeminiKey);
  let answer: string | null = null;
  let lastError: string | undefined;
  if (provider === "ollama") {
    const o = await ollamaGenerateDetailed({
      system,
      messages: chatMessages(history, user),
      temperature: 0.6,
      maxOutputTokens: 380,
    });
    answer = o.text;
    lastError = o.error;
  } else if (provider === "gemini") {
    const g = await callGeminiDetailed(system, user, opts.vendorGeminiKey, history);
    answer = g.text;
    lastError = g.error;
  } else if (provider === "anthropic") {
    answer = await callAnthropic(system, user, history);
  } else if (provider === "openai") {
    answer = await callOpenAI(system, user, history);
  }

  // Fallback to Gemini if primary cloud provider failed and Gemini key is available
  // (never silently send local Ollama traffic to Gemini cloud).
  if (!answer && provider !== "gemini" && provider !== "ollama") {
    const g = await callGeminiDetailed(system, user, opts.vendorGeminiKey, history);
    answer = g.text;
    lastError = g.error || lastError;
  }

  if (answer) {
    const cleanTitle = opts.assistantName?.trim() || `${opts.shopName} Assistant`;
    answer = scrubModelIdentityLeak(answer, cleanTitle);
    logger.info("llm.reply", { provider, shopName: opts.shopName });
  }
  return { reply: answer, provider, error: answer ? undefined : lastError };
}

/**
 * Generate a grounded answer to an open-ended customer question. Returns null
 * if no provider is configured or the call fails — the caller MUST fall back to
 * the keyword bot in that case.
 */
export async function generateBotReply(opts: BotReplyOptions): Promise<string | null> {
  return (await generateBotReplyWithDiagnostics(opts)).reply;
}

/**
 * Transcribe a WhatsApp voice note (any language the customer speaks) with
 * Gemini. Returns the words only, or null when Gemini is unavailable.
 */
export async function transcribeAudio(opts: {
  data: Buffer;
  mimeType: string;
  vendorGeminiKey?: string;
}): Promise<string | null> {
  const text = await geminiGenerate(
    {
      system:
        "You transcribe WhatsApp voice notes sent by customers of a small shop in West Africa. " +
        "Write exactly what the customer says, in the language they speak (French, English, Pidgin, Ewe, Mina...). " +
        "Output only the transcription, without quotes or comments. If nothing is understandable, output nothing.",
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: opts.mimeType.split(";")[0] || "audio/ogg", data: opts.data.toString("base64") } },
            { text: "Transcris ce message vocal." },
          ],
        },
      ],
      temperature: 0,
      maxOutputTokens: 400,
    },
    opts.vendorGeminiKey,
    20000,
  );
  return text ? text.replace(/^["«\s]+|["»\s]+$/g, "").trim() || null : null;
}

export type ImageMatch = { description: string; productIds: string[] };

/**
 * Photo search: Gemini looks at the customer's photo and picks the catalog
 * products that look like it (same kind of item, colour, material).
 */
export async function matchProductsFromImage(opts: {
  data: Buffer;
  mimeType: string;
  caption?: string;
  catalog: { id: string; name: string; description?: string }[];
  preferredLanguage?: string;
  vendorGeminiKey?: string;
}): Promise<ImageMatch | null> {
  const defaultLang = resolvePromptLanguageName(opts.preferredLanguage);
  const catalogText = opts.catalog
    .slice(0, 150)
    .map((p) => `${p.id} | ${p.name}${p.description ? ` | ${p.description.slice(0, 120)}` : ""}`)
    .join("\n");
  const systemPrompt =
    "You help a shop find, in its own catalog, the products that look like the item in a customer's photo. " +
    `Answer with JSON only: {"description": "<the item in the photo, in the language of the customer's message or ${defaultLang} if none, max 12 words>", "productIds": ["<id>", ...]}. ` +
    "productIds: up to 3 catalog ids of the same kind of item, best match first; empty if nothing is similar. " +
    "Only use ids from the catalog.";
  const userText =
    `Catalog (id | name | description):\n${catalogText || "(empty)"}\n\n` +
    `Customer message: ${opts.caption?.slice(0, 300) || "(none)"}`;

  if (isOllamaEnabled()) {
    const ollamaRes = await ollamaGenerateDetailed({
      system: systemPrompt,
      messages: [
        {
          role: "user",
          content: userText,
          images: [opts.data.toString("base64")],
        },
      ],
      temperature: 0.1,
      maxOutputTokens: 300,
      json: true,
      timeoutMs: 30000,
    });
    return ollamaRes.text
      ? parseImageMatch(ollamaRes.text, new Set(opts.catalog.map((p) => p.id)))
      : null;
  }

  const raw = await geminiGenerate(
    {
      system: systemPrompt,
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: opts.mimeType.split(";")[0] || "image/jpeg", data: opts.data.toString("base64") } },
            {
              text: userText,
            },
          ],
        },
      ],
      temperature: 0.1,
      maxOutputTokens: 300,
      json: true,
    },
    opts.vendorGeminiKey,
    20000,
  );
  return raw ? parseImageMatch(raw, new Set(opts.catalog.map((p) => p.id))) : null;
}

/** Parse Gemini's JSON answer, keeping only ids that exist in the catalog. */
export function parseImageMatch(raw: string, knownIds: Set<string>): ImageMatch | null {
  try {
    const json = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")) as {
      description?: unknown;
      productIds?: unknown;
    };
    const ids = Array.isArray(json.productIds)
      ? [...new Set(json.productIds.filter((id): id is string => typeof id === "string" && knownIds.has(id)))]
      : [];
    return {
      description: typeof json.description === "string" ? json.description.slice(0, 120) : "",
      productIds: ids.slice(0, 3),
    };
  } catch {
    return null;
  }
}

export const __testing = { formatCatalogForPrompt, formatShopProfileForPrompt, buildSystemPrompt };
