/**
 * Japora — one-shot import from a vendor's existing WhatsApp Business catalog.
 *
 * Vendors often already maintain a product catalog inside the Meta Business
 * Manager. Rather than asking them to re-key every SKU, we hit the Graph API,
 * iterate the catalogs attached to their business account, and upsert each
 * product into our Product table. Duplicates are skipped by `name` per vendor
 * (the Graph API doesn't give us a stable cross-system ID we want to store).
 *
 * Returns `{ ok: false, error }` if credentials are missing so the caller can
 * surface a friendly "Connect WhatsApp Business first" message.
 */
import { prisma } from "./db";
import { parsePriceToCents } from "./utils";
import { logger } from "./logger";
import { enqueue, kickDrain } from "./bus";
import { becamePublished, productPublished } from "./catalog-events";
import { parseWhatsAppAssistantConfig } from "./whatsapp-config";

const GRAPH_VERSION = "v21.0";

type GraphCatalog = {
  id: string;
  name?: string;
};

type GraphProduct = {
  id?: string;
  name?: string;
  description?: string;
  price?: string; // Graph returns "1000 NGN"
  image_url?: string;
  retailer_id?: string;
  availability?: string;
};

type ImportResult =
  | { ok: true; count: number; skipped: number }
  | { ok: false; error: string };

/**
 * Parse Graph's "1000 NGN" / "12.50 USD" / "1500" price string into integer
 * cents. Graph is not consistent across regions so we fall back to 0 instead
 * of throwing — a product with no price is still useful to import.
 *
 * It had its own copy of the separator handling, with the same fault: it
 * deleted commas, so a catalogue priced "1500,50 XOF" imported at a hundred
 * times its value. The parsing now lives in one place, `parsePriceToCents`,
 * which tells a decimal comma from a thousands comma by its grouping. All this
 * needs to do is find the number inside Graph's string.
 */
function parseGraphPriceToCents(raw: string | undefined): number {
  if (!raw) return 0;
  // The number may be grouped with spaces or non-breaking spaces, which is the
  // usual French thousands marker — and Graph sends exactly that. Matching
  // `[\d.,]+` stopped at the first space, so "1 500 XOF" read as "1" and
  // imported at 100 centimes: a 1500-fold undercharge, which is the same class
  // of fault as the overcharge below it and just as quiet.
  //
  // The currency code is stripped first so its letters cannot be mistaken for
  // part of the number, then the separators are left to `parsePriceToCents`.
  const match = raw.match(/[\d][\d.,\u00a0\u202f ]*/);
  if (!match) return 0;
  return parsePriceToCents(match[0]);
}

export async function importFromWhatsAppCatalog(
  vendorId: string,
): Promise<ImportResult> {
  // Read once, not per product: `catalog.product.published` carries the
  // storefront link and the currency, and both live on the vendor.
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, shopSlug: true, currency: true, category: true, uiPrefs: true },
  });
  if (!vendor) {
    logger.warn("wa_catalog.import_unknown_vendor", { vendorId });
    return { ok: false, error: "Unknown vendor." };
  }

  const waCfg = parseWhatsAppAssistantConfig(vendor.uiPrefs);
  const token = waCfg.whatsappAccessToken.trim();
  const businessAccountId = waCfg.whatsappBusinessAccountId.trim();

  if (!token || !businessAccountId) {
    logger.info("wa_catalog.import_skipped_no_credentials", { vendorId });
    return {
      ok: false,
      error:
        "Identifiants WhatsApp Business non configurés. Renseignez votre Access Token et votre WABA ID dans l'onglet Assistant WhatsApp.",
    };
  }

  try {
    const catalogsRes = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${businessAccountId}/product_catalogs`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!catalogsRes.ok) {
      const text = await catalogsRes.text();
      logger.error("wa_catalog.list_failed", {
        vendorId,
        status: catalogsRes.status,
        body: text.slice(0, 500),
      });
      return {
        ok: false,
        error: `Could not list WhatsApp catalogs (${catalogsRes.status}).`,
      };
    }
    const catalogsBody = (await catalogsRes.json()) as { data?: GraphCatalog[] };
    const catalogs = catalogsBody.data ?? [];

    let imported = 0;
    let skipped = 0;

    for (const catalog of catalogs) {
      const productsRes = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${catalog.id}/products`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!productsRes.ok) {
        logger.warn("wa_catalog.products_fetch_failed", {
          vendorId,
          catalogId: catalog.id,
          status: productsRes.status,
        });
        continue;
      }
      const productsBody = (await productsRes.json()) as {
        data?: GraphProduct[];
      };
      const products = productsBody.data ?? [];

      for (const p of products) {
        const name = (p.name || "").trim();
        if (!name) {
          skipped++;
          continue;
        }
        const existing = await prisma.product.findFirst({
          where: { vendorId, name },
          select: { id: true },
        });
        if (existing) {
          skipped++;
          continue;
        }
        // Same rule as the dashboard's own create: an imported row that lands
        // active is publicly visible, and a row imported as out of stock lands
        // inactive and announces nothing until the merchant turns it on.
        await prisma.$transaction(async (tx) => {
          const created = await tx.product.create({
            data: {
              vendorId,
              name,
              description: (p.description || "").trim(),
              priceCents: parseGraphPriceToCents(p.price),
              imageUrl: (p.image_url || "").trim(),
              isActive: (p.availability ?? "in stock") !== "out of stock",
            },
          });
          if (becamePublished(null, created)) {
            await enqueue(tx, productPublished(created, vendor));
          }
        });
        imported++;
      }
    }

    logger.info("wa_catalog.import_complete", {
      vendorId,
      imported,
      skipped,
      catalogCount: catalogs.length,
    });

    if (imported) kickDrain();
    return { ok: true, count: imported, skipped };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    logger.error("wa_catalog.import_error", { vendorId, error });
    return { ok: false, error };
  }
}
