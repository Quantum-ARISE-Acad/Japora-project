import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { intentFromClassification, parseIntent, __testing } from "../src/lib/bot";
import { parseClassification } from "../src/lib/llm";

const { tokens, scoreTokens } = __testing;

// Report 11.7 / 11.8: when Gemini is down, the keyword rules answer alone and
// must not turn a closing word, a complaint or a language switch into a
// product search.
describe("keyword fallback (Gemini unavailable)", () => {
  test("a language switch is understood", () => {
    assert.deepEqual(parseIntent("Can you speak English please?"), { intent: "language", productMatches: [], language: "en" });
    assert.equal(parseIntent("Parlez-moi en anglais").language, "en");
    assert.equal(parseIntent("Réponds en français stp").language, "fr");
    assert.equal(parseIntent("Vous parlez ewe ?").language, "ee");
  });

  test("thanks and ok are not product searches", () => {
    for (const m of ["Merci beaucoup", "ok", "Thank you!", "d'accord"]) {
      assert.equal(parseIntent(m).intent, "thanks", m);
    }
  });

  test("delivery, payment, hours and returns are questions, not product searches", () => {
    for (const m of [
      "Combien de temps pour la livraison ?",
      "On peut payer avec Flooz ou TMoney ?",
      "Vous êtes ouverts le dimanche ?",
      "Est-ce que je peux échanger si ça ne me va pas ?",
    ]) {
      assert.equal(parseIntent(m).intent, "help", m);
    }
  });

  test("a long sentence with no keyword is not taken as a product name", () => {
    assert.equal(parseIntent("Le livreur n'est pas venu hier").intent, "unknown");
    const short = parseIntent("senateur");
    assert.equal(short.intent, "price_check");
    assert.equal(short.guessed, true);
  });

  test("'je la prends' asks which product instead of guessing one", () => {
    for (const m of ["ok je la prends", "je le prends", "ok I'll take it"]) {
      assert.deepEqual(parseIntent(m).productMatches, [], m);
      assert.equal(parseIntent(m).intent, "order", m);
    }
  });

  test("a two-letter word never matches inside a product name ('ok' in 'Aso-Oke')", () => {
    assert.equal(scoreTokens(tokens("ok prends"), tokens("Aso-Oke Headwrap (Gele)")), Infinity);
    assert.ok(scoreTokens(tokens("sandales"), tokens("Leather Slide Sandals")) <= 1.5);
    assert.equal(scoreTokens(tokens("gele"), tokens("Aso-Oke Headwrap (Gele)")), 0);
  });
});

describe("Gemini reading of the message", () => {
  test("the classifier's JSON is checked before use", () => {
    assert.deepEqual(parseClassification('{"intent":"order","product":"robe Ankara","quantity":2,"offer":0,"language":""}'), {
      intent: "order",
      product: "robe Ankara",
      quantity: 2,
    });
    assert.deepEqual(parseClassification('```json\n{"intent":"language","language":"EN"}\n```'), { intent: "language", language: "en" });
    assert.equal(parseClassification('{"intent":"delete_everything"}'), null);
    assert.equal(parseClassification("not json"), null);
    assert.equal(parseClassification('{"intent":"order","quantity":5000}')?.quantity, undefined);
  });

  test("Gemini's intent drives the bot", () => {
    assert.deepEqual(intentFromClassification({ intent: "language", language: "en" }, "Can you speak English?"), {
      intent: "language",
      productMatches: [],
      language: "en",
    });
    assert.equal(intentFromClassification({ intent: "thanks" }, "Merci beaucoup").intent, "thanks");
    assert.equal(intentFromClassification({ intent: "question" }, "Vous livrez à Kpalimé ?").intent, "help");
    assert.deepEqual(
      intentFromClassification({ intent: "order", product: "Ankara Maxi Gown", quantity: 2 }, "ok je prends 2").productMatches,
      ["ankara maxi gown"],
    );
    assert.equal(intentFromClassification({ intent: "propose_deal", product: "sac" }, "je te donne 5000 pour le sac").proposedPrice, 5000);
  });

  test("a negated purchase never becomes an order, whatever Gemini says", () => {
    const parsed = intentFromClassification({ intent: "order", product: "robe" }, "Je ne veux pas commander la robe");
    assert.equal(parsed.intent, "help");
  });
});

describe("keyword fallback never orders the wrong product", () => {
  test("'ok I'll take 2' asks which product (it used to order 2× 'Aso-Oke')", () => {
    for (const m of ["ok I'll take 2", "je prends 2", "j'en prends 3"]) {
      const parsed = parseIntent(m);
      assert.equal(parsed.intent, "order", m);
      assert.deepEqual(parsed.productMatches, [], m);
    }
  });
  test("short words need an exact match, long words tolerate a typo", () => {
    assert.equal(scoreTokens(["ok"], tokens("Aso-Oke Headwrap")), Infinity);
    assert.equal(scoreTokens(["sandal"], tokens("Leather Slide Sandals")), 0);
    assert.ok(scoreTokens(["ankra"], tokens("Ankara Maxi Gown")) <= 1);
  });
});
