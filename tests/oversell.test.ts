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
