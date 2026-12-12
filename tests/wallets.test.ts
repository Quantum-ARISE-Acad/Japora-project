/**
 * The advertised wallet list is derived, not written out, because eight
 * surfaces had each written their own and four named rails a buyer could not
 * reach. Deriving it only helps while the derivation still matches the rails,
 * and those now live in two modules — `payments/index` cannot be imported by a
 * client component, so `payments/wallets` carries its own copy of the routing.
 * These tests fail the moment the two disagree.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { providersForCurrency, PROVIDER_META } from "../src/lib/payments";
import { advertisedWallets, railsForCurrency, RAIL_WALLETS } from "../src/lib/payments/wallets";

describe("the advertised wallets follow the rails", () => {
  for (const currency of ["XOF", "XAF", "NGN", "GHS", "KES", "USD"]) {
    test(`${currency}: the two rail lists agree`, () => {
      assert.deepEqual(
        railsForCurrency(currency),
        providersForCurrency(currency),
        "payments/wallets has drifted from payments/index",
      );
    });
  }

  test("every rail's wallets match the checkout metadata", () => {
    for (const [rail, wallets] of Object.entries(RAIL_WALLETS)) {
      const meta = PROVIDER_META[rail as keyof typeof PROVIDER_META];
      assert.ok(meta, `${rail} is not a known rail`);
      assert.deepEqual(wallets, meta.wallets, `${rail} wallets have drifted`);
    }
  });

  test("nothing unreachable is advertised", () => {
    // These four were in the footer, the terms, the pricing page and the
    // flyer. Their modules return `status: "pending"` and a dev stub URL.
    const unreachable = ["Wave", "Orange Money", "M-Pesa", "Chipper"];
    const shown = advertisedWallets("XOF");
    for (const w of unreachable) {
      assert.ok(!shown.includes(w), `${w} is advertised but cannot be reached`);
    }
  });

  test("what is reachable is advertised", () => {
    const shown = advertisedWallets("XOF");
    for (const w of ["T-Money", "Flooz Moov"]) {
      assert.ok(shown.includes(w), `${w} is reachable but not advertised`);
    }
  });
});
