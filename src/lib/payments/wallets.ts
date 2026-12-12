/**
 * The wallets a buyer can actually reach.
 *
 * Marketing listed Wave, Orange Money, CinetPay and M-Pesa across eight
 * surfaces. None of them was reachable: `providersForCurrency` returns FedaPay
 * and cash, and `wave`/`orange`/`mpesa` are stub modules that answer
 * `status: "pending"` with a `/dev/pay-stub/...` URL. A buyer who chose a shop
 * because the footer promised Wave had no way to pay with it.
 *
 * This lives in its own module rather than in `./index`, because the copy that
 * needs it is rendered by client components and the payments barrel reaches
 * server-only code. Deriving the list — rather than writing it out again in
 * each surface — is the point: the copy follows the rails, which is what the
 * hand-written lists failed to do.
 */

/** Wallets per rail, for checkout UI and for the copy that promises them. */
export const RAIL_WALLETS: Record<string, string[]> = {
  fedapay: ["T-Money", "Flooz Moov", "MTN MoMo", "Celtiis", "Visa / Mastercard"],
  ussd: ["T-Money", "Flooz", "Orange Money", "MTN MoMo"],
  cinetpay: ["T-Money", "Flooz", "Orange Money", "MTN MoMo", "Moov", "Wave", "Card"],
  paygate: ["T-Money", "Flooz"],
  paystack: ["Card", "Bank transfer", "USSD"],
  flutterwave: ["Mobile Money", "Card", "Bank transfer"],
  mpesa: ["M-Pesa"],
  momo: ["MTN MoMo"],
  orange: ["Orange Money"],
  wave: ["Wave"],
  chipper: ["Chipper"],
  cash: ["Cash"],
};

/**
 * The rails offered for a currency. Kept in step with
 * `providersForCurrency` in `./index`, which cannot be imported here without
 * dragging server-only code into the client bundle; the test in
 * `tests/wallets.test.ts` fails if the two ever disagree.
 */
export function railsForCurrency(_currency: string): string[] {
  return ["fedapay", "cash"];
}

export function advertisedWallets(currency: string): string[] {
  const out: string[] = [];
  for (const rail of railsForCurrency(currency)) {
    if (rail === "cash") continue;
    for (const w of RAIL_WALLETS[rail] ?? []) {
      if (!out.includes(w)) out.push(w);
    }
  }
  return out;
}
