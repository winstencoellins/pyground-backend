// Marketer tiers set the renewal commission rate (commissions.ts renewalPercent). The tier follows how many of the
// marketer's students are active and paying now; a daily job recalculates it, except for marketers an admin
// pinned (tierNote set).
import type { MarketerTier } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { type Env, renewalPercent, whole } from "./commissions";

export const tierThresholds = (env: Env = process.env) => ({
  SILVER: whole("TIER_SILVER_ACTIVE_STUDENTS", 10, 1, 100_000, env),
  GOLD: whole("TIER_GOLD_ACTIVE_STUDENTS", 30, 1, 100_000, env),
});

export function tierFor(active: number, t = tierThresholds()): MarketerTier {
  return active >= t.GOLD ? "GOLD" : active >= t.SILVER ? "SILVER" : "STARTER";
}

/** Active paying students per marketer: referred users with access now and at least one paid order. */
export async function activeStudents(ids: string[], now = new Date()) {
  const rows = await prisma.user.groupBy({
    by: ["referredByMarketerId"],
    where: {
      referredByMarketerId: { in: ids },
      accessUntil: { gt: now },
      orders: { some: { status: "PAID" } },
    },
    _count: true,
  });
  const out = new Map(ids.map((id) => [id, 0]));
  for (const r of rows) out.set(r.referredByMarketerId!, r._count);
  return out;
}

/** The portal's tier card: current tier, its renewal rate, and how far the next one is. */
export async function tierProgress(m: { id: string; tier: string; tierNote: string | null }) {
  const active = (await activeStudents([m.id])).get(m.id)!;
  const t = tierThresholds();
  // Plain unions (not the Prisma enum): this goes into the published API types.
  const tier = m.tier as "STARTER" | "SILVER" | "GOLD";
  const next: "SILVER" | "GOLD" | null =
    tier === "STARTER" ? "SILVER" : tier === "SILVER" ? "GOLD" : null;
  return {
    tier,
    renewalPercent: renewalPercent(tier),
    activeStudents: active,
    pinned: m.tierNote !== null,
    next: next ? { tier: next, needed: Math.max(0, t[next] - active) } : null,
  };
}

/** Daily: every unpinned marketer gets the tier their active students earn. Returns how many changed. */
export async function recalculateTiers(now = new Date(), only?: string[]) {
  const marketers = await prisma.marketer.findMany({
    where: { tierNote: null, ...(only && { id: { in: only } }) },
    select: { id: true, tier: true },
  });
  const active = await activeStudents(
    marketers.map((m) => m.id),
    now,
  );
  let changed = 0;
  for (const m of marketers) {
    const tier = tierFor(active.get(m.id)!);
    if (tier === m.tier) continue;
    await prisma.marketer.update({ where: { id: m.id }, data: { tier } });
    changed++;
  }
  return changed;
}
