import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_GEMINI_MODELS, geminiModels } from "../src/lib/llm";

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("gemini models: retired models are no longer in the default list", () => {
  withEnv({ GEMINI_MODELS: undefined, JAPORA_LLM_MODEL: undefined }, () => {
    assert.deepEqual(geminiModels(), DEFAULT_GEMINI_MODELS);
    for (const retired of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      assert.ok(!geminiModels().includes(retired), retired);
    }
  });
});

test("gemini models: GEMINI_MODELS replaces the list without a code change", () => {
  withEnv({ GEMINI_MODELS: " model-a , model-b,,", JAPORA_LLM_MODEL: undefined }, () => {
    assert.deepEqual(geminiModels(), ["model-a", "model-b"]);
  });
});

test("gemini models: a Claude/OpenAI id in JAPORA_LLM_MODEL is never sent to Gemini", () => {
  withEnv({ GEMINI_MODELS: undefined, JAPORA_LLM_MODEL: "claude-3-5-haiku-latest" }, () => {
    assert.deepEqual(geminiModels(), DEFAULT_GEMINI_MODELS);
  });
  withEnv({ GEMINI_MODELS: undefined, JAPORA_LLM_MODEL: "gemini-custom" }, () => {
    assert.equal(geminiModels()[0], "gemini-custom");
  });
});

test("gemini models: a preferred model goes first, without duplicates", () => {
  withEnv({ GEMINI_MODELS: undefined, JAPORA_LLM_MODEL: undefined }, () => {
    const list = geminiModels("gemini-flash-latest");
    assert.equal(list[0], "gemini-flash-latest");
    assert.equal(list.length, DEFAULT_GEMINI_MODELS.length);
  });
});

test("a reply cut by the token limit keeps only its complete sentences", async () => {
  const { completeSentences } = await import("../src/lib/llm");
  assert.equal(completeSentences("Oui, on livre. Pour Kpalimé,"), "Oui, on livre.");
  assert.equal(completeSentences("Bonjour ! Pour une livraison à Kpalimé,"), "Bonjour !");
  assert.equal(completeSentences("Je n'ai pas d'informations sur la politique d'échange de"), null);
  assert.equal(completeSentences("Réponse complète."), "Réponse complète.");
});
