import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db";
import {
  recordInbound,
  resolveSendPlan,
  noteOutbound,
  numberKeyFor,
  billingPeriod,
  describeWindow,
  FREE_SERVICE_MESSAGES_PER_MONTH,
  FREE_ENTRY_WINDOW_MS,
  SERVICE_WINDOW_MS,
  type SendPlan,
} from "../src/lib/whatsapp-window";
import { sendToBuyer, isWithinServiceWindow } from "../src/lib/whatsapp";
import { resolveTemplate } from "../src/lib/whatsapp-templates";
import { notifyOrderPaid } from "../src/lib/order-notifications";

after(async () => {
  await prisma.$disconnect();
});

async function vendor(extra: Record<string, unknown> = {}) {
  const tag = randomUUID();
  return prisma.vendor.create({
    data: {
      email: `win-${tag}@example.invalid`,
      passwordHash: "test-only",
      shopName: `Boutique ${tag.slice(0, 6)}`,
      shopSlug: `win-${tag}`,
      currency: "XOF",
      whatsappNumber: "22890000001",
      ...extra,
    },
  });
}

const BUYER = "22890112233";
const ago = (ms: number) => new Date(Date.now() - ms);

/** Spend `n` service messages against a number, as a real month would. */
async function spend(numberKey: string, n: number) {
  await prisma.messagingUsage.upsert({
    where: { numberKey_period: { numberKey, period: billingPeriod() } },
    create: { numberKey, period: billingPeriod(), serviceCount: n },
    update: { serviceCount: n },
  });
}

describe("the 24-hour service window decides whether text can be sent at all", () => {
  test("a buyer who has never written has no window: template only", async () => {
    const shop = await vendor();
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "closed");
    assert.equal(plan.freeForm, false, "free-form to a stranger is never delivered");
    assert.equal(plan.reason, "never_messaged");
  });

  test("an inbound message opens the window", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "service_free");
    assert.equal(plan.freeForm, true);
    assert.equal(plan.billable, false);
    assert.equal(await isWithinServiceWindow(shop.id, BUYER), true);
  });

  test("the window shuts 24 hours after the last inbound message", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER, at: ago(SERVICE_WINDOW_MS + 60_000) });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "closed");
    assert.equal(plan.freeForm, false);
    assert.equal(await isWithinServiceWindow(shop.id, BUYER), false);
  });

  test("a number that is not a number has no window", async () => {
    const shop = await vendor();
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: "   ",
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.reason, "no_phone");
    assert.equal(plan.freeForm, false);
  });
});

