import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import {
  getPaymentProvider,
  isValidProviderName,
  PROVIDER_META,
  type PaymentProviderName,
} from "@/lib/payments";
import { notifyOrderPaid } from "@/lib/order-notifications";
import { envLimit, getClientIp, rateLimit, tooManyRequests } from "@/lib/ratelimit";
import { evaluateAndGrant } from "@/lib/trust";
import { recordConfirmedOrder } from "@/lib/funnel";
import {
  settleFedaPayPaymentIntent,
  extractFedaWebhookEntity,
  getVendorFedaPayConfig,
  verifyFedaPaySignatureWithSecret,
  verifyFedaPayIntentOutcome,
  type FedaJson,
} from "@/lib/payments/fedapay";
import {
  applySettlement,
  deriveEventKey,
  finishWebhookEvent,
  recordWebhookEvent,
  resolveVerifiedOutcome,
} from "@/lib/payments/settlement";

/**
 * POST /api/payments/webhook/[provider]
 *
 * Single inbound hook for every rail. The path parameter selects the provider
 * impl; that impl verifies its own signature against the raw request body.
 *
 * Two rules govern what this route answers, because the status code is the
 * only thing that decides whether money that moved gets recorded:
 *
 *   200 — the event is durably stored AND we are done with it (settled,
 *         deliberately ignored, or a replay of one we already handled).
 *   503 — we could not establish the truth right now (the rail's verify
 *         endpoint is unreachable, or the intent has not landed yet). The rail
 *         retries on its own schedule, and the stored WebhookEvent row means
 *         the event is replayable by hand if it exhausts that schedule.
 *
 * Answering 200 on a failure is how a payment disappears: the rail stops
 * retrying, nothing is written, and the buyer's money has no record on our
 * side. Every inbound body is therefore written to WebhookEvent before it is
 * acted on, whatever happens next.
 */
type RouteContext = { params: Promise<{ provider: string }> };

