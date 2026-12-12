import { NextRequest, NextResponse } from "next/server";
import type { Vendor } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getCurrentVendor } from "@/lib/auth";
import { getClientIp, rateLimit, tooManyRequests, envLimit } from "@/lib/ratelimit";
import { logger } from "@/lib/logger";
import { linkCartSessionToCustomer, upsertFromOrder } from "@/lib/customers";
import { createForUnpaidOrder } from "@/lib/receivables";
import { computeDeposit } from "@/lib/preorder";
import * as affiliate from "@/lib/affiliate";
import { attributeOrder } from "@/lib/campaigns";
import { enqueue, kickDrain } from "@/lib/bus";
import { crossedToZero, stockDepleted, claimStock } from "@/lib/catalog-events";
import { normalizePhone, isValidPhone } from "@/lib/otp";
import { sendEmail } from "@/lib/email";
import { buyerOrderConfirmationEmail } from "@/lib/email-templates";
import { publicOrigin } from "@/lib/public-origin";
import { sendWhatsApp } from "@/lib/whatsapp";
import { formatMoney } from "@/lib/utils";
import { calculateDeliveryFee, parseDeliveryZones } from "@/lib/delivery";
import { resolveRequestOrigin } from "@/lib/payments/fedapay";
import { getServerTr } from "@/lib/public-locale";

export async function GET(req: NextRequest) {
  const tr = await getServerTr();
  const vendor = await getCurrentVendor();
  if (!vendor) return NextResponse.json({ error: tr("Veuillez vous connecter.", "Please sign in.") }, { status: 401 });

  // Offset pagination, bounded so a runaway query can't blow up the dashboard.
  const sp = req.nextUrl.searchParams;
  const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(sp.get("pageSize") || "100", 10) || 100));
  const status = sp.get("status");

  const where = {
    vendorId: vendor.id,
    deletedAt: null,
    ...(status ? { status } : {}),
  };

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { items: true },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.order.count({ where }),
  ]);

  return NextResponse.json({ orders, page, pageSize, total });
}

/**
 * Create an order. Two entry points:
 *  - Public catalog checkout: { shopSlug, items, customerName, ... }
 *  - Dashboard manual add:    { source: "manual", items, ... } (requires auth)
 */
/**
 * Raised when the conditional decrement finds the shelf already empty, which
 * is the one way two buyers racing for the last unit is resolved. It aborts
 * the transaction so the order never exists, and the handler turns it into the
 * same 409 the pre-flight check returns.
 */
class OutOfStockError extends Error {
  constructor(public productName: string) {
    super(`out of stock: ${productName}`);
    this.name = "OutOfStockError";
  }
}

