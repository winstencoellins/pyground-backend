// Program health for admins: what the marketer program costs and brings in, how referred students stay, who leads,
// and fraud flags to review. Computed on request from orders, commissions and sessions.
// shortcut: aggregates in JS over the whole window; move to SQL (or a nightly snapshot) past ~100k orders.
import { createHash } from "node:crypto";
import { prisma } from "../../lib/prisma";
import { activeStudents } from "./tiers";

const DAY = 86_400_000;
const WIB = 7 * 3_600_000;
const monthKey = (d: Date) => new Date(d.getTime() + WIB).toISOString().slice(0, 7);
const ipKey = (ip: string) => createHash("sha256").update(ip).digest("hex").slice(0, 12);

/** Per Jakarta month (oldest first): revenue from referred vs other students, and what referrals cost. */
export async function programTotals(months: number, now = new Date()) {
  const j = new Date(now.getTime() + WIB);
  const from = new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth() - (months - 1), 1) - WIB);
  const [orders, commissions] = await Promise.all([
    prisma.order.findMany({
      where: { status: { in: ["PAID", "REFUNDED"] }, paidAt: { gte: from } },
      select: {
        userId: true,
        amount: true,
        status: true,
        discountAmount: true,
        paidAt: true,
        user: { select: { referredByMarketerId: true } },
      },
    }),
    prisma.commission.findMany({
      where: { status: { not: "VOID" }, createdAt: { gte: from } },
      select: { amount: true, createdAt: true },
    }),
  ]);
  const rows = new Map<
    string,
    {
      referredRevenue: number;
      otherRevenue: number;
      discountCost: number;
      commissionCost: number;
      students: Set<string>;
    }
  >();
  for (let i = 0; i < months; i++) {
    const d = new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth() - (months - 1) + i, 1));
    rows.set(d.toISOString().slice(0, 7), {
      referredRevenue: 0,
      otherRevenue: 0,
      discountCost: 0,
      commissionCost: 0,
      students: new Set(),
    });
  }
  for (const o of orders) {
    const r = rows.get(monthKey(o.paidAt!));
    if (!r || o.status === "REFUNDED") continue; // refunded money isn't revenue
    if (o.user.referredByMarketerId) {
      r.referredRevenue += o.amount;
      r.discountCost += o.discountAmount;
      r.students.add(o.userId);
    } else r.otherRevenue += o.amount;
  }
  for (const c of commissions) {
    const r = rows.get(monthKey(c.createdAt));
    if (r) r.commissionCost += c.amount;
  }
  return [...rows].map(([month, r]) => ({
    month,
    referredRevenue: r.referredRevenue,
    otherRevenue: r.otherRevenue,
    discountCost: r.discountCost,
    commissionCost: r.commissionCost,
    referredPaidStudents: r.students.size,
    // What one paying referred student cost in discounts and commission that month.
    costPerPaidStudent: r.students.size
      ? Math.round((r.discountCost + r.commissionCost) / r.students.size)
      : null,
  }));
}

/**
 * Referred vs other paying students: share still paying 3 and 6 months after their first payment (a 30-day pass a
 * month, so "retained at N" = at least N paid orders, among students whose first payment is N+ months old), and
 * revenue per paying student so far (lifetime value).
 */
export async function retention(now = new Date()) {
  const orders = await prisma.order.findMany({
    where: { status: "PAID", paidAt: { not: null } },
    select: {
      userId: true,
      amount: true,
      paidAt: true,
      user: { select: { referredByMarketerId: true } },
    },
  });
  const students = new Map<
    string,
    { referred: boolean; first: number; paid: number; revenue: number }
  >();
  for (const o of orders) {
    const s = students.get(o.userId) ?? {
      referred: o.user.referredByMarketerId !== null,
      first: Infinity,
      paid: 0,
      revenue: 0,
    };
    s.first = Math.min(s.first, o.paidAt!.getTime());
    s.paid++;
    s.revenue += o.amount;
    students.set(o.userId, s);
  }
  const group = (referred: boolean) => {
    const list = [...students.values()].filter((s) => s.referred === referred);
    const at = (n: number) => {
      const cohort = list.filter((s) => s.first <= now.getTime() - n * 30 * DAY);
      return {
        cohort: cohort.length,
        percent: cohort.length
          ? Math.round((cohort.filter((s) => s.paid >= n).length / cohort.length) * 100)
          : null,
      };
    };
    return {
      payingStudents: list.length,
      month3: at(3),
      month6: at(6),
      lifetimeValue: list.length
        ? Math.round(list.reduce((sum, s) => sum + s.revenue, 0) / list.length)
        : null,
    };
  };
  return { referred: group(true), other: group(false) };
}