export async function POST(req: NextRequest, ctx: RouteContext) {
  const { provider: providerParam } = await ctx.params;
  if (!isValidProviderName(providerParam)) {
    return NextResponse.json({ error: "Unknown provider." }, { status: 404 });
  }
  const providerName = providerParam as PaymentProviderName;

  // Every distinct unsigned body creates a stored row, so an unauthenticated
  // caller could otherwise use the audit table as storage. The ceiling is set
  // far above any real rail's delivery rate — a provider retrying a backlog
  // must never be throttled.
  const rl = rateLimit({
    key: `payments.webhook:${providerName}:${getClientIp(req)}`,
    limit: envLimit("WEBHOOK_RATE_LIMIT", 300),
    windowMs: 60_000,
  });
  if (!rl.allowed) return tooManyRequests(rl);
  const provider = getPaymentProvider(providerName);

  const rawBody = await req.text();
  const sigOk = provider.verifyWebhookSignature(rawBody, req.headers);

  let payload: Record<string, unknown> = {};
  let parseFailed = false;
  if (rawBody) {
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      // CinetPay / PayGate post form-encoded notifications, not JSON.
      try {
        payload = Object.fromEntries(new URLSearchParams(rawBody));
      } catch {
        parseFailed = true;
      }
    }
  }

  const eventKey = deriveEventKey(payload, rawBody);
  const stored = await recordWebhookEvent({
    provider: providerName,
    eventKey,
    rawBody,
    signatureOk: sigOk,
  });

  if (!sigOk) {
    logger.warn("payments.webhook.bad_signature", { provider: providerName, eventKey });
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }

  // We could not write the audit row. Do not settle an event we have no record
  // of — ask for it again instead.
  if (!stored.id) {
    return NextResponse.json({ error: "Could not record the event." }, { status: 503 });
  }

  // A replay is an event we FINISHED, not merely one we have seen. A row left
  // behind by a delivery that ended in 503 comes back as "retry" and is
  // processed again — otherwise the retry this route asked for would be
  // answered 200 and the event lost.
  if (stored.state === "done") {
    logger.info("payments.webhook.replay", { provider: providerName, eventKey });
    return NextResponse.json({ ok: true, replay: true });
  }

  if (parseFailed) {
    logger.warn("payments.webhook.unparseable", { provider: providerName, eventKey });
    await finishWebhookEvent(stored.id, { status: "ignored", error: "unparseable" });
    // Retrying the same bytes will not parse any better — 200 and keep the row.
    return NextResponse.json({ ok: true });
  }

  const parsed = extractEvent(providerName, payload);
  logger.info("payments.webhook.received", {
    provider: providerName,
    providerRef: parsed.providerRef,
    eventStatus: parsed.status,
    eventKey,
  });

  if (!parsed.providerRef) {
    await finishWebhookEvent(stored.id, { status: "ignored", error: "no_provider_ref" });
    return NextResponse.json({ ok: true });
  }

  // (provider, providerRef) is unique, so an exact hit is unambiguous. The
  // metadata substring scan below is the fallback for an event that names our
  // own reference rather than the rail's transaction id, and it can match more
  // than one row — hence "the most recent", which is a guess, not an answer.
  const intent =
    (await prisma.paymentIntent.findUnique({
      where: { provider_providerRef: { provider: providerName, providerRef: parsed.providerRef } },
    })) ??
    (await prisma.paymentIntent.findFirst({
      where: { provider: providerName, metadata: { contains: parsed.providerRef } },
      orderBy: { createdAt: "desc" },
    }));
  if (!intent) {
    // The checkout row may not have committed yet, or this event belongs to a
    // transaction we never minted. Either way we have not recorded money that
    // may have moved, so ask for a retry rather than swallow it.
    logger.warn("payments.webhook.intent_not_found", {
      provider: providerName,
      providerRef: parsed.providerRef,
      eventKey,
    });
    await finishWebhookEvent(stored.id, { status: "failed", error: "intent_not_found" });
    return NextResponse.json({ error: "No matching payment intent yet." }, { status: 503 });
  }

  // Dedicated FedaPay webhook handling (covers Orders, PaymentLinks, and Subscriptions + WhatsApp notification)
  if (providerName === "fedapay") {
    const obj = extractFedaWebhookEntity(payload as FedaJson);
    // Also check per-vendor webhookSecret if configured in dashboard
    const vendorCfg = await getVendorFedaPayConfig(intent.vendorId);
    if (
      vendorCfg.webhookSecret &&
      !verifyFedaPaySignatureWithSecret(rawBody, req.headers, vendorCfg.webhookSecret)
    ) {
      logger.warn("payments.webhook.fedapay_vendor_bad_signature", {
        vendorId: intent.vendorId,
        paymentIntentId: intent.id,
      });
      await finishWebhookEvent(stored.id, {
        status: "rejected",
        error: "vendor_bad_signature",
        intentId: intent.id,
      });
      return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
    }

    const fedaTxId = obj.id !== undefined ? String(obj.id) : undefined;
    // FedaPay's API is the source of truth, and verifyFedaPayIntentOutcome is
    // the same check the browser callback runs — including the comparison of
    // the confirmed amount against the intent.
    let verified: {
      outcome: "succeeded" | "failed" | "pending";
      reason: "verified" | "amount_short" | "not_configured" | "no_tx_id";
      amountCents?: number;
    } = { outcome: "pending", reason: "no_tx_id" };
    let verifyFailed = false;
    try {
      verified = await verifyFedaPayIntentOutcome(intent, fedaTxId);
    } catch (e) {
      verifyFailed = true;
      logger.error("payments.webhook.verify_failed", {
        provider: providerName,
        providerRef: parsed.providerRef,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // fedapayProvider.verify swallows its own fetch errors and answers
    // "pending", so an outage looks exactly like a genuinely pending
    // transaction. Anything short of a determinate answer on an event that
    // claims success is unresolved, and unresolved means ask again.
    const resolved = !(
      verifyFailed ||
      (parsed.status === "succeeded" &&
        verified.outcome === "pending" &&
        verified.reason !== "amount_short")
    );

    const applied = await applySettlement({
      intentId: intent.id,
      decision: {
        outcome: verified.outcome,
        // A short payment is money that arrived: credit it even though the
        // order is not settled.
        creditableCents:
          verified.outcome === "succeeded"
            ? intent.amountCents
            : verified.reason === "amount_short"
              ? (verified.amountCents ?? 0)
              : 0,
        reason: verifyFailed ? "verify_unreachable" : `verify_${verified.reason}`,
        resolved,
      },
      // An event carrying no transaction id can never be verified, however
      // many times it is redelivered. Asking for a retry would be an endless
      // 503 against bytes that will not improve.
      permanentlyUnverifiable: !verifyFailed && verified.reason === "no_tx_id",
    });

    // Record the rail's raw transaction against the intent for support and
    // reconciliation. Settlement itself has already happened above.
    await settleFedaPayPaymentIntent({
      intentId: intent.id,
      outcome: verified.outcome,
      fedaTxId,
      rawTransaction: obj,
    });

    await finishWebhookEvent(stored.id, { ...applied.event, intentId: intent.id });
    if (applied.justSettled && applied.orderId) {
      await runPostSettlementEffects(applied.orderId, providerName);
    }
    return NextResponse.json(applied.body, { status: applied.http });
  }

  // For trust: confirm status via the provider's verify endpoint when the
  // event reports success. Webhook payloads can be tampered with even when
  // the signature checks out (e.g. via a leaked HMAC secret in dev). The
  // verify call is the source of truth for "money received" — so when it
  // cannot be reached, the outcome is pending, never the body's claim.
  let verified: { status: "pending" | "succeeded" | "failed"; amountCents?: number } | null = null;
  let verifyFailed = false;
  if (parsed.status === "succeeded") {
    try {
      const v = await provider.verify(parsed.providerRef);
      verified = { status: v.status, amountCents: v.amountCents };
    } catch (e) {
      verifyFailed = true;
      logger.error("payments.webhook.verify_failed", {
        provider: providerName,
        providerRef: parsed.providerRef,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const decision = resolveVerifiedOutcome({
    eventStatus: parsed.status,
    verified,
    verifyFailed,
    intentAmountCents: intent.amountCents,
  });

  if (decision.reason === "amount_short") {
    logger.warn("payments.webhook.amount_short", {
      paymentIntentId: intent.id,
      expectedCents: intent.amountCents,
      confirmedCents: decision.amountCents,
    });
  }

  const applied = await applySettlement({ intentId: intent.id, decision });

  await finishWebhookEvent(stored.id, { ...applied.event, intentId: intent.id });
  if (applied.justSettled && applied.orderId) {
    await runPostSettlementEffects(applied.orderId, providerName);
  }
  return NextResponse.json(applied.body, { status: applied.http });
}

/**
 * What happens once an order is fully paid: settle its receivables, re-check
 * the vendor's verified-shop criteria, tell the buyer and the vendor, and
 * record the conversion. Shared by every rail for the same reason the
 * settlement itself is — so a new rail cannot quietly skip half of it.
 */
async function runPostSettlementEffects(
  orderId: string,
  providerName: PaymentProviderName,
): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;

  const linked = await prisma.receivable.findMany({
    where: { orderId: order.id, status: { not: "PAID" } },
  });
  for (const r of linked) {
    await prisma.receivable
      .update({ where: { id: r.id }, data: { status: "PAID", paidAt: new Date() } })
      .catch(() => {});
    logger.info("payments.webhook.receivable_settled", { receivableId: r.id, orderId: order.id });
  }

  await evaluateAndGrant(order.vendorId).catch(() => {});
  await notifyOrderPaid(order.id, PROVIDER_META[providerName]?.label).catch(() => {});

  const v = await prisma.vendor.findUnique({
    where: { id: order.vendorId },
    select: { shopSlug: true },
  });
  if (v) {
    await recordConfirmedOrder({
      orderId: order.id,
      vendorId: order.vendorId,
      shopSlug: v.shopSlug,
      totalCents: order.totalCents,
      sessionId: order.sessionId,
    }).catch(() => {});
  }
}

/**
 * Pluck { providerRef, status, amountCents } from each rail's event shape.
 * Defensive — unknown shapes simply yield undefined fields, and the caller
 * treats that as "no-op, still 200 the provider".
 */
function extractEvent(
  provider: PaymentProviderName,
  payload: Record<string, unknown>,
): { providerRef?: string; status: "pending" | "succeeded" | "failed"; amountCents?: number } {
  // FedaPay webhook: { class_name: "Event", name: "transaction.approved", entity: { id, status, amount, custom_metadata } }
  if (provider === "fedapay") {
    const obj = extractFedaWebhookEntity(payload as FedaJson);
    const customMeta = (obj.custom_metadata ?? {}) as Record<string, unknown>;
    const ref =
      obj.id !== undefined
        ? String(obj.id)
        : typeof customMeta.reference === "string"
          ? customMeta.reference
          : typeof payload.providerRef === "string"
            ? payload.providerRef
            : undefined;
    const eventName = String(payload.name ?? "").toLowerCase();
    const status = String(obj.status ?? payload.status ?? "").toLowerCase();
    const mapped =
      eventName.includes("approved") ||
      eventName.includes("transferred") ||
      status === "approved" ||
      status === "transferred" ||
      status === "succeeded"
        ? "succeeded"
        : eventName.includes("declined") ||
            eventName.includes("canceled") ||
            eventName.includes("cancelled") ||
            status === "declined" ||
            status === "canceled" ||
            status === "cancelled" ||
            status === "failed"
          ? "failed"
          : "pending";
    const amountMajor = typeof obj.amount === "number" ? obj.amount : undefined;
    return {
      providerRef: ref,
      status: mapped,
      amountCents: typeof amountMajor === "number" ? Math.round(amountMajor * 100) : undefined,
    };
  }
  // Paystack: { event: "charge.success", data: { reference, status, amount } }
  if (provider === "paystack") {
    const event = String(payload.event ?? "");
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const reference = typeof data.reference === "string" ? data.reference : undefined;
    const status = typeof data.status === "string" ? data.status : "";
    const amount = typeof data.amount === "number" ? data.amount : undefined;
    const mapped =
      event === "charge.success" || status === "success"
        ? "succeeded"
        : event === "charge.failed" || status === "failed" || status === "abandoned"
        ? "failed"
        : "pending";
    return { providerRef: reference, status: mapped, amountCents: amount };
  }
  // Flutterwave: { event: "charge.completed", data: { tx_ref, status, amount } }
  if (provider === "flutterwave") {
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const reference = typeof data.tx_ref === "string" ? data.tx_ref : undefined;
    const status = typeof data.status === "string" ? data.status : "";
    const amountMajor = typeof data.amount === "number" ? data.amount : undefined;
    const mapped =
      status === "successful"
        ? "succeeded"
        : status === "failed"
        ? "failed"
        : "pending";
    return {
      providerRef: reference,
      status: mapped,
      amountCents: typeof amountMajor === "number" ? Math.round(amountMajor * 100) : undefined,
    };
  }
  // CinetPay notify (form-encoded): { cpm_trans_id, cpm_amount, ... }.
  // The notify is just a ping — we return "succeeded" so the webhook handler
  // runs the authoritative /payment/check via verify().
  if (provider === "cinetpay") {
    const ref =
      typeof payload.cpm_trans_id === "string"
        ? payload.cpm_trans_id
        : typeof payload.transaction_id === "string"
          ? payload.transaction_id
          : undefined;
    return { providerRef: ref, status: ref ? "succeeded" : "pending" };
  }
  // PayGate notify (form-encoded): { identifier, tx_reference, ... }.
  // Same pattern — defer to verify() (/api/v1/status) for the real outcome.
  if (provider === "paygate") {
    const ref =
      typeof payload.identifier === "string"
        ? payload.identifier
        : typeof payload.tx_reference === "string"
          ? payload.tx_reference
          : undefined;
    return { providerRef: ref, status: ref ? "succeeded" : "pending" };
  }
  // M-Pesa Daraja STK callback:
  // { Body: { stkCallback: { CheckoutRequestID, ResultCode, CallbackMetadata: { Item: [...] } } } }
  if (provider === "mpesa") {
    const body = (payload.Body ?? {}) as Record<string, unknown>;
    const cb = (body.stkCallback ?? {}) as Record<string, unknown>;
    const ref = typeof cb.CheckoutRequestID === "string" ? cb.CheckoutRequestID : undefined;
    const code = cb.ResultCode;
    const meta = (cb.CallbackMetadata ?? {}) as Record<string, unknown>;
    const items = Array.isArray(meta.Item) ? (meta.Item as Array<Record<string, unknown>>) : [];
    let amountMajor: number | undefined;
    for (const it of items) {
      if (it.Name === "Amount" && typeof it.Value === "number") amountMajor = it.Value;
    }
    const mapped =
      code === 0 || code === "0" ? "succeeded" : code === undefined ? "pending" : "failed";
    return {
      providerRef: ref,
      status: mapped,
      amountCents: typeof amountMajor === "number" ? Math.round(amountMajor * 100) : undefined,
    };
  }
  // Stubs: accept { providerRef, status, amountCents } payloads for dev.
  const ref =
    typeof payload.providerRef === "string"
      ? payload.providerRef
      : typeof payload.reference === "string"
      ? payload.reference
      : undefined;
  const status = typeof payload.status === "string" ? payload.status : "";
  const mapped =
    status === "succeeded" || status === "success"
      ? "succeeded"
      : status === "failed"
      ? "failed"
      : "pending";
  const amountCents = typeof payload.amountCents === "number" ? payload.amountCents : undefined;
  return { providerRef: ref, status: mapped, amountCents };
}
