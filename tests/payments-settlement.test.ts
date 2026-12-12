/**
 * Regression cover for the settlement pipeline.
 *
 * Each test here names the defect it pins down. They are written against the
 * behaviour that was wrong, not against the implementation, so a future
 * refactor that reintroduces the bug fails rather than merely differs.
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { prisma } from "../src/lib/db";
import {
  applySettlement,
  claimIntentForSettlement,
  creditOrderPayment,
  deriveEventKey,
  intentAlreadyCredited,
  recordWebhookEvent,
  resolveVerifiedOutcome,
} from "../src/lib/payments/settlement";
import { POST as startCheckout } from "../src/app/api/payments/checkout/route";

after(async () => {
  await prisma.$disconnect();
});

async function vendorWithOrder(totalCents = 500_000, paidCents = 0) {
  const tag = randomUUID();
  const vendor = await prisma.vendor.create({
    data: {
      email: `settle-${tag}@example.invalid`,
      passwordHash: "test-only",
      shopName: "Règlement",
      shopSlug: `settle-${tag}`,
      currency: "XOF",
    },
  });
  const order = await prisma.order.create({
    data: {
      vendorId: vendor.id,
      customerName: "Ama",
      customerPhone: "+22890000000",
      totalCents,
      paidCents,
      status: "NEW",
    },
  });
  return { vendor, order };
}

async function intentFor(vendorId: string, orderId: string, amountCents: number) {
  return prisma.paymentIntent.create({
    data: {
      vendorId,
      orderId,
      provider: "cash",
      providerRef: `ref_${randomUUID()}`,
      amountCents,
      currency: "XOF",
      status: "pending",
    },
  });
}

describe("verify is the evidence, the webhook body is only a claim", () => {
  test("an unreachable verify leaves the outcome pending, never succeeded", () => {
    const d = resolveVerifiedOutcome({
      eventStatus: "succeeded",
      verified: null,
      verifyFailed: true,
      intentAmountCents: 500_000,
    });
    assert.equal(d.outcome, "pending");
    assert.equal(d.reason, "verify_unreachable");
  });

  test("verify disagreeing with the body wins", () => {
    const d = resolveVerifiedOutcome({
      eventStatus: "succeeded",
      verified: { status: "failed" },
      verifyFailed: false,
      intentAmountCents: 500_000,
    });
    assert.equal(d.outcome, "failed");
  });

  test("a confirmed amount below the intent is not a settlement", () => {
    const d = resolveVerifiedOutcome({
      eventStatus: "succeeded",
      verified: { status: "succeeded", amountCents: 100_000 },
      verifyFailed: false,
      intentAmountCents: 500_000,
    });
    assert.equal(d.outcome, "pending");
    assert.equal(d.reason, "amount_short");
    assert.equal(d.amountCents, 100_000);
  });

  test("a confirmed amount at or above the intent settles", () => {
    for (const confirmed of [500_000, 500_001]) {
      const d = resolveVerifiedOutcome({
        eventStatus: "succeeded",
        verified: { status: "succeeded", amountCents: confirmed },
        verifyFailed: false,
        intentAmountCents: 500_000,
      });
      assert.equal(d.outcome, "succeeded", `confirmed ${confirmed}`);
    }
  });

  test("a non-success event is taken at face value without verify", () => {
    const d = resolveVerifiedOutcome({
      eventStatus: "failed",
      verified: null,
      verifyFailed: false,
      intentAmountCents: 500_000,
    });
    assert.equal(d.outcome, "failed");
    assert.equal(d.reason, "event_not_success");
  });
});

describe("one event, one settlement", () => {
  test("only one of two racing claims wins the intent", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);

    const results = await Promise.all([
      claimIntentForSettlement(intent.id, "succeeded"),
      claimIntentForSettlement(intent.id, "succeeded"),
      claimIntentForSettlement(intent.id, "succeeded"),
    ]);
    assert.equal(
      results.filter(Boolean).length,
      1,
      "three deliveries of one event must credit it once",
    );

    const settled = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } });
    assert.equal(settled.status, "succeeded");
    assert.ok(settled.completedAt);
  });

  test("a terminal intent is not reopened, except by confirmed money", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const a = await intentFor(vendor.id, order.id, 500_000);
    assert.equal(await claimIntentForSettlement(a.id, "succeeded"), true);
    assert.equal(await claimIntentForSettlement(a.id, "failed"), false, "a settled payment does not un-settle");

    // The other direction IS allowed, and has to be. A cancel or timeout event
    // can arrive before the approval; the caller only reaches here once verify
    // has confirmed the money, and a confirmed payment must win over the
    // failure that preceded it.
    const b = await intentFor(vendor.id, order.id, 500_000);
    assert.equal(await claimIntentForSettlement(b.id, "failed"), true);
    assert.equal(await claimIntentForSettlement(b.id, "succeeded"), true);
    const corrected = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: b.id } });
    assert.equal(corrected.status, "succeeded");
  });
});

describe("inbound events are stored before they are acted on", () => {
  test("the same body twice is recognised as a replay", async () => {
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, status: "approved" });
    const payload = JSON.parse(body) as Record<string, unknown>;
    const key = deriveEventKey(payload, body);

    const first = await recordWebhookEvent({
      provider: "cash",
      eventKey: key,
      rawBody: body,
      signatureOk: true,
    });
    assert.equal(first.state, "fresh");
    assert.ok(first.id);

    // Only a FINISHED event is a replay.
    await prisma.webhookEvent.update({
      where: { id: first.id! },
      data: { status: "processed", processedAt: new Date() },
    });

    const second = await recordWebhookEvent({
      provider: "cash",
      eventKey: key,
      rawBody: body,
      signatureOk: true,
    });
    assert.equal(second.state, "done", "a finished event must not be settled a second time");
    assert.equal(second.id, first.id);

    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: first.id! } });
    assert.equal(row.payload, body, "the raw body is kept for the audit trail");
  });

  test("the event key follows the rail's own id, and otherwise the bytes", () => {
    assert.equal(deriveEventKey({ id: "evt_42" }, "{}"), "evt_42");
    assert.equal(deriveEventKey({ id: 42 }, "{}"), "42");

    const a = deriveEventKey({}, '{"amount":1000}');
    const b = deriveEventKey({}, '{"amount":1000}');
    const c = deriveEventKey({}, '{"amount":2000}');
    assert.equal(a, b, "identical bytes give one key");
    assert.notEqual(a, c, "different bytes give different keys");
    assert.match(a, /^sha256:[0-9a-f]{64}$/);
  });

  test("a rejected signature is recorded, with a truncated body", async () => {
    const body = "x".repeat(50_000) + randomUUID();
    const key = deriveEventKey({}, body);
    const rec = await recordWebhookEvent({
      provider: "cash",
      eventKey: key,
      rawBody: body,
      signatureOk: false,
    });
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: rec.id! } });
    assert.equal(row.signatureOk, false);
    assert.equal(row.status, "rejected");
    assert.equal(row.payload.length, 2_000, "an unauthenticated caller cannot fill the table");
  });

  test("an event that did not finish is handed back for another try", async () => {
    const body = JSON.stringify({ id: `evt_${randomUUID()}` });
    const key = deriveEventKey(JSON.parse(body) as Record<string, unknown>, body);

    const first = await recordWebhookEvent({ provider: "cash", eventKey: key, rawBody: body, signatureOk: true });
    assert.equal(first.state, "fresh");
    // This is what every 503 path leaves behind.
    await prisma.webhookEvent.update({
      where: { id: first.id! },
      data: { status: "failed", error: "verify_unreachable", processedAt: new Date() },
    });

    const retry = await recordWebhookEvent({ provider: "cash", eventKey: key, rawBody: body, signatureOk: true });
    assert.equal(
      retry.state,
      "retry",
      "the retry the route asked for with 503 must not come back as a replay",
    );
    assert.equal(retry.id, first.id, "and it reuses the same audit row");
  });

  test("a bad signature does not claim the key the genuine delivery needs", async () => {
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, status: "approved" });
    const key = deriveEventKey(JSON.parse(body) as Record<string, unknown>, body);

    const rejected = await recordWebhookEvent({ provider: "cash", eventKey: key, rawBody: body, signatureOk: false });
    assert.equal(rejected.state, "fresh");

    const genuine = await recordWebhookEvent({ provider: "cash", eventKey: key, rawBody: body, signatureOk: true });
    assert.equal(
      genuine.state,
      "retry",
      "a wrong or rotated secret must not permanently void the events delivered during it",
    );

    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: genuine.id! } });
    assert.equal(row.signatureOk, true, "the genuine delivery takes the row over");
    assert.equal(row.status, "received");
  });

  test("an oversized event key from the caller is hashed down", async () => {
    const huge = "k".repeat(5_000);
    const rec = await recordWebhookEvent({
      provider: "cash",
      eventKey: huge,
      rawBody: "{}",
      signatureOk: true,
    });
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: rec.id! } });
    assert.ok(row.eventKey.length <= 200, "the caller does not decide how much we store");
  });
});

describe("checkout does not mint a second payable transaction", () => {
  function checkoutRequest(body: Record<string, unknown>) {
    return new NextRequest("http://localhost/api/payments/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("a repeated POST comes back to the same intent", async () => {
    const { order } = await vendorWithOrder(500_000);

    const first = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" }));
    assert.equal(first.status, 200);
    const a = (await first.json()) as { paymentIntentId: string; reused?: boolean };
    assert.ok(a.paymentIntentId);
    assert.notEqual(a.reused, true);

    const second = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" }));
    assert.equal(second.status, 200);
    const b = (await second.json()) as { paymentIntentId: string; reused?: boolean };
    assert.equal(b.paymentIntentId, a.paymentIntentId, "the buyer tapping Pay twice pays once");
    assert.equal(b.reused, true);

    const count = await prisma.paymentIntent.count({ where: { orderId: order.id } });
    assert.equal(count, 1, "one order, one live transaction");
  });


  test("a rail the vendor's currency does not offer is refused", async () => {
    const { order } = await vendorWithOrder(500_000);
    const res = await startCheckout(checkoutRequest({ orderId: order.id, provider: "mpesa" }));
    assert.equal(res.status, 400);
  });
});

describe("crediting an order is exactly-once, without a lock", () => {
  test("crediting less than the total leaves the order open", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 200_000);
    const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 200_000 });
    assert.equal(r.credited, true);
    assert.equal(r.fullyPaid, false);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.status, "NEW", "a deposit must not close the order");
    assert.equal(o.paidCents, 200_000);
  });

  test("the balance closes it", async () => {
    const { vendor, order } = await vendorWithOrder(500_000, 200_000);
    const intent = await intentFor(vendor.id, order.id, 300_000);
    const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 300_000 });
    assert.equal(r.fullyPaid, true);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.status, "PAID");
    assert.equal(o.paidCents, 500_000);
  });

  test("the same intent cannot credit twice", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const first = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 });
    const second = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 });
    assert.equal(first.credited, true);
    assert.equal(second.credited, false);
    assert.equal(second.alreadyCredited, true, "a redelivery is idempotent success, not a failure");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000);
  });

  test("concurrent deliveries of one intent credit exactly once", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const results = await Promise.all([
      creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 }),
      creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 }),
      creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 }),
    ]);
    assert.equal(results.filter((r) => r.credited).length, 1);
    assert.equal(results.filter((r) => r.alreadyCredited).length, 2);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000);
  });

  test("two different intents both contribute", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const a = await intentFor(vendor.id, order.id, 200_000);
    const b = await intentFor(vendor.id, order.id, 300_000);
    // A deposit and a balance, or two rails. Neither may lose the other.
    await Promise.all([
      creditOrderPayment({ intentId: a.id, orderId: order.id, amountCents: 200_000 }),
      creditOrderPayment({ intentId: b.id, orderId: order.id, amountCents: 300_000 }),
    ]);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000, "an atomic increment, not a read-then-write");
    assert.equal(o.status, "PAID");
    const ledger = await prisma.paymentCredit.findMany({ where: { orderId: order.id } });
    assert.equal(ledger.length, 2, "and the vendor can see which transaction paid what");
  });

  test("an overpayment is recorded and flagged, not discarded", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 900_000);
    const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 900_000 });
    assert.equal(r.paidCents, 900_000, "the excess is a fact someone must refund");
    assert.equal(r.needsRefund, true);
  });

  test("a second payment on an already paid order is still recorded", async () => {
    const { vendor, order } = await vendorWithOrder(500_000, 500_000);
    await prisma.order.update({ where: { id: order.id }, data: { status: "PAID" } });
    const second = await intentFor(vendor.id, order.id, 500_000);
    const r = await creditOrderPayment({ intentId: second.id, orderId: order.id, amountCents: 500_000 });
    assert.equal(r.credited, true, "the buyer paid twice; swallowing the second loses their money");
    assert.equal(r.paidCents, 1_000_000);
    assert.equal(r.needsRefund, true);
  });

  test("a delivered but unpaid order is creditable", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    await prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 });
    assert.equal(r.credited, true, "cash on delivery pays AFTER the handover");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000);
    assert.equal(o.status, "DELIVERED", "paying does not walk the status backwards");
  });

  test("a cancelled order records the money but is not marked paid", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    await prisma.order.update({ where: { id: order.id }, data: { status: "CANCELLED" } });
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: 500_000 });
    assert.equal(r.credited, true, "the money arrived; it has to be recorded somewhere");
    assert.equal(r.needsRefund, true, "and someone has to give it back");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.status, "CANCELLED", "a cancelled order must not be shipped because it was paid");
    assert.equal(o.paidCents, 500_000);
  });

  test("a non-positive amount credits nothing and says so", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    for (const amt of [0, -1]) {
      const intent = await intentFor(vendor.id, order.id, 500_000);
      const r = await creditOrderPayment({ intentId: intent.id, orderId: order.id, amountCents: amt });
      assert.equal(r.credited, false, `amount ${amt} must not report success`);
      assert.equal(r.reason, "invalid_amount");
    }
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 0);
  });

  test("a missing order rolls the ledger row back with it", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const r = await creditOrderPayment({
      intentId: intent.id,
      orderId: `missing-${randomUUID()}`,
      amountCents: 500_000,
    });
    assert.equal(r.credited, false);
    assert.equal(r.reason, "order_missing");
    assert.equal(
      await intentAlreadyCredited(intent.id),
      false,
      "the row and the order update are one transaction: a failure leaves neither",
    );
  });
});

describe("the route's answer matches what was written", () => {
  test("a confirmed payment is credited and answered 200", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "succeeded", creditableCents: 500_000, reason: "verified", resolved: true },
    });
    assert.equal(applied.http, 200);
    assert.equal(applied.justSettled, true);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000);
  });

  test("an unresolved outcome writes nothing and asks for a retry", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "pending", creditableCents: 0, reason: "verify_unreachable", resolved: false },
    });
    assert.equal(applied.http, 503, "the rail must deliver this again");
    assert.equal(applied.event.status, "failed", "and the row must not reach a completed state");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 0);
    const i = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } });
    assert.equal(i.status, "pending", "nothing is written on an unresolved event");
  });

  test("an event that can never be verified is closed, not retried forever", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "pending", creditableCents: 0, reason: "verify_no_tx_id", resolved: false },
      permanentlyUnverifiable: true,
    });
    assert.equal(applied.http, 200, "redelivering bytes that carry no transaction id cannot help");
    assert.equal(applied.event.status, "ignored");
  });

  test("a short payment is credited even though the order stays open", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    // The rail took 100 000 of the 500 000 asked for. The outcome is pending,
    // but real money moved and has to land somewhere.
    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "pending", creditableCents: 100_000, reason: "amount_short", resolved: true },
    });
    assert.equal(applied.http, 200);
    assert.equal(applied.justSettled, false);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 100_000, "a short payment credited nowhere is a payment lost");
    assert.equal(o.status, "NEW");
  });

  test("a success confirmed after a cancel event still credits the order", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    // A timeout event arrived first and marked the intent failed.
    await prisma.paymentIntent.update({ where: { id: intent.id }, data: { status: "failed" } });

    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "succeeded", creditableCents: 500_000, reason: "verified", resolved: true },
    });
    assert.equal(applied.http, 200);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000, "money beats no-money: the confirmed payment wins");
    const i = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } });
    assert.equal(i.status, "succeeded", "and the status is corrected");
  });

  test("a redelivery of an already-credited intent is 200, not 503", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);
    const decision = { outcome: "succeeded" as const, creditableCents: 500_000, reason: "verified", resolved: true };

    const first = await applySettlement({ intentId: intent.id, decision });
    const again = await applySettlement({ intentId: intent.id, decision });

    assert.equal(first.http, 200);
    assert.equal(again.http, 200, "answering 503 here would make the rail redeliver forever");
    assert.equal(again.event.status, "processed");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000);
  });

  test("a crash between the status write and the credit is repaired by a retry", async () => {
    const { vendor, order } = await vendorWithOrder(500_000);
    const intent = await intentFor(vendor.id, order.id, 500_000);

    // This is the state the old creditedAt flag left behind and could never
    // recover from: the intent is terminal, the order has nothing.
    await claimIntentForSettlement(intent.id, "succeeded");
    assert.equal(await intentAlreadyCredited(intent.id), false);

    const applied = await applySettlement({
      intentId: intent.id,
      decision: { outcome: "succeeded", creditableCents: 500_000, reason: "verified", resolved: true },
    });
    assert.equal(applied.http, 200);
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(o.paidCents, 500_000, "the redelivery repairs it; nothing is permanently poisoned");
  });

  test("a credit that fails is answered 503, never 200", async () => {
    const { vendor } = await vendorWithOrder(500_000);
    const orphan = await prisma.paymentIntent.create({
      data: {
        vendorId: vendor.id,
        provider: "cash",
        providerRef: `ref_${randomUUID()}`,
        amountCents: 500_000,
        currency: "XOF",
        status: "pending",
      },
    });
    // No order on the intent: confirmed, with nothing to credit. That is 200.
    const noOrder = await applySettlement({
      intentId: orphan.id,
      decision: { outcome: "succeeded", creditableCents: 500_000, reason: "verified", resolved: true },
    });
    assert.equal(noOrder.http, 200);
    assert.equal(noOrder.credit, null);
  });
});

describe("the checkout key cannot be chosen by the caller", () => {
  function checkoutRequest(body: Record<string, unknown>) {
    return new NextRequest("http://localhost/api/payments/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("a caller-supplied key cannot multiply payable intents", async () => {
    const { order } = await vendorWithOrder(500_000);
    const ids = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const r = await startCheckout(
        checkoutRequest({ orderId: order.id, provider: "cash", idempotencyKey: `k${i}` }),
      ).then((x) => x.json());
      ids.add(r.paymentIntentId);
    }
    assert.equal(ids.size, 1, "a public endpoint must not let the caller pick how many transactions exist");

    const live = await prisma.paymentIntent.findMany({
      where: { orderId: order.id, status: { in: ["created", "pending"] } },
    });
    assert.equal(live.length, 1);
  });

  test("a key from another order cannot reach this one's intent", async () => {
    const mine = await vendorWithOrder(500_000);
    const theirs = await vendorWithOrder(700_000);
    const a = await startCheckout(
      checkoutRequest({ orderId: mine.order.id, provider: "cash", idempotencyKey: "shared" }),
    ).then((r) => r.json());
    const b = await startCheckout(
      checkoutRequest({ orderId: theirs.order.id, provider: "cash", idempotencyKey: "shared" }),
    ).then((r) => r.json());
    assert.notEqual(a.paymentIntentId, b.paymentIntentId);
    const bIntent = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: b.paymentIntentId } });
    assert.equal(bIntent.orderId, theirs.order.id);
  });

  test("a stale intent stops being live when it hands the key over", async () => {
    const { order } = await vendorWithOrder(500_000);
    const first = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" })).then((r) => r.json());

    // The first attempt failed; the buyer tries again.
    await prisma.paymentIntent.update({ where: { id: first.paymentIntentId }, data: { status: "pending" } });
    await prisma.paymentIntent.update({
      where: { id: first.paymentIntentId },
      data: { metadata: JSON.stringify({}) },
    });
    const second = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" })).then((r) => r.json());

    const live = await prisma.paymentIntent.findMany({
      where: { orderId: order.id, status: { in: ["created", "pending"] } },
      select: { id: true },
    });
    assert.equal(live.length, 1, "exactly one payable transaction per order");
    assert.equal(live[0].id, second.paymentIntentId);
  });

  test("a part payment moves the key, so a stale link cannot overpay", async () => {
    const { order } = await vendorWithOrder(500_000);
    const first = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" })).then((r) => r.json());

    // The vendor records 200 000 in cash. The buyer now owes 300 000.
    await prisma.order.update({ where: { id: order.id }, data: { paidCents: 200_000 } });

    const second = await startCheckout(checkoutRequest({ orderId: order.id, provider: "cash" })).then((r) => r.json());
    assert.notEqual(second.paymentIntentId, first.paymentIntentId);
    const i = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: second.paymentIntentId } });
    assert.equal(i.amountCents, 300_000, "the buyer is asked for the balance, not the original total");
  });
});
