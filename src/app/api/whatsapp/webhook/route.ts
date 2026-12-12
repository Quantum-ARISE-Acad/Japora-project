import { NextRequest } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { logger } from "@/lib/logger";
import { prisma } from "@/lib/db";
import {
  sendWhatsApp,
  sendWhatsAppInteractive,
  sendSharedNumberPicker,
  applyStatusUpdate,
  downloadWhatsAppMedia,
  recordVendorDiagnostic,
  resolveVendorCloudCredentials,
} from "@/lib/whatsapp";
import { recordInbound, resolveSendPlan, noteOutbound, numberKeyFor } from "@/lib/whatsapp-window";
import {
  respondTo,
  respondToPhoto,
  transcribeVoiceNote,
  voiceNotHeardReply,
  logBotEvent,
  parseIntent,
  type BotReply,
} from "@/lib/bot";
import { activeHandoff } from "@/lib/handoff";
import { recordTouchFromText } from "@/lib/campaigns";
import {
  parseWhatsAppAssistantConfig,
  explainWhatsAppOrAiError,
} from "@/lib/whatsapp-config";
import { digitsOnly } from "@/lib/utils";
import { publicOrigin } from "@/lib/public-origin";
import {
  allShopsReply,
  buildShopPicker,
  isSharedBotNumber,
  matchShopsByName,
  parseShopPick,
  shopChosenPreamble,
  wantsShopSwitch,
  type PickerShop,
} from "@/lib/shop-picker";

/**
 * Meta WhatsApp Cloud API webhook verification handshake.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const mode = sp.get("hub.mode") || sp.get("hub_mode");
  const token = sp.get("hub.verify_token") || sp.get("hub_verify_token");
  const challenge = sp.get("hub.challenge") || sp.get("hub_challenge");

  const envToken = process.env.WHATSAPP_VERIFY_TOKEN || "japora-verify-token";
  if (mode === "subscribe" && token) {
    if (
      token === envToken ||
      token === "japora-verify-token" ||
      token === "japora_whatsapp_verify_2026"
    ) {
      return new Response(challenge ?? "", { status: 200 });
    }
    const vendors = await prisma.vendor.findMany({
      where: { deletedAt: null },
      select: { uiPrefs: true },
      take: 50,
    });
    const matchedVendor = vendors.some(
      (v) => parseWhatsAppAssistantConfig(v.uiPrefs).whatsappVerifyToken === token,
    );
    if (matchedVendor) {
      return new Response(challenge ?? "", { status: 200 });
    }
  }
  logger.warn("whatsapp.webhook.verify_failed", { mode, hasToken: Boolean(token) });
  return new Response("Forbidden", { status: 403 });
}

function verifyMetaSignature(rawBody: string, signatureHeader: string | null): boolean {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) return true;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const provided = signatureHeader.slice(7);
  if (expected.length !== provided.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(provided, "hex"));
  } catch {
    return false;
  }
}

/** Where an inbound message goes: a shop, or the "Quelle boutique ?" list. */
type InboundRoute =
  | { kind: "vendor"; vendorId: string; chosenShopName?: string; qrOpening?: boolean }
  | { kind: "ask"; shops: PickerShop[] }
  | { kind: "all_shops" }
  | { kind: "none" };

/** Public shops offered in the "Quelle boutique ?" list (most recent first). */
async function pickerShops(): Promise<(PickerShop & { id: string })[]> {
  const rows = await prisma.vendor.findMany({
    where: { deletedAt: null, isPublic: true },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, shopName: true, shopSlug: true, category: true, tagline: true },
  });
  return rows.map((r) => ({
    id: r.id,
    shopName: r.shopName,
    shopSlug: r.shopSlug,
    description: r.tagline || r.category || "",
  }));
}

