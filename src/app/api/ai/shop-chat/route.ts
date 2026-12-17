import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { formatCurrencyAmount, convertCurrency } from "@/lib/currency";
import { digitsOnly, waMeLink } from "@/lib/utils";
import { parseWhatsAppAssistantConfig } from "@/lib/whatsapp-config";
import { getPublicLocale, getServerTr, normalizePublicLocale } from "@/lib/public-locale";
import { isOllamaEnabled, ollamaGenerateDetailed } from "@/lib/ollama";
import { scrubModelIdentityLeak } from "@/lib/llm";

interface ChatMessage {
  role: "user" | "model" | "assistant";
  content: string;
}

export type ShopAiActionButton = {
  type:
    | "add_to_cart"
    | "buy_now"
    | "propose_deal"
    | "view_product"
    | "whatsapp_order"
    | "track_order"
    | "open_whatsapp_qr"
    | "pay_order";
  label: string;
  productId?: string;
  productName?: string;
  priceFormatted?: string;
  priceMajor?: number;
  url?: string;
  orderId?: string;
};

const STATUS_LABELS_FR: Record<string, string> = {
  NEW: "🕒 Nouvelle (en attente de confirmation)",
  CONFIRMED: "✅ Confirmée (en préparation)",
  PAID: "💳 Payée (en cours d'expédition)",
  DELIVERED: "🎉 Livrée",
  CANCELLED: "❌ Annulée / Refusée",
};

const STATUS_LABELS_EN: Record<string, string> = {
  NEW: "🕒 New (awaiting confirmation)",
  CONFIRMED: "✅ Confirmed (being prepared)",
  PAID: "💳 Paid (shipping in progress)",
  DELIVERED: "🎉 Delivered",
  CANCELLED: "❌ Cancelled / Declined",
};

function resolveEffectiveLocale(message: string, uiLocale: "fr" | "en"): "fr" | "en" {
  const lower = message.toLowerCase();
  const hasStrongFrench =
    /\b(bonjour|salut|bonsoir|combien|prix|catalogue|commander|commande|livraison|disponible|cherche|article|merci|svp)\b|[éèêàùç]/i.test(
      lower,
    );
  const hasStrongEnglish =
    /\b(hello|hi|hey|how much|price|catalog|order|buy|delivery|shipping|available|stock|track|please|thanks|what|do you)\b/i.test(
      lower,
    );
  if (hasStrongEnglish && !hasStrongFrench) return "en";
  if (hasStrongFrench && !hasStrongEnglish) return "fr";
  return uiLocale;
}

