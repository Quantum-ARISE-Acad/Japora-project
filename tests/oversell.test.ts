import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db";
import { parsePriceToCents } from "../src/lib/utils";

after(async () => {
  await prisma.$disconnect();
});

async function shopWithOneUnit(stock = 1) {
  const tag = randomUUID();
  const vendor = await prisma.vendor.create({
    data: {
      email: `sell-${tag}@example.invalid`,
      passwordHash: "test-only",
      shopName: `Boutique ${tag.slice(0, 6)}`,
      shopSlug: `sell-${tag}`,
      currency: "XOF",
      whatsappNumber: "22890000003",
    },
  });
  const product = await prisma.product.create({
    data: {
      vendorId: vendor.id,
      name: "Pagne kente bleu",
      priceCents: 800000,
      stock,
      isActive: true,
    },
  });
  return { vendor, product };
}

/** The conditional claim the order route now makes, in isolation. */
async function claim(productId: string, quantity: number): Promise<boolean> {
  const r = await prisma.product.updateMany({
    where: { id: productId, stock: { gte: quantity } },
    data: { stock: { decrement: quantity } },
  });
  return r.count > 0;
}

describe("two buyers, one unit", () => {
  test("only one claim succeeds and stock never goes negative", async () => {
    // The old code read stock before the transaction and decremented inside it
    // with no predicate, so both buyers passed the guard on the same stale 1
    // and stock went 1 -> 0 -> -1. Two people owned the same item.
    const { product } = await shopWithOneUnit(1);

    const [a, b] = await Promise.all([claim(product.id, 1), claim(product.id, 1)]);
    assert.equal([a, b].filter(Boolean).length, 1, "exactly one buyer got it");

    const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(after.stock, 0, "and the shelf is empty, not negative");
  });

  test("ten buyers racing for three units sell exactly three", async () => {
    const { product } = await shopWithOneUnit(3);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => claim(product.id, 1)),
    );
    assert.equal(results.filter(Boolean).length, 3, "three winners, seven 409s");

    const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(after.stock, 0);
  });

  test("a quantity larger than the shelf is refused outright", async () => {
    const { product } = await shopWithOneUnit(2);
    assert.equal(await claim(product.id, 5), false, "no partial sale");
    const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(after.stock, 2, "and nothing was taken");
  });
});

describe("the separator a merchant actually types", () => {
  test("a French decimal comma is a decimal, not a hundredfold overcharge", () => {
    // "1500,50" used to become 15005000 centimes — 150 050 XOF for a 1 500 F
    // item, written into the product and from there into every order total.
    assert.equal(parsePriceToCents("1500,50"), 150050);
    assert.equal(parsePriceToCents("1 500,50"), 150050);
    assert.equal(parsePriceToCents("1.500,50"), 150050);
  });

  test("but a thousands comma still groups", () => {
    // Both readings are correct and only the grouping tells them apart. This
    // one has been pinned by a test since before the bug existed.
    assert.equal(parsePriceToCents("₦12,500"), 1250000);
    assert.equal(parsePriceToCents("1,500.50"), 150050);
    assert.equal(parsePriceToCents("1.500"), 150000);
  });

  test("and the plain cases are unchanged", () => {
    assert.equal(parsePriceToCents("8000"), 800000);
    assert.equal(parsePriceToCents("25.50"), 2550);
    assert.equal(parsePriceToCents("25.5"), 2550);
    assert.equal(parsePriceToCents("-50"), 0);
    assert.equal(parsePriceToCents("abc"), 0);
  });
});

describe("a lost response does not become a second order", () => {
  test("the same key returns the same order, and takes no second unit", async () => {
    // The buyer's connection dropped after the order was written. Their retry
    // carries the key the cart was minted with, so it must come back as the
    // order that already exists — not place another one and empty the shelf.
    const { POST } = await import("../src/app/api/orders/route");
    const { vendor, product } = await shopWithOneUnit(5);
    const key = `test-key-${randomUUID()}`;

    const place = () =>
      POST(
        new Request("http://localhost/api/orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            shopSlug: vendor.shopSlug,
            customerName: "Akossiwa",
            customerPhone: "22890444333",
            paymentMethod: "cash",
            idempotencyKey: key,
            items: [{ productId: product.id, qty: 2 }],
          }),
        }) as never,
      );

    const first = await (await place()).json();
    assert.ok(first.orderId, `first order placed: ${JSON.stringify(first)}`);
    assert.notEqual(first.replay, true);

    const second = await (await place()).json();
    assert.equal(second.orderId, first.orderId, "the retry is the same order");
    assert.equal(second.replay, true, "and says so");

    // The replay has to answer with the SAME shape as the first response. The
    // client reads `data.totalCents` to show the amount and to build the
    // payment link, so a reply carrying only the id leaves the buyer looking
    // at an empty total on the one path that exists for the buyer whose
    // connection dropped.
    assert.equal(second.totalCents, first.totalCents, "the replay carries the total");
    assert.equal(
      second.deliveryFeeCents,
      first.deliveryFeeCents,
      "and the delivery fee",
    );

    const orders = await prisma.order.count({ where: { vendorId: vendor.id } });
    assert.equal(orders, 1, "one order, not two");

    const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(after.stock, 3, "and two units taken, not four");
  });

  test("a cart with no key still works", async () => {
    // Every other order source — the bot, a manual add — sends none, so the
    // column is nullable and the path must stay open.
    const { POST } = await import("../src/app/api/orders/route");
    const { vendor, product } = await shopWithOneUnit(2);
    const res = await POST(
      new Request("http://localhost/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          shopSlug: vendor.shopSlug,
          customerName: "Kossi",
          customerPhone: "22890444222",
          paymentMethod: "cash",
          items: [{ productId: product.id, qty: 1 }],
        }),
      }) as never,
    );
    const body = await res.json();
    assert.ok(body.orderId, JSON.stringify(body));
  });
});

