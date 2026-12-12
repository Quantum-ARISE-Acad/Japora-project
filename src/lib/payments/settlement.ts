/**
 * Settlement primitives shared by every path that can move an order from
 * "owing" to "paid": the generic webhook, the FedaPay webhook, the browser
 * callback and the sandbox completion route.
 *
 * They used to be four separate pieces of inline logic that had drifted apart —
 * one capped the credit with Math.min and set PAID conditionally, another used
 * Math.max and set PAID unconditionally, and only one of them compared the
 * amount the rail confirmed against the amount we asked for. Everything that
 * decides "is this money real, and how much of it" now lives here.
 *
 * resolveVerifiedOutcome and deriveEventKey are pure, so the rules can be
 * tested without a database. Everything else writes.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";

/** Statuses a PaymentIntent cannot move out of. */
export const TERMINAL_INTENT_STATUSES = ["succeeded", "failed", "refunded"] as const;

export type SettlementOutcome = "succeeded" | "failed" | "pending";

/**
 * Decide the authoritative outcome of an event, and — just as important —
 * whether we actually established it.
 *
 * `resolved: false` means "we could not find out", which is a different thing
 * from "it did not succeed". The caller answers 503 on an unresolved event so
 * the rail delivers it again; answering 200 would end the retries on an event
 * whose money may well have moved.
 *
 * Three rules, in order:
 *   1. If the rail's own verify endpoint could not be reached, the outcome is
 *      pending and unresolved — never the status the webhook body claimed. A
 *      body that says "succeeded" is a claim; verify() is the evidence.
 *   2. If verify answers "pending" to a body claiming success, that is also
 *      unresolved. Several providers — FedaPay among them — swallow their own
 *      fetch errors and return pending, so an outage is indistinguishable from
 *      a genuinely pending transaction. Both deserve a retry.
 *   3. If verify confirms success but for less than we asked for, the outcome
 *      is pending and RESOLVED: a short payment is a determinate answer, and
 *      redelivering the same event will not change it.
 */
export function resolveVerifiedOutcome(input: {
  /** Status mapped from the webhook body. */
  eventStatus: SettlementOutcome;
  /** What provider.verify() returned, or null when it was not called. */
  verified: { status: SettlementOutcome; amountCents?: number } | null;
  /** True when provider.verify() threw. */
  verifyFailed: boolean;
  /** The amount the intent is for. */
  intentAmountCents: number;
}): {
  outcome: SettlementOutcome;
  amountCents?: number;
  /**
   * The amount we have positive confirmation arrived, in cents. This, not the
   * intent's status, is what decides whether the order gets credited — a short
   * payment leaves the intent pending while real money HAS moved, and keying
   * the credit on "status === succeeded" meant that money was recorded nowhere.
   */
  creditableCents: number;
  reason: string;
  resolved: boolean;
} {
  if (input.eventStatus !== "succeeded") {
    // Nothing to confirm: a failed or pending event is taken at face value,
    // because neither books money.
    return {
      outcome: input.eventStatus,
      creditableCents: 0,
      reason: "event_not_success",
      resolved: true,
    };
  }

  if (input.verifyFailed || !input.verified) {
    return { outcome: "pending", creditableCents: 0, reason: "verify_unreachable", resolved: false };
  }

  if (input.verified.status === "pending") {
    return { outcome: "pending", creditableCents: 0, reason: "verify_inconclusive", resolved: false };
  }

  if (input.verified.status !== "succeeded") {
    return {
      outcome: input.verified.status,
      creditableCents: 0,
      reason: "verify_disagrees",
      resolved: true,
    };
  }

  const confirmed = input.verified.amountCents;
  if (typeof confirmed === "number" && confirmed < input.intentAmountCents) {
    // A determinate answer: the rail took less than we asked for. The outcome
    // stays pending because the order is not settled, but the money that DID
    // arrive is creditable and must be recorded.
    return {
      outcome: "pending",
      amountCents: confirmed,
      creditableCents: Math.max(0, confirmed),
      reason: "amount_short",
      resolved: true,
    };
  }

  return {
    outcome: "succeeded",
    amountCents: confirmed,
    creditableCents: confirmed ?? input.intentAmountCents,
    reason: "verified",
    resolved: true,
  };
}

/**
 * A stable identity for an inbound event, so a redelivery is recognised rather
 * than re-applied. The rail's own event id when it sends one; otherwise a
 * digest of the exact bytes it posted.
 */
