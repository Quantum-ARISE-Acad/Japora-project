import { prisma } from "./db";
import { logger } from "./logger";
import { digitsOnly } from "./utils";

/* =====================================================================
 * What Meta will let us send to one buyer right now, and what it costs.
 *
 * Three rules decide every outbound message, and the code used to know
 * none of them:
 *
 *  1. The 24-hour CUSTOMER SERVICE WINDOW opens when the buyer messages
 *     the shop. Inside it, free-form text is allowed. Outside it, only an
 *     approved template is delivered — anything else comes back 131047.
 *
 *  2. The FREE ENTRY POINT WINDOW opens when the shop first replies to a
 *     buyer who arrived from a Click-to-WhatsApp ad, and stays open for up
 *     to 7 days. Inside it, marketing, utility, authentication AND service
 *     messages are all free. This is the one mechanism that makes the
 *     marketing half pay for the commerce half.
 *
 *  3. Since 1 October 2026 service messages are BILLED past 1,000 per
 *     business phone number per calendar month, with no rollover. The
 *     comment this module replaces claimed in-window replies were free;
 *     that stopped being true, silently, and billably.
 *
 * Nothing here sends anything. It resolves what may be sent and what it
 * costs, so `sendToBuyer` in ./whatsapp.ts has one decision to make.
 * ===================================================================== */

/** Meta's message categories. Only `service` draws on the monthly allowance. */
export type MessageCategory = "service" | "utility" | "marketing" | "authentication";

export type WindowState =
  /** Click-to-WhatsApp window open: free, any category, free-form allowed. */
  | "free_entry"
  /** Service window open, inside the month's 1,000 free service messages. */
  | "service_free"
  /** Service window open, allowance spent — every message billed. */
  | "service_billed"
  /** Nothing open. Template only; free-form text will not be delivered. */
  | "closed";

export type SendPlan = {
  state: WindowState;
  /** May this message go as free-form text, or must it be a template? */
  freeForm: boolean;
  /** Does Meta bill it? */
  billable: boolean;
  /** Does it spend one of the month's 1,000 free service messages? */
  spendsAllowance: boolean;
  /** Set when sending this message is what opens the free entry window. */
  opensFreeEntry: boolean;
  /** Short machine-readable reason, for logs and tests. */
  reason: string;
};

/** Meta's 24-hour customer service window. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** "May remain open for up to 7 days" — Meta, free entry point conversations. */
export const FREE_ENTRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Free service messages per business phone number per calendar month. */
export const FREE_SERVICE_MESSAGES_PER_MONTH = 1000;

/**
 * The key Meta meters against: the SENDING phone number, not the vendor.
 * Vendors on Japora's shared number share one allowance, exactly as they do
 * at Meta. A shop with no number configured still counts against something
 * stable so the figure never silently resets.
 */
export function numberKeyFor(vendorId: string, phoneNumberId?: string | null): string {
  const id = (phoneNumberId || "").trim();
  return id ? `wa:${id}` : `vendor:${vendorId}`;
}

