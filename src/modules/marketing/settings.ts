// Pass price and marketer-code rates. Admins set them at /admin/pricing (one pricing_settings row); until
// then, and as a fallback, the env values below apply. The same rates for every marketer (product decision).
import { prisma } from "../../lib/prisma";

type Env = Record<string, string | undefined>;

export const LIMITS = {
  passPrice: { min: 1000, max: 10_000_000 },
  discountPercent: { min: 0, max: 90 },
  commissionPercent: { min: 0, max: 100 },
} as const;

function percent(name: string, fallback: number, max: number, env: Env): number {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${name} must be a whole percentage from 0 to ${max}, got "${raw}"`);
  }
  return value;
}

/** Env default for the buyer's discount with a marketer code. */
export const discountPercent = (env: Env = process.env) =>
  percent("MARKETING_DISCOUNT_PERCENT", 10, LIMITS.discountPercent.max, env);
/** Env default for the marketer's commission on a student's first payment, as a percentage of what they paid. */
export const commissionPercent = (env: Env = process.env) =>
  percent("MARKETING_COMMISSION_PERCENT", 30, LIMITS.commissionPercent.max, env);
/** Env default for the 30-day pass, in Rupiah. */
export function passPrice(env: Env = process.env): number {
  const raw = env.ACCESS_PASS_PRICE_IDR ?? "60000";
  const price = Number(raw);
  if (!Number.isInteger(price) || price < LIMITS.passPrice.min || price > LIMITS.passPrice.max) {
    throw new Error(`ACCESS_PASS_PRICE_IDR must be an integer Rupiah amount >= 1000, got "${raw}"`);
  }
  return price;
}

export type Rates = { passPrice: number; discountPercent: number; commissionPercent: number };

/** The rates in force now: what an admin saved, else the env defaults. */
export async function getPricing() {
  const row = await prisma.pricingSettings.findUnique({
    where: { id: 1 },
    include: { updatedBy: { select: { name: true, email: true } } },
  });
  if (row) {
    const { passPrice, discountPercent, commissionPercent, updatedAt, updatedBy } = row;
    return {
      passPrice,
      discountPercent,
      commissionPercent,
      updatedAt,
      updatedBy,
      source: "admin" as const,
    };
  }
  return {
    passPrice: passPrice(),
    discountPercent: discountPercent(),
    commissionPercent: commissionPercent(),
    updatedAt: null,
    updatedBy: null,
    source: "env" as const,
  };
}

export const savePricing = (rates: Rates, adminId: string) =>
  prisma.pricingSettings.upsert({
    where: { id: 1 },
    create: { id: 1, ...rates, updatedById: adminId },
    update: { ...rates, updatedById: adminId },
  });

/** Rupiah amounts for a code purchase. Rounded down: the buyer never pays more, commission never exceeds. */
export function codePricing(
  listPrice: number,
  rates: Pick<Rates, "discountPercent" | "commissionPercent">,
) {
  const discount = Math.floor((listPrice * rates.discountPercent) / 100);
  const amount = listPrice - discount;
  const commission = Math.floor((amount * rates.commissionPercent) / 100);
  return { listPrice, discount, amount, commission };
}