export function deriveEventKey(payload: Record<string, unknown>, rawBody: string): string {
  const candidates = [payload.id, payload.event_id, payload.eventId, payload.notificationId];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
    if (typeof c === "number" && Number.isFinite(c)) return String(c);
  }
  return `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
}

/** The rail's own id is used verbatim, so it has to be bounded: an unsigned
 *  caller must not be able to decide how many bytes we store per request. */
const MAX_EVENT_KEY = 200;
function boundedKey(key: string): string {
  if (key.length <= MAX_EVENT_KEY) return key;
  return `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Claim an intent for settlement. Returns true for exactly one caller: the
 * WHERE clause carries the status we expect, so the database — not a prior
 * read in application code — decides who wins. Two deliveries of the same
 * event racing each other cannot both credit the order.
 */
export async function claimIntentForSettlement(
  intentId: string,
  nextStatus: "succeeded" | "failed" | "pending",
): Promise<boolean> {
  // A confirmed success may correct an intent an earlier cancel/timeout event
  // marked failed — money beats no-money. Nothing overrides "refunded".
  const blocked =
    nextStatus === "succeeded"
      ? TERMINAL_INTENT_STATUSES.filter((x) => x !== "failed")
      : [...TERMINAL_INTENT_STATUSES];

  const claimed = await prisma.paymentIntent.updateMany({
    where: {
      id: intentId,
      status: { notIn: [...blocked] },
    },
    data: {
      status: nextStatus,
      completedAt: nextStatus === "pending" ? null : new Date(),
    },
  });
  return claimed.count === 1;
}

export type CreditResult = {
  credited: boolean;
  fullyPaid: boolean;
  paidCents: number;
  totalCents: number;
  reason: string;
  /** True when this is a repeat of a credit that already landed. Not a failure. */
  alreadyCredited: boolean;
  /** Money arrived on an order nobody expects to fulfil. Needs a human. */
  needsRefund: boolean;
};

/**
 * Credit a payment against an order, exactly once per intent.
 *
 * The idempotency guard is the unique index on PaymentCredit.intentId, and the
 * ledger row is written in the SAME transaction as the order update — so either
 * both landed or neither did, and a retry is always safe.
 *
 * This replaced a claim flag (`PaymentIntent.creditedAt`) that was set before
 * the credit was attempted. That was a lock, not a record, and a lock with no
 * lease is worse than none: a process that died between taking it and writing
 * the order left the intent permanently poisoned — every redelivery saw the
 * flag, concluded the money was already credited, and answered the rail 200, so
 * the retries stopped. The money sat on the intent and nowhere on the order,
 * and nothing could tell the difference between "credited" and "crashed
 * halfway". A row that only exists if the credit committed cannot lie that way.
 *
 * Two deliberate behaviours:
 *   * The credit is NOT capped at the order total. An overpayment is a fact
 *     that someone has to refund, so it is recorded rather than discarded;
 *     paidCents > totalCents means overpaid, and the ledger says by which
 *     transaction. Capping silently swallowed a buyer's second payment.
 *   * A CANCELLED order is credited but NOT moved to PAID. The money did
 *     arrive, so the ledger records it; the order stays cancelled so the
 *     vendor refunds rather than ships, and needsRefund says so out loud.
 */
