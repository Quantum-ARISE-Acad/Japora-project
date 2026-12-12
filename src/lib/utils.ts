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

/**
 * Convert a user-entered price into integer minor units.
 *
 * The separator is the whole problem. This used to keep digits and dots only,
 * so a French decimal comma was DELETED rather than converted: a merchant in
 * Lomé typing "1500,50" got 150050, which `formatMoney` then divides by 100
 * and sells at 150 050 XOF — a hundredfold overcharge, written straight into
 * the product and from there into every order total.
 *
 * It cannot be fixed by swapping the comma for a dot, because a comma is not
 * always decimal: "₦12,500" is twelve thousand five hundred naira, and a test
 * has pinned that since before this bug existed. Both readings are correct and
 * only the grouping tells them apart.
 *
 * So the LAST separator decides, by how many digits follow it:
 *   1 or 2 digits  -> decimal      "1500,50" = 1500.50   "25.5" = 25.5
 *   3, or none     -> thousands    "12,500"  = 12500     "1.500" = 1500
 * Earlier separators are always grouping, which makes "1.500,50" and
 * "1,500.50" both read as 1500.50 without caring which convention was used.
 *
 * A 3-digit tail is read as grouping even though "25.500" could mean 25.5.
 * That is the right way round here: XOF is zero-decimal and prices look like
 * 1500 or 8000, so a trailing group of three is overwhelmingly thousands.
 */
export function parsePriceToCents(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) return 0;
    return Math.round(input * 100);
  }
  const s = String(input).trim();
  // Reject any minus sign before stripping — otherwise "-50" would become "50".
  if (/-/.test(s)) return 0;

  // Keep digits and both separators. Spaces and non-breaking spaces, which are
  // the usual French thousands marker, fall away here.
  const t = s.replace(/[^0-9.,]/g, "");
  if (!t) return 0;

  const lastSep = Math.max(t.lastIndexOf(","), t.lastIndexOf("."));
  let n: number;
  if (lastSep === -1) {
    n = parseFloat(t);
  } else {
    const tail = t.slice(lastSep + 1);
    if (/^[0-9]{1,2}$/.test(tail)) {
      const whole = t.slice(0, lastSep).replace(/[.,]/g, "");
      n = parseFloat(`${whole || "0"}.${tail}`);
    } else {
      n = parseFloat(t.replace(/[.,]/g, ""));
    }
  }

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