export async function POST(req: NextRequest) {
  const tr = await getServerTr();
  const b = await req.json().catch(() => null);
  if (!b) return NextResponse.json({ error: tr("Requête invalide.", "Invalid request") }, { status: 400 });

  const source = b.source === "manual" ? "manual" : "catalog";

  // Public catalog orders are spammable; throttle per (ip, shopSlug).
  if (source === "catalog") {
    const ip = getClientIp(req);
    const slug = String(b.shopSlug || "");
    const rl = rateLimit({
      key: `order:${ip}:${slug}`,
      limit: envLimit("ORDER_RATE_LIMIT", 10),
      windowMs: 5 * 60_000,
    });
    if (!rl.allowed) {
      logger.warn("order.rate_limited", { ip, slug });
      return tooManyRequests(rl, "Trop de commandes. Réessayez dans quelques minutes.");
    }
  }

  let vendor: Vendor | null;
  if (source === "manual") {
    vendor = await getCurrentVendor();
  } else {
    const shopSlug = String(b.shopSlug || "").trim();
    vendor = shopSlug ? await prisma.vendor.findUnique({ where: { shopSlug } }) : null;
  }
  if (!vendor || vendor.deletedAt) {
    return source === "manual"
      ? NextResponse.json({ error: tr("Veuillez vous connecter.", "Please sign in.") }, { status: 401 })
      : NextResponse.json({ error: tr("Boutique introuvable", "Shop not found") }, { status: 404 });
  }

  const customerName = String(b.customerName || "").trim();
  if (!customerName) {
    return NextResponse.json({ error: tr("Veuillez saisir le nom du client.", "Please enter the customer's name.") }, { status: 400 });
  }
  let customerPhone = String(b.customerPhone || "").trim();
  if (customerPhone) {
    const norm = normalizePhone(customerPhone);
    if (!isValidPhone(norm)) {
      return NextResponse.json(
        { error: tr("Format de numéro de téléphone invalide (8 à 15 chiffres requis).", "Invalid phone number format (8 to 15 digits required).") },
        { status: 400 },
      );
    }
    customerPhone = norm;
  }
  const customerEmail = typeof b.customerEmail === "string" ? b.customerEmail.trim() : "";
  const paymentMethod = typeof b.paymentMethod === "string" ? b.paymentMethod.trim() : "";
  let note = String(b.note || "").trim();
  if (paymentMethod && !note.includes("[PAIEMENT:")) {
    note = `[PAIEMENT: ${paymentMethod}]\n${note}`.trim();
  }

  // Fees come from the vendor configuration, never from a client-supplied amount.
  // Legacy/manual callers that omit fulfillment continue to create pickup orders.
  const fulfillment = b.fulfillment ?? "pickup";
  if (fulfillment !== "pickup" && fulfillment !== "delivery") {
    return NextResponse.json({ error: tr("Mode de réception invalide.", "Invalid fulfilment method.") }, { status: 400 });
  }
  let deliveryFeeCents = 0;
  if (fulfillment === "delivery") {
    if (!vendor.deliveryEnabled) {
      return NextResponse.json({ error: tr("Cette boutique ne propose pas la livraison.", "This shop does not offer delivery.") }, { status: 400 });
    }
    const zones = parseDeliveryZones(vendor.deliveryZones, vendor.deliveryFeeCents);
    const requestedZone = typeof b.deliveryZone === "string" ? b.deliveryZone.trim() : "";
    const zone = requestedZone
      ? zones.find((z) => z.name.toLowerCase() === requestedZone.toLowerCase())
      : zones[0];
    if (requestedZone && !zone) {
      return NextResponse.json({ error: tr("Zone de livraison inconnue.", "Unknown delivery zone.") }, { status: 400 });
    }
    deliveryFeeCents = calculateDeliveryFee(vendor, zone?.name);
  }

  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (rawItems.length === 0) {
    return NextResponse.json({ error: tr("Ajoutez au moins un article.", "Add at least one item.") }, { status: 400 });
  }

  // Idempotency, before any work.
  //
  // The storefront mints one key per cart. If the buyer's connection dropped
  // after the order was written but before the response arrived, their retry
  // carries the same key and gets the SAME order back — rather than placing a
  // second one and taking a second unit off the shelf. This is the half that
  // makes the spinner fix safe: without it, telling the buyer "retry" is an
  // invitation to double-order.
  const idempotencyKey =
    typeof b.idempotencyKey === "string" && b.idempotencyKey.trim()
      ? b.idempotencyKey.trim().slice(0, 64)
      : null;
  if (idempotencyKey) {
    const already = await prisma.order.findUnique({
      where: { vendorId_idempotencyKey: { vendorId: vendor.id, idempotencyKey } },
      // The replay has to answer with the SAME shape as a fresh order. It used
      // to return only the id, and the client reads `data.totalCents` to show
      // the amount and to build the payment link — so a retry displayed an
      // empty total and reported a zero-value order to telemetry. The retry is
      // the path that exists for the buyer whose connection dropped; it cannot
      // be the path that shows them nothing.
      select: { id: true, totalCents: true, deliveryFeeCents: true },
    });
    if (already) {
      return NextResponse.json({
        ok: true,
        orderId: already.id,
        totalCents: already.totalCents,
        deliveryFeeCents: already.deliveryFeeCents,
        replay: true,
      });
    }
  }

  const ids = [...new Set(rawItems.map((i: { productId: unknown }) => String(i.productId)))];
  const products = await prisma.product.findMany({
    // `isActive` matters here: the public catalogue filters on it, so a
    // product the vendor has withdrawn disappears from the page — but a buyer
    // holding the older page could still order it, because this read did not.
    where: { id: { in: ids as string[] }, vendorId: vendor.id, isActive: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  const lineItems: {
    productId: string;
    productName: string;
    size: string;
    quantity: number;
    unitPriceCents: number;
  }[] = [];

  for (const it of rawItems) {
    const p = byId.get(String(it.productId));
    if (!p) {
      return NextResponse.json({ error: tr("Un article n'est plus disponible.", "An item is no longer available.") }, { status: 400 });
    }
    const qty = Math.max(1, Math.min(999, parseInt(String(it.qty ?? it.quantity ?? 1), 10) || 1));
    if (p.stock < qty) {
      return NextResponse.json(
        {
          error: tr(
            `Il ne reste que ${p.stock} « ${p.name} » en stock.`,
            `Only ${p.stock} of "${p.name}" left in stock.`,
          ),
        },
        { status: 409 },
      );
    }
    lineItems.push({
      productId: p.id,
      productName: p.name,
      size: String(it.size || ""),
      quantity: qty,
      unitPriceCents: p.priceCents,
    });
  }

  const totalCents = lineItems.reduce((s, li) => s + li.unitPriceCents * li.quantity, 0) + deliveryFeeCents;
  const vendorId = vendor.id;
  const isPreOrder = Boolean(b.isPreOrder);

  // Compute deposit for pre-orders. We use the in-memory `byId` snapshot so
  // depositPercent is consistent with the price quote we just collected.
  let depositCents = 0;
  if (isPreOrder) {
    for (const li of lineItems) {
      const p = byId.get(li.productId);
      if (p) depositCents += computeDeposit(p, li.quantity);
    }
  }
  const balanceDueAt = isPreOrder
    ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    : null;

  const order = await prisma.$transaction(async (tx) => {
    const created = await tx.order.create({
      data: {
        vendorId,
        customerName,
        customerPhone,
        note,
        source,
        status: "NEW",
        totalCents,
        deliveryFeeCents,
        isPreOrder,
        depositCents,
        balanceDueAt,
        paidCents: 0,
        sessionId: typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId.trim().slice(0, 128) : null,
        idempotencyKey,
        items: { create: lineItems },
      },
    });
    for (const li of lineItems) {
      // The DECREMENT is the stock check, not the read at the top of this
      // handler.
      //
      // That read happens before the transaction is even entered, so two
      // requests for the last unit both saw stock = 1, both passed the guard,
      // and both ran an unconditional decrement: stock went 1 -> 0 -> -1 and
      // two buyers each owned the same item. Moving the read inside the
      // transaction would NOT have fixed it — a plain SELECT takes no write
      // lock, so both would still read 1 before either wrote.
      //
      // Putting `stock: { gte: quantity }` in the WHERE makes the database
      // decide: the row is matched and decremented, or it is not matched at
      // all. The loser gets count = 0 and the whole transaction is rolled
      // back, order included, so nothing half-exists.
      const claim = await claimStock(tx, li.productId, li.quantity);
      if (!claim.claimed) {
        throw new OutOfStockError(li.productName);
      }
      // `updateMany` returns a count, not the row, so the post-value is read
      // back — safe now, because this transaction holds the write lock on it.
      const after = await tx.product.findUniqueOrThrow({ where: { id: li.productId } });
      // The row the atomic decrement returns is the post-value, read inside this
      // transaction. Landing on exactly zero after taking a positive number off
      // means this call crossed the boundary and no concurrent one could also
      // have — so the depletion is announced once, without a lock and without
      // trusting the pre-transaction snapshot in `byId`, which another order
      // could already have made stale.
      if (crossedToZero({ decrementedBy: li.quantity, stockAfter: after.stock })) {
        await enqueue(
          tx,
          stockDepleted(after, vendor, {
            orderId: created.id,
            previousStock: li.quantity,
          }),
        );
      }
    }

    // CRM upsert — denormalised aggregates kept in lockstep with the order
    // create. If the customer has a phone we wire the customerId back onto
    // the freshly-created order.
    const customerId = await upsertFromOrder(tx, vendorId, {
      customerName,
      customerPhone,
      customerEmail,
      totalCents,
    });
    if (customerId) {
      await tx.order.update({
        where: { id: created.id },
        data: { customerId },
      });
      if (created.sessionId) {
        await linkCartSessionToCustomer(tx, vendorId, created.sessionId, {
          customerId,
          customerPhone: customerPhone || null,
        }).catch(() => {});
      }
    }

    return created;
  }).catch((e) => {
    // Losing the race for the last unit is an ordinary outcome, not a server
    // fault: the shelf emptied between the buyer opening the page and tapping
    // Order. It gets the same 409 the pre-flight check returns, so the client
    // already knows how to show it.
    if (e instanceof OutOfStockError) {
      return { outOfStock: e.productName } as const;
    }
    // Two retries of the same cart arriving together both pass the read above
    // and both try to insert; the unique index lets exactly one through. The
    // loser is not an error — the order it wanted exists.
    if (idempotencyKey && typeof e === "object" && e !== null && "code" in e && e.code === "P2002") {
      // Only OUR constraint. `target` names the index, and the two providers
      // spell it differently — SQLite returns a string like
      // "Order.idempotencyKey", Postgres an array of column names — so both
      // shapes are checked. Without this, a unique violation on any other
      // column would be answered as a replay of an order that was never
      // written, and the real error would never reach the log.
      const target = (e as { meta?: { target?: unknown } }).meta?.target;
      const names = Array.isArray(target) ? target.join(",") : String(target ?? "");
      if (names.includes("idempotencyKey")) {
        return { duplicateKey: idempotencyKey } as const;
      }
    }
    throw e;
  });

  if ("duplicateKey" in order) {
    const existing = await prisma.order.findUnique({
      where: {
        vendorId_idempotencyKey: { vendorId: vendor.id, idempotencyKey: order.duplicateKey },
      },
      select: { id: true, totalCents: true, deliveryFeeCents: true },
    });
    if (existing) {
      return NextResponse.json({
        ok: true,
        orderId: existing.id,
        totalCents: existing.totalCents,
        deliveryFeeCents: existing.deliveryFeeCents,
        replay: true,
      });
    }
    return NextResponse.json(
      { error: tr("Impossible de passer la commande.", "Could not place the order.") },
      { status: 500 },
    );
  }

  if ("outOfStock" in order) {
    return NextResponse.json(
      {
        error: tr(
          `« ${order.outOfStock} » vient d'être épuisé. Votre commande n'a pas été enregistrée.`,
          `"${order.outOfStock}" has just sold out. Your order was not placed.`,
        ),
      },
      { status: 409 },
    );
  }

  // Buyer email confirmation (if email provided)
  if (customerEmail && customerEmail.includes("@")) {
    try {
      const origin = publicOrigin(req);
      const payUrl = `${origin}/pay/${order.id}`;
      const emailTemplate = buyerOrderConfirmationEmail({
        orderId: order.id,
        shopName: vendor.shopName,
        customerName,
        items: lineItems.map((li) => ({
          name: li.productName,
          quantity: li.quantity,
          unitPrice: formatMoney(li.unitPriceCents, vendor?.currency || "XOF"),
          size: li.size,
        })),
        total: formatMoney(totalCents, vendor?.currency || "XOF"),
        payUrl,
        vendorWhatsApp: vendor.whatsappNumber || vendor.phone || undefined,
      });

      await sendEmail({
        vendorId: vendor.id,
        to: customerEmail,
        subject: emailTemplate.subject,
        html: emailTemplate.html,
        text: emailTemplate.text,
        template: "buyer_order_confirmation",
      });
    } catch (e) {
      logger.error("order.buyer_email_failed", { orderId: order.id, error: String(e) });
    }
  }

  // Send order summary + payment details via WhatsApp Cloud API if customerPhone provided
  if (customerPhone) {
    try {
      const origin = resolveRequestOrigin(req.headers, req.url);
      const payUrl = `${origin}/pay/${order.id}`;
      const amountFormatted = formatMoney(totalCents, vendor.currency || "XOF");
      const itemsText = lineItems
        .map((li) => `• ${li.quantity}× ${li.productName}${li.size ? ` (${li.size})` : ""}`)
        .join("\n");
      const isCod = paymentMethod === "cash";

      await sendWhatsApp({
        vendorId: vendor.id,
        to: customerPhone,
        orderId: order.id,
        body: isCod
          ? `🛍️ *Commande enregistrée chez ${vendor.shopName} !*\n\n` +
            `Réf : *#${order.id.slice(-6).toUpperCase()}*\n` +
            `${itemsText}\n\n` +
            `💰 Total à régler à la livraison : *${amountFormatted}*\n` +
            `💵 Mode choisi : *Paiement à la livraison*\n\n` +
            `👉 Suivi de commande (ou payer en ligne via FedaPay) :\n${payUrl}`
          : `🛍️ *Commande enregistrée chez ${vendor.shopName} !*\n\n` +
            `Réf : *#${order.id.slice(-6).toUpperCase()}*\n` +
            `${itemsText}\n\n` +
            `💰 Total : *${amountFormatted}*\n\n` +
            `👉 *Lien de paiement sécurisé FedaPay (T-Money, Flooz, Mobile Money & Carte) :*\n${payUrl}`,
      });
    } catch (e) {
      logger.error("order.buyer_whatsapp_failed", { orderId: order.id, error: String(e) });
    }
  }

  // Post-commit side effects — record affiliate attribution + capture an
  // unpaid balance as a receivable. We run these outside the transaction so
  // a failure here does not roll back the order.
  if (typeof b.affiliateCode === "string" && b.affiliateCode.trim()) {
    try {
      await affiliate.recordAttribution(order.id, b.affiliateCode);
    } catch (e) {
      logger.error("order.affiliate_attribution_failed", {
        orderId: order.id,
        error: String(e),
      });
    }
  }

  // CTWA last-touch attribution — credits the campaign if this phone clicked a
  // trackable link and started a WhatsApp chat before checking out on the web.
  if (customerPhone) {
    try {
      await attributeOrder({ orderId: order.id, vendorId, phone: customerPhone, revenueCents: totalCents });
    } catch (e) {
      logger.error("order.campaign_attribution_failed", { orderId: order.id, error: String(e) });
    }
  }

  // Receivable for the open balance, if any. We treat an order as unpaid if
  // paidCents < totalCents AND no PaymentIntent has succeeded yet (a fresh
  // order has neither).
  const paidCents = order.paidCents ?? 0;
  if (paidCents < totalCents) {
    const succeededIntent = await prisma.paymentIntent.findFirst({
      where: { orderId: order.id, status: "succeeded" },
      select: { id: true },
    });
    if (!succeededIntent) {
      try {
        await createForUnpaidOrder(prisma, vendorId, order.id, {
          amountCents: totalCents - paidCents,
          note: "Auto-created from unpaid order",
        });
      } catch (e) {
        logger.error("order.receivable_create_failed", {
          orderId: order.id,
          error: String(e),
        });
      }
    }
  }

  // Non-blocking sync to Soko CRM (WCRM port 4000)
  try {
    const sokoUrl = (process.env.SOKO_API_URL || "http://localhost:4000").replace(/\/$/, "");
    const syncSecret = (process.env.SOKO_SYNC_SECRET || "").trim();
    if (syncSecret) void fetch(`${sokoUrl}/api/integrations/japora-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${syncSecret}` },
      body: JSON.stringify({
        orderId: order.id,
        shopSlug: vendor.shopSlug,
        shopName: vendor.shopName,
        vendorEmail: vendor.email,
        vendorPhone: vendor.whatsappNumber || vendor.phone,
        customerName,
        customerPhone,
        customerEmail,
        totalCents,
        currency: vendor.currency || "XOF",
        note,
        paymentMethod: paymentMethod || undefined,
        items: lineItems.map((li) => ({
          name: li.productName,
          quantity: li.quantity,
          size: li.size,
          unitPriceCents: li.unitPriceCents,
        })),
      }),
    }).catch(() => {
      // Soko service might be offline or running standalone; continue smoothly
    });
  } catch {
    // ignore
  }

  kickDrain();
  return NextResponse.json({ ok: true, orderId: order.id, totalCents, deliveryFeeCents });
}