export async function creditOrderPayment(opts: {
  intentId: string;
  orderId: string;
  amountCents: number;
  customerPhone?: string;
  customerName?: string;
}): Promise<CreditResult> {
  const empty = { fullyPaid: false, paidCents: 0, totalCents: 0, alreadyCredited: false, needsRefund: false };

  if (!Number.isFinite(opts.amountCents) || opts.amountCents <= 0) {
    // Nothing to credit. Reporting success here told the webhook route the
    // payment was handled when no money had moved.
    return { credited: false, reason: "invalid_amount", ...empty };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: opts.orderId },
        select: { id: true, status: true, totalCents: true, customerName: true, customerPhone: true },
      });
      // Before the ledger write, so a missing order is reported as such rather
      // than surfacing as the foreign key's opaque failure.
      if (!order) throw new CreditAbort("order_missing");

      // This is the guard. A second delivery for the same intent raises a
      // unique-constraint error and the whole transaction rolls back, so the
      // order cannot be credited twice.
      await tx.paymentCredit.create({
        data: { intentId: opts.intentId, orderId: opts.orderId, amountCents: opts.amountCents },
      });

      // An atomic increment, not a read-then-write: two intents settling
      // against one order (a deposit and a balance, two rails) cannot lose
      // each other's contribution.
      const updated = await tx.order.update({
        where: { id: order.id },
        data: {
          paidCents: { increment: opts.amountCents },
          ...(opts.customerPhone && !order.customerPhone ? { customerPhone: opts.customerPhone } : {}),
          ...(opts.customerName && (!order.customerName || order.customerName === "Guest")
            ? { customerName: opts.customerName }
            : {}),
        },
        select: { paidCents: true, totalCents: true },
      });

      const fullyPaid = updated.paidCents >= updated.totalCents;
      const cancelled = order.status === "CANCELLED";

      // PAID only ever moves the order forward. DELIVERED is further along, so
      // paying off a cash-on-delivery order must not walk the status back.
      if (fullyPaid && !cancelled && order.status !== "PAID" && order.status !== "DELIVERED") {
        await tx.order.update({ where: { id: order.id }, data: { status: "PAID" } });
      }

      return {
        credited: true,
        fullyPaid,
        paidCents: updated.paidCents,
        totalCents: updated.totalCents,
        reason: cancelled ? "credited_cancelled" : fullyPaid ? "settled" : "partial",
        alreadyCredited: false,
        needsRefund: cancelled || updated.paidCents > updated.totalCents,
      };
    });
  } catch (e) {
    if (e instanceof CreditAbort) {
      return { credited: false, reason: e.reason, ...empty };
    }

    // The unique index fired: this intent's money is already on the order.
    // Idempotent success, not a failure — the caller must answer 200, or the
    // rail would redeliver an event that was settled correctly.
    if (isUniqueViolation(e)) {
      const existing = await prisma.paymentCredit
        .findUnique({ where: { intentId: opts.intentId }, select: { orderId: true, amountCents: true } })
        .catch(() => null);
      const order = existing
        ? await prisma.order
            .findUnique({ where: { id: existing.orderId }, select: { paidCents: true, totalCents: true } })
            .catch(() => null)
        : null;
      return {
        credited: false,
        alreadyCredited: true,
        fullyPaid: order ? order.paidCents >= order.totalCents : false,
        paidCents: order?.paidCents ?? 0,
        totalCents: order?.totalCents ?? 0,
        reason: "already_credited",
        needsRefund: false,
      };
    }

    // Anything else — a dropped connection, a timeout, a deadlock. The
    // transaction rolled back, so nothing was written and a retry is safe.
    // Say so plainly: the caller answers 503 and the rail delivers again.
    logger.error("payments.settlement.credit_failed", {
      intentId: opts.intentId,
      orderId: opts.orderId,
      error: e instanceof Error ? e.message : String(e),
    });
    return { credited: false, reason: "credit_error", ...empty };
  }
}

/** Thrown inside the credit transaction to roll it back with a reason. */
class CreditAbort extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}

function isUniqueViolation(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const code = (e as { code?: unknown }).code;
  if (code === "P2002") return true;
  const msg = e instanceof Error ? e.message : "";
  return /unique constraint failed/i.test(msg);
}

/** Has this intent already been credited to its order? */
export async function intentAlreadyCredited(intentId: string): Promise<boolean> {
  const row = await prisma.paymentCredit
    .findUnique({ where: { intentId }, select: { id: true } })
    .catch(() => null);
  return !!row;
}

/** A completed event: one we are done with, whatever the answer was. */
const COMPLETED_EVENT_STATUSES = new Set(["processed", "ignored"]);

export type EventRecordState =
  /** Never seen before. */
  | "fresh"
  /** Seen, but the first pass did not finish — process it again. */
  | "retry"
  /** Seen and finished — a genuine replay, do not settle it twice. */
  | "done";

/**
 * Record an inbound event before anything acts on it.
 *
 * The state it returns is the whole point, and the first version of this got
 * it wrong in a way that broke the retry contract it was written to support:
 * it treated the mere EXISTENCE of a row as a replay. Since the row is written
 * before processing, every event the route answered 503 to — asking the rail to
 * try again — had its retry answered 200 "replay" and was never settled. A
 * delivery that failed its signature check poisoned the key the same way, so a
 * rotated or mistyped webhook secret silently voided every payment event in
 * the window.
 *
 * So a replay is a FINISHED event, not a seen one. Anything that did not reach
 * a completed status is handed back as "retry" under its existing row.
 *
 * A rejected signature is still recorded — a burst of them is how you notice a
 * leaked or rotated secret — but its body is truncated so an unauthenticated
 * caller cannot use the audit trail as storage, and its row never blocks the
 * genuine delivery of the same event.
 */