describe("the Click-to-WhatsApp window is opened by the reply, not by the click", () => {
  test("a referral alone does not open it — the first reply does", async () => {
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      ctwaClid: "clid-abc",
      ctwaSourceId: "ad-99",
    });

    const before = await describeWindow(shop.id, BUYER);
    assert.ok(before?.ctwaReferralAt, "the referral is remembered");
    assert.equal(before?.freeEntryExpiresAt, null, "but the 7 days have not started");

    const numberKey = numberKeyFor(shop.id, null);
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "marketing",
      numberKey,
    });
    assert.equal(plan.state, "free_entry");
    assert.equal(plan.opensFreeEntry, true, "this reply is what opens it");
    assert.equal(plan.billable, false);

    await noteOutbound({ vendorId: shop.id, phone: BUYER, plan, numberKey });
    const after = await describeWindow(shop.id, BUYER);
    assert.ok(after?.freeEntryExpiresAt, "the reply started the clock");
    const days = (after.freeEntryExpiresAt.getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 6.9 && days < 7.1, `expected ~7 days, got ${days}`);
  });

  test("inside it, marketing goes free-form and costs nothing", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER, ctwaClid: "clid-x" });
    await prisma.buyerWindow.updateMany({
      where: { vendorId: shop.id, phone: BUYER },
      data: { freeEntryExpiresAt: new Date(Date.now() + FREE_ENTRY_WINDOW_MS) },
    });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "marketing",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "free_entry");
    assert.equal(plan.freeForm, true, "marketing is free-form only inside this window");
    assert.equal(plan.billable, false);
    assert.equal(plan.spendsAllowance, false, "free entry messages do not spend the allowance");
  });

  test("it is not a licence to message later: once the service window shuts, so does it", async () => {
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(SERVICE_WINDOW_MS + 60_000),
      ctwaClid: "clid-old",
    });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "marketing",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "closed", "an unspent referral from two days ago opens nothing");
    assert.equal(plan.freeForm, false);
  });

  test("a new click is a new entitlement", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER, ctwaClid: "clid-1" });
    await prisma.buyerWindow.updateMany({
      where: { vendorId: shop.id, phone: BUYER },
      data: { freeEntryExpiresAt: new Date(Date.now() + 1000) },
    });
    await recordInbound({ vendorId: shop.id, phone: BUYER, ctwaClid: "clid-2", ctwaSourceId: "ad-2" });

    const win = await describeWindow(shop.id, BUYER);
    assert.equal(win?.ctwaClid, "clid-2", "the newest ad wins attribution");
    assert.equal(win?.freeEntryExpiresAt, null, "and the next reply opens a fresh 7 days");
  });

  test("a plain message does not erase where the buyer came from", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER, ctwaClid: "clid-keep", ctwaSourceId: "ad-7" });
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const win = await describeWindow(shop.id, BUYER);
    assert.equal(win?.ctwaClid, "clid-keep");
    assert.equal(win?.ctwaSourceId, "ad-7");
  });

  test("two concurrent replies cannot hand the shop two free weeks", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER, ctwaClid: "clid-race" });
    const numberKey = numberKeyFor(shop.id, null);
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey,
    });

    await noteOutbound({ vendorId: shop.id, phone: BUYER, plan, numberKey });
    const first = (await describeWindow(shop.id, BUYER))!.freeEntryExpiresAt!;
    // The same plan booked again, as a retry or a second worker would.
    await noteOutbound({
      vendorId: shop.id,
      phone: BUYER,
      plan,
      numberKey,
      now: new Date(Date.now() + 60_000),
    });
    const second = (await describeWindow(shop.id, BUYER))!.freeEntryExpiresAt!;
    assert.equal(second.getTime(), first.getTime(), "the expiry is set once and never pushed out");
  });
});

describe("marketing is never free-form in a plain service window", () => {
  test("an open window still sends marketing by template", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "marketing",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.freeForm, false, "marketing needs an approved template and its opt-in");
    assert.equal(plan.reason, "marketing_needs_template");
  });

  test("but service and utility go free-form", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    for (const category of ["service", "utility"] as const) {
      const plan = await resolveSendPlan({
        vendorId: shop.id,
        phone: BUYER,
        category,
        numberKey: numberKeyFor(shop.id, null),
      });
      assert.equal(plan.freeForm, true, `${category} should go free-form in an open window`);
    }
  });
});

