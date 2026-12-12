import { prisma } from "./db";
import { logger } from "./logger";
import { digitsOnly } from "./utils";
import {
  parseWhatsAppAssistantConfig,
  explainWhatsAppOrAiError,
  type WhatsAppDiagnosticAlert,
} from "./whatsapp-config";
import {
  resolveSendPlan,
  noteOutbound,
  numberKeyFor,
  SERVICE_WINDOW_MS,
  type MessageCategory,
  type SendPlan,
} from "./whatsapp-window";
import { resolveTemplate, type TemplatePurpose } from "./whatsapp-templates";

/**
 * Append a diagnostic alert or status timestamp to `Vendor.uiPrefs.whatsappAssistant`
 * so the dashboard can immediately notify the merchant and pinpoint the exact failure stage.
 */
export async function recordVendorDiagnostic(
  vendorId: string,
  alert: Omit<WhatsAppDiagnosticAlert, "id" | "at"> & {
    markWebhookReceived?: boolean;
    markOutboundOk?: boolean;
  },
): Promise<void> {
  if (!vendorId) return;
  try {
    const v = await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { uiPrefs: true },
    });
    if (!v) return;
    const prefs =
      v.uiPrefs && typeof v.uiPrefs === "object" && !Array.isArray(v.uiPrefs)
        ? { ...(v.uiPrefs as Record<string, unknown>) }
        : {};
    const waCfg = parseWhatsAppAssistantConfig(prefs);
    const nowIso = new Date().toISOString();

    if (alert.markWebhookReceived) {
      waCfg.lastWebhookAt = nowIso;
    }
    if (alert.markOutboundOk) {
      waCfg.lastOutboundOkAt = nowIso;
    }

    const existingList = Array.isArray(waCfg.diagnostics) ? waCfg.diagnostics : [];
    const newEntry: WhatsAppDiagnosticAlert = {
      id: `diag_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: nowIso,
      stage: alert.stage,
      severity: alert.severity,
      title: alert.title,
      message: alert.message,
      details: alert.details,
      fixHint: alert.fixHint,
      titleEn: alert.titleEn,
      messageEn: alert.messageEn,
      fixHintEn: alert.fixHintEn,
      contact: alert.contact,
    };

    // Keep latest 15 alerts
    waCfg.diagnostics = [newEntry, ...existingList].slice(0, 15);
    prefs.whatsappAssistant = waCfg;

    await prisma.vendor.update({
      where: { id: vendorId },
      data: { uiPrefs: prefs as never },
    });
  } catch (e) {
    logger.warn("whatsapp.record_diagnostic_failed", { vendorId, error: String(e) });
  }
}

export type OutboundMessage = {
  vendorId: string;
  to: string;
  body: string;
  orderId?: string | null;
  broadcastId?: string | null;
  overrideToken?: string;
  overridePhoneNumberId?: string;
};

export interface WhatsAppProvider {
  name: string;
  send(msg: OutboundMessage): Promise<{ status: string; providerId?: string }>;
}

/**
 * Stub provider — the default. Doesn't hit the network; it logs the message so
 * the whole order-notification flow is demoable without WhatsApp credentials.
 */
class StubProvider implements WhatsAppProvider {
  name = "stub";
  async send(msg: OutboundMessage) {
    logger.info("whatsapp.stub_send", {
      vendorId: msg.vendorId,
      to: digitsOnly(msg.to),
      bodyLength: msg.body.length,
      orderId: msg.orderId ?? null,
    });
    return { status: "stubbed" };
  }
}

/**
 * Real Meta WhatsApp Cloud API. Activated when the vendor has configured
 * their Access Token and Phone Number ID in Dashboard → Assistant WhatsApp.
 */
class CloudApiProvider implements WhatsAppProvider {
  name = "cloud-api";
  constructor(
    private token: string,
    private phoneNumberId: string,
  ) {}

  async send(msg: OutboundMessage) {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${this.phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: digitsOnly(msg.to),
          type: "text",
          text: { preview_url: false, body: msg.body },
        }),
      },
    );
    if (!res.ok) {
      throw new Error(
        `WhatsApp Cloud API error ${res.status}: ${await res.text()}`,
      );
    }
    const data = (await res.json()) as {
      messages?: { id?: string }[];
    };
    return { status: "sent", providerId: data.messages?.[0]?.id };
  }
}

export function getProvider(
  overrideToken?: string,
  overridePhoneNumberId?: string,
): WhatsAppProvider {
  if (process.env.NODE_ENV === "test" || process.env.WATURU_TEST_MODE === "1") {
    return new StubProvider();
  }
  const token = (overrideToken || "").trim();
  const phoneNumberId = (overridePhoneNumberId || "").trim();
  if (token && phoneNumberId) {
    return new CloudApiProvider(token, phoneNumberId);
  }
  return new StubProvider();
}

export function isLiveMode(vendor?: {
  whatsappPhoneNumberId?: string | null;
  uiPrefs?: unknown;
}): boolean {
  if (process.env.NODE_ENV === "test" || process.env.WATURU_TEST_MODE === "1") {
    return false;
  }
  const cfg = vendor ? parseWhatsAppAssistantConfig(vendor.uiPrefs) : null;
  const token = (cfg?.whatsappAccessToken || process.env.WHATSAPP_TOKEN || "").trim();
  const phoneNumberId = (
    vendor?.whatsappPhoneNumberId ||
    process.env.WHATSAPP_PHONE_NUMBER_ID ||
    ""
  ).trim();
  return Boolean(token && phoneNumberId);
}

/**
 * Resolve vendor-specific Cloud API credentials from DB if not in test mode.
 * Falls back to Japora's shared number from the environment (`WHATSAPP_TOKEN` /
 * `WHATSAPP_PHONE_NUMBER_ID`), never to another shop's credentials.
 */
export async function resolveVendorCloudCredentials(
  vendorId: string,
): Promise<{
  token?: string;
  phoneNumberId?: string;
  source: "vendor" | "env" | "none";
}> {
  if (process.env.NODE_ENV === "test" || process.env.WATURU_TEST_MODE === "1") {
    return { source: "none" };
  }
  try {
    const v = await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { whatsappPhoneNumberId: true, uiPrefs: true },
    });
    const cfg = v ? parseWhatsAppAssistantConfig(v.uiPrefs) : null;
    const token = (cfg?.whatsappAccessToken || "").trim();
    const phoneNumberId = (v?.whatsappPhoneNumberId || "").trim();

    // 1. The shop's own Meta credentials, only when both are set (never half of a pair).
    if (token && phoneNumberId) return { token, phoneNumberId, source: "vendor" };

    // 2. Otherwise Japora's own shared number (server configuration).
    // Never another shop's credentials: that would send this shop's messages from
    // someone else's WhatsApp number and Meta account, without their knowledge.
    const envToken = (process.env.WHATSAPP_TOKEN || "").trim();
    const envPhoneId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
    if (envToken && envPhoneId) return { token: envToken, phoneNumberId: envPhoneId, source: "env" };

    return { source: "none" };
  } catch {
    const envToken = (process.env.WHATSAPP_TOKEN || "").trim();
    const envPhoneId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
    return {
      token: envToken || undefined,
      phoneNumberId: envPhoneId || undefined,
      source: envToken && envPhoneId ? "env" : "none",
    };
  }
}

/** Largest voice note or photo the assistant downloads (Gemini accepts up to 20 MB inline). */
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

/**
 * Download a voice note or photo a customer sent (Meta media id) with the
 * credentials of the line that received it. Null in test/stub mode or on error.
 */
export async function downloadWhatsAppMedia(
  vendorId: string,
  mediaId: string,
): Promise<{ data: Buffer; mimeType: string } | null> {
  if (!mediaId || !/^[A-Za-z0-9_.-]{1,200}$/.test(mediaId)) return null;
  const creds = await resolveVendorCloudCredentials(vendorId);
  const token = (creds.token || "").trim();
  if (!token) return null;
  try {
    const meta = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!meta.ok) throw new Error(`media lookup ${meta.status}`);
    const info = (await meta.json()) as { url?: string; mime_type?: string; file_size?: number };
    if (!info.url || !/^https:\/\/[^/]*(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)\//.test(info.url)) {
      throw new Error("unexpected media url");
    }
    if (info.file_size && info.file_size > MAX_MEDIA_BYTES) throw new Error("media too large");
    const file = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
    if (!file.ok) throw new Error(`media download ${file.status}`);
    const data = Buffer.from(await file.arrayBuffer());
    if (data.length > MAX_MEDIA_BYTES) throw new Error("media too large");
    return { data, mimeType: info.mime_type || file.headers.get("content-type") || "application/octet-stream" };
  } catch (e) {
    logger.warn("whatsapp.media_download_failed", { vendorId, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/**
 * Japora bot — interactive buttons / list messages. Buttons can be either a
 * short button list (max 3) or sectioned list rows (catalog browse).
 */
export type InteractiveButton = { id: string; title: string };
export type InteractiveListSection = {
  title: string;
  rows: { id: string; title: string; description?: string }[];
};

export type OutboundInteractive = {
  vendorId: string;
  to: string;
  header?: string;
  body: string;
  footer?: string;
  /** Label of the button that opens a list message. */
  listButton?: string;
  buttons: InteractiveButton[] | InteractiveListSection[];
  orderId?: string | null;
  broadcastId?: string | null;
  overrideToken?: string;
  overridePhoneNumberId?: string;
};

export type OutboundTemplate = {
  vendorId: string;
  to: string;
  templateName: string;
  languageCode: string;
  // Meta template components — left as `unknown[]` to avoid coupling to one
  // provider's shape. Stub provider just logs the count.
  components?: unknown[];
  // Optional shorthand for body text parameters (converted into a body component).
  parameters?: string[];
  orderId?: string | null;
  broadcastId?: string | null;
  overrideToken?: string;
  overridePhoneNumberId?: string;
};

function isSectionList(
  b: InteractiveButton[] | InteractiveListSection[],
): b is InteractiveListSection[] {
  return Array.isArray(b) && b.length > 0 && "rows" in (b[0] as object);
}

interface InteractiveCapable {
  name: string;
  sendInteractive(msg: OutboundInteractive): Promise<{ status: string; providerId?: string }>;
  sendTemplate(msg: OutboundTemplate): Promise<{ status: string; providerId?: string }>;
}

class StubInteractive implements InteractiveCapable {
  name = "stub";
  async sendInteractive(msg: OutboundInteractive) {
    logger.info("whatsapp.stub_interactive", {
      vendorId: msg.vendorId,
      to: digitsOnly(msg.to),
      bodyLength: msg.body.length,
      buttonCount: msg.buttons.length,
      kind: isSectionList(msg.buttons) ? "list" : "buttons",
    });
    return { status: "stubbed" };
  }
  async sendTemplate(msg: OutboundTemplate) {
    logger.info("whatsapp.stub_template", {
      vendorId: msg.vendorId,
      to: digitsOnly(msg.to),
      templateName: msg.templateName,
      languageCode: msg.languageCode,
      componentCount: msg.components?.length ?? 0,
    });
    return { status: "stubbed" };
  }
}

class CloudApiInteractive implements InteractiveCapable {
  name = "cloud-api";
  constructor(
    private token: string,
    private phoneNumberId: string,
  ) {}

  private async post(payload: unknown) {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${this.phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new Error(
        `WhatsApp Cloud API error ${res.status}: ${await res.text()}`,
      );
    }
    const data = (await res.json()) as { messages?: { id?: string }[] };
    return { status: "sent", providerId: data.messages?.[0]?.id };
  }

  async sendInteractive(msg: OutboundInteractive) {
    const isList = isSectionList(msg.buttons);
    const interactive: Record<string, unknown> = isList
      ? {
          type: "list",
          ...(msg.header ? { header: { type: "text", text: msg.header } } : {}),
          body: { text: msg.body },
          ...(msg.footer ? { footer: { text: msg.footer } } : {}),
          action: {
            button: msg.listButton || "Voir les options",
            sections: (msg.buttons as InteractiveListSection[]).map((s) => ({
              title: s.title,
              rows: s.rows.map((r) => ({
                id: r.id,
                title: r.title,
                ...(r.description ? { description: r.description } : {}),
              })),
            })),
          },
        }
      : {
          type: "button",
          ...(msg.header ? { header: { type: "text", text: msg.header } } : {}),
          body: { text: msg.body },
          ...(msg.footer ? { footer: { text: msg.footer } } : {}),
          action: {
            buttons: (msg.buttons as InteractiveButton[]).map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title },
            })),
          },
        };
    return this.post({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: digitsOnly(msg.to),
      type: "interactive",
      interactive,
    });
  }

  async sendTemplate(msg: OutboundTemplate) {
    const components =
      msg.components ??
      (msg.parameters && msg.parameters.length > 0
        ? [
            {
              type: "body",
              parameters: msg.parameters.map((text) => ({ type: "text", text })),
            },
          ]
        : undefined);
    return this.post({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: digitsOnly(msg.to),
      type: "template",
      template: {
        name: msg.templateName,
        language: { code: msg.languageCode },
        ...(components ? { components } : {}),
      },
    });
  }
}

function getInteractive(
  overrideToken?: string,
  overridePhoneNumberId?: string,
): InteractiveCapable {
  if (process.env.NODE_ENV === "test" || process.env.WATURU_TEST_MODE === "1") {
    return new StubInteractive();
  }
  const token = (overrideToken || "").trim();
  const phoneNumberId = (overridePhoneNumberId || "").trim();
  if (token && phoneNumberId) {
    return new CloudApiInteractive(token, phoneNumberId);
  }
  return new StubInteractive();
}

/** Send a WhatsApp interactive message (buttons or list). Logs + persists. */
export async function sendWhatsAppInteractive(msg: OutboundInteractive) {
  const creds = await resolveVendorCloudCredentials(msg.vendorId);
  const provider = getInteractive(
    msg.overrideToken || creds.token,
    msg.overridePhoneNumberId || creds.phoneNumberId,
  );
  let status = "stubbed";
  let providerId: string | undefined;
  let error: string | undefined;
  try {
    const r = await provider.sendInteractive(msg);
    status = r.status;
    providerId = r.providerId;
  } catch (e) {
    status = "failed";
    error = e instanceof Error ? e.message : String(e);
  }
  const storedBody =
    status === "failed" && error
      ? `[interactive] ${msg.body}\n[ERROR: ${error.slice(0, 500)}]`
      : `[interactive] ${msg.body}`;
  const record = await prisma.whatsAppMessage.create({
    data: {
      vendorId: msg.vendorId,
      direction: "OUT",
      contact: msg.to,
      body: storedBody,
      status,
      messageId: providerId ?? null,
      orderId: msg.orderId ?? null,
      broadcastId: msg.broadcastId ?? null,
    },
  });

  if (status === "failed" && error) {
    const explained = explainWhatsAppOrAiError(error, "whatsapp_send");
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "error",
      ...explained,
      details: error.slice(0, 400),
      contact: msg.to,
    });
  } else if (status === "sent") {
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "ok",
      title: "Réponse interactive envoyée via Meta Cloud API",
      message: `Réponse envoyée avec succès au numéro ${msg.to}.`,
      titleEn: "Interactive reply sent through Meta Cloud API",
      messageEn: `Reply sent to ${msg.to}.`,
      contact: msg.to,
      markOutboundOk: true,
    });
  }

  return { record, provider: provider.name, status, providerId, error };
}

/**
 * Send the "Quelle boutique ?" list on the shared Japora number. No shop is
 * chosen yet, so the message uses the server's Japora credentials and is not
 * stored in any shop's inbox (it is logged). Falls back to plain text.
 */
export async function sendSharedNumberPicker(msg: {
  to: string;
  phoneNumberId?: string;
  body: string;
  footer?: string;
  listButton?: string;
  sections?: InteractiveListSection[];
  textFallback: string;
}): Promise<{ status: string; kind: "list" | "text" }> {
  if (msg.sections && msg.sections.length > 0) {
    try {
      const r = await getInteractive(undefined, msg.phoneNumberId).sendInteractive({
        vendorId: "",
        to: msg.to,
        body: msg.body,
        footer: msg.footer,
        listButton: msg.listButton,
        buttons: msg.sections,
      });
      logger.info("whatsapp.shared_picker_sent", { to: digitsOnly(msg.to), kind: "list", status: r.status });
      return { status: r.status, kind: "list" };
    } catch (e) {
      logger.warn("whatsapp.shared_picker_list_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  try {
    const r = await getProvider(undefined, msg.phoneNumberId).send({ vendorId: "", to: msg.to, body: msg.textFallback });
    logger.info("whatsapp.shared_picker_sent", { to: digitsOnly(msg.to), kind: "text", status: r.status });
    return { status: r.status, kind: "text" };
  } catch (e) {
    logger.error("whatsapp.shared_picker_failed", { error: e instanceof Error ? e.message : String(e) });
    return { status: "failed", kind: "text" };
  }
}

/** Send a pre-approved WhatsApp template message. Logs + persists. */
export async function sendWhatsAppTemplate(msg: OutboundTemplate) {
  const creds = await resolveVendorCloudCredentials(msg.vendorId);
  const provider = getInteractive(
    msg.overrideToken || creds.token,
    msg.overridePhoneNumberId || creds.phoneNumberId,
  );
  let status = "stubbed";
  let providerId: string | undefined;
  let error: string | undefined;
  try {
    const r = await provider.sendTemplate(msg);
    status = r.status;
    providerId = r.providerId;
  } catch (e) {
    status = "failed";
    error = e instanceof Error ? e.message : String(e);
  }
  const storedBody =
    status === "failed" && error
      ? `[template:${msg.templateName}] [ERROR: ${error.slice(0, 500)}]`
      : `[template:${msg.templateName}]`;
  const record = await prisma.whatsAppMessage.create({
    data: {
      vendorId: msg.vendorId,
      direction: "OUT",
      contact: msg.to,
      body: storedBody,
      status,
      messageId: providerId ?? null,
      orderId: msg.orderId ?? null,
      broadcastId: msg.broadcastId ?? null,
    },
  });

  if (status === "failed" && error) {
    const explained = explainWhatsAppOrAiError(error, "whatsapp_send");
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "error",
      ...explained,
      details: error.slice(0, 400),
      contact: msg.to,
    });
  }

  return { record, provider: provider.name, status, providerId, error };
}

/** Send a message via the active provider and persist a log row either way. */
export async function sendWhatsApp(msg: OutboundMessage) {
  const creds = await resolveVendorCloudCredentials(msg.vendorId);
  const provider = getProvider(
    msg.overrideToken || creds.token,
    msg.overridePhoneNumberId || creds.phoneNumberId,
  );
  let status = "stubbed";
  let error: string | undefined;
  let providerId: string | undefined;

  try {
    const result = await provider.send(msg);
    status = result.status;
    providerId = result.providerId;
  } catch (e) {
    status = "failed";
    error = e instanceof Error ? e.message : String(e);
  }

  const storedBody =
    status === "failed" && error
      ? `${msg.body}\n[ERROR: ${error.slice(0, 500)}]`
      : msg.body;

  const record = await prisma.whatsAppMessage.create({
    data: {
      vendorId: msg.vendorId,
      direction: "OUT",
      contact: msg.to,
      body: storedBody,
      status,
      messageId: providerId ?? null,
      orderId: msg.orderId ?? null,
      broadcastId: msg.broadcastId ?? null,
    },
  });

  if (status === "failed" && error) {
    const explained = explainWhatsAppOrAiError(error, "whatsapp_send");
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "error",
      ...explained,
      details: error.slice(0, 400),
      contact: msg.to,
    });
  } else if (status === "sent") {
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "ok",
      title: "Message envoyé via Meta Cloud API",
      message: `Message texte envoyé avec succès au numéro ${msg.to}.`,
      titleEn: "Message sent through Meta Cloud API",
      messageEn: `Text message sent to ${msg.to}.`,
      contact: msg.to,
      markOutboundOk: true,
    });
  }

  return { record, provider: provider.name, status, providerId, error };
}

/**
 * Apply a delivery-status update from Meta's webhook `statuses[]` to the matching
 * outbound message. status ∈ sent | delivered | read | failed. We never
 * downgrade (read → delivered) since events can arrive out of order.
 */
const STATUS_RANK: Record<string, number> = {
  stubbed: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 1,
};

export async function applyStatusUpdate(messageId: string, status: string): Promise<boolean> {
  const id = (messageId || "").trim();
  const next = (status || "").trim().toLowerCase();
  if (!id || !next) return false;

  const row = await prisma.whatsAppMessage.findFirst({
    where: { messageId: id },
    select: { id: true, status: true },
  });
  if (!row) return false;

  // Don't move backwards (out-of-order webhooks), but always honour "failed".
  const cur = STATUS_RANK[row.status] ?? 0;
  const nxt = STATUS_RANK[next] ?? 0;
  if (next !== "failed" && nxt <= cur) return false;

  await prisma.whatsAppMessage.update({ where: { id: row.id }, data: { status: next } });
  logger.info("whatsapp.status_update", { messageId: id, status: next });
  return true;
}

/* =====================================================================
 * The one gateway for every message Japora sends a buyer.
 *
 * It replaces a comment that claimed replies inside the 24-hour window were
 * free. Since 1 October 2026 they are not: service messages are billed past
 * 1,000 per business phone number per month, and with no payment method on
 * file Meta stops delivering them — a shop goes silent mid-conversation.
 *
 * It also fixes a quieter fault. Callers used to send free-form text whatever
 * the window said. Outside the window Meta does not deliver free-form text;
 * it answers 131047. The two sends most likely to land there are the two that
 * matter most — the paid-order receipt and the next-morning cart nudge — so
 * the failure was both invisible and expensive.
 *
 * `sendToBuyer` resolves the window first and then picks exactly one path:
 * free-form when the window allows it, an approved template when it does not,
 * and an explicit, visible refusal when neither is possible. It never sends a
 * message that cannot arrive.
 * ===================================================================== */

/** Is the buyer's 24h service window with this shop open? */
export async function isWithinServiceWindow(
  vendorId: string,
  contact: string,
  withinMs: number = SERVICE_WINDOW_MS,
): Promise<boolean> {
  const phone = digitsOnly(contact);
  if (!phone) return false;
  const win = await prisma.buyerWindow.findUnique({
    where: { vendorId_phone: { vendorId, phone } },
    select: { lastInboundAt: true },
  });
  if (!win) return false;
  return Date.now() - win.lastInboundAt.getTime() < withinMs;
}

export type SendToBuyerResult = {
  status: string;
  plan: SendPlan;
  path: "free_form" | "template" | "skipped";
  billable: boolean;
  record?: Awaited<ReturnType<typeof sendWhatsApp>>["record"];
  provider?: string;
  providerId?: string;
  error?: string;
  skippedReason?: string;
};

/**
 * Send a buyer a message the only way Meta will deliver it.
 *
 * `category` is what the message IS, not what we would like it to cost:
 * `service` for replies and receipts, `utility` for order and payment events,
 * `marketing` for anything promotional. Marketing never goes free-form inside
 * a plain service window — it needs an approved template and the opt-in that
 * comes with it.
 *
 * `purpose` names a registered template to fall back on when the window is
 * shut. With no template registered the send is refused rather than attempted,
 * and the shop is told why, because an attempt would be dropped by Meta.
 */
/**
 * What Meta would let us send this buyer right now, without sending anything.
 *
 * Exported for callers that must decide BEFORE they act — the maintenance
 * retry, which would otherwise re-send text Meta has already refused, and pay
 * for the attempt. `sendToBuyer` uses the same function, so the two can never
 * disagree about a buyer's window.
 */
export async function planForBuyer(opts: {
  vendorId: string;
  to: string;
  category: MessageCategory;
  overridePhoneNumberId?: string;
}): Promise<SendPlan> {
  const creds = await resolveVendorCloudCredentials(opts.vendorId);
  return resolveSendPlan({
    vendorId: opts.vendorId,
    phone: opts.to,
    category: opts.category,
    numberKey: numberKeyFor(opts.vendorId, opts.overridePhoneNumberId || creds.phoneNumberId),
  });
}

export async function sendToBuyer(msg: {
  vendorId: string;
  to: string;
  category: MessageCategory;
  body: string;
  purpose?: TemplatePurpose;
  templateName?: string;
  languageCode?: string;
  components?: unknown[];
  orderId?: string | null;
  broadcastId?: string | null;
  /**
   * Set by fan-out callers that report per recipient themselves. A refusal
   * writes one diagnostic, and the diagnostics ring holds 15 — so a blast to
   * 500 followers would evict every real error with 500 copies of the same
   * warning, at a Vendor read and write each.
   */
  quietDiagnostic?: boolean;
  overrideToken?: string;
  overridePhoneNumberId?: string;
}): Promise<SendToBuyerResult> {
  const creds = await resolveVendorCloudCredentials(msg.vendorId);
  const numberKey = numberKeyFor(
    msg.vendorId,
    msg.overridePhoneNumberId || creds.phoneNumberId,
  );

  const plan = await resolveSendPlan({
    vendorId: msg.vendorId,
    phone: msg.to,
    category: msg.category,
    numberKey,
  });

  const template = msg.templateName
    ? { name: msg.templateName, languageCode: msg.languageCode || "fr" }
    : msg.purpose
      ? resolveTemplate(msg.purpose)
      : null;

  if (plan.freeForm) {
    const r = await sendWhatsApp({
      vendorId: msg.vendorId,
      to: msg.to,
      body: msg.body,
      orderId: msg.orderId,
      broadcastId: msg.broadcastId,
      overrideToken: msg.overrideToken,
      overridePhoneNumberId: msg.overridePhoneNumberId,
    });
    // Only a send Meta actually accepted draws down the allowance. "stubbed"
    // means the stub provider logged it and no message left Japora, so booking
    // it inflated the counter with messages that were never billed — and the
    // webhook's own booking already used `=== "sent"`, so the two paths
    // disagreed about what the number meant.
    if (r.status === "sent") {
      await noteOutbound({ vendorId: msg.vendorId, phone: msg.to, plan, numberKey });
    }
    logger.info("whatsapp.send_to_buyer", {
      vendorId: msg.vendorId,
      path: "free_form",
      state: plan.state,
      category: msg.category,
      billable: plan.billable,
    });

    // 131047 means Meta considers the 24-hour window shut, whatever our own
    // row says — and it says so about nothing else (an unreachable number is
    // 131026). Our row can be behind: the window also resets on a voice call,
    // which this webhook does not subscribe to, and Meta documents occasional
    // refusals inside a window it still shows as valid.
    //
    // So Meta is the authority here. Retrying the same text would fail
    // forever; a template is the one thing that can still arrive.
    const windowShut = !!r.error && r.error.includes("131047");
    if (r.status === "failed" && windowShut && template) {
      logger.warn("whatsapp.window.meta_says_closed", {
        vendorId: msg.vendorId,
        state: plan.state,
        template: template.name,
      });
      const t = await sendWhatsAppTemplate({
        vendorId: msg.vendorId,
        to: msg.to,
        templateName: template.name,
        languageCode: template.languageCode,
        components: msg.components,
        orderId: msg.orderId,
        overrideToken: msg.overrideToken,
        overridePhoneNumberId: msg.overridePhoneNumberId,
      });
      return { ...t, plan, path: "template", billable: true };
    }

    return { ...r, plan, path: "free_form", billable: plan.billable };
  }

  if (template) {
    const r = await sendWhatsAppTemplate({
      vendorId: msg.vendorId,
      to: msg.to,
      templateName: template.name,
      languageCode: template.languageCode,
      components: msg.components,
      orderId: msg.orderId,
      overrideToken: msg.overrideToken,
      overridePhoneNumberId: msg.overridePhoneNumberId,
    });
    if (r.status === "sent") {
      await noteOutbound({ vendorId: msg.vendorId, phone: msg.to, plan, numberKey });
    }
    logger.info("whatsapp.send_to_buyer", {
      vendorId: msg.vendorId,
      path: "template",
      state: plan.state,
      category: msg.category,
      template: template.name,
      billable: true,
    });
    return { ...r, plan, path: "template", billable: true };
  }

  // Nothing can be delivered. Record the attempt so it is visible in the
  // shop's message history rather than lost, and tell the merchant what is
  // missing — an approved template — instead of failing silently at Meta.
  //
  // A refusal is not final: callers are expected to try again once a template
  // is registered. So for a message tied to an order, the refusal UPDATES the
  // existing skip row rather than adding one. Without that, a webhook that
  // redelivers twenty times leaves twenty identical rows in the shop's history.
  const body = `${msg.body}\n[NON ENVOYÉ : ${plan.reason}]`;
  const prior = msg.orderId
    ? await prisma.whatsAppMessage.findFirst({
        where: {
          vendorId: msg.vendorId,
          orderId: msg.orderId,
          direction: "OUT",
          status: "skipped",
          contact: msg.to,
        },
        select: { id: true },
      })
    : null;
  const record = prior
    ? await prisma.whatsAppMessage.update({ where: { id: prior.id }, data: { body } })
    : await prisma.whatsAppMessage.create({
        data: {
          vendorId: msg.vendorId,
          direction: "OUT",
          contact: msg.to,
          body,
          status: "skipped",
          orderId: msg.orderId ?? null,
          broadcastId: msg.broadcastId ?? null,
        },
      });

  if (!msg.quietDiagnostic) {
    await recordVendorDiagnostic(msg.vendorId, {
      stage: "whatsapp_send",
      severity: "warning",
      title: "Message non envoyé : fenêtre fermée, aucun modèle approuvé",
      message:
        `Le client ${msg.to} n'a pas écrit depuis plus de 24 h. Hors de cette fenêtre, ` +
        `Meta ne délivre qu'un modèle approuvé. Enregistrez un modèle ${msg.category} ` +
        `pour que ce message parte.`,
      titleEn: "Message not sent: window closed, no approved template",
      messageEn:
        `${msg.to} has not written in over 24 hours. Outside that window Meta only ` +
        `delivers an approved template. Register a ${msg.category} template so this ` +
        `message can be sent.`,
      contact: msg.to,
    });
  }

  logger.warn("whatsapp.send_to_buyer", {
    vendorId: msg.vendorId,
    path: "skipped",
    state: plan.state,
    category: msg.category,
    reason: plan.reason,
  });

  return {
    status: "skipped",
    plan,
    path: "skipped",
    billable: false,
    record,
    skippedReason: plan.reason,
  };
}

/**
 * Backwards-compatible wrapper. Existing callers pass a body and an optional
 * template name and mean "a service update"; `sendToBuyer` is the full gateway.
 */
export async function sendCustomerUpdate(msg: {
  vendorId: string;
  to: string;
  body: string;
  orderId?: string | null;
  category?: MessageCategory;
  purpose?: TemplatePurpose;
  templateName?: string;
  languageCode?: string;
  components?: unknown[];
  overrideToken?: string;
  overridePhoneNumberId?: string;
}) {
  const r = await sendToBuyer({ ...msg, category: msg.category ?? "service" });
  return { ...r, inWindow: r.plan.freeForm };
}