/** `YYYY-MM` in UTC, matching Meta's calendar-month reset. */
export function billingPeriod(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Record an inbound message: it opens the service window, and when it carries
 * a Click-to-WhatsApp referral it also grants a free entry point window that
 * the next outbound reply will spend.
 *
 * A fresh referral clears any previous expiry, because a new click is a new
 * entitlement that the next reply opens afresh.
 *
 * Never throws: an inbound message must still be handled if this write fails.
 */
export async function recordInbound(opts: {
  vendorId: string;
  phone: string;
  at?: Date;
  ctwaClid?: string | null;
  ctwaSourceId?: string | null;
  bsuid?: string | null;
}): Promise<void> {
  const phone = digitsOnly(opts.phone);
  if (!phone) return;
  const at = opts.at ?? new Date();
  const clid = opts.ctwaClid?.trim() || null;
  const sourceId = opts.ctwaSourceId?.trim() || null;
  const bsuid = opts.bsuid?.trim() || null;
  const hasReferral = Boolean(clid || sourceId);

  try {
    await prisma.buyerWindow.upsert({
      where: { vendorId_phone: { vendorId: opts.vendorId, phone } },
      create: {
        vendorId: opts.vendorId,
        phone,
        lastInboundAt: at,
        ctwaClid: clid,
        ctwaSourceId: sourceId,
        ctwaReferralAt: hasReferral ? at : null,
        bsuid,
      },
      update: {
        lastInboundAt: at,
        // A referral overwrites; a plain message leaves the ad attribution
        // alone rather than erasing where the buyer came from.
        ...(hasReferral
          ? { ctwaClid: clid, ctwaSourceId: sourceId, ctwaReferralAt: at, freeEntryExpiresAt: null }
          : {}),
        ...(bsuid ? { bsuid } : {}),
      },
    });
  } catch (e) {
    logger.warn("whatsapp.window.record_inbound_failed", {
      vendorId: opts.vendorId,
      error: String(e),
    });
  }
}

/** How many service messages this number has already spent this month. */
async function serviceCountFor(numberKey: string, period: string): Promise<number> {
  try {
    const row = await prisma.messagingUsage.findUnique({
      where: { numberKey_period: { numberKey, period } },
      select: { serviceCount: true },
    });
    return row?.serviceCount ?? 0;
  } catch (e) {
    logger.warn("whatsapp.window.usage_read_failed", { numberKey, error: String(e) });
    // Unknown usage is treated as spent: the safe failure is to believe a
    // message costs money, never to believe it is free.
    return FREE_SERVICE_MESSAGES_PER_MONTH;
  }
}

/**
 * What may be sent to this buyer right now, in this category.
 *
 * Resolved in cost order: free entry point, then the service window with its
 * allowance, then nothing. A category that Meta will not accept as free-form
 * in a plain service window (marketing) is pushed to the template path even
 * though the window is open — that is a policy rule, not a cost one.
 */
export async function resolveSendPlan(opts: {
  vendorId: string;
  phone: string;
  category: MessageCategory;
  numberKey: string;
  now?: Date;
}): Promise<SendPlan> {
  const now = opts.now ?? new Date();
  const phone = digitsOnly(opts.phone);
  if (!phone) {
    return {
      state: "closed",
      freeForm: false,
      billable: false,
      spendsAllowance: false,
      opensFreeEntry: false,
      reason: "no_phone",
    };
  }

  let win: {
    lastInboundAt: Date;
    ctwaReferralAt: Date | null;
    freeEntryExpiresAt: Date | null;
  } | null = null;
  try {
    win = await prisma.buyerWindow.findUnique({
      where: { vendorId_phone: { vendorId: opts.vendorId, phone } },
      select: { lastInboundAt: true, ctwaReferralAt: true, freeEntryExpiresAt: true },
    });
  } catch (e) {
    logger.warn("whatsapp.window.read_failed", { vendorId: opts.vendorId, error: String(e) });
    // A read failure must not invent an open window: a free-form send would
    // be rejected by Meta and lost. Fall through to the template path.
    return {
      state: "closed",
      freeForm: false,
      billable: true,
      spendsAllowance: false,
      opensFreeEntry: false,
      reason: "window_unreadable",
    };
  }

  if (!win) {
    return {
      state: "closed",
      freeForm: false,
      billable: true,
      spendsAllowance: false,
      opensFreeEntry: false,
      reason: "never_messaged",
    };
  }

  // 1. The free entry point window, already open.
  if (win.freeEntryExpiresAt && win.freeEntryExpiresAt.getTime() > now.getTime()) {
    return {
      state: "free_entry",
      freeForm: true,
      billable: false,
      spendsAllowance: false,
      opensFreeEntry: false,
      reason: "free_entry_open",
    };
  }

  const serviceOpen = now.getTime() - win.lastInboundAt.getTime() < SERVICE_WINDOW_MS;

  // 2. A referral is waiting to be spent: THIS reply opens the 7-day window.
  //    Only inside the service window — Meta's free entry point is a reply to
  //    a conversation the buyer started, not a licence to message them later.
  if (win.ctwaReferralAt && !win.freeEntryExpiresAt && serviceOpen) {
    return {
      state: "free_entry",
      freeForm: true,
      billable: false,
      spendsAllowance: false,
      opensFreeEntry: true,
      reason: "free_entry_opening",
    };
  }

  // 3. The plain 24-hour service window.
  if (serviceOpen) {
    // Marketing is never free-form in a plain service window: it needs an
    // approved marketing template and the opt-in that goes with it.
    if (opts.category === "marketing") {
      return {
        state: "service_free",
        freeForm: false,
        billable: true,
        spendsAllowance: false,
        opensFreeEntry: false,
        reason: "marketing_needs_template",
      };
    }
    const spent = await serviceCountFor(opts.numberKey, billingPeriod(now));
    const free = spent < FREE_SERVICE_MESSAGES_PER_MONTH;
    return {
      state: free ? "service_free" : "service_billed",
      freeForm: true,
      billable: !free,
      // Anything sent free-form inside this window IS a service message,
      // whatever the caller meant by it, so it spends the allowance.
      spendsAllowance: true,
      opensFreeEntry: false,
      reason: free ? "service_window_free" : "service_window_billed",
    };
  }

  // 4. Nothing open.
  return {
    state: "closed",
    freeForm: false,
    billable: true,
    spendsAllowance: false,
    opensFreeEntry: false,
    reason: "window_closed",
  };
}

/**
 * Book what a send actually consumed: open the free entry window when this
 * message was the reply that opened it, and spend one of the month's free
 * service messages when it was one.
 *
 * Call it only after a send that was accepted — a failed send costs nothing.
 * Never throws: accounting must not fail a delivered message.
 */
export async function noteOutbound(opts: {
  vendorId: string;
  phone: string;
  plan: SendPlan;
  numberKey: string;
  now?: Date;
}): Promise<void> {
  const now = opts.now ?? new Date();
  const phone = digitsOnly(opts.phone);
  if (!phone) return;

  if (opts.plan.opensFreeEntry) {
    try {
      await prisma.buyerWindow.updateMany({
        // Only when still unopened, so two concurrent replies cannot push the
        // expiry out twice and hand the shop an extra week it never earned.
        where: { vendorId: opts.vendorId, phone, freeEntryExpiresAt: null },
        data: { freeEntryExpiresAt: new Date(now.getTime() + FREE_ENTRY_WINDOW_MS) },
      });
    } catch (e) {
      logger.warn("whatsapp.window.open_free_entry_failed", {
        vendorId: opts.vendorId,
        error: String(e),
      });
    }
  }

  if (opts.plan.spendsAllowance) {
    const period = billingPeriod(now);
    try {
      await prisma.messagingUsage.upsert({
        where: { numberKey_period: { numberKey: opts.numberKey, period } },
        create: {
          numberKey: opts.numberKey,
          period,
          serviceCount: 1,
          vendorId: opts.vendorId,
        },
        update: { serviceCount: { increment: 1 } },
      });
    } catch (e) {
      logger.warn("whatsapp.window.usage_increment_failed", {
        numberKey: opts.numberKey,
        error: String(e),
      });
    }
  }
}

/** Read-only view of a buyer's window, for the dashboard and for tests. */
export async function describeWindow(vendorId: string, phone: string) {
  const digits = digitsOnly(phone);
  if (!digits) return null;
  return prisma.buyerWindow.findUnique({
    where: { vendorId_phone: { vendorId, phone: digits } },
  });
}
