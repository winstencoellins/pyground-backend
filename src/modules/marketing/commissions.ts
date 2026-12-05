// What marketers earn (the commissions ledger). A referred student's first payment earns the pricing page's
// commission rate; their renewals in the next RENEWAL_MONTHS earn the marketer's tier rate. Every commission is
// held (PENDING) through the refund window, then the hourly release job makes it PAYABLE.
import type {
  CommissionKind,
  CommissionStatus,
  MarketerTier,
  Prisma,
} from "../../generated/prisma/client";

// Plain unions (not the Prisma enums) in API responses, so the published API types need no Prisma import.
type CommissionStatusName = "PENDING" | "PAYABLE" | "PAID" | "VOID";
import { prisma } from "../../lib/prisma";
import { getPricing } from "./settings";

export type Env = Record<string, string | undefined>;
type Tx = Prisma.TransactionClient;

export const RENEWAL_MONTHS = 6;
const DAY = 86_400_000;

export function whole(name: string, fallback: number, min: number, max: number, env: Env): number {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  return value;
}

/** Days a commission waits before it can be paid out, so a refund in that time voids it first. */
export const holdDays = (env: Env = process.env) => whole("COMMISSION_HOLD_DAYS", 14, 7, 90, env);

/** Percentage of each renewal a marketer earns, by tier. */
export const renewalPercent = (tier: MarketerTier, env: Env = process.env) =>
  ({
    STARTER: whole("COMMISSION_RENEWAL_STARTER_PERCENT", 15, 0, 100, env),
    SILVER: whole("COMMISSION_RENEWAL_SILVER_PERCENT", 20, 0, 100, env),
    GOLD: whole("COMMISSION_RENEWAL_GOLD_PERCENT", 25, 0, 100, env),
  })[tier];

const addMonths = (d: Date, n: number) => {
  const out = new Date(d);
  out.setUTCMonth(out.getUTCMonth() + n);
  return out;
};

/**
 * Records the commission an order earns, inside the transaction that marks it PAID. A code or referral order
 * (order.marketerId) is the student's first payment; any later order is a renewal credited to the marketer of
 * that first payment while it is under RENEWAL_MONTHS old. Deactivated marketers earn nothing new.
 */
export async function creditCommission(
  tx: Tx,
  order: { id: string; userId: string; amount: number; marketerId: string | null },
  now = new Date(),
) {
  let marketerId = order.marketerId;
  let kind: "FIRST" | "RENEWAL" = "FIRST";
  if (!marketerId) {
    const first = await tx.commission.findFirst({
      where: { kind: "FIRST", status: { not: "VOID" }, order: { userId: order.userId } },
      orderBy: { createdAt: "asc" },
    });
    if (!first || addMonths(first.createdAt, RENEWAL_MONTHS) < now) return null;
    [marketerId, kind] = [first.marketerId, "RENEWAL"];
  }
  const marketer = await tx.marketer.findUnique({ where: { id: marketerId } });
  if (!marketer?.active) return null;
  const ratePercent =
    kind === "FIRST" ? (await getPricing()).commissionPercent : renewalPercent(marketer.tier);
  const amount = Math.floor((order.amount * ratePercent) / 100);
  if (amount <= 0) return null;
  const commission = await tx.commission.create({
    data: {
      marketerId,
      orderId: order.id,
      kind,
      ratePercent,
      baseAmount: order.amount,
      amount,
      payableAt: new Date(now.getTime() + holdDays() * DAY),
    },
  });
  if (kind === "FIRST") await creditBonuses(tx, marketerId, now);
  return commission;
}

const WIB = 7 * 3_600_000;

/** Fixed bonuses in Rupiah (0 turns one off). */
export const bonusAmounts = (env: Env = process.env) => ({
  firstSale: whole("BONUS_FIRST_SALE_IDR", 25_000, 0, 10_000_000, env),
  monthlyTarget: whole("BONUS_MONTHLY_TARGET_IDR", 100_000, 0, 10_000_000, env),
  monthlySales: whole("BONUS_MONTHLY_TARGET_SALES", 10, 1, 1000, env),
});

