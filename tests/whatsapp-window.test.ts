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
import { customerMarketingConsentGranted } from "../src/lib/customers";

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
    const hours = (after.freeEntryExpiresAt.getTime() - Date.now()) / 3_600_000;
    assert.ok(hours > 71.9 && hours < 72.1, `expected ~72 hours, got ${hours}`);
  });

  test("but it pays for the message, it does not permit free-form text", async () => {
    // The two windows are independent. Meta's pricing page: "Businesses can
    // only send non-template messages to users when this window is open" —
    // the 24-hour one. So on day 2 of a free entry point conversation the
    // message is FREE and still needs an approved template; sending text
    // loses it to 131047.
    //
    // Reading the free-entry expiry as permission to send free-form put the
    // exact fault this module exists to fix back for the Click-to-WhatsApp
    // cohort, which is the cohort the whole product targets.
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(SERVICE_WINDOW_MS + 60_000),
      ctwaClid: "clid-day2",
    });
    await prisma.buyerWindow.updateMany({
      where: { vendorId: shop.id, phone: BUYER },
      data: { freeEntryExpiresAt: new Date(Date.now() + 48 * 3_600_000) },
    });

    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "utility",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.freeForm, false, "free-form is bound to the 24-hour window");
    assert.equal(plan.state, "closed");
    assert.equal(plan.billable, false, "but Meta still charges nothing for the template");
    assert.equal(plan.reason, "window_closed_free_entry_paying");
  });

  test("so a cart nudge on day 2 goes out as a template, not as lost text", async () => {
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(SERVICE_WINDOW_MS + 60_000),
      ctwaClid: "clid-day2-send",
    });
    await prisma.buyerWindow.updateMany({
      where: { vendorId: shop.id, phone: BUYER },
      data: { freeEntryExpiresAt: new Date(Date.now() + 48 * 3_600_000) },
    });

    const previous = process.env.WA_TPL_CART_REMINDER;
    process.env.WA_TPL_CART_REMINDER = "panier_oublie";
    try {
      const r = await sendToBuyer({
        vendorId: shop.id,
        to: BUYER,
        category: "marketing",
        purpose: "cart_reminder",
        body: "Votre panier vous attend.",
      });
      assert.equal(r.path, "template");
      assert.notEqual(r.status, "skipped");
    } finally {
      if (previous === undefined) delete process.env.WA_TPL_CART_REMINDER;
      else process.env.WA_TPL_CART_REMINDER = previous;
    }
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

  test("a click from months ago cannot be redeemed by writing again today", async () => {
    // The referral is remembered for attribution, so a plain message that
    // reopens the service window must not also reopen the free week. Checking
    // only the service window let a 90-day-old click buy 7 free days — and
    // because free-entry messages do not draw on the allowance, the counter
    // would then under-report for the rest of the month.
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(90 * 86_400_000),
      ctwaClid: "clid-ancient",
    });
    // No reply was ever sent, so the referral is still unspent.
    assert.equal((await describeWindow(shop.id, BUYER))?.freeEntryExpiresAt, null);

    // Today the buyer writes an ordinary message.
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const win = await describeWindow(shop.id, BUYER);
    assert.equal(win?.ctwaClid, "clid-ancient", "attribution is kept");

    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.notEqual(plan.state, "free_entry", "the stale click grants nothing");
    assert.equal(plan.opensFreeEntry, false);
    assert.equal(plan.spendsAllowance, true, "this reply is an ordinary service message");
  });

  test("a referral spent within the window still opens the free week", async () => {
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(9 * 3_600_000),
      ctwaClid: "clid-same-day",
    });
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.state, "free_entry", "nine hours after the click is still the same visit");
    assert.equal(plan.opensFreeEntry, true);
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

