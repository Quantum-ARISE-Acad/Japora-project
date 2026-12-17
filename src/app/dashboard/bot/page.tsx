import { requireVendor } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isLiveMode } from "@/lib/whatsapp";
import { isLlmConfigured, llmProviderName } from "@/lib/llm";
import { parseWhatsAppAssistantConfig } from "@/lib/whatsapp-config";
import { getDashboardLocale, trServer } from "@/lib/dashboard-lang";
import BotChatClient from "./BotChatClient";
import DeliveryLog from "./DeliveryLog";
import HandoffInbox, { type WaitingCustomer } from "./HandoffInbox";
import { listOpenHandoffs } from "@/lib/handoff";
import WhatsAppAssistantConfig from "./WhatsAppAssistantConfig";
import Glyph from "@/components/Glyph";

export default async function BotPage() {
  const vendor = await requireVendor();
  const locale = await getDashboardLocale(vendor.language);
  const tr = <T = string,>(frVal: T, enVal: T): T => trServer(locale, frVal, enVal);
  const outbound = await prisma.whatsAppMessage.findMany({
    where: { vendorId: vendor.id },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      direction: true,
      contact: true,
      body: true,
      status: true,
      messageId: true,
      orderId: true,
      createdAt: true,
    },
  });

  const handoffs = await listOpenHandoffs(vendor.id);
  const activeProducts = await prisma.product.findMany({
    where: { vendorId: vendor.id, isActive: true },
    orderBy: [{ stock: "desc" }, { createdAt: "desc" }],
    take: 100,
    select: { id: true, name: true, priceCents: true, stock: true },
  });
  const waiting: WaitingCustomer[] = await Promise.all(
    handoffs.map(async (h) => {
      const messages = await prisma.whatsAppMessage.findMany({
        where: { vendorId: vendor.id, contact: h.contact },
        orderBy: { createdAt: "desc" },
        take: 6,
        select: { id: true, direction: true, body: true, createdAt: true },
      });
      return {
        id: h.id,
        contact: h.contact,
        lastMessage: h.lastMessage,
        createdAt: h.createdAt.toISOString(),
        expiresAt: h.expiresAt.toISOString(),
        messages: messages.reverse().map((m) => ({ ...m, createdAt: m.createdAt.toISOString() })),
      };
    }),
  );

  const waConfig = parseWhatsAppAssistantConfig(vendor.uiPrefs);
  const cloudLive = isLiveMode(vendor);
  const llmActive = isLlmConfigured(waConfig.geminiApiKey);
  const providerName = llmProviderName(waConfig.geminiApiKey);
  const aiTitle = providerName === "ollama" ? "Qwen 3.5 (Ollama)" : "Gemini";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="a-headline-md text-arctic-900">
            {tr(
              `Assistant WhatsApp Cloud API & IA ${aiTitle}`,
              `WhatsApp Cloud API & ${aiTitle} AI Assistant`,
            )}
          </h1>
          <p className="text-sm text-arctic-600">
            {tr(
              "Configurez votre assistant IA lié à votre boutique, récupérez vos QR codes, et testez en direct les commandes et le suivi sur WhatsApp.",
              "Configure your shop's AI assistant, get your QR codes, and test live WhatsApp orders and tracking.",
            )}
          </p>
        </div>
        <a
          href={`/c/${vendor.shopSlug}?assistant=open`}
          target="_blank"
          rel="noreferrer"
          className="btn-primary btn-sm gap-1.5"
        >
          <Glyph name="sparkle" size={18} />{" "}
          {tr("Voir l'Assistant sur ma boutique", "View Assistant on my shop")}
        </a>
      </div>

      <div className="card px-4 py-3 text-sm">
        <span
          className={
            "mr-2 inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold " +
            (cloudLive
              ? "bg-arctic-200/70 text-signal-text"
              : "bg-aurora-warning-bg text-aurora-warning-text")
          }
        >
          ●{" "}
          {cloudLive
            ? tr("WhatsApp Cloud API (Connecté)", "WhatsApp Cloud API (Connected)")
            : tr("WhatsApp Cloud API (À configurer)", "WhatsApp Cloud API (To configure)")}
        </span>
        <span
          className={
            "mr-2 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold " +
            (llmActive
              ? "bg-arctic-200/70 text-arctic-800"
              : "bg-arctic-200/65 text-arctic-700")
          }
        >
          <Glyph name="sparkle" size={13} />{" "}
          {llmActive
            ? tr(`IA Active (${providerName.toUpperCase()})`, `AI Active (${providerName.toUpperCase()})`)
            : tr("IA désactivée", "AI disabled")}
        </span>
        <span className="text-arctic-800">
          {cloudLive
            ? tr(
                "Vos clients sur WhatsApp reçoivent ces réponses et boutons interactifs en temps réel via Meta Cloud API.",
                "Your customers on WhatsApp receive these replies and interactive buttons in real time via Meta Cloud API.",
              )
            : tr(
                "Renseignez votre Token Meta Cloud API & Phone Number ID ci-dessous pour activer l'envoi WhatsApp en direct.",
                "Enter your Meta Cloud API Token & Phone Number ID below to enable live WhatsApp messaging.",
              )}
        </span>
      </div>

      <HandoffInbox waiting={waiting} />

      {/* Configuration complète : QR Codes + Gemini IA + Meta WhatsApp Cloud API */}
      <WhatsAppAssistantConfig
        shopName={vendor.shopName}
        shopSlug={vendor.shopSlug}
        currency={vendor.currency}
        products={activeProducts}
        initialWhatsappNumber={vendor.whatsappNumber}
        initialPhoneNumberId={vendor.whatsappPhoneNumberId || ""}
        initialConfig={waConfig}
        isCloudLive={cloudLive}
        isGeminiLive={llmActive}
        aiProvider={providerName}
      />

      {/* Console en direct WhatsApp Cloud API & Assistant IA */}
      <div>
        <h2 className="text-base font-bold text-arctic-900 mb-2">
          <Glyph name="chat" size={14} />{" "}
          {tr(
            `Console Live WhatsApp Cloud API & Assistant IA ${aiTitle}`,
            `Live WhatsApp Cloud API & ${aiTitle} AI Console`,
          )}
        </h2>
        <p className="text-xs text-arctic-600 mb-3">
          {tr(
            <>
              Interagissez en direct avec votre Assistant IA connecté à votre base de données MySQL : posez des questions à Gemini, passez de vraies commandes (enregistrées dans votre onglet <strong>Commandes</strong>), suivez vos commandes et envoyez les réponses sur WhatsApp Cloud API !
            </>,
            <>
              Interact live with your AI Assistant connected to your MySQL database: ask Gemini questions, place real orders (saved in your <strong>Orders</strong> tab), track orders, and send replies over WhatsApp Cloud API!
            </>,
          )}
        </p>
        <BotChatClient shopName={vendor.shopName} />
      </div>

      <DeliveryLog
        messages={outbound.map((message) => ({
          ...message,
          createdAt: message.createdAt.toISOString(),
        }))}
        liveMode={cloudLive}
      />
    </div>
  );
}
