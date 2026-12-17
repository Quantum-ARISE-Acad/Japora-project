import { describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  getOllamaConfig,
  isOllamaEnabled,
  stripThinkingBlocks,
} from "../src/lib/ollama";
import {
  buildSystemPrompt,
  generateBotReplyWithDiagnostics,
  isAudioAiConfigured,
  isLlmConfigured,
  isMediaAiConfigured,
  llmProviderName,
  matchProductsFromImage,
  resolvePromptLanguageName,
  scrubModelIdentityLeak,
} from "../src/lib/llm";
import { buildAdCopyPrompt, fallbackAdCopy } from "../src/lib/ad-copy";
import {
  explainWhatsAppOrAiError,
  parseWhatsAppAssistantConfig,
  sanitizeWhatsAppAssistantPatch,
} from "../src/lib/whatsapp-config";

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  return async () => {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(overrides)) {
      saved[k] = process.env[k];
      if (overrides[k] === undefined) delete process.env[k];
      else process.env[k] = overrides[k];
    }
    try {
      await fn();
    } finally {
      for (const k of Object.keys(overrides)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };
}

describe("Ollama / Qwen 3.5 4B integration and Gemini toggle", () => {
  test(
    "toggles cleanly between local Qwen (ollama) and Gemini via JAPORA_AI_PROVIDER",
    withEnv(
      {
        JAPORA_AI_PROVIDER: undefined,
        OLLAMA_BASE_URL: undefined,
        OLLAMA_MODEL: undefined,
        OLLAMA_THINK: undefined,
        GEMINI_API_KEY: "AIzaSy-test-key",
        ANTHROPIC_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
      },
      () => {
        // Default with only GEMINI_API_KEY -> Gemini
        assert.equal(isOllamaEnabled(), false);
        assert.equal(llmProviderName(), "gemini");
        assert.equal(isAudioAiConfigured(), true);

        // Activate Ollama -> switches to Qwen 3.5 4B with think=false while keeping GEMINI_API_KEY untouched
        process.env.JAPORA_AI_PROVIDER = "ollama";
        process.env.OLLAMA_MODEL = "qwen3.5:4b";
        assert.equal(isOllamaEnabled(), true);
        assert.equal(isLlmConfigured(), true);
        assert.equal(llmProviderName(), "ollama");
        assert.equal(isMediaAiConfigured(), true); // Vision works on Qwen 3.5
        assert.equal(isAudioAiConfigured(), false); // Audio does not leak to Gemini by default
        assert.deepEqual(getOllamaConfig(), {
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen3.5:4b",
          think: false,
        });

        // One-line rollback to Gemini even when OLLAMA_MODEL is still set
        process.env.JAPORA_AI_PROVIDER = "gemini";
        assert.equal(isOllamaEnabled(), false);
        assert.equal(llmProviderName(), "gemini");
        assert.equal(isAudioAiConfigured(), true);
      },
    ),
  );

  test("stripThinkingBlocks removes <think> blocks cleanly", () => {
    assert.equal(
      stripThinkingBlocks("<think>\ninternal reasoning\n</think>\nBonjour ! La robe Ankara est à 8 000 FCFA."),
      "Bonjour ! La robe Ankara est à 8 000 FCFA.",
    );
  });

  test(
    "sends think:false for Q&A and base64 vision JSON for photo matching",
    async () => {
      const capturedBodies: Record<string, unknown>[] = [];
      const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          capturedBodies.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          if (parsed.format === "json") {
            res.end(
              JSON.stringify({
                model: "qwen3.5:4b",
                message: {
                  role: "assistant",
                  content: '{"description":"robe wax bleue","productIds":["prod_1","fake_id"]}',
                },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                model: "qwen3.5:4b",
                message: {
                  role: "assistant",
                  content: "<think>ignored</think>Oui, la Robe Wax est disponible à 8 000 FCFA (3 en stock).",
                },
              }),
            );
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      try {
        await withEnv(
          {
            JAPORA_AI_PROVIDER: "ollama",
            OLLAMA_BASE_URL: `http://127.0.0.1:${port}`,
            OLLAMA_MODEL: "qwen3.5:4b",
            OLLAMA_THINK: "false",
            GEMINI_API_KEY: undefined,
          },
          async () => {
            const qa = await generateBotReplyWithDiagnostics({
              shopName: "Boutique Amina",
              question: "Avez-vous la robe wax ?",
              catalog: [{ id: "prod_1", name: "Robe Wax", priceLabel: "8 000 FCFA", stock: 3 }],
            });
            assert.equal(qa.provider, "ollama");
            assert.equal(qa.reply, "Oui, la Robe Wax est disponible à 8 000 FCFA (3 en stock).");
            assert.equal(capturedBodies[0].model, "qwen3.5:4b");
            assert.equal(capturedBodies[0].think, false);
            assert.equal(capturedBodies[0].stream, false);

            const photo = await matchProductsFromImage({
              data: Buffer.from("fake-jpeg-bytes"),
              mimeType: "image/jpeg",
              caption: "Vous avez ça ?",
              catalog: [{ id: "prod_1", name: "Robe Wax", description: "Coton bleu" }],
            });
            assert.deepEqual(photo, {
              description: "robe wax bleue",
              productIds: ["prod_1"],
            });
            assert.equal(capturedBodies[1].think, false);
            assert.equal(capturedBodies[1].format, "json");
            const msgs = capturedBodies[1].messages as { images?: string[] }[];
            assert.deepEqual(msgs[msgs.length - 1].images, [
              Buffer.from("fake-jpeg-bytes").toString("base64"),
            ]);
          },
        )();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test("explains Ollama connection errors in both French and English", () => {
    const explained = explainWhatsAppOrAiError("Ollama (qwen3.5:4b) connection error: ECONNREFUSED 127.0.0.1:11434", "gemini_ai");
    assert.match(explained.title, /Ollama/);
    assert.match(explained.titleEn, /Ollama/);
    assert.match(explained.fixHint, /qwen3\.5:4b/);
    assert.match(explained.fixHintEn, /qwen3\.5:4b/);
  });

  test("adapts Qwen system prompts and ad-copy prompts across platform languages", () => {
    assert.equal(resolvePromptLanguageName("en"), "English");
    assert.equal(resolvePromptLanguageName("fr"), "French");
    assert.equal(resolvePromptLanguageName("pcm"), "West African Pidgin");
    assert.equal(resolvePromptLanguageName("sw"), "Kiswahili");

    const enSys = buildSystemPrompt("Peter de Lux", { preferredLanguage: "en" });
    assert.match(enSys, /answer in English/);
    const pcmSys = buildSystemPrompt("Lagos Style", { preferredLanguage: "pcm" });
    assert.match(pcmSys, /answer in West African Pidgin/);

    const enAdPrompt = buildAdCopyPrompt({
      platform: "meta",
      storeName: "Peter de Lux",
      language: "en",
      productName: "Rolex",
      productPrice: "50 000 XOF",
    });
    assert.match(enAdPrompt, /Write the entire ad strictly in English/);
    assert.equal(fallbackAdCopy({ platform: "meta", storeName: "Peter de Lux", language: "en" }).cta, "View catalog");
    assert.equal(fallbackAdCopy({ platform: "meta", storeName: "Peter de Lux", language: "fr" }).cta, "Voir le catalogue");
  });

  test("never reveals underlying AI model source and enforces customized assistant name", () => {
    const sys = buildSystemPrompt("Lizzy Scent", {
      assistantName: "Lizzy Scent Assistant",
      preferredLanguage: "en",
    });
    assert.match(sys, /Lizzy Scent Assistant/);
    assert.match(sys, /NEVER mention or reveal/i);

    assert.equal(
      scrubModelIdentityLeak(
        "Hello! I am Qwen 3.5, developed by Alibaba Cloud to help you shop.",
        "Lizzy Scent Assistant",
      ),
      "Hello! I am Lizzy Scent Assistant, to help you shop.",
    );
    assert.equal(
      scrubModelIdentityLeak(
        "Bonjour, je suis Google Gemini !",
        "Lizzy Scent Assistant",
      ),
      "Bonjour, je suis Lizzy Scent Assistant !",
    );
  });

  test("shop deals default to zero Japora-imposed discounts and persist seller-defined deals", () => {
    const def = parseWhatsAppAssistantConfig({});
    assert.equal(def.dealsEnabled, true);
    assert.equal(def.allowBuyerPriceOffer, true);
    assert.deepEqual(def.dealQuickDiscounts, []);
    assert.deepEqual(def.customDeals, []);

    const patched = sanitizeWhatsAppAssistantPatch(
      {
        dealsEnabled: true,
        allowBuyerPriceOffer: false,
        dealQuickDiscounts: [10, 5, 10, 99],
        customDeals: [
          {
            id: "deal_1",
            title: "2 Bottles Bundle",
            productId: "prod_perfume",
            quantity: 2,
            dealPriceMajor: 15000,
            active: true,
          },
        ],
      },
      {},
    );
    assert.equal(patched.allowBuyerPriceOffer, false);
    assert.deepEqual(patched.dealQuickDiscounts, [5, 10]);
    assert.equal(patched.customDeals.length, 1);
    assert.equal(patched.customDeals[0].title, "2 Bottles Bundle");
    assert.equal(patched.customDeals[0].dealPriceMajor, 15000);
  });
});