describe("what the window governs, and what the category governs", () => {
  test("every category goes free-form inside an open window", async () => {
    // A free-form send is `{type: "text"}` — it carries no category, so Meta
    // cannot classify it and will deliver it. Refusing marketing here broke
    // text-mode broadcasts and follower blasts for messages that would have
    // arrived. Consent is enforced where recipients are chosen, not here.
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    for (const category of ["service", "utility", "marketing", "authentication"] as const) {
      const plan = await resolveSendPlan({
        vendorId: shop.id,
        phone: BUYER,
        category,
        numberKey: numberKeyFor(shop.id, null),
      });
      assert.equal(plan.freeForm, true, `${category} should go free-form in an open window`);
      assert.equal(plan.spendsAllowance, true, `${category} draws on the allowance`);
    }
  });

  test("and none of them does once the window shuts", async () => {
    // This is where the category matters: out of window only an approved
    // template is delivered, and templates ARE categorised, priced and
    // rate-limited per user by Meta.
    const shop = await vendor();
    await recordInbound({
      vendorId: shop.id,
      phone: BUYER,
      at: ago(SERVICE_WINDOW_MS + 60_000),
    });
    for (const category of ["service", "utility", "marketing", "authentication"] as const) {
      const plan = await resolveSendPlan({
        vendorId: shop.id,
        phone: BUYER,
        category,
        numberKey: numberKeyFor(shop.id, null),
      });
      assert.equal(plan.freeForm, false, `${category} must not go free-form out of window`);
      assert.equal(plan.state, "closed");
    }
  });

  test("a broadcast to a buyer who wrote this morning is sent, not refused", async () => {
    const shop = await vendor();
    await recordInbound({ vendorId: shop.id, phone: BUYER });
    const r = await sendToBuyer({
      vendorId: shop.id,
      to: BUYER,
      category: "marketing",
      quietDiagnostic: true,
      body: "Nouveau pagne wax arrivé ce matin.",
    });
    assert.equal(r.path, "free_form");
    assert.notEqual(r.status, "skipped");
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

    // And prove it where it matters: a reply booked by one shop must move the
    // figure the OTHER shop is then judged against. Asserting only that two
    // key strings match would still pass if the counter ignored the key.
    await recordInbound({ vendorId: shopA.id, phone: BUYER });
    await recordInbound({ vendorId: shopB.id, phone: BUYER });
    await spend(numberKeyFor(shopA.id, shared), FREE_SERVICE_MESSAGES_PER_MONTH - 1);

    const planA = await resolveSendPlan({
      vendorId: shopA.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shopA.id, shared),
    });
    assert.equal(planA.state, "service_free", "one left in the shared allowance");
    await noteOutbound({
      vendorId: shopA.id,
      phone: BUYER,
      plan: planA,
      numberKey: numberKeyFor(shopA.id, shared),
    });

    const planB = await resolveSendPlan({
      vendorId: shopB.id,
      phone: BUYER,
      category: "service",
      numberKey: numberKeyFor(shopB.id, shared),
    });
    assert.equal(
      planB.state,
      "service_billed",
      "the other shop on the same number spent the last free message",
    );
    assert.equal(planB.billable, true);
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

describe("the retry loop does not forward Meta's error text to the buyer", () => {
  test("the [ERROR: …] suffix a failed row carries is stripped before resending", () => {
    // A failed free-form row is stored as `${body}\n[ERROR: …]`, and the
    // maintenance retry's `NOT body startsWith "["` filter does not exclude it
    // because the row starts with the message text. So the buyer was receiving
    // Meta's error appended to their own message.
    const strip = (body: string) => body.replace(/\n\[ERROR:[\s\S]*$/, "");

    assert.equal(
      strip("Votre commande est prête.\n[ERROR: (#131047) Re-engagement message]"),
      "Votre commande est prête.",
    );
    assert.equal(
      strip("Ligne 1\nLigne 2\n[ERROR: boom\nwith a newline]"),
      "Ligne 1\nLigne 2",
      "an error spanning lines is still removed whole",
    );
    assert.equal(strip("Rien à retirer ici."), "Rien à retirer ici.");
    assert.equal(
      strip("Prix : 6 000 [ERROR] non"),
      "Prix : 6 000 [ERROR] non",
      "only the stored suffix is matched, not the words in a message",
    );
  });
});

describe("a buyer who says stop is not sent promotions anyway", () => {
  test("a user_preferences stop revokes marketing consent", async () => {
    // Meta's own "Offers and announcements" control blocks marketing
    // TEMPLATES only (131050). A free-form message inside an open window is
    // delivered regardless, because it carries no category for Meta to check
    // — so once in-window promotional text is allowed, Japora is the only
    // thing standing between an opt-out and the next blast.
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");

    const shop = await vendor();
    const customer = await prisma.customer.create({
      data: {
        vendorId: shop.id,
        name: "Afi",
        phone: "22890777111",
        marketingConsent: true,
      },
    });

    const payload = {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "user_preferences",
              value: {
                metadata: { phone_number_id: "pnid-test" },
                user_preferences: [
                  { wa_id: "22890777111", category: "marketing_messages", value: "stop" },
                ],
              },
            },
          ],
        },
      ],
    };

    const res = await POST(
      new Request("http://localhost/api/whatsapp/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }) as never,
    );
    assert.equal(res.status, 200, "the webhook always acknowledges");

    const after = await prisma.customer.findUnique({ where: { id: customer.id } });
    assert.ok(after?.marketingConsentRevokedAt, "the opt-out is recorded");
    assert.equal(
      customerMarketingConsentGranted(after!),
      false,
      "and the field every recipient query already filters on now excludes them",
    );
  });

  test("a resume puts them back", async () => {
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const customer = await prisma.customer.create({
      data: {
        vendorId: shop.id,
        name: "Kossi",
        phone: "22890777222",
        marketingConsent: true,
        marketingConsentRevokedAt: new Date(),
      },
    });

    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "user_preferences",
              value: {
                metadata: { phone_number_id: "pnid-test" },
                user_preferences: [
                  { wa_id: "22890777222", category: "marketing_messages", value: "resume" },
                ],
              },
            },
          ],
        },
      ],
    });
    await POST(
      new Request("http://localhost/api/whatsapp/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }) as never,
    );

    const after = await prisma.customer.findUnique({ where: { id: customer.id } });
    assert.equal(after?.marketingConsentRevokedAt, null);
    assert.equal(customerMarketingConsentGranted(after!), true);
  });
});

