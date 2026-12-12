export const ORDER_STATUSES = [
  "NEW",
  "CONFIRMED",
  "PAID",
  "DELIVERED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

export function formatMoney(cents: number, currency = "USD"): string {
  const amount = (Number.isFinite(cents) ? cents : 0) / 100;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      ...(currency === "XOF" ? { currencyDisplay: "code" as const } : {}),
      maximumFractionDigits: currency === "XOF" ? 0 : 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** Convert a user-entered price string/number (e.g. "25.50") into integer cents. */
export function parsePriceToCents(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) return 0;
    return Math.round(input * 100);
  }
  const s = String(input).trim();
  // Reject any minus sign before stripping — otherwise "-50" would become "50".
  if (/-/.test(s)) return 0;
  const cleaned = s.replace(/[^0-9.]/g, "");
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return slug || "shop";
}

export function parseSizes(sizes: string): string[] {
  return sizes
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Build a https://wa.me deep link with an optional prefilled message. */
export function waMeLink(phone: string, text?: string): string {
  const digits = (phone || "").replace(/[^0-9]/g, "");
  const query = text ? `?text=${encodeURIComponent(text)}` : "";
  return `https://wa.me/${digits}${query}`;
}

export function digitsOnly(phone: string): string {
  return (phone || "").replace(/[^0-9]/g, "");
}

/**
 * Outbound WhatsApp statuses that mean the buyer never received the message.
 *
 * Used by every "have we already told them?" and "how many have we sent them?"
 * query, so a message that did not arrive neither suppresses a retry nor
 * spends a rate limit. It exists as one constant because the list has grown
 * three times — `failed`, then `skipped` when the gateway began refusing
 * undeliverable sends, then `abandoned` when the maintenance retry began
 * marking what can never be delivered — and each time a caller that kept the
 * old list silently started treating a lost message as a delivered one.
 */
export const UNDELIVERED_STATUSES = ["failed", "skipped", "abandoned"] as const;