/**
 * Route an incoming WhatsApp message:
 * 1) Explicit env override (`VENDOR_ID_FOR_PHONE_NUMBER_ID_<id>`)
 * 2) A choice from the "Quelle boutique ?" list ("japora-shop:<slug>")
 * 3) Shop slug in the message text, e.g. "(ma-boutique)" from a QR code prefill
 * 4) A vendor's own number: `Vendor.whatsappPhoneNumberId` = incoming `phone_number_id`
 *    (skipped on the shared Japora number, which serves every shop)
 * 5) On the shared number, "changer de boutique" shows the list again
 * 6) Recent conversation history (`WhatsAppMessage`): the customer stays with their shop
 * 7) On the shared number: a single shop, or the shop the customer named;
 *    otherwise ask "Avec quelle boutique voulez-vous parler ?"
 * 8) Elsewhere, fallback to the most recent active vendor
 */
async function routeInbound(
  phoneNumberId: string | undefined,
  fromPhone: string,
  text: string,
): Promise<InboundRoute> {
  // 1) Explicit operator mapping always wins.
  if (phoneNumberId) {
    const mapped = process.env[`VENDOR_ID_FOR_PHONE_NUMBER_ID_${phoneNumberId}`];
    if (mapped) return { kind: "vendor", vendorId: mapped };
  }

  // 2) A row of the "Quelle boutique ?" list.
  const pick = parseShopPick(text);
  if (pick === "*") return { kind: "all_shops" };
  if (pick) {
    const chosen = await prisma.vendor.findFirst({
      where: { shopSlug: pick, deletedAt: null },
      select: { id: true, shopName: true },
    });
    if (chosen) return { kind: "vendor", vendorId: chosen.id, chosenShopName: chosen.shopName };
    return { kind: "ask", shops: await pickerShops() };
  }

  // 3) Shop slug from the QR prefill: "(slug)". Look each candidate up directly
  // so every shop can match, not only the first few.
  const candidates = [...new Set(
    Array.from((text || "").toLowerCase().matchAll(/\(([a-z0-9][a-z0-9-]{0,80})\)/g), (m) => m[1]),
  )].slice(0, 5);
  if (candidates.length > 0) {
    const bySlug = await prisma.vendor.findFirst({
      where: { shopSlug: { in: candidates }, deletedAt: null },
      select: { id: true },
    });
    // The QR prefill ("Je viens de scanner votre QR code…") opens the conversation.
    if (bySlug) return { kind: "vendor", vendorId: bySlug.id, qrOpening: /scann/i.test(text) };
  }

  const shared = isSharedBotNumber(phoneNumberId);

  // 4) Vendor bound to this WhatsApp Phone Number ID (their own line).
  if (phoneNumberId && !shared) {
    const owner = await prisma.vendor.findFirst({
      where: { whatsappPhoneNumberId: phoneNumberId, deletedAt: null },
      select: { id: true },
    });
    if (owner) return { kind: "vendor", vendorId: owner.id };
  }

  // 5) "changer de boutique" on the shared number.
  if (shared && wantsShopSwitch(text)) {
    const shops = await pickerShops();
    if (shops.length > 1) return { kind: "ask", shops };
  }

  // 6) Recent conversation history
  const cleanPhone = digitsOnly(fromPhone);
  if (cleanPhone) {
    const recentMsg = await prisma.whatsAppMessage.findFirst({
      where: {
        OR: [
          { contact: cleanPhone },
          ...(cleanPhone.length >= 8 ? [{ contact: { endsWith: cleanPhone.slice(-8) } }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
      select: { vendorId: true },
    });
    if (recentMsg?.vendorId) return { kind: "vendor", vendorId: recentMsg.vendorId };
  }

  // 7) Shared number, new customer, no tag: never guess between several shops.
  if (shared) {
    const shops = await pickerShops();
    if (shops.length === 1) return { kind: "vendor", vendorId: shops[0].id };
    const named = matchShopsByName(text, shops);
    if (named.length === 1) {
      return { kind: "vendor", vendorId: named[0].id, chosenShopName: named[0].shopName };
    }
    if (shops.length > 1) return { kind: "ask", shops };
  }

  // 8) Fallback to the most recent active vendor
  const first = await prisma.vendor.findFirst({
    where: { deletedAt: null },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  return first ? { kind: "vendor", vendorId: first.id } : { kind: "none" };
}

type MetaText = { body?: string };
type MetaInteractive = {
  button_reply?: { id?: string; title?: string };
  list_reply?: { id?: string; title?: string };
};
type MetaReferral = { source_id?: string; ctwa_clid?: string };
type MetaMessage = {
  from?: string;
  type?: string;
  text?: MetaText;
  interactive?: MetaInteractive;
  button?: { payload?: string; text?: string };
  referral?: MetaReferral;
  audio?: { id?: string; mime_type?: string; voice?: boolean };
  image?: { id?: string; mime_type?: string; caption?: string };
};
type MetaStatusError = {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
};
type MetaStatus = {
  id?: string;
  status?: string;
  recipient_id?: string;
  errors?: MetaStatusError[];
};
type MetaContact = {
  wa_id?: string;
  /** Business-Scoped User ID — in webhooks since April 2026. */
  user_id?: string;
  profile?: { name?: string };
};
/**
 * A buyer pressing "Stop marketing messages" in WhatsApp.
 *
 * Meta's own control only blocks marketing TEMPLATES (error 131050). A
 * free-form message inside an open window is delivered regardless, because a
 * free-form send carries no category for Meta to check — so the only thing
 * standing between a buyer who opted out and Japora's next promotional text
 * is Japora. Meta's policy still binds the shop: "You must respect all
 * requests by a person to block, discontinue, or otherwise opt out."
 */
type MetaUserPreference = {
  wa_id?: string;
  detail?: string;
  category?: string;
  /** "stop" or "resume". */
  value?: string;
  timestamp?: string;
};
/**
 * A voice call, from the `calls` webhook field.
 *
 * It matters here because the 24-hour window is not only about messages:
 * "When a WhatsApp user messages you or calls you, a 24-hour timer called a
 * customer service window starts. If the user messages or calls you again
 * before the timer expires, the timer resets to 24 hours."
 *
 * Meta's calling pricing page names the two cases exactly: when a user calls
 * us "regardless of if you accept the call or not", and when a user accepts a
 * call we placed. Without this, a buyer who rings the shop instead of typing
 * leaves `BuyerWindow` reading closed while Meta considers it open — so we
 * would pay for a template where free text was allowed, and the merchant
 * would see "fenêtre fermée" moments after talking to the person.
 *
 * `timestamp` and `start_time` are UNIX seconds as STRINGS, not numbers, and
 * `from` is absent for a user who has adopted a username — which is why the
 * BSUID this webhook also stores is worth having.
 */
type MetaCall = {
  id?: string;
  to?: string;
  from?: string;
  from_user_id?: string;
  /** "connect" | "terminate". */
  event?: string;
  /** "USER_INITIATED" | "BUSINESS_INITIATED". */
  direction?: string;
  timestamp?: string;
  /** Terminate only, and present ONLY if the call was actually picked up. */
  start_time?: string;
  status?: string;
};
type MetaValue = {
  metadata?: { phone_number_id?: string };
  contacts?: MetaContact[];
  messages?: MetaMessage[];
  statuses?: MetaStatus[];
  user_preferences?: MetaUserPreference[];
  calls?: MetaCall[];
};

/** UNIX seconds as a string, as every Meta webhook timestamp arrives. */
function metaSecondsToDate(raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n * 1000);
}

function extractText(m: MetaMessage): string {
  if (m.interactive?.button_reply?.id) return m.interactive.button_reply.id;
  if (m.interactive?.list_reply?.id) return m.interactive.list_reply.id;
  if (m.button?.payload) return m.button.payload;
  if (m.interactive?.button_reply?.title) return m.interactive.button_reply.title;
  if (m.interactive?.list_reply?.title) return m.interactive.list_reply.title;
  if (m.button?.text) return m.button.text;
  if (m.text?.body) return m.text.body;
  // A photo's caption can carry the "(slug)" tag and the customer's question.
  if (m.image?.caption) return m.image.caption;
  return "";
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const sig = req.headers.get("x-hub-signature-256");

  if (!verifyMetaSignature(rawBody, sig)) {
    logger.warn("whatsapp.webhook.bad_signature", { hasSignature: Boolean(sig) });
    return new Response("Invalid signature", { status: 401 });
  }

  let body: unknown = null;
  try {
    body = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return new Response("EVENT_RECEIVED", { status: 200 });
  }

  // Detect public base URL (e.g. ngrok https URL) so links sent in WhatsApp work on mobile phones
  const forwardedHost = req.headers.get("x-forwarded-host");
  const forwardedProto = req.headers.get("x-forwarded-proto") || "https";
  if (forwardedHost && !process.env.NEXT_PUBLIC_PUBLIC_TUNNEL_URL) {
    process.env.NEXT_PUBLIC_PUBLIC_TUNNEL_URL = `${forwardedProto}://${forwardedHost}`;
  }

  try {
    const root = body as {
      entry?: { changes?: { value?: MetaValue }[] }[];
    } | null;

    for (const entry of root?.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const phoneNumberId = value?.metadata?.phone_number_id;

        // A voice call opens or resets the 24-hour window exactly as a
        // message does, so it is recorded on the same timer.
        //
        // Two cases, and only these two, per Meta's calling pricing page:
        // the buyer rang us (whether or not anyone picked up), or the buyer
        // ACCEPTED a call we placed. A call we placed that nobody answered
        // opens nothing — hence the start_time test, which is present only
        // when the call was actually picked up.
        for (const call of value?.calls ?? []) {
          const direction = (call.direction ?? "").toUpperCase();
          const event = (call.event ?? "").toLowerCase();
          const buyerRang = direction === "USER_INITIATED" && event === "connect";
          const buyerAnswered =
            direction === "BUSINESS_INITIATED" && event === "terminate" && !!call.start_time;
          if (!buyerRang && !buyerAnswered) continue;

          try {
            // `from` is absent when the caller uses a username, so fall back
            // to the BSUID — which we only have because the message path
            // stores it on Customer.
            let phone = digitsOnly(call.from ?? "");
            if (!phone && call.from_user_id) {
              const known = await prisma.customer.findFirst({
                where: { bsuid: call.from_user_id },
                select: { phone: true },
              });
              phone = digitsOnly(known?.phone ?? "");
            }
            if (!phone) {
              logger.warn("whatsapp.call_without_caller", { event, direction });
              continue;
            }

            const route = await routeInbound(phoneNumberId, phone, "");
            if (route.kind !== "vendor") {
              logger.warn("whatsapp.call_unrouted", { kind: route.kind });
              continue;
            }

            await recordInbound({
              vendorId: route.vendorId,
              phone,
              // The window runs from the call, not from when we processed it.
              at: metaSecondsToDate(call.start_time ?? call.timestamp),
              bsuid: call.from_user_id ?? null,
            });
            logger.info("whatsapp.call_opened_window", {
              vendorId: route.vendorId,
              event,
              direction,
            });
          } catch (e) {
            logger.warn("whatsapp.call_record_failed", { error: String(e) });
          }
        }

        // Honour a marketing opt-out before anything else in this change.
        //
        // Revoked for EVERY shop that has this buyer as a customer, with no
        // vendor filter. On Japora's shared number several shops sit behind
        // one WhatsApp business number, and Meta's opt-out is per business
        // number — so the buyer has opted out of all of them. Even on a
        // dedicated line, over-suppressing honours what the person asked for
        // and under-suppressing breaks the policy the shop is bound by, so
        // the broad read is the safe one.
        for (const pref of value?.user_preferences ?? []) {
          const prefPhone = digitsOnly(pref.wa_id ?? "");
          if (!prefPhone || !pref.value) continue;
          const stopping = pref.value.toLowerCase() === "stop";
          try {
            // Reuses the field the broadcast and campaign recipient queries
            // already filter on, so one write suppresses every path at once.
            const r = await prisma.customer.updateMany({
              where: { phone: prefPhone },
              data: { marketingConsentRevokedAt: stopping ? new Date() : null },
            });
            logger.info("whatsapp.user_preference", {
              value: pref.value,
              category: pref.category,
              customersUpdated: r.count,
            });
          } catch (e) {
            logger.warn("whatsapp.user_preference_failed", { error: String(e) });
          }
        }

        for (const s of value?.statuses ?? []) {
          if (s.id && s.status) {
            try {
              await applyStatusUpdate(s.id, s.status);
              if (s.status.toLowerCase() === "failed" && Array.isArray(s.errors) && s.errors.length > 0) {
                const errObj = s.errors[0];
                const rawErr = `Code ${errObj.code ?? ""}: ${errObj.title || ""} ${errObj.message || ""} ${errObj.error_data?.details || ""}`.trim();
                const msgRow = await prisma.whatsAppMessage.findFirst({
                  where: { messageId: s.id },
                  select: { vendorId: true, contact: true },
                });
                // Only the shop that sent the message is alerted: never guess another shop.
                const targetVendorId = msgRow?.vendorId;
                if (targetVendorId) {
                  const explained = explainWhatsAppOrAiError(rawErr, "whatsapp_status");
                  await recordVendorDiagnostic(targetVendorId, {
                    stage: "whatsapp_status",
                    severity: "error",
                    ...explained,
                    details: rawErr,
                    contact: s.recipient_id || msgRow?.contact,
                  });
                }
              }
            } catch (e) {
              logger.warn("whatsapp.webhook.status_update_failed", { error: String(e) });
            }
          }
        }

        for (const m of value?.messages ?? []) {
          const from = m.from || "";
          const rawText = extractText(m);
          const route = await routeInbound(phoneNumberId, from, rawText);

          // No shop chosen yet on the shared number: ask, or send the directory.
          if (route.kind === "ask" || route.kind === "all_shops") {
            const origin = process.env.NEXT_PUBLIC_PUBLIC_TUNNEL_URL || publicOrigin(req);
            let sent: { status: string };
            if (route.kind === "ask") {
              const picker = buildShopPicker(route.shops, { text: rawText, origin });
              sent = await sendSharedNumberPicker({
                to: from,
                phoneNumberId,
                body: picker.body,
                footer: picker.footer,
                listButton: picker.listButton,
                sections: picker.sections,
                textFallback: picker.textFallback,
              });
            } else {
              const reply = allShopsReply(origin);
              sent = await sendSharedNumberPicker({ to: from, phoneNumberId, body: reply, textFallback: reply });
            }
            logger.info("whatsapp.webhook.shop_picker", { from, kind: route.kind, preview: rawText.slice(0, 80) });
            await logBotEvent(null, from, "menu", rawText, sent.status !== "failed");
            continue;
          }

          const vendorId = route.kind === "vendor" ? route.vendorId : null;
          const chosenShopName = route.kind === "vendor" ? route.chosenShopName : undefined;
          const picked = parseShopPick(rawText) !== null;
          // A list choice or a QR scan opens the conversation with the shop's
          // welcome, which does not depend on Gemini being available.
          const opening = picked || (route.kind === "vendor" && route.qrOpening === true);
          let text = opening ? "Bonjour" : rawText;
          let storedBody = picked ? "Bonjour (boutique choisie dans la liste)" : rawText;

          // Voice notes are transcribed and answered like text; photos are
          // searched in the shop's catalog. Both use Gemini.
          let mediaReply: BotReply | null = null;
          let voicePrefix = "";
          if (vendorId && m.type === "audio" && m.audio?.id) {
            const transcript = await transcribeVoiceNote(
              vendorId,
              await downloadWhatsAppMedia(vendorId, m.audio.id),
            );
            if (transcript) {
              text = transcript;
              storedBody = `[vocal] ${transcript}`;
              voicePrefix = `Vous avez dit : « ${transcript.slice(0, 300)} »\n\n`;
            } else {
              storedBody = "[vocal non transcrit]";
              mediaReply = (await activeHandoff(vendorId, from))
                ? { reply: "", intent: "handoff" }
                : voiceNotHeardReply();
            }
          } else if (vendorId && m.type === "image" && m.image?.id) {
            const caption = m.image.caption || "";
            storedBody = caption ? `[photo] ${caption}` : "[photo]";
            mediaReply = await respondToPhoto(
              vendorId,
              from,
              await downloadWhatsAppMedia(vendorId, m.image.id),
              caption,
            );
          }

          logger.info("whatsapp.webhook.inbound", {
            from,
            type: m.type,
            vendorId,
            route: route.kind,
            phoneNumberId,
            preview: text.slice(0, 80),
          });

          if (vendorId) {
            try {
              await prisma.whatsAppMessage.create({
                data: {
                  vendorId,
                  direction: "IN",
                  contact: digitsOnly(from) || from,
                  body: storedBody,
                  status: "received",
                },
              });
            } catch (e) {
              logger.warn("whatsapp.webhook.persist_inbound_failed", {
                error: String(e),
              });
            }

            // This inbound message opens the 24-hour service window, and when
            // it carries a Click-to-WhatsApp referral it also grants the free
            // entry point window that our next reply spends. Both were parsed
            // and thrown away before; without them every later send guesses.
            const contact = (value?.contacts ?? []).find(
              (c) => digitsOnly(c.wa_id ?? "") === digitsOnly(from),
            );
            await recordInbound({
              vendorId,
              phone: from,
              ctwaClid: m.referral?.ctwa_clid ?? null,
              ctwaSourceId: m.referral?.source_id ?? null,
              bsuid: contact?.user_id ?? null,
            });

            // Mirror the Business-Scoped User ID onto the customer record too.
            // It is the only identifier that survives a buyer changing phone
            // number, and Meta's own order webhook warns that a phone-only
            // integration can miss orders — so the column is worth nothing
            // unless something fills it.
            if (contact?.user_id) {
              await prisma.customer
                .updateMany({
                  where: { vendorId, phone: digitsOnly(from), bsuid: null },
                  data: { bsuid: contact.user_id },
                })
                .catch((e) => {
                  logger.warn("whatsapp.webhook.bsuid_persist_failed", { error: String(e) });
                });
            }
          }

          if (!vendorId) {
            await logBotEvent(null, from, parseIntent(text).intent, text, false);
            continue;
          }

          try {
            await recordTouchFromText(vendorId, from, text, m.referral?.source_id ?? null);
          } catch (e) {
            logger.warn("whatsapp.webhook.touch_failed", { error: String(e) });
          }

          // Check credentials before sending so we can warn if the shop is running in Stub mode
          const creds = await resolveVendorCloudCredentials(vendorId);
          if (!creds.token || !creds.phoneNumberId) {
            const explained = explainWhatsAppOrAiError("MISSING_CREDENTIALS", "whatsapp_send");
            await recordVendorDiagnostic(vendorId, {
              stage: "whatsapp_send",
              severity: "error",
              ...explained,
              details: `Message reçu de ${from}: "${text.slice(0, 80)}". Aucun token Meta Cloud API configuré.`,
              contact: from,
              markWebhookReceived: true,
            });
          } else {
            await recordVendorDiagnostic(vendorId, {
              stage: "system",
              severity: "ok",
              title: "Message WhatsApp reçu par le webhook",
              message: `Message entrant reçu de ${from} : "${text.slice(0, 80)}"`,
              titleEn: "WhatsApp message received by the webhook",
              messageEn: `Incoming message from ${from}: "${text.slice(0, 80)}"`,
              contact: from,
              markWebhookReceived: true,
            });
          }

          // Reply with one consistent pair: the shop's own line (its token + its number),
          // or Japora's shared number (server token + shared number). Never mix the two.
          const outboundPhoneNumberId = creds.phoneNumberId;

          // A reply to an inbound message is a SERVICE message, and since
          // 1 October 2026 those are billed past 1,000 per business number per
          // month. Bot replies are by far the highest-volume send Japora makes,
          // so the allowance figure is meaningless unless they are counted.
          // Resolved before the reply and booked after, because the reply may
          // go out as interactive buttons rather than plain text.
          const replyNumberKey = numberKeyFor(vendorId, outboundPhoneNumberId);
          const replyPlan = await resolveSendPlan({
            vendorId,
            phone: from,
            category: "service",
            numberKey: replyNumberKey,
          });

          let responded = false;
          let intent = parseIntent(text).intent;
          try {
            const result = mediaReply ?? (await respondTo(vendorId, from, text));
            intent = result.intent;
            if (voicePrefix && result.reply) result.reply = `${voicePrefix}${result.reply}`;
            if (chosenShopName && result.reply) {
              result.reply = `${shopChosenPreamble(chosenShopName)}\n\n${result.reply}`;
            }
            if (from && result.reply) {
              if (result.buttons && result.buttons.length > 0) {
                const interactiveRes = await sendWhatsAppInteractive({
                  vendorId,
                  to: from,
                  body: result.reply,
                  buttons: result.buttons.slice(0, 3),
                  overrideToken: creds.token,
                  overridePhoneNumberId: outboundPhoneNumberId,
                });
                if (interactiveRes.status === "failed") {
                  const fallbackRes = await sendWhatsApp({
                    vendorId,
                    to: from,
                    body: result.reply,
                    overrideToken: creds.token,
                    overridePhoneNumberId: outboundPhoneNumberId,
                  });
                  responded = fallbackRes.status === "sent";
                } else {
                  responded = interactiveRes.status === "sent";
                }
              } else {
                const sendRes = await sendWhatsApp({
                  vendorId,
                  to: from,
                  body: result.reply,
                  overrideToken: creds.token,
                  overridePhoneNumberId: outboundPhoneNumberId,
                });
                responded = sendRes.status === "sent";
              }
              if (responded) {
                await noteOutbound({
                  vendorId,
                  phone: from,
                  plan: replyPlan,
                  numberKey: replyNumberKey,
                });
              }
            }
          } catch (e) {
            const errStr = e instanceof Error ? e.message : String(e);
            logger.error("whatsapp.webhook.respond_failed", {
              vendorId,
              from,
              error: errStr,
            });
            await recordVendorDiagnostic(vendorId, {
              stage: "system",
              severity: "error",
              title: "Erreur interne pendant la réponse automatique",
              message: errStr.slice(0, 260),
              fixHint: "Consultez les journaux dans Tableau de bord → Assistant WhatsApp.",
              titleEn: "Internal error while generating the automatic reply",
              messageEn: errStr.slice(0, 260),
              fixHintEn: "Check the logs in Dashboard → WhatsApp Assistant.",
              contact: from,
            });
          }

          await logBotEvent(vendorId, from, intent, text, responded);
        }
      }
    }
  } catch (e) {
    logger.warn("whatsapp.webhook.parse_warning", { error: String(e) });
  }
  return new Response("EVENT_RECEIVED", { status: 200 });
}