describe("one shop's idempotency key cannot reach another's", () => {
  test("the same key in two shops places two orders", async () => {
    // The key arrives in the body of a public endpoint. Scoped globally, a
    // caller reusing one value across shops would have the second shop's
    // order resolve to the FIRST shop's order — handing back an id from a
    // different vendor, or failing outright.
    const { POST } = await import("../src/app/api/orders/route");
    const one = await shopWithOneUnit(3);
    const two = await shopWithOneUnit(3);
    const key = "shared-key-across-two-shops";

    const place = (shop: typeof one) =>
      POST(
        new Request("http://localhost/api/orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            shopSlug: shop.vendor.shopSlug,
            customerName: "Dela",
            customerPhone: "22890555111",
            paymentMethod: "cash",
            idempotencyKey: key,
            items: [{ productId: shop.product.id, qty: 1 }],
          }),
        }) as never,
      );

    const a = await (await place(one)).json();
    const b = await (await place(two)).json();

    assert.ok(a.orderId, JSON.stringify(a));
    assert.ok(b.orderId, JSON.stringify(b));
    assert.notEqual(b.orderId, a.orderId, "two shops, two orders");
    assert.notEqual(b.replay, true, "the second shop is not a replay of the first");

    const inTwo = await prisma.order.findFirst({ where: { vendorId: two.vendor.id } });
    assert.equal(inTwo?.id, b.orderId, "and it belongs to the shop that was asked");
  });
});

describe("the two claim modes, which is what keeps cancel and un-cancel paired", () => {
  // The un-cancel branch of PATCH /api/orders/[id] needs an authenticated
  // request scope, so it is not reachable from here; what IS reachable is the
  // invariant it depends on. The cancel branch gives back the full ordered
  // quantity, so the un-cancel must take the full quantity or none. Taking
  // "whatever is on the shelf" would mean un-cancelling an order of 3 against
  // a shelf of 1 takes 1, and cancelling it again hands back 3 — two units
  // invented by a toggle.
  test("all-or-nothing refuses rather than taking a part", async () => {
    const { claimStock } = await import("../src/lib/catalog-events");
    const { product } = await shopWithOneUnit(1);

    const claim = await claimStock(prisma, product.id, 3);
    assert.equal(claim.claimed, false, "3 cannot come off a shelf of 1");
    assert.equal(claim.decrementedBy, 0, "so nothing comes off");

    const after = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(after.stock, 1, "and the shelf is untouched");
  });

  test("all-or-nothing takes the whole amount when it fits", async () => {
    const { claimStock } = await import("../src/lib/catalog-events");
    const { product } = await shopWithOneUnit(5);

    const claim = await claimStock(prisma, product.id, 3);
    assert.equal(claim.claimed, true);
    assert.equal(claim.decrementedBy, 3);
    assert.equal(claim.stockAfter, 2);
  });

  test("partial mode takes what is there, and never less than zero", async () => {
    // The deal paths use this: the vendor has already agreed the price, so the
    // accept must not fail — but it must not overdraw either.
    const { claimStock } = await import("../src/lib/catalog-events");
    const { product } = await shopWithOneUnit(1);

    const claim = await claimStock(prisma, product.id, 3, { partial: true });
    assert.equal(claim.claimed, true, "the accept is not refused");
    assert.equal(claim.decrementedBy, 1, "but only what was there comes off");
    assert.equal(claim.stockAfter, 0);

    const again = await claimStock(prisma, product.id, 3, { partial: true });
    assert.equal(again.decrementedBy, 0, "an empty shelf yields nothing");
    assert.equal(again.stockAfter, 0, "rather than going negative");
  });

  test("a claim of zero reads the shelf without touching it", async () => {
    const { claimStock } = await import("../src/lib/catalog-events");
    const { product } = await shopWithOneUnit(4);
    const claim = await claimStock(prisma, product.id, 0);
    assert.equal(claim.claimed, true);
    assert.equal(claim.decrementedBy, 0);
    assert.equal(claim.stockAfter, 4);
  });
});
