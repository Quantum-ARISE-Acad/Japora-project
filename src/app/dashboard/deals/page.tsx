import { requireVendor } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { parseWhatsAppAssistantConfig } from "@/lib/whatsapp-config";
import DealsManagerClient from "./DealsManagerClient";

export default async function DealsPage() {
  const vendor = await requireVendor();
  const activeProducts = await prisma.product.findMany({
    where: { vendorId: vendor.id, isActive: true },
    orderBy: [{ stock: "desc" }, { createdAt: "desc" }],
    take: 150,
    select: { id: true, name: true, priceCents: true, stock: true },
  });

  const waConfig = parseWhatsAppAssistantConfig(vendor.uiPrefs);

  return (
    <DealsManagerClient
      shopName={vendor.shopName}
      shopSlug={vendor.shopSlug}
      currency={vendor.currency}
      products={activeProducts}
      initialDealsEnabled={waConfig.dealsEnabled}
      initialAllowBuyerPriceOffer={waConfig.allowBuyerPriceOffer}
      initialQuickDiscounts={waConfig.dealQuickDiscounts}
      initialCustomDeals={waConfig.customDeals}
    />
  );
}

