/* =====================================================================
 * Approved template names, by what the message is for.
 *
 * Outside the 24-hour window Meta delivers nothing but an APPROVED template,
 * and a template name cannot be guessed: it is registered per WhatsApp
 * Business Account and reviewed by Meta. So this module never invents one. It
 * reads what the deployment has actually registered, and returns null when
 * nothing is registered — which is the honest answer, and lets the caller say
 * so to the merchant instead of sending a message that will be dropped.
 *
 * Share only UTILITY templates across shops — order confirmed, out for
 * delivery, payment received — which draw few complaints. Keep every
 * PROMOTIONAL template per-shop, so one bad template costs one shop and not
 * five hundred.
 * ===================================================================== */

export type TemplatePurpose =
  /** "Your payment was received" — to the buyer. Utility. */
  | "payment_received_buyer"
  /** "You have been paid" — to the shop. Utility. */
  | "payment_received_vendor"
  /** "Your order is confirmed" — to the buyer. Utility. */
  | "order_confirmation"
  /** "You left something in your basket" — to the buyer. Marketing. */
  | "cart_reminder";

const ENV_BY_PURPOSE: Record<TemplatePurpose, string> = {
  payment_received_buyer: "WA_TPL_PAYMENT_RECEIVED_BUYER",
  payment_received_vendor: "WA_TPL_PAYMENT_RECEIVED_VENDOR",
  order_confirmation: "WA_TPL_ORDER_CONFIRMATION",
  cart_reminder: "WA_TPL_CART_REMINDER",
};

/** Meta's own name rule for templates: lowercase, digits and underscores. */
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
/** `fr`, `fr_FR` — Meta's language code shape. */
const LANGUAGE_CODE = /^[a-z]{2}(?:_[A-Z]{2})?$/;

export type ResolvedTemplate = { name: string; languageCode: string };

/**
 * The template registered for this purpose, or null when none is.
 *
 * A malformed value is treated as absent rather than sent: Meta would reject
 * it, and a rejection outside the window means the buyer hears nothing.
 */
export function resolveTemplate(purpose: TemplatePurpose): ResolvedTemplate | null {
  const raw = (process.env[ENV_BY_PURPOSE[purpose]] || "").trim();
  if (!raw) return null;

  // "name" or "name:fr_FR".
  const [namePart, langPart] = raw.split(":");
  const name = (namePart || "").trim();
  if (!TEMPLATE_NAME.test(name)) return null;

  const fallback = (process.env.WA_TPL_LANG || "fr").trim();
  const languageCode = (langPart || fallback).trim();
  if (!LANGUAGE_CODE.test(languageCode)) return null;

  return { name, languageCode };
}

/**
 * The body parameters an `order_confirmation` template is registered with.
 *
 * Both call sites that send this template — a new order, and a transition to
 * CONFIRMED — must pass the same shape, in the same order. They did not: one
 * sent three parameters and the other sent none, so whichever shape the shop
 * registered in WhatsApp Manager, Meta rejected the other call site. A
 * template's parameter list is part of its contract, so it lives here with the
 * name rather than being written out at each send.
 *
 * Positions: {{1}} customer name · {{2}} order reference · {{3}} date.
 */
export function orderConfirmationComponents(customerName: string, orderId: string) {
  return [
    {
      type: "body",
      parameters: [
        { type: "text", text: customerName || "Client" },
        { type: "text", text: orderId.slice(-6).toUpperCase() },
        { type: "text", text: new Date().toLocaleDateString("fr-FR") },
      ],
    },
  ];
}