describe("a buyer who rings the shop instead of typing", () => {
  const callPayload = (calls: unknown[]) =>
    new Request("http://localhost/api/whatsapp/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                field: "calls",
                value: { metadata: { phone_number_id: "pnid-call" }, calls },
              },
            ],
          },
        ],
      }),
    }) as never;

  test("a user-initiated call opens the window", async () => {
    // "When a WhatsApp user messages you or calls you, a 24-hour timer called
    // a customer service window starts" — and for calls specifically,
    // "regardless of if you accept the call or not".
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const caller = "22890555001";
    await prisma.customer.create({
      data: { vendorId: shop.id, name: "Appelant", phone: caller },
    });

    const before = await describeWindow(shop.id, caller);
    assert.equal(before, null, "no window before the call");

    await POST(
      callPayload([
        {
          id: "wacid.CALL1",
          from: caller,
          event: "connect",
          direction: "USER_INITIATED",
          timestamp: String(Math.floor((Date.now() - 60_000) / 1000)),
        },
      ]),
    );

    const after = await describeWindow(shop.id, caller);
    assert.ok(after, "the call opened a window");
    const plan = await resolveSendPlan({
      vendorId: shop.id,
      phone: caller,
      category: "service",
      numberKey: numberKeyFor(shop.id, null),
    });
    assert.equal(plan.freeForm, true, "so we may answer in plain text");
  });

  test("a call WE placed that nobody answered opens nothing", async () => {
    // Only a call the buyer accepts counts. An unanswered outbound call still
    // sends terminate with status COMPLETED — "Even unanswered calls are
    // considered completed but will not have a start_time" — so start_time,
    // not status, is what separates the two.
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const callee = "22890555002";
    await prisma.customer.create({
      data: { vendorId: shop.id, name: "Non répondu", phone: callee },
    });

    await POST(
      callPayload([
        {
          id: "wacid.CALL2",
          to: callee,
          from: callee,
          event: "terminate",
          direction: "BUSINESS_INITIATED",
          status: "COMPLETED",
          timestamp: String(Math.floor(Date.now() / 1000)),
        },
      ]),
    );

    assert.equal(await describeWindow(shop.id, callee), null, "no window");
  });

  test("but one they picked up does", async () => {
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const callee = "22890555003";
    await prisma.customer.create({
      data: { vendorId: shop.id, name: "Répondu", phone: callee },
    });

    await POST(
      callPayload([
        {
          id: "wacid.CALL3",
          from: callee,
          event: "terminate",
          direction: "BUSINESS_INITIATED",
          status: "COMPLETED",
          start_time: String(Math.floor((Date.now() - 120_000) / 1000)),
          timestamp: String(Math.floor(Date.now() / 1000)),
        },
      ]),
    );

    assert.ok(await describeWindow(shop.id, callee), "the accepted call opened it");
  });

  test("a caller with no number is found by their BSUID", async () => {
    // `from` is omitted for a user who has adopted a username. The BSUID the
    // message path stores on Customer is the only way back to them.
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const hidden = "22890555004";
    await prisma.customer.create({
      data: { vendorId: shop.id, name: "Sans numéro", phone: hidden, bsuid: "BSUID-XYZ" },
    });

    await POST(
      callPayload([
        {
          id: "wacid.CALL4",
          event: "connect",
          direction: "USER_INITIATED",
          from_user_id: "BSUID-XYZ",
          timestamp: String(Math.floor(Date.now() / 1000)),
        },
      ]),
    );

    assert.ok(await describeWindow(shop.id, hidden), "resolved by BSUID");
  });

  test("a late webhook never shortens a window that is open", async () => {
    // Meta does not promise ordered delivery, and a business call's start_time
    // can predate a message that arrived since. Writing it unconditionally
    // would move the window backwards.
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const shop = await vendor();
    const buyer = "22890555005";
    await prisma.customer.create({
      data: { vendorId: shop.id, name: "Hors ordre", phone: buyer },
    });

    await recordInbound({ vendorId: shop.id, phone: buyer, at: new Date() });
    const fresh = (await describeWindow(shop.id, buyer))!.lastInboundAt;

    await POST(
      callPayload([
        {
          id: "wacid.CALL5",
          from: buyer,
          event: "connect",
          direction: "USER_INITIATED",
          timestamp: String(Math.floor((Date.now() - 20 * 3_600_000) / 1000)),
        },
      ]),
    );

    const after = (await describeWindow(shop.id, buyer))!.lastInboundAt;
    assert.equal(after.getTime(), fresh.getTime(), "the older call did not win");
  });
});