describe("the 1,000 free service messages a month", () => {
  test("inside the allowance a reply is free; past it the same reply is billed", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const numberKey = numberKeyFor(shop.id, `pn-${randomUUID()}`);

    await spend(numberKey, FREE_SERVICE_MESSAGES_PER_MONTH - 1);
    const last = await resolveSendPlan({ vendorId: shop.id, phone: BUYER, category: "service", numberKey });
    assert.equal(last.state, "service_free");
    assert.equal(last.billable, false);

    await spend(numberKey, FREE_SERVICE_MESSAGES_PER_MONTH);
    const next = await resolveSendPlan({ vendorId: shop.id, phone: BUYER, category: "service", numberKey });
    assert.equal(next.state, "service_billed");
    assert.equal(next.billable, true);
    assert.equal(next.freeForm, true, "it still goes out — it just costs money now");
  });

  test("it is metered per sending number, so a shared number pools", async () => {
    // Shops do not share `whatsappPhoneNumberId` in the database — it is
    // unique. They share Japora's number by having none of their own and
    // falling back to WHATSAPP_PHONE_NUMBER_ID, so both resolve to the same
    // sending number at send time. That is what has to pool.
    const shared = `pn-${randomUUID()}`;
    const shopA = await vendor();
    const shopB = await vendor();
    assert.equal(
      numberKeyFor(shopA.id, shared),
      numberKeyFor(shopB.id, shared),
      "two shops on Japora's number share one allowance, exactly as they do at Meta",
    );

    const ownLine = await vendor({ whatsappPhoneNumberId: `pn-${randomUUID()}` });
    assert.notEqual(
      numberKeyFor(ownLine.id, ownLine.whatsappPhoneNumberId),
      numberKeyFor(shopA.id, shared),
      "a shop with its own line is metered on its own",
    );
  });

  test("a booked reply increments the month's count", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const numberKey = numberKeyFor(shop.id, `pn-${randomUUID()}`);
    const plan = await resolveSendPlan({ vendorId: shop.id, phone: BUYER, category: "service", numberKey });

    await noteOutbound({ vendorId: shop.id, phone: BUYER, plan, numberKey });
    await noteOutbound({ vendorId: shop.id, phone: BUYER, plan, numberKey });

    const row = await prisma.messagingUsage.findUnique({
      where: { numberKey_period: { numberKey, period: billingPeriod() } },
    });
    assert.equal(row?.serviceCount, 2);
  });

  test("a closed-window plan spends nothing", async () => {
    const shop = await vendor();
    const numberKey = numberKeyFor(shop.id, `pn-${randomUUID()}`);
    const plan = await resolveSendPlan({ vendorId: shop.id, phone: BUYER, category: "service", numberKey });
    assert.equal(plan.spendsAllowance, false);
    await noteOutbound({ vendorId: shop.id, phone: BUYER, plan, numberKey });
    const row = await prisma.messagingUsage.findUnique({
      where: { numberKey_period: { numberKey, period: billingPeriod() } },
    });
    assert.equal(row, null, "nothing was sent, so nothing was spent");
  });

  test("the count is per calendar month, UTC", () => {
    assert.equal(billingPeriod(new Date("2026-12-31T23:59:59Z")), "2026-12");
    assert.equal(billingPeriod(new Date("2027-01-01T00:00:01Z")), "2027-01");
    assert.equal(billingPeriod(new Date("2027-03-09T00:00:00Z")), "2027-03", "months are zero-padded");
  });
});

describe("a message that cannot arrive is not sent", () => {
  test("the gateway refuses, records the attempt and says why", async () => {
    const shop = await vendor();
    const before = await prisma.whatsAppMessage.count({ where: { vendorId: shop.id } });

    const r = await sendToBuyer({
      vendorId: shop.id,
      to: BUYER,
      category: "utility",
      body: "Votre commande est prête.",
    });

    assert.equal(r.status, "skipped");
    assert.equal(r.path, "skipped");
    assert.equal(r.billable, false);
    assert.equal(r.skippedReason, "never_messaged");

    const rows = await prisma.whatsAppMessage.findMany({ where: { vendorId: shop.id } });
    assert.equal(rows.length, before + 1, "the attempt is visible, not lost");
    assert.equal(rows[0].status, "skipped");
    assert.match(rows[0].body, /NON ENVOYÉ/);
  });

  test("with the window open the same message goes out as text", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const r = await sendToBuyer({
      vendorId: shop.id,
      to: BUYER,
      category: "utility",
      body: "Votre commande est prête.",
    });
    assert.equal(r.path, "free_form");
    assert.notEqual(r.status, "skipped");
  });

  test("with a template registered, a shut window still reaches the buyer", async () => {
    const shop = await vendor();
    const previous = process.env.WA_TPL_PAYMENT_RECEIVED_BUYER;
    process.env.WA_TPL_PAYMENT_RECEIVED_BUYER = "paiement_recu:fr";
    try {
      const r = await sendToBuyer({
        vendorId: shop.id,
        to: BUYER,
        category: "utility",
        purpose: "payment_received_buyer",
        body: "Paiement reçu.",
      });
      assert.equal(r.path, "template", "the shut window falls back to the template");
      assert.equal(r.billable, true);
    } finally {
      if (previous === undefined) delete process.env.WA_TPL_PAYMENT_RECEIVED_BUYER;
      else process.env.WA_TPL_PAYMENT_RECEIVED_BUYER = previous;
    }
  });
});

