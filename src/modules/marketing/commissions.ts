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
export const holdDays = (env: Env = process.env) => whole("COMMISSION_HOLD_DAYS", 7, 7, 90, env);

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
  if (marketerId) {
    // Two discounted orders opened before either was paid: only the first one paid is the first payment.
    const earlier = await tx.order.count({
      where: { userId: order.userId, id: { not: order.id }, status: { in: ["PAID", "REFUNDED"] } },
    });
    if (earlier) marketerId = null;
  }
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

/** The Jakarta calendar month containing `d`: [start, end) as UTC instants, and its "YYYY-MM" key. */
function jakartaMonth(d: Date) {
  const j = new Date(d.getTime() + WIB);
  const [y, m] = [j.getUTCFullYear(), j.getUTCMonth()];
  return {
    start: new Date(Date.UTC(y, m, 1) - WIB),
    end: new Date(Date.UTC(y, m + 1, 1) - WIB),
    key: j.toISOString().slice(0, 7),
  };
}

/** Fixed bonuses in Rupiah (0 turns one off). */
export const bonusAmounts = (env: Env = process.env) => ({
  firstSale: whole("BONUS_FIRST_SALE_IDR", 25_000, 0, 10_000_000, env),
  monthlyTarget: whole("BONUS_MONTHLY_TARGET_IDR", 100_000, 0, 10_000_000, env),
  monthlySales: whole("BONUS_MONTHLY_TARGET_SALES", 10, 1, 1000, env),
});

/**
 * After a first-payment commission: the marketer's first paid sale ever, and reaching the monthly sales target in
 * a Jakarta calendar month, each earn a BONUS row once (bonusKey is unique), held and paid out like commission.
 * revokeBonuses takes them back if the sales behind them are voided before payout.
 */
async function creditBonuses(tx: Tx, marketerId: string, now: Date) {
  const b = bonusAmounts();
  const sales = { marketerId, kind: "FIRST" as const, status: { not: "VOID" as const } };
  const m = jakartaMonth(now);
  const [total, month] = await Promise.all([
    tx.commission.count({ where: sales }),
    tx.commission.count({ where: { ...sales, createdAt: { gte: m.start, lt: m.end } } }),
  ]);
  const payableAt = new Date(now.getTime() + holdDays() * DAY);
  const rows = [];
  if (total === 1 && b.firstSale)
    rows.push({ key: "first-sale", amount: b.firstSale, note: "Bonus penjualan pertama" });
  if (month >= b.monthlySales && b.monthlyTarget) {
    const key = `month-sales:${m.key}`;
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
 * After a FIRST commission is voided: a bonus it helped earn is taken back once its condition no longer holds (no
 * sale left for the first-sale bonus; under the target in that sale's month). Only held or owed bonuses: their
 * bonusKey is freed so a later sale can earn the bonus again. A paid-out bonus stays paid.
 */
async function revokeBonuses(c: { marketerId: string; createdAt: Date }) {
  const sales = {
    marketerId: c.marketerId,
    kind: "FIRST" as const,
    status: { not: "VOID" as const },
  };
  const m = jakartaMonth(c.createdAt);
  const [total, month] = await Promise.all([
    prisma.commission.count({ where: sales }),
    prisma.commission.count({ where: { ...sales, createdAt: { gte: m.start, lt: m.end } } }),
  ]);
  const keys = [];
  if (total === 0) keys.push("first-sale");
  if (month < bonusAmounts().monthlySales) keys.push(`month-sales:${m.key}`);
  for (const key of keys) {
    const bonus = await prisma.commission.findUnique({
      where: { bonusKey: `${c.marketerId}:${key}` },
    });
    if (!bonus) continue;
    await prisma.commission.updateMany({
      where: { id: bonus.id, status: { in: ["PENDING", "PAYABLE"] } },
      data: {
        status: "VOID",
        note: "Penjualan dibatalkan",
        bonusKey: `${bonus.bonusKey}:void:${bonus.id}`,
      },
    });
  }
}

/**
 * Voids held or payable commission (a refunded, failed or expired order, or an admin's decision), and any bonus
 * that no longer holds without it. Returns how many rows matched `where`.
 * shortcut: one already paid out stays PAID (no clawback); settle it with the marketer by hand if it ever happens.
 */
export async function voidCommission(where: { orderId: string } | { id: string }, note: string) {
  const c = await prisma.commission.findUnique({ where });
  const { count } = await prisma.commission.updateMany({
    where: { ...where, status: { in: ["PENDING", "PAYABLE"] } },
    data: { status: "VOID", note },
  });
  if (count && c?.kind === "FIRST") await revokeBonuses(c);
  return count;
}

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