export async function recordWebhookEvent(opts: {
  provider: string;
  eventKey: string;
  rawBody: string;
  signatureOk: boolean;
  intentId?: string | null;
}): Promise<{ id: string | null; state: EventRecordState }> {
  const payload = opts.signatureOk ? opts.rawBody.slice(0, 20_000) : opts.rawBody.slice(0, 2_000);
  const eventKey = boundedKey(opts.eventKey);

  const seen = await prisma.webhookEvent.findFirst({
    where: { provider: opts.provider, eventKey },
    select: { id: true, status: true, signatureOk: true },
  });

  if (seen) {
    if (COMPLETED_EVENT_STATUSES.has(seen.status)) {
      return { id: seen.id, state: "done" };
    }

    // An unfinished row — including one left by a delivery whose signature did
    // not check out. Take it over so the route can process it properly.
    //
    // But an UNSIGNED delivery never overwrites the body of a row that holds a
    // signed one. This endpoint is public: otherwise anyone who guessed an
    // event id could replace the stored bytes of a genuine event still waiting
    // on a retry, destroying the only copy of what the rail actually sent —
    // while the row went on asserting signatureOk for someone else's content.
    const mayWriteBody = opts.signatureOk || !seen.signatureOk;
    await prisma.webhookEvent
      .update({
        where: { id: seen.id },
        data: {
          ...(mayWriteBody ? { payload } : {}),
          signatureOk: opts.signatureOk || seen.signatureOk,
          status: opts.signatureOk ? "received" : seen.status,
          ...(opts.signatureOk ? { error: null, processedAt: null } : {}),
          ...(opts.intentId ? { intentId: opts.intentId } : {}),
        },
      })
      .catch(() => {});
    return { id: seen.id, state: "retry" };
  }

  try {
    const row = await prisma.webhookEvent.create({
      data: {
        provider: opts.provider,
        eventKey,
        payload,
        signatureOk: opts.signatureOk,
        status: opts.signatureOk ? "received" : "rejected",
        intentId: opts.intentId ?? null,
        ...(opts.signatureOk ? {} : { processedAt: new Date(), error: "bad_signature" }),
      },
      select: { id: true },
    });
    return { id: row.id, state: "fresh" };
  } catch (e) {
    // Two deliveries of the same event arrived at once and the index caught
    // the second: that is the constraint doing its job, not a failure.
    const raced = await prisma.webhookEvent.findFirst({
      where: { provider: opts.provider, eventKey },
      select: { id: true, status: true },
    });
    if (raced) {
      return {
        id: raced.id,
        state: COMPLETED_EVENT_STATUSES.has(raced.status) ? "done" : "retry",
      };
    }
    // We could not write the audit row at all. The caller must not settle: an
    // event acted on with no record of it is the thing this table exists to
    // prevent.
    logger.error("payments.webhook.record_failed", {
      provider: opts.provider,
      error: e instanceof Error ? e.message : String(e),
    });
    return { id: null, state: "fresh" };
  }
}

/** Close out a stored event with what actually happened to it. */
export async function finishWebhookEvent(
  id: string | null,
  fields: { status: string; outcome?: string; error?: string; intentId?: string | null },
): Promise<void> {
  if (!id) return;

  // A completed status is final. Two deliveries of one event can both reach
  // settlement (they race the create), and without this the loser's "failed"
  // lands after the winner's "processed" and the audit row reports a failure
  // for an event that settled.
  if (!COMPLETED_EVENT_STATUSES.has(fields.status)) {
    const current = await prisma.webhookEvent
      .findUnique({ where: { id }, select: { status: true } })
      .catch(() => null);
    if (current && COMPLETED_EVENT_STATUSES.has(current.status)) return;
  }

  await prisma.webhookEvent
    .update({
      where: { id },
      data: {
        status: fields.status,
        outcome: fields.outcome ?? null,
        error: fields.error ?? null,
        ...(fields.intentId ? { intentId: fields.intentId } : {}),
        processedAt: new Date(),
      },
    })
    .catch(() => {});
}