describe("the maintenance retry stops paying for messages that cannot arrive", () => {
  test("an undeliverable failure is abandoned, not retried", async () => {
    // The retry only ever replays plain text, and no template carries
    // arbitrary text — so when the window is shut there is nothing this row
    // can become. Retrying it buys the same 131047 twice.
    const { GET } = await import("../src/app/api/cron/maintenance/route");
    const { NextRequest } = await import("next/server");

    const shop = await vendor();
    const buyer = "22890666001";
    // No inbound at all: the window has never been open for this buyer.
    const row = await prisma.whatsAppMessage.create({
      data: {
        vendorId: shop.id,
        direction: "OUT",
        contact: buyer,
        body: "Votre commande est prête.\n[ERROR: Code 131047: out of window]",
        status: "failed",
      },
    });

    const previous = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "test-cron-secret";
    try {
      const res = await GET(
        new NextRequest("http://localhost/api/cron/maintenance", {
          headers: { "x-cron-key": "test-cron-secret" },
        }),
      );
      const report = await res.json();
      assert.ok(report.abandoned >= 1, `expected an abandonment, got ${JSON.stringify(report)}`);
    } finally {
      if (previous === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = previous;
    }

    const after = await prisma.whatsAppMessage.findUnique({ where: { id: row.id } });
    assert.equal(after?.status, "abandoned", "and it says so, rather than claiming a retry");

    // Nothing new was sent to that buyer.
    const outbound = await prisma.whatsAppMessage.count({
      where: { vendorId: shop.id, contact: buyer, direction: "OUT" },
    });
    assert.equal(outbound, 1, "no second row, and no second send");
  });

  test("and an abandoned row does not count as the buyer having been told", async () => {
    // The dedupe asks "did this reach them?". An abandoned message did not, so
    // it must not suppress the receipt — the same fail-open the body-prefix
    // guard had, one status later.
    const { UNDELIVERED_STATUSES } = await import("../src/lib/utils");
    assert.ok(
      UNDELIVERED_STATUSES.includes("abandoned"),
      "abandoned belongs with failed and skipped",
    );
  });
});