/**
 * After a first-payment commission: the marketer's first paid sale ever, and reaching the monthly sales target in
 * a Jakarta calendar month, each earn a BONUS row once (bonusKey is unique), held and paid out like commission.
 * shortcut: a bonus isn't voided if the sale behind it is refunded later; void it by hand if that ever matters.
 */
async function creditBonuses(tx: Tx, marketerId: string, now: Date) {
  const b = bonusAmounts();
  const sales = { marketerId, kind: "FIRST" as const, status: { not: "VOID" as const } };
  const j = new Date(now.getTime() + WIB);
  const monthStart = new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - WIB);
  const [total, month] = await Promise.all([
    tx.commission.count({ where: sales }),
    tx.commission.count({ where: { ...sales, createdAt: { gte: monthStart } } }),
  ]);
  const payableAt = new Date(now.getTime() + holdDays() * DAY);
  const rows = [];
  if (total === 1 && b.firstSale)
    rows.push({ key: "first-sale", amount: b.firstSale, note: "Bonus penjualan pertama" });
  if (month >= b.monthlySales && b.monthlyTarget) {
    const key = `month-sales:${j.toISOString().slice(0, 7)}`;
    rows.push({ key, amount: b.monthlyTarget, note: `Bonus ${b.monthlySales} penjualan sebulan` });
  }
  if (rows.length)
    await tx.commission.createMany({
      data: rows.map((r) => ({
        marketerId,
        kind: "BONUS" as const,
        amount: r.amount,
        note: r.note,
        bonusKey: `${marketerId}:${r.key}`,
        payableAt,
      })),
      skipDuplicates: true,
    });
}

/**
 * A refunded (or failed) order earns nothing: its held or payable commission is voided.
 * shortcut: one already paid out stays PAID (no clawback); settle it with the marketer by hand if it ever happens.
 */
export const voidCommission = (orderId: string, note: string) =>
  prisma.commission.updateMany({
    where: { orderId, status: { in: ["PENDING", "PAYABLE"] } },
    data: { status: "VOID", note },
  });

/** Commission whose hold has ended becomes PAYABLE. `scope` lets tests leave other rows alone. */
export async function releaseCommissions(
  now = new Date(),
  scope: Prisma.CommissionWhereInput = {},
) {
  const { count } = await prisma.commission.updateMany({
    where: { ...scope, status: "PENDING", payableAt: { lte: now } },
    data: { status: "PAYABLE" },
  });
  return count;
}

/**
 * Per marketer: students whose first payment they earned on, and commission in Rupiah that is pending (held
 * through the refund window), payable (owed now) and paid (in a payout). Void commission counts nowhere.
 */
// The return type is spelled out (no named alias) so the published API types stay self-contained.
export async function earningsOf(
  marketerIds: string[],
): Promise<Map<string, { buyers: number; pending: number; payable: number; paid: number }>> {
  const where = { marketerId: { in: marketerIds }, status: { not: "VOID" as const } };
  const [sums, firsts] = await Promise.all([
    prisma.commission.groupBy({ by: ["marketerId", "status"], where, _sum: { amount: true } }),
    prisma.commission.groupBy({
      by: ["marketerId"],
      where: { ...where, kind: "FIRST" },
      _count: true,
    }),
  ]);
  const out = new Map(
    marketerIds.map((id) => [id, { buyers: 0, pending: 0, payable: 0, paid: 0 }]),
  );
  for (const r of sums) {
    const e = out.get(r.marketerId)!;
    const sum = r._sum.amount ?? 0;
    if (r.status === "PENDING") e.pending += sum;
    if (r.status === "PAYABLE") e.payable += sum;
    if (r.status === "PAID") e.paid += sum;
  }
  for (const r of firsts) out.get(r.marketerId)!.buyers = r._count;
  return out;
}

/**
 * An order's commission for the order lists. An unpaid order has none yet: shown as PENDING with 0 (the
 * order's own status says it's unpaid).
 */
export const commissionOf = (o: {
  commission: { id: string; amount: number; status: CommissionStatus; kind: CommissionKind } | null;
}) => ({
  commissionId: o.commission?.id ?? null,
  commission: o.commission?.amount ?? 0,
  commissionStatus: (o.commission?.status ?? "PENDING") as CommissionStatusName,
  commissionKind: (o.commission?.kind ?? "FIRST") as "FIRST" | "RENEWAL" | "BONUS",
});