/**
 * Apply a resolved decision to an intent and its order, and say what the HTTP
 * handler must answer.
 *
 * Every rail goes through this one function on purpose. The previous version
 * implemented the rules twice — once generically and once for FedaPay — and
 * the fixes landed only in the generic copy, so the single rail Japora
 * actually runs in production kept answering 200 on credits that never
 * happened. A second code path for the same decision is a second place to
 * forget.
 */
export async function applySettlement(opts: {
  intentId: string;
  decision: {
    outcome: SettlementOutcome;
    creditableCents: number;
    reason: string;
    resolved: boolean;
  };
  /** Rails that can never be verified again — do not ask for a retry. */
  permanentlyUnverifiable?: boolean;
  customerPhone?: string;
  customerName?: string;
}): Promise<{
  http: 200 | 503;
  body: Record<string, unknown>;
  event: { status: string; outcome?: string; error?: string };
  credit: CreditResult | null;
  /** The order became fully paid because of THIS delivery. */
  justSettled: boolean;
  orderId: string | null;
}> {
  const { intentId, decision } = opts;

  if (!decision.resolved) {
    // We could not find out what happened. Nothing is written, and the answer
    // asks the rail to deliver again — unless no future delivery could help,
    // in which case retrying forever is noise and the event is closed.
    if (opts.permanentlyUnverifiable) {
      logger.error("payments.settlement.unverifiable", { intentId, reason: decision.reason });
      return {
        http: 200,
        body: { ok: true, outcome: "ignored", reason: decision.reason },
        event: { status: "ignored", error: decision.reason },
        credit: null,
        justSettled: false,
        orderId: null,
      };
    }
    logger.warn("payments.settlement.unresolved", { intentId, reason: decision.reason });
    return {
      http: 503,
      body: { error: "Verification unavailable." },
      event: { status: "failed", error: decision.reason },
      credit: null,
      justSettled: false,
      orderId: null,
    };
  }

  // Move the intent to its resolved status. Losing this race is normal — a
  // sibling delivery got there first — and does not stop the credit below,
  // which is keyed on the money we confirmed rather than on who won here.
  const claimed = await claimIntentForSettlement(intentId, decision.outcome);
  if (!claimed) logger.info("payments.settlement.status_held", { intentId });

  if (decision.creditableCents <= 0) {
    return {
      http: 200,
      body: { ok: true, outcome: decision.outcome },
      event: { status: "processed", outcome: decision.outcome },
      credit: null,
      justSettled: false,
      orderId: null,
    };
  }

  const intent = await prisma.paymentIntent.findUnique({
    where: { id: intentId },
    select: { orderId: true },
  });
  if (!intent?.orderId) {
    // A payment link or subscription with no order attached. Confirmed, with
    // nothing to credit.
    return {
      http: 200,
      body: { ok: true, outcome: decision.outcome },
      event: { status: "processed", outcome: decision.outcome },
      credit: null,
      justSettled: false,
      orderId: null,
    };
  }

  const credit = await creditOrderPayment({
    intentId,
    orderId: intent.orderId,
    amountCents: decision.creditableCents,
    customerPhone: opts.customerPhone,
    customerName: opts.customerName,
  });

  // Money we confirmed, on an order that did not take it. Say so and ask for
  // the event again rather than answer 200 on a payment nobody was credited
  // for. A credit that already landed is success, not a failure.
  if (!credit.credited && !credit.alreadyCredited) {
    logger.error("payments.settlement.credit_not_applied", {
      intentId,
      orderId: intent.orderId,
      reason: credit.reason,
    });
    return {
      http: 503,
      body: { error: "Could not credit the order." },
      event: { status: "failed", error: `credit_${credit.reason}` },
      credit,
      justSettled: false,
      orderId: intent.orderId,
    };
  }

  if (credit.needsRefund) {
    logger.error("payments.settlement.needs_refund", {
      intentId,
      orderId: intent.orderId,
      reason: credit.reason,
      paidCents: credit.paidCents,
      totalCents: credit.totalCents,
    });
  }

  return {
    http: 200,
    body: {
      ok: true,
      outcome: decision.outcome,
      ...(credit.alreadyCredited ? { alreadyCredited: true } : {}),
    },
    event: { status: "processed", outcome: decision.outcome },
    credit,
    justSettled: credit.credited && credit.fullyPaid && !credit.needsRefund,
    orderId: intent.orderId,
  };
}
