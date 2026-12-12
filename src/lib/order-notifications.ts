import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatMoney, digitsOnly, UNDELIVERED_STATUSES } from "@/lib/utils";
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
 * The replay guard matches on the RECIPIENT, not on the message body. Body
 * matching looked fine and was not: a template send stores its body as
 * `[template:<name>]`, which starts with no prefix we would recognise, so
 * every webhook redelivery sent another billed template to both parties. And
 * a refusal keeps the original text, so it DID match — one refusal suppressed
 * that order's receipt for good, including after the merchant registered the
 * template that would have delivered it.
 *
 * A refusal is therefore not "handled": `skipped` rows are excluded here, so
 * the receipt is attempted again once a template exists. The gateway updates
 * its skip row in place rather than inserting another, so retrying costs one
 * row per recipient per order, not one per redelivery.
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
      where: { orderId, direction: "OUT", status: { notIn: [...UNDELIVERED_STATUSES] } },
      select: { contact: true },
    });
    const alreadyTold = (phone: string) => {
      const target = digitsOnly(phone);
      return !!target && sent.some((m) => digitsOnly(m.contact) === target);
    };

    const ref = `#${order.id.slice(-6).toUpperCase()}`;
    const amount = formatMoney(order.totalCents, order.vendor.currency || "XOF");
    const method = via ? ` via ${via}` : "";

    const buyer = order.customerPhone.replace(/\D/g, "");
    if (buyer && !alreadyTold(buyer)) {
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
    if (vendorPhone && vendorPhone !== buyer && !alreadyTold(vendorPhone)) {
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
