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
 *     buyer who arrived from a Click-to-WhatsApp ad. Inside it, marketing,
 *     utility, authentication AND service messages are all free. This is the
 *     one mechanism that makes the marketing half pay for the commerce half.
 *
 *     It is a PRICING window and nothing else. It does not extend rule 1,
 *     and the two run independently: Meta's pricing page says plainly that
 *     "Businesses can only send non-template messages to users when this
 *     window is open", meaning the 24-hour one. So on day 3 of a free entry
 *     point conversation an approved template is mandatory — free-form text
 *     there is lost to 131047 even though the message would have been free.
 *     Treating the free entry window as permission to send free-form put the
 *     exact fault this module exists to fix back for the Click-to-WhatsApp
 *     cohort, which is the cohort both halves of the product target.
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
  /** Service window open AND the Click-to-WhatsApp window is paying: free. */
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
/**
 * How long the free entry point window pays for, taken as 72 hours.
 *
 * Meta contradicts itself here, today. The developer pricing page says the
 * window "may remain open for up to 7 days"; Meta's own commercial pricing
 * page at whatsappbusiness.com still says "the following 3 days (72 hours)".
 * No changelog entry records a change from one to the other.
 *
 * So 72 hours is the figure both pages agree on, and the direction of the
 * error matters: this window decides only whether a message is reported FREE.
 * Claiming 7 days when Meta honours 3 would report as free messages it bills,
 * and under-report the allowance along with them — the module failing open,
 * which is the one direction it must never fail. Claiming 3 when Meta honours
 * 7 only over-states the cost.
 */
export const FREE_ENTRY_WINDOW_MS = 72 * 60 * 60 * 1000;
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
        // lastInboundAt is deliberately NOT set here — see the guarded bump
        // below, which refuses to move the window backwards.
        //
        // A referral overwrites; a plain message leaves the ad attribution
        // alone rather than erasing where the buyer came from.
        ...(hasReferral
          ? { ctwaClid: clid, ctwaSourceId: sourceId, ctwaReferralAt: at, freeEntryExpiresAt: null }
          : {}),
        ...(bsuid ? { bsuid } : {}),
      },
    });

    // The window only ever moves forward.
    //
    // Two sources write it now — messages and calls — and Meta does not
    // promise ordered delivery, so a retried or late webhook can carry an
    // older timestamp than one already recorded. Writing it unconditionally
    // would shorten a window that is genuinely open. The error is in the safe
    // direction (we would pay for a template where free text was allowed),
    // but a shorter window than Meta's is still the wrong answer, and a
    // business call's start_time can easily predate a message since.
    await prisma.buyerWindow.updateMany({
      where: { vendorId: opts.vendorId, phone, lastInboundAt: { lt: at } },
      data: { lastInboundAt: at },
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

  // The 24-hour window decides DELIVERY — free-form text or an approved
  // template — on its own, in every state. The free entry point window
  // decides only the PRICE. They are independent, so resolve them
  // separately: first what can be sent, then what it costs.
  const serviceOpen = now.getTime() - win.lastInboundAt.getTime() < SERVICE_WINDOW_MS;

  if (!serviceOpen) {
    const feeFree = !!win.freeEntryExpiresAt && win.freeEntryExpiresAt.getTime() > now.getTime();
    return {
      state: "closed",
      freeForm: false,
      // Worth distinguishing: inside a free entry point window the template
      // that carries this message costs nothing, so the shop should register
      // one rather than conclude the send is expensive.
      billable: !feeFree,
      spendsAllowance: false,
      opensFreeEntry: false,
      reason: feeFree ? "window_closed_free_entry_paying" : "window_closed",
    };
  }

  // The window is open, so free-form text will be delivered whatever the
  // category. What is left to decide is who pays.

  // Already inside a free entry point window: Meta charges for nothing.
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

  // A referral waiting to be spent: THIS reply opens the window.
  //
  // The referral must still be fresh, and that is a separate test from the
  // service window. A plain later message refreshes lastInboundAt but
  // deliberately leaves the referral fields alone, so checking only the
  // service window let a click from three months ago be redeemed today — a
  // free window Meta never granted, with every message in it reported free
  // and none of them drawn against the allowance.
  const referralFresh =
    !!win.ctwaReferralAt && now.getTime() - win.ctwaReferralAt.getTime() < SERVICE_WINDOW_MS;

  if (referralFresh && !win.freeEntryExpiresAt) {
    return {
      state: "free_entry",
      freeForm: true,
      billable: false,
      spendsAllowance: false,
      opensFreeEntry: true,
      reason: "free_entry_opening",
    };
  }

  // An ordinary open window. Every category goes free-form here, marketing
  // included: a free-form send is `{type: "text"}` and carries no category,
  // so Meta cannot classify it and will deliver it. Refusing marketing here
  // refused messages that would have arrived, and broke text-mode broadcasts
  // and follower blasts outright.
  //
  // Consent is enforced where the recipients are chosen, which is where it
  // belongs: broadcasts select on `marketingConsent` with a null
  // `marketingConsentRevokedAt`, and a follower has an `optInAt` and can
  // unsubscribe. Out of window, marketing does still need a marketing
  // TEMPLATE — those Meta does categorise, price and rate-limit per user.
  const spent = await serviceCountFor(opts.numberKey, billingPeriod(now));
  const free = spent < FREE_SERVICE_MESSAGES_PER_MONTH;
  return {
    state: free ? "service_free" : "service_billed",
    freeForm: true,
    billable: !free,
    spendsAllowance: true,
    reason: free ? "service_window_free" : "service_window_billed",
    opensFreeEntry: false,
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
      // Logged at error, not warn, on purpose. Reads fail CLOSED — an
      // unreadable usage row reports the allowance spent — but a lost WRITE
      // fails OPEN and stays that way: the month's figure is permanently low,
      // so later messages Meta bills are reported free. Nothing here can
      // repair that, so the only honest response is to make it loud.
      logger.error("whatsapp.window.usage_increment_failed", {
        numberKey: opts.numberKey,
        period,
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