describe("the template registry never invents a name", () => {
  test("nothing registered means nothing to fall back on", () => {
    const previous = process.env.WA_TPL_CART_REMINDER;
    delete process.env.WA_TPL_CART_REMINDER;
    try {
      assert.equal(resolveTemplate("cart_reminder"), null);
    } finally {
      if (previous !== undefined) process.env.WA_TPL_CART_REMINDER = previous;
    }
  });

  test("a malformed name is treated as absent, because Meta would reject it", () => {
    const previous = process.env.WA_TPL_CART_REMINDER;
    try {
      for (const bad of ["Panier Oublié", "has spaces", "UPPER_CASE", "trailing-dash"]) {
        process.env.WA_TPL_CART_REMINDER = bad;
        assert.equal(resolveTemplate("cart_reminder"), null, `${bad} should not be sent`);
      }
      process.env.WA_TPL_CART_REMINDER = "panier_oublie_v1";
      assert.deepEqual(resolveTemplate("cart_reminder"), {
        name: "panier_oublie_v1",
        languageCode: "fr",
      });
      process.env.WA_TPL_CART_REMINDER = "panier_oublie_v1:fr_FR";
      assert.deepEqual(resolveTemplate("cart_reminder"), {
        name: "panier_oublie_v1",
        languageCode: "fr_FR",
      });
      process.env.WA_TPL_CART_REMINDER = "panier_oublie_v1:francais";
      assert.equal(resolveTemplate("cart_reminder"), null, "a bad language code is not sent either");
    } finally {
      if (previous === undefined) delete process.env.WA_TPL_CART_REMINDER;
      else process.env.WA_TPL_CART_REMINDER = previous;
    }
  });
});

describe("the paid-order receipt, which is the send this was built for", () => {
  test("a buyer who paid by link a day later is not sent text that Meta would drop", async () => {
    const shop = await vendor();
    const order = await prisma.order.create({
      data: {
        vendorId: shop.id,
        customerName: "Ama",
        customerPhone: BUYER,
        status: "PAID",
        totalCents: 600000,
        paidCents: 600000,
      },
    });

    await notifyOrderPaid(order.id, "T-Money");

    const rows = await prisma.whatsAppMessage.findMany({ where: { orderId: order.id } });
    assert.equal(rows.length, 2, "both receipts are accounted for");
    assert.ok(
      rows.every((m) => m.status === "skipped"),
      "neither buyer nor shop has an open window, so neither receipt is attempted",
    );
  });

  test("with the window open both receipts go out, and only once", async () => {
    const shop = await vendor();
    const order = await prisma.order.create({
      data: {
        vendorId: shop.id,
        customerName: "Ama",
        customerPhone: BUYER,
        status: "PAID",
        totalCents: 600000,
        paidCents: 600000,
      },
    });
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    await recordInbound({ vendorId: shop.id, phone: "22890000001" });

    await notifyOrderPaid(order.id, "T-Money");
    await notifyOrderPaid(order.id, "T-Money");

    const rows = await prisma.whatsAppMessage.findMany({ where: { orderId: order.id } });
    assert.equal(rows.length, 2, "a replayed webhook does not send a second receipt");
    const buyer = rows.find((m) => m.contact === BUYER);
    const seller = rows.find((m) => m.contact === "22890000001");
    assert.ok(buyer && seller);
    assert.match(buyer.body, /Paiement reçu/);
    assert.match(seller.body, /Commande payée/);
    assert.ok(rows.every((m) => m.status !== "skipped"));
  });
});

describe("the window survives the things that go wrong", () => {
  test("recording an inbound message for an unknown shop does not throw", async () => {
    await recordInbound({ vendorId: `missing-${randomUUID()}`, phone: BUYER });
  });

  test("an empty phone number is ignored rather than stored", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: "" });
    assert.equal(await prisma.buyerWindow.count({ where: { vendorId: shop.id } }), 0);
  });

  test("the phone number is normalised the same way everywhere", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: "+228 90 11 22 33" });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: "228-90-11-22-33",
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.freeForm, true, "formatting must not lose a buyer their window");
  });

  test("booking a plan for a blank number does nothing", async () => {
    const shop = await vendor();
    const plan: SendPlan = {
      state: "service_free",
      freeForm: true,
      billable: false,
      spendsAllowance: true,
      opensFreeEntry: true,
      reason: "test",
    };
    await noteOutbound({ vendorId: shop.id, phone: "", plan, numberKey: numberKeyFor(shop.id, null) });
    const row = await prisma.messagingUsage.findUnique({
      where: { numberKey_period: { numberKey: numberKeyFor(shop.id, null), period: billingPeriod() } },
    });
    assert.equal(row, null);
  });
});