/** Marketers ranked by active paying students. */
export async function leaderboard(limit = 10) {
  const marketers = await prisma.marketer.findMany({
    include: { user: { select: { name: true } } },
  });
  const active = await activeStudents(marketers.map((m) => m.id));
  return marketers
    .map((m) => ({
      id: m.id,
      handle: m.handle,
      name: m.user.name,
      tier: m.tier as "STARTER" | "SILVER" | "GOLD",
      active: m.active,
      activeStudents: active.get(m.id)!,
    }))
    .filter((m) => m.activeStudents > 0)
    .sort((a, b) => b.activeStudents - a.activeStudents)
    .slice(0, limit);
}

export const FLAG_RULES = {
  sharedIpUsers: 3, // referred accounts of one marketer signed in from the same IP (last 90 days)
  refundRateMin: 3, // first payments before the refund rate counts
  refundRatePercent: 30,
  quickRefundHours: 48,
};

type Flag = {
  key: string;
  kind: "SHARED_IP" | "REFUND_RATE" | "QUICK_REFUND";
  marketer: { id: string; handle: string; name: string };
  detail: {
    users?: number;
    ip?: string;
    refunds?: number;
    payments?: number;
    percent?: number;
    orderId?: string;
    hours?: number;
  };
  // A commission an admin may void from the flag (the quick refund's), if it can still be voided.
  commission: { id: string; amount: number; status: string } | null;
};

/** Fraud flags, newest rules first, each with its admin review (if any). */
export async function fraudFlags(now = new Date()) {
  const marketers = await prisma.marketer.findMany({
    include: { user: { select: { name: true } } },
  });
  const who = new Map(
    marketers.map((m) => [m.id, { id: m.id, handle: m.handle, name: m.user.name }]),
  );
  const flags: Flag[] = [];

  // 1. Several referred accounts from one IP: possibly one person farming sign-ups or discounts.
  const sessions = await prisma.session.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - 90 * DAY) },
      ipAddress: { not: null },
      user: { referredByMarketerId: { not: null } },
    },
    select: { userId: true, ipAddress: true, user: { select: { referredByMarketerId: true } } },
  });
  const byIp = new Map<string, Set<string>>();
  for (const s of sessions) {
    const k = `${s.user.referredByMarketerId}|${s.ipAddress}`;
    byIp.set(k, (byIp.get(k) ?? new Set()).add(s.userId));
  }
  for (const [k, users] of byIp) {
    if (users.size < FLAG_RULES.sharedIpUsers) continue;
    const [marketerId, ip] = k.split("|") as [string, string];
    flags.push({
      key: `shared-ip:${marketerId}:${ipKey(ip)}`,
      kind: "SHARED_IP",
      marketer: who.get(marketerId)!,
      detail: { users: users.size, ip: ipKey(ip) },
      commission: null,
    });
  }

  // 2. A high refund rate on a marketer's first payments.
  const firsts = await prisma.commission.findMany({
    where: { kind: "FIRST" },
    select: { marketerId: true, order: { select: { status: true } } },
  });
  const rate = new Map<string, { payments: number; refunds: number }>();
  for (const c of firsts) {
    const r = rate.get(c.marketerId) ?? { payments: 0, refunds: 0 };
    r.payments++;
    if (c.order?.status === "REFUNDED") r.refunds++;
    rate.set(c.marketerId, r);
  }
  for (const [marketerId, r] of rate) {
    const percent = Math.round((r.refunds / r.payments) * 100);
    if (r.payments < FLAG_RULES.refundRateMin || percent < FLAG_RULES.refundRatePercent) continue;
    flags.push({
      // The refund count is in the key: a new refund after a review raises the flag again.
      key: `refund-rate:${marketerId}:${r.refunds}`,
      kind: "REFUND_RATE",
      marketer: who.get(marketerId)!,
      detail: { refunds: r.refunds, payments: r.payments, percent },
      commission: null,
    });
  }

  // 3. A referred purchase refunded soon after paying (discount or commission farming).
  const refunded = await prisma.order.findMany({
    where: {
      status: "REFUNDED",
      refundedAt: { not: null },
      paidAt: { not: null },
      commission: { isNot: null },
    },
    select: { orderId: true, paidAt: true, refundedAt: true, commission: true },
  });
  for (const o of refunded) {
    const hours = (o.refundedAt!.getTime() - o.paidAt!.getTime()) / 3_600_000;
    if (hours > FLAG_RULES.quickRefundHours) continue;
    const c = o.commission!;
    flags.push({
      key: `quick-refund:${o.orderId}`,
      kind: "QUICK_REFUND",
      marketer: who.get(c.marketerId)!,
      detail: { orderId: o.orderId, hours: Math.round(hours) },
      commission: { id: c.id, amount: c.amount, status: c.status as string },
    });
  }

  const reviews = await prisma.flagReview.findMany({
    where: { key: { in: flags.map((f) => f.key) } },
    include: { reviewedBy: { select: { name: true } } },
  });
  const reviewed = new Map(reviews.map((r) => [r.key, r]));
  return flags.map((f) => {
    const r = reviewed.get(f.key);
    return { ...f, review: r ? { note: r.note, by: r.reviewedBy.name, at: r.reviewedAt } : null };
  });
}
