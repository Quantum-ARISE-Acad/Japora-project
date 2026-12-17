import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { placeDealOrder } from "@/lib/bot";
import { parseWhatsAppAssistantConfig } from "@/lib/whatsapp-config";
import { getServerTr } from "@/lib/public-locale";

/**
 * Public endpoint allowing a customer from the Shop AI Assistant to submit a
 * Deal Proposal (price negotiation) that goes directly to the vendor's Dashboard
 * (/dashboard/orders) for validation.
 */
export async function POST(req: NextRequest) {
  const tr = await getServerTr();
  try {
    const body = await req.json().catch(() => ({}));
    const shopSlug = String(body.shopSlug || "").trim();
    const productId = String(body.productId || "").trim();
    const customerName = String(body.customerName || "Client Boutique").trim();
    const customerPhone = String(body.customerPhone || "").trim();
    const proposedPrice = Number(body.proposedPrice);
    const quantity = Math.max(1, parseInt(String(body.quantity || "1"), 10) || 1);
    const customNote = String(body.note || "").trim();

    if (!shopSlug || !productId || !Number.isFinite(proposedPrice) || proposedPrice <= 0) {
      return NextResponse.json(
        { error: tr("Veuillez sélectionner un produit et indiquer votre prix proposé.", "Please select a product and enter your offered price.") },
        { status: 400 },
      );
    }

    const vendor = await prisma.vendor.findUnique({
      where: { shopSlug },
      select: { id: true, shopName: true, currency: true, uiPrefs: true },
    });
    if (!vendor) {
      return NextResponse.json({ error: tr("Boutique introuvable.", "Shop not found.") }, { status: 404 });
    }

    const waConfig = parseWhatsAppAssistantConfig(vendor.uiPrefs);
    if (!waConfig.dealsEnabled) {
      return NextResponse.json(
        {
          error: tr(
            "Cette boutique applique des prix fixes et n'accepte pas de propositions de deal.",
            "This shop has fixed prices and does not accept deal proposals.",
          ),
        },
        { status: 400 },
      );
    }

    const product = await prisma.product.findFirst({
      where: { id: productId, vendorId: vendor.id, isActive: true },
    });
    if (!product) {
      return NextResponse.json({ error: tr("Produit introuvable dans cette boutique.", "Product not found in this shop.") }, { status: 404 });
    }

    const proposedTotalCents = Math.round(proposedPrice * 100);
    const matchedSellerDeal = (waConfig.customDeals || []).find(
      (d) =>
        d.active &&
        d.productId === product.id &&
        d.quantity === quantity &&
        Math.round(d.dealPriceMajor * 100) <= proposedTotalCents,
    );

    if (!waConfig.allowBuyerPriceOffer && !matchedSellerDeal) {
      return NextResponse.json(
        {
          error: tr(
            "Cette boutique accepte uniquement les offres spéciales qu'elle a définies.",
            "This shop only accepts the official deals defined by the shop owner.",
          ),
        },
        { status: 400 },
      );
    }

    const dealNote = matchedSellerDeal
      ? `[Deal boutique: ${matchedSellerDeal.title}]${customNote ? ` ${customNote}` : ""}`
      : customNote;

    const { orderId, refCode, botReply } = await placeDealOrder({
      vendorId: vendor.id,
      fromPhone: customerPhone,
      customerName,
      product,
      proposedTotalCents,
      currency: vendor.currency,
      shopName: vendor.shopName,
      quantity,
      customNote: dealNote,
      accepted: Boolean(matchedSellerDeal),
    });

    return NextResponse.json({
      ok: true,
      orderId,
      refCode,
      message: botReply.reply,
    });
  } catch (e) {
    console.error("Deal creation error:", e);
    return NextResponse.json(
      { error: tr("Erreur lors de l'envoi de votre proposition de deal.", "Error while sending your deal offer.") },
      { status: 500 },
    );
  }
}

