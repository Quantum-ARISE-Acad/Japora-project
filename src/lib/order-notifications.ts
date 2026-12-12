import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatMoney } from "@/lib/utils";
import { sendToBuyer } from "@/lib/whatsapp";

const BUYER_PREFIX = "✅ *Paiement reçu";
const VENDOR_PREFIX = "💰 *Commande payée";

/**
 * WhatsApp receipts once an order is fully paid: one to the buyer, one to the
 * vendor. Never throws — a WhatsApp failure must not fail the payment callback.
 * Skips a recipient already notified for this order, so a provider retrying
 * its webhook (or two settlement paths) does not send duplicates.
 *
 * Both go through `sendToBuyer`, because this is the send most likely to land
 * outside the 24-hour window: a buyer who ordered yesterday and paid today by
 * link has not written since. As raw free-form text that receipt came back
 * 131047 and nobody saw it. As a utility message it goes free-form when the
 * window is open and falls back to an approved template when it is not.
 *
 * A send the gateway refuses is recorded with status `skipped`, which the
 * dedupe below counts as handled: one visible refusal and a diagnostic for the
 * merchant, rather than a receipt re-attempted on every webhook redelivery.
 */
export async function notifyOrderPaid(orderId: string, via?: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        vendorId: true,
        customerName: true,
        customerPhone: true,
        totalCents: true,
        vendor: { select: { shopName: true, currency: true, whatsappNumber: true, phone: true } },
      },
    });
    if (!order) return;

    const sent = await prisma.whatsAppMessage.findMany({
      where: { orderId, direction: "OUT", status: { not: "failed" } },
      select: { body: true },
    });
    const already = (prefix: string) => sent.some((m) => m.body.startsWith(prefix));

    const ref = `#${order.id.slice(-6).toUpperCase()}`;
    const amount = formatMoney(order.totalCents, order.vendor.currency || "XOF");
    const method = via ? ` via ${via}` : "";

    const buyer = order.customerPhone.replace(/\D/g, "");
    if (buyer && !already(BUYER_PREFIX)) {
      await sendToBuyer({
        vendorId: order.vendorId,
        to: buyer,
        orderId,
        category: "utility",
        purpose: "payment_received_buyer",
        body:
          `${BUYER_PREFIX} !*\n\n` +
          `Boutique : *${order.vendor.shopName}*\n` +
          `Commande : *${ref}*\n` +
          `Montant payé : *${amount}*${method}\n\n` +
          `Merci ! Le vendeur prépare votre commande.`,
      });
    }

    const vendorPhone = (order.vendor.whatsappNumber || order.vendor.phone || "").replace(/\D/g, "");
    if (vendorPhone && !already(VENDOR_PREFIX)) {
      await sendToBuyer({
        vendorId: order.vendorId,
        to: vendorPhone,
        orderId,
        category: "utility",
        purpose: "payment_received_vendor",
        body:
          `${VENDOR_PREFIX} !*\n\n` +
          `Commande : *${ref}*\n` +
          `Client : ${order.customerName}${buyer ? ` (${buyer})` : ""}\n` +
          `Montant : *${amount}*${method}\n\n` +
          `Vous pouvez préparer et livrer la commande.`,
      });
    }
  } catch (e) {
    logger.error("order.paid_whatsapp_failed", { orderId, error: String(e) });
  }
}
