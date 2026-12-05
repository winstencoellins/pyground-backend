import { getPricing } from "../marketing/settings";

// What can be bought. Today: a one-off 30-day pass. A Midtrans Subscription plan (task #44) would be
// another entry here with its own checkout path; fulfilment (extend accessUntil) stays the same.
/** How long a Snap payment link (and any VA/QRIS chosen in it) stays payable. */
export const PAYMENT_WINDOW_HOURS = 24;
export const PASS_DAYS = 30;

export type Product = { id: string; name: string; days: number; price: number };

/** The pass at today's price (set at /admin/pricing, else ACCESS_PASS_PRICE_IDR). */
export async function accessPass(): Promise<Product> {
  const { passPrice } = await getPricing();
  return {
    id: "access-pass-30d",
    name: "Pyground 30-day access pass",
    days: PASS_DAYS,
    price: passPrice,
  };
}