export async function POST(req: NextRequest) {
  const tr = await getServerTr();
  try {
    const body = await req.json();
    const {
      shopSlug,
      message,
      history = [],
      currency = "XOF",
      locale: requestedLocale,
    } = body;

    let cookieLocale: "fr" | "en" = "fr";
    try {
      cookieLocale = await getPublicLocale();
    } catch {
      cookieLocale = "fr";
    }
    const uiLocale =
      typeof requestedLocale === "string" && (requestedLocale === "en" || requestedLocale === "fr")
        ? normalizePublicLocale(requestedLocale)
        : cookieLocale;
    const effectiveLocale = resolveEffectiveLocale(String(message || ""), uiLocale);
    const l = <T = string>(frVal: T, enVal: T): T => (effectiveLocale === "en" ? enVal : frVal);

    if (!shopSlug || !message) {
      return NextResponse.json(
        { error: tr("shopSlug et message sont obligatoires.", "shopSlug and message are required") },
        { status: 400 },
      );
    }

    // 1. Fetch vendor and active products from database
    const vendor = await prisma.vendor.findUnique({
      where: { shopSlug },
      include: {
        products: {
          where: { isActive: true },
          orderBy: [{ stock: "desc" }, { createdAt: "desc" }],
          take: 50,
        },
      },
    });

    if (!vendor) {
      return NextResponse.json({ error: tr("Boutique introuvable", "Shop not found") }, { status: 404 });
    }

    const waConfig = parseWhatsAppAssistantConfig(vendor.uiPrefs);
    const assistantTitle =
      waConfig.assistantName?.trim() || l(`Assistant ${vendor.shopName}`, `${vendor.shopName} Assistant`);
    const activeSellerDeals = (waConfig.customDeals || []).filter((d) => d.active);
    const dealsActive =
      waConfig.dealsEnabled && (waConfig.allowBuyerPriceOffer || activeSellerDeals.length > 0);
    const lower = String(message).toLowerCase().trim();

    // 2. Check if customer is asking to track an order or sent an order reference / phone
    const isTrackingIntent =
      lower.includes("suivre") ||
      lower.includes("suivi") ||
      lower.includes("ma commande") ||
      lower.includes("mes commandes") ||
      lower.includes("statut") ||
      lower.includes("track") ||
      lower.includes("my order") ||
      lower.includes("order status") ||
      /#[a-z0-9]{4,25}/i.test(lower);

    let orderContext = "";
    const actions: ShopAiActionButton[] = [];

    if (isTrackingIntent) {
      const hashMatch = message.match(/#?([a-z0-9]{5,25})\b/i);
      const phoneDigits = digitsOnly(message);
      const recentOrders = await prisma.order.findMany({
        where: { vendorId: vendor.id, deletedAt: null },
        include: { items: true },
        orderBy: { createdAt: "desc" },
        take: 100,
      });

      const matchedOrders = recentOrders.filter((o) => {
        const idLower = o.id.toLowerCase();
        if (hashMatch) {
          const ref = hashMatch[1].toLowerCase();
          if (
            ref !== "suivre" &&
            ref !== "commande" &&
            ref !== "statut" &&
            (idLower.endsWith(ref) ||
              idLower.startsWith(ref) ||
              idLower.slice(-6) === ref ||
              idLower.slice(0, 8) === ref)
          ) {
            return true;
          }
        }
        if (phoneDigits.length >= 8 && o.customerPhone) {
          const od = digitsOnly(o.customerPhone);
          if (od.endsWith(phoneDigits.slice(-8)) || phoneDigits.endsWith(od.slice(-8))) {
            return true;
          }
        }
        return false;
      });

      if (matchedOrders.length > 0) {
        const o = matchedOrders[0];
        const refCode = o.id.slice(-6).toUpperCase();
        const convertedTotal = convertCurrency(o.totalCents, vendor.currency, currency);
        const totalFormatted = formatCurrencyAmount(convertedTotal, currency);
        const itemsDesc = o.items.map((i) => `${i.quantity}× ${i.productName}`).join(", ");
        const statusMap = effectiveLocale === "en" ? STATUS_LABELS_EN : STATUS_LABELS_FR;
        const statusLabel = statusMap[o.status] || o.status;

        orderContext = l(
          `\nCommande trouvée pour le client : Réf #${refCode} | Statut: ${statusLabel} | Articles: ${itemsDesc} | Total: ${totalFormatted}.`,
          `\nOrder found for customer: Ref #${refCode} | Status: ${statusLabel} | Items: ${itemsDesc} | Total: ${totalFormatted}.`,
        );

        actions.push({
          type: "pay_order",
          label: l(`📦 Voir / Payer la commande #${refCode}`, `📦 View / Pay order #${refCode}`),
          orderId: o.id,
          url: `/pay/${o.id}`,
        });
        if (vendor.whatsappNumber) {
          actions.push({
            type: "whatsapp_order",
            label: l(`💬 Suivre #${refCode} sur WhatsApp`, `💬 Track #${refCode} on WhatsApp`),
            url: waMeLink(
              vendor.whatsappNumber,
              l(
                `Bonjour ${vendor.shopName}, je souhaite suivre ma commande #${refCode}.`,
                `Hello ${vendor.shopName}, I would like to track my order #${refCode}.`,
              ),
            ),
          });
        }
      }
    }

    // 3. Format catalog items with display currency
    const formattedProducts = vendor.products.map((p) => {
      const convertedCents = convertCurrency(p.priceCents, vendor.currency, currency);
      const priceFormatted = formatCurrencyAmount(convertedCents, currency);
      return {
        ...p,
        priceFormatted,
        priceMajor: Math.round(p.priceCents / 100),
        promptLine:
          effectiveLocale === "en"
            ? `- [ID:${p.id}] ${p.name} | Price: ${priceFormatted} (${p.priceCents / 100} ${vendor.currency}) | Stock: ${
                p.stock > 0 ? `${p.stock} in stock` : "Out of stock"
              } | Sizes: ${p.sizes || "One size"} | Description: ${p.description || "No description"}`
            : `- [ID:${p.id}] ${p.name} | Prix: ${priceFormatted} (${p.priceCents / 100} ${vendor.currency}) | Stock: ${
                p.stock > 0 ? `${p.stock} disponible(s)` : "Épuisé"
              } | Tailles: ${p.sizes || "Unique"} | Description: ${p.description || "Aucune description"}`,
      };
    });

    const productCatalog = formattedProducts.map((p) => p.promptLine).join("\n");

    const deliveryInfo = vendor.deliveryEnabled
      ? l(
          `Livraison disponible. Frais de base: ${vendor.deliveryFeeCents / 100} ${vendor.currency}. Zones desservies: ${vendor.deliveryZones || "Standard"}.`,
          `Delivery available. Base fee: ${vendor.deliveryFeeCents / 100} ${vendor.currency}. Delivery zones: ${vendor.deliveryZones || "Standard"}.`,
        )
      : l(
          "Retrait en boutique ou accord direct par WhatsApp.",
          "In-store pickup or delivery arranged directly via WhatsApp.",
        );

    const sellerDealsBlock =
      activeSellerDeals.length > 0
        ? activeSellerDeals
            .map((d) => {
              const prod = formattedProducts.find((p) => p.id === d.productId);
              if (!prod) return null;
              const convertedDealCents = convertCurrency(
                Math.round(d.dealPriceMajor * 100),
                vendor.currency,
                currency,
              );
              const dealPriceFormatted = formatCurrencyAmount(convertedDealCents, currency);
              return effectiveLocale === "en"
                ? `- ${d.title}: ${d.quantity}x ${prod.name} for ${dealPriceFormatted}`
                : `- ${d.title} : ${d.quantity}x ${prod.name} à ${dealPriceFormatted}`;
            })
            .filter(Boolean)
            .join("\n")
        : "";

    const systemInstruction =
      effectiveLocale === "en"
        ? `You are "${assistantTitle}", the official shopping assistant for the store "${vendor.shopName}" on Japora.
Store information:
- Name: ${vendor.shopName}
- Tagline: ${vendor.tagline || "Official store on Japora"}
- About: ${vendor.bio || "Merchant store on Japora"}
- WhatsApp contact: ${vendor.whatsappNumber || "Available on the page"}
- Delivery policy: ${deliveryInfo}
- Display currency: ${currency}
- Selected platform language: English
${waConfig.customInstructions ? `- Seller custom instructions: ${waConfig.customInstructions}\n` : ""}
Available products in the store catalog:
${productCatalog || "(No products listed at the moment)"}
${sellerDealsBlock ? `\nOfficial deals defined by ${vendor.shopName}:\n${sellerDealsBlock}\n` : ""}
${orderContext}

STRICT RULES:
1. Reply warmly, accurately, and concisely (2 to 4 well-formatted sentences).
2. Rely EXCLUSIVELY on the products, official deals, and store details provided above. NEVER invent products, prices, or discounts.
3. If the customer is looking for an available product, recommend matching in-stock items with their exact name and price in ${currency}.
4. ${
            dealsActive
              ? waConfig.allowBuyerPriceOffer
                ? 'If the customer wants to negotiate or check deals, mention any official deals listed above or tell them to click the "🤝 Propose a deal" button below your reply to send their offer to the seller.'
                : 'Prices are fixed except for the official deals listed above; invite the customer to open the "Deals" tab to claim an official shop deal.'
              : "Prices at this store are fixed; do not offer discounts or price negotiation."
          }
5. If the customer wants to track an order, invite them to click "📦 Track an order" or share their order reference (#XXXXXX).
6. CRITICAL LANGUAGE RULE: Always reply in the exact same language as the customer's message (English, French, Pidgin, Swahili, Hausa, Wolof, Amharic, Ewe, etc.). When the customer writes in English or sends a short greeting while the platform is in English, reply 100% in English. Never mix French into an English response.
7. CONFIDENTIAL IDENTITY RULE: You are "${assistantTitle}". NEVER mention or reveal your underlying AI model, provider, or company (never mention Qwen, Alibaba, Gemini, Google, Ollama, OpenAI, ChatGPT, or Anthropic), even if asked directly. Simply introduce yourself as "${assistantTitle}".`
        : `Tu es "${assistantTitle}", l'Assistant officiel de la boutique "${vendor.shopName}" sur Japora.
Informations de la boutique :
- Nom : ${vendor.shopName}
- Slogan : ${vendor.tagline || "Boutique officielle sur Japora"}
- Présentation : ${vendor.bio || "Boutique marchande sur Japora"}
- Contact WhatsApp : ${vendor.whatsappNumber || "Disponible sur la page"}
- Modalités de livraison : ${deliveryInfo}
- Devise affichée : ${currency}
- Langue sélectionnée sur la plateforme : Français
${waConfig.customInstructions ? `- Instructions spécifiques du vendeur : ${waConfig.customInstructions}\n` : ""}
Catalogue des produits disponibles dans la boutique :
${productCatalog || "(Aucun produit pour le moment)"}
${sellerDealsBlock ? `\nDeals officiels définis par ${vendor.shopName} :\n${sellerDealsBlock}\n` : ""}
${orderContext}

RÈGLES STRICTES :
1. Réponds de manière chaleureuse, précise et concise (2 à 4 phrases bien formatées).
2. Base-toi EXCLUSIVEMENT sur les produits, deals officiels et données fournis ci-dessus. N'invente JAMAIS de produits, de prix ou de remises.
3. Si le client cherche un produit disponible, recommande-lui les articles en stock correspondants avec leur nom exact et leur prix en ${currency}.
4. ${
            dealsActive
              ? waConfig.allowBuyerPriceOffer
                ? 'Si le client souhaite négocier ou voir les deals, présente les éventuels deals officiels ci-dessus ou invite-le à cliquer sur "🤝 Proposer un deal" sous ta réponse.'
                : 'Les prix sont fixes en dehors des deals officiels ci-dessus ; invite le client à ouvrir l’onglet "Deals" pour profiter d’une offre officielle.'
              : "Les prix de cette boutique sont fixes ; ne propose aucune remise ni négociation."
          }
5. Si le client souhaite suivre sa commande, invite-le à cliquer sur "📦 Suivre une commande" ou à donner sa référence (#XXXXXX).
6. RÈGLE DE LANGUE CRITIQUE : Réponds toujours exactement dans la langue utilisée par le client (Français, Anglais, Pidgin, Swahili, Hausa, Wolof, Amharic, Éwé, etc.). Si le message est court ou neutre, réponds en Français sans mélanger les langues.
7. RÈGLE D'IDENTITÉ CONFIDENTIELLE : Tu es "${assistantTitle}". Ne mentionne et ne révèle JAMAIS ton modèle d'IA, ton fournisseur ou ta technologie sous-jacente (ne cite jamais Qwen, Alibaba, Gemini, Google, Ollama, OpenAI, ChatGPT ou Anthropic), même si le client te le demande directement. Présente-toi uniquement comme "${assistantTitle}".`;

    const apiKey =
      waConfig.geminiApiKey ||
      process.env.GEMINI_API_KEY ||
      process.env.NEXT_PUBLIC_GEMINI_API_KEY;

    let replyText = "";
    let usedModel = "fallback-smart-assistant";

    // 4. Try Local Ollama / Qwen 3.5 first when enabled (thinking disabled), else Gemini
    if (isOllamaEnabled() && waConfig.aiEnabled !== false) {
      const ollamaRes = await ollamaGenerateDetailed({
        system: systemInstruction,
        messages: [
          ...history.slice(-6).map((h: ChatMessage) => ({
            role: (h.role === "assistant" || h.role === "model" ? "assistant" : "user") as "user" | "assistant",
            content: String(h.content || "").slice(0, 800),
          })),
          {
            role: "user",
            content: String(message).slice(0, 800),
          },
        ],
        temperature: 0.65,
        maxOutputTokens: 420,
      });
      if (ollamaRes.text) {
        replyText = ollamaRes.text;
        usedModel = ollamaRes.modelUsed || "ollama-qwen3.5";
      }
    } else if (apiKey && waConfig.aiEnabled !== false) {
      const candidateModels = [
        ...new Set([process.env.JAPORA_LLM_MODEL, "gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest"]),
      ].filter((m): m is string => Boolean(m && m.trim()));

      const contents = [
        ...history.slice(-6).map((h: ChatMessage) => ({
          role: h.role === "assistant" ? "model" : "user",
          parts: [{ text: h.content }],
        })),
        {
          role: "user",
          parts: [{ text: message }],
        },
      ];

      for (const modelName of candidateModels) {
        try {
          const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
          const response = await fetch(geminiUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: systemInstruction }],
              },
              contents,
              generationConfig: {
                temperature: 0.65,
                maxOutputTokens: 420,
              },
            }),
          });

          if (response.ok) {
            const data = await response.json();
            const candidate =
              data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (candidate) {
              replyText = candidate;
              usedModel = modelName;
              break;
            }
          }
        } catch (geminiError) {
          console.warn(`[gemini-api ${modelName} error]`, geminiError);
        }
      }
    }

    if (replyText) {
      replyText = scrubModelIdentityLeak(replyText, assistantTitle);
    }

    // 5. Find matching products from either the user message or the AI reply
    const combinedText = `${lower} ${replyText.toLowerCase()}`;
    const matchedProducts = formattedProducts.filter((p) => {
      const nameLower = p.name.toLowerCase();
      if (combinedText.includes(nameLower)) return true;
      const words = nameLower.split(/\s+/).filter((w) => w.length >= 3);
      return words.some((w) => lower.includes(w));
    });

    // 6. Resilient Intelligent Fallback if AI wasn't reached
    if (!replyText) {
      if (orderContext) {
        replyText = l(
          `Voici les informations trouvées pour votre commande :${orderContext}\n\nUtilisez les boutons ci-dessous pour accéder aux détails de paiement ou suivre sur WhatsApp.`,
          `Here is the information found for your order:${orderContext}\n\nUse the buttons below to view payment details or track on WhatsApp.`,
        );
      } else if (isTrackingIntent) {
        replyText = l(
          `📦 Pour suivre votre commande chez **${vendor.shopName}**, cliquez sur le bouton **Suivre une commande** ci-dessous ou indiquez votre référence de commande (ex: #AB12CD) ou votre numéro de téléphone WhatsApp.`,
          `📦 To track your order at **${vendor.shopName}**, click the **Track an order** button below or enter your order reference (e.g. #AB12CD) or your WhatsApp phone number.`,
        );
      } else if (matchedProducts.length > 0) {
        const p = matchedProducts[0];
        replyText = l(
          `✨ **${p.name}** est disponible chez ${vendor.shopName} au prix de **${p.priceFormatted}**.\n\n${
            p.stock > 0
              ? `Il reste ${p.stock} exemplaire(s) en stock.`
              : "Cet article est actuellement épuisé."
          }${p.sizes ? ` Tailles disponibles : ${p.sizes}.` : ""}\n\nUtilisez les boutons d'action directe ci-dessous pour commander en 1 clic, proposer un deal, ou continuer sur WhatsApp !`,
          `✨ **${p.name}** is listed at ${vendor.shopName} for **${p.priceFormatted}**.\n\n${
            p.stock > 0
              ? `${p.stock} item(s) left in stock.`
              : "This item is currently out of stock."
          }${p.sizes ? ` Available sizes: ${p.sizes}.` : ""}\n\nUse the quick action buttons below to order in 1 click, propose a deal, or continue on WhatsApp!`,
        );
      } else if (
        lower.includes("livraison") ||
        lower.includes("livrer") ||
        lower.includes("expedi") ||
        lower.includes("delivery") ||
        lower.includes("shipping") ||
        lower.includes("deliver")
      ) {
        replyText = l(
          `🚚 **Livraison chez ${vendor.shopName}** :\n${deliveryInfo}\n\nVous pouvez commander directement avec les boutons ci-dessous ou discuter avec notre assistant sur WhatsApp.`,
          `🚚 **Delivery at ${vendor.shopName}**:\n${deliveryInfo}\n\nYou can order directly using the buttons below or chat with our assistant on WhatsApp.`,
        );
      } else if (formattedProducts.length > 0) {
        const sample = formattedProducts.filter((p) => p.stock > 0).slice(0, 4);
        const list = sample
          .map((p) =>
            l(
              `• **${p.name}** : ${p.priceFormatted} (${p.stock} en stock)`,
              `• **${p.name}**: ${p.priceFormatted} (${p.stock} in stock)`,
            ),
          )
          .join("\n");
        replyText = l(
          `Voici les articles disponibles en stock chez **${vendor.shopName}** :\n\n${list}\n\nCliquez sur un bouton d'action directe ci-dessous pour commander, proposer un deal, ou ouvrir l'assistant sur WhatsApp !`,
          `Here are the in-stock items at **${vendor.shopName}**:\n\n${list}\n\nClick a quick action button below to order, propose a deal, or open the WhatsApp assistant!`,
        );
      } else {
        replyText = l(
          `Bienvenue chez **${vendor.shopName}** ! Comment puis-je vous aider aujourd'hui ?`,
          `Welcome to **${vendor.shopName}**! How can I help you today?`,
        );
      }
    }

    // 7. Build Direct Action Buttons (`actions`) for the customer
    const productsForButtons =
      matchedProducts.length > 0
        ? matchedProducts.slice(0, 2)
        : formattedProducts.filter((p) => p.stock > 0).slice(0, 2);

    for (const p of productsForButtons) {
      if (p.stock > 0) {
        actions.push({
          type: "buy_now",
          productId: p.id,
          productName: p.name,
          priceFormatted: p.priceFormatted,
          label: l(`⚡ Commander : ${p.name} (${p.priceFormatted})`, `⚡ Order: ${p.name} (${p.priceFormatted})`),
        });
        if (dealsActive) {
          const hasProductCustomDeal = activeSellerDeals.some((d) => d.productId === p.id);
          if (waConfig.allowBuyerPriceOffer || hasProductCustomDeal) {
            actions.push({
              type: "propose_deal",
              productId: p.id,
              productName: p.name,
              priceFormatted: p.priceFormatted,
              priceMajor: p.priceMajor,
              label: hasProductCustomDeal && !waConfig.allowBuyerPriceOffer
                ? l(`🤝 Voir le deal : ${p.name}`, `🤝 View deal: ${p.name}`)
                : l(`🤝 Proposer un deal : ${p.name}`, `🤝 Propose a deal: ${p.name}`),
            });
          }
        }
        actions.push({
          type: "add_to_cart",
          productId: p.id,
          productName: p.name,
          priceFormatted: p.priceFormatted,
          label: l(`🛒 Ajouter au panier : ${p.name}`, `🛒 Add to cart: ${p.name}`),
        });
      } else {
        actions.push({
          type: "view_product",
          productId: p.id,
          productName: p.name,
          label: l(`🔍 Voir la fiche : ${p.name}`, `🔍 View item: ${p.name}`),
        });
      }
    }

    if (isTrackingIntent && !orderContext) {
      actions.unshift({
        type: "track_order",
        label: l("📦 Rechercher ma commande", "📦 Find my order"),
      });
    } else {
      actions.push({
        type: "track_order",
        label: l("📦 Suivre une commande", "📦 Track an order"),
      });
    }

    if (vendor.whatsappNumber) {
      actions.push({
        type: "open_whatsapp_qr",
        label: l("📲 Assistant sur WhatsApp (QR Code)", "📲 WhatsApp Assistant (QR Code)"),
      });
    }

    return NextResponse.json({
      reply: replyText,
      model: usedModel ? "shop-assistant" : "shop-assistant",
      assistantName: assistantTitle,
      actions: actions.slice(0, 6),
      catalogSummary: formattedProducts.slice(0, 12).map((p) => ({
        id: p.id,
        name: p.name,
        priceFormatted: p.priceFormatted,
        priceMajor: p.priceMajor,
        stock: p.stock,
      })),
    });
  } catch (error: unknown) {
    console.error("[shop-chat error]", error);
    return NextResponse.json(
      { error: tr("Erreur lors du traitement de votre message.", "Error while processing your message.") },
      { status: 500 },
    );
  }
}
