import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getClientIp, rateLimit, tooManyRequests, envLimit } from "@/lib/ratelimit";
import {
  getPaymentProvider,
  isValidProviderName,
  providersForCurrency,
  newReference,
  type PaymentProviderName,
} from "@/lib/payments";
import { resolveRequestOrigin } from "@/lib/payments/fedapay";
import { getServerTr } from "@/lib/public-locale";

/**
 * POST /api/payments/checkout
 *
 * Public — no vendor auth — because this is the buyer-facing flow. The order
 * id is the capability token: anyone with a valid id can pay. We rate-limit
 * per (ip, orderId) so a leaked id can't be replayed to spam provider APIs.
 *
 * Repeat POSTs do not mint repeat transactions. Each call derives an
 * idempotency key from (order, provider, balance) — or takes one the caller
 * supplies — and a live, unexpired intent under that key is handed back as-is.
 * Without this, the 10-per-minute rate limit was the only bound on how many
 * separately payable transactions could exist for one order.
 *
 * Body: { orderId, provider, returnUrl?, network?, idempotencyKey? }
 * Returns: { checkoutUrl?, providerRef, status, paymentIntentId, reused? }
 */
export async function POST(req: NextRequest) {
  const tr = await getServerTr();
  let body: {
    orderId?: string;
    provider?: string;
    returnUrl?: string;
    network?: string;
    idempotencyKey?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: tr("Corps JSON invalide.", "Invalid JSON body.") }, { status: 400 });
  }

  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  const providerName = typeof body.provider === "string" ? body.provider.trim() : "";
  const returnUrl = typeof body.returnUrl === "string" ? body.returnUrl.trim() : undefined;
  const network = typeof body.network === "string" ? body.network.trim() : undefined;
  // body.idempotencyKey is deliberately ignored — see the derived key below.
  // A caller on a public endpoint must not get to decide how many separately
  // payable transactions one order can have.

  if (!orderId) {
    return NextResponse.json({ error: tr("orderId est obligatoire.", "orderId is required.") }, { status: 400 });
  }
  if (!providerName || !isValidProviderName(providerName)) {
    return NextResponse.json({ error: tr("Moyen de paiement inconnu.", "Unknown payment provider.") }, { status: 400 });
  }

  const ip = getClientIp(req);
  const rl = rateLimit({
    key: `payments.checkout:${ip}:${orderId}`,
    limit: envLimit("CHECKOUT_RATE_LIMIT", 10),
    windowMs: 60_000,
  });
  if (!rl.allowed) return tooManyRequests(rl);

  const order = await prisma.order.findFirst({
    where: { id: orderId, deletedAt: null },
    include: { vendor: { select: { id: true, currency: true } } },
  });
  if (!order) {
    return NextResponse.json({ error: tr("Commande introuvable.", "Order not found.") }, { status: 404 });
  }

  const balanceCents = Math.max(0, order.totalCents - order.paidCents);
  if (balanceCents <= 0) {
    return NextResponse.json(
      { error: tr("Cette commande est déjà entièrement payée.", "Order already fully paid.") },
      { status: 409 },
    );
  }

  // The rails on offer depend on the vendor's currency, so this check belongs
  // after the order loads rather than asking with a literal "XOF".
  // NOTE: providersForCurrency currently ignores its argument and returns
  // ["fedapay", "cash"] for every currency, so this is correct but not yet
  // load-bearing. It becomes load-bearing the moment that function is written.
  const orderCurrency = order.vendor.currency || "XOF";
  if (!providersForCurrency(orderCurrency).includes(providerName as PaymentProviderName)) {
    return NextResponse.json(
      { error: tr("Moyen de paiement indisponible pour cette boutique.", "Payment method unavailable for this shop.") },
      { status: 400 },
    );
  }

  // One live intent per (order, provider, balance). A buyer who taps Pay twice,
  // or a client that retries on a dropped response, lands back on the same
  // transaction instead of creating a second payable one.
  //
  // The key is DERIVED, never taken from the caller. This endpoint is public
  // and unauthenticated, so a caller-chosen key is a caller-chosen number of
  // separately payable transactions for one order — it defeats the bound it
  // was meant to provide. Deriving it from the balance also means a part
  // payment moves the key, so a stale link cannot send the buyer to overpay
  // the old amount.
  const idempotencyKey = `${order.id}:${providerName}:${balanceCents}`;
  const REUSE_WINDOW_MS = 30 * 60_000;
  const found = await prisma.paymentIntent.findUnique({ where: { idempotencyKey } });
  // Belt and braces on top of the namespacing above.
  const existing = found && found.orderId === order.id ? found : null;
  if (existing && (existing.status === "created" || existing.status === "pending")) {
    const ageMs = Date.now() - existing.createdAt.getTime();
    let existingMeta: Record<string, unknown> = {};
    try {
      existingMeta = existing.metadata ? JSON.parse(existing.metadata) : {};
    } catch {
      existingMeta = {};
    }
    const storedUrl =
      typeof existingMeta.checkoutUrl === "string" ? existingMeta.checkoutUrl : null;
    if (ageMs < REUSE_WINDOW_MS && (storedUrl || providerName === "cash")) {
      logger.info("payments.checkout.reused", {
        orderId: order.id,
        provider: providerName,
        paymentIntentId: existing.id,
        ageMs,
      });
      return NextResponse.json({
        paymentIntentId: existing.id,
        providerRef: existing.providerRef,
        checkoutUrl: storedUrl,
        status: existing.status,
        reused: true,
      });
    }
  }
  // The stale intent hands the key over AND stops being live. Releasing the key
  // alone was not enough: the old intent stayed "pending" with a working
  // checkout URL and no key, so nothing would ever find it again while the
  // buyer could still pay it — and each later POST added another. Marking it
  // expired is safe now that crediting is keyed on the intent's own ledger row:
  // if the buyer does pay an expired transaction, the webhook still credits the
  // order, because the money is recorded against the intent, not its status.
  if (found) {
    await prisma.paymentIntent
      .updateMany({
        where: { id: found.id, idempotencyKey, status: { in: ["created", "pending"] } },
        data: { idempotencyKey: null, status: "expired" },
      })
      .catch(() => {});
    await prisma.paymentIntent
      .updateMany({ where: { id: found.id, idempotencyKey }, data: { idempotencyKey: null } })
      .catch(() => {});
  }

  const provider = getPaymentProvider(providerName as PaymentProviderName);
  const reference = newReference();
  const appBaseUrl = resolveRequestOrigin(req.headers, req.url);

  // Create the intent up-front so we always have an audit row even if the
  // provider call later throws.
  const effectiveReturnUrl = returnUrl || `/pay/${order.id}?paid=1`;
  const initialMeta: Record<string, unknown> = {
    ip,
    reference,
    orderId: order.id,
    title: `Commande #${order.id.slice(-6).toUpperCase()}`,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    network: network ?? (providerName === "cash" ? "Paiement à la livraison" : null),
    returnUrl: effectiveReturnUrl,
  };

  let intent;
  try {
    intent = await prisma.paymentIntent.create({
      data: {
        orderId: order.id,
        vendorId: order.vendorId,
        provider: providerName,
        providerRef: reference,
        amountCents: balanceCents,
        currency: orderCurrency,
        status: "created",
        metadata: JSON.stringify(initialMeta),
        idempotencyKey,
      },
    });
  } catch (e) {
    // Two taps landed at the same instant and the unique index caught the
    // second. That is precisely the case this key exists for, so hand back the
    // intent that won rather than failing the buyer's checkout.
    const winner = await prisma.paymentIntent.findUnique({ where: { idempotencyKey } });
    if (winner && winner.orderId === order.id) {
      let winnerMeta: Record<string, unknown> = {};
      try {
        winnerMeta = winner.metadata ? JSON.parse(winner.metadata) : {};
      } catch {
        winnerMeta = {};
      }
      logger.info("payments.checkout.raced", {
        orderId: order.id,
        provider: providerName,
        paymentIntentId: winner.id,
      });
      return NextResponse.json({
        paymentIntentId: winner.id,
        providerRef: winner.providerRef,
        checkoutUrl: typeof winnerMeta.checkoutUrl === "string" ? winnerMeta.checkoutUrl : null,
        status: winner.status,
        reused: true,
      });
    }
    logger.error("payments.checkout.intent_create_failed", {
      orderId: order.id,
      provider: providerName,
      error: e instanceof Error ? e.message : String(e),
    });
    return NextResponse.json(
      { error: tr("Impossible de démarrer le paiement.", "Could not start the payment.") },
      { status: 503 },
    );
  }

  try {
    const result = await provider.initiate({
      orderId: order.id,
      vendorId: order.vendorId,
      amountCents: balanceCents,
      currency: orderCurrency,
      customerEmail: undefined,
      customerPhone: order.customerPhone || undefined,
      customerName: order.customerName,
      returnUrl: effectiveReturnUrl,
      appBaseUrl,
      reference,
      network,
      metadata: { orderId: order.id, vendorId: order.vendorId, reference },
    });

    const rawObj =
      result.raw && typeof result.raw === "object"
        ? (result.raw as Record<string, unknown>)
        : {};
    const mergedMeta = {
      ...initialMeta,
      ...(result.checkoutUrl ? { checkoutUrl: result.checkoutUrl } : {}),
      ...(typeof rawObj.environment === "string" ? { environment: rawObj.environment } : {}),
      ...(typeof rawObj.mode === "string" ? { mode: rawObj.mode } : {}),
    };

    await prisma.paymentIntent.update({
      where: { id: intent.id },
      data: {
        providerRef: result.providerRef,
        status: result.status === "failed" ? "failed" : "pending",
        metadata: JSON.stringify(mergedMeta),
      },
    });

    // When Cash on Delivery is selected on /pay/[order], tag the order note if not already tagged
    if (providerName === "cash" && !(order.note || "").includes("Paiement à la livraison")) {
      const nextNote = `[PAIEMENT: Paiement à la livraison]\n${order.note || ""}`.trim();
      await prisma.order
        .update({
          where: { id: order.id },
          data: { note: nextNote },
        })
        .catch(() => {});
    }

    logger.info("payments.checkout.initiated", {
      orderId: order.id,
      vendorId: order.vendorId,
      provider: providerName,
      providerRef: result.providerRef,
      status: result.status,
      paymentIntentId: intent.id,
    });

    return NextResponse.json({
      paymentIntentId: intent.id,
      providerRef: result.providerRef,
      checkoutUrl: result.checkoutUrl ?? null,
      status: result.status,
      environment: typeof rawObj.environment === "string" ? rawObj.environment : undefined,
      mode: typeof rawObj.mode === "string" ? rawObj.mode : undefined,
    });
  } catch (e) {
    await prisma.paymentIntent.update({
      where: { id: intent.id },
      data: { status: "failed" },
    });
    const msg = e instanceof Error ? e.message : String(e);
    logger.error("payments.checkout.error", {
      orderId: order.id,
      provider: providerName,
      error: msg,
    });
    return NextResponse.json(
      { error: msg || "Impossible d'initialiser le paiement FedaPay." },
      { status: 502 },
    );
  }
}
