// The referral funnel per marketer over a period: link visits -> sign-ups -> finished Stage 1 -> first payment,
// plus refunds in the period and students active right now. Counts only, no identities.
import { prisma } from "../../lib/prisma";
import { getCatalog } from "../lessons/content";

const DAY = 86_400_000;

/** `days` null = all time. Every marketer in `ids` gets a row (zeros when nothing happened). */
export async function funnelOf(ids: string[], days: number | null, now = new Date()) {
  const since = days ? new Date(now.getTime() - days * DAY) : new Date(0);
  const range = { gte: since, lte: now };
  const stage1 = [...getCatalog().byLocale.id.values()]
    .filter((l) => l.stage === 1)
    .map((l) => l.slug);

  const [clicks, signups, firsts, refunds, active] = await Promise.all([
    prisma.referralClick.groupBy({
      by: ["marketerId"],
      where: { marketerId: { in: ids }, bot: false, createdAt: range },
      _count: true,
    }),
    prisma.user.findMany({
      where: { referredByMarketerId: { in: ids }, createdAt: range },
      select: { id: true, referredByMarketerId: true },
    }),
    prisma.commission.groupBy({
      by: ["marketerId"],
      where: { marketerId: { in: ids }, kind: "FIRST", createdAt: range },
      _count: true,
    }),
    prisma.commission.groupBy({
      by: ["marketerId"],
      where: { marketerId: { in: ids }, order: { status: "REFUNDED" }, createdAt: range },
      _count: true,
    }),
    prisma.user.groupBy({
      by: ["referredByMarketerId"],
      where: { referredByMarketerId: { in: ids }, accessUntil: { gt: now } },
      _count: true,
    }),
  ]);
  // Sign-ups of the period who have finished every Stage 1 lesson (by now).
  const finished = stage1.length
    ? await prisma.lessonProgress.groupBy({
        by: ["userId"],
        where: { userId: { in: signups.map((u) => u.id) }, lessonSlug: { in: stage1 } },
        _count: true,
      })
    : [];
  const done = new Set(finished.filter((f) => f._count >= stage1.length).map((f) => f.userId));

  const out = new Map(
    ids.map((id) => [
      id,
      { clicks: 0, signups: 0, finishedStage1: 0, firstPayments: 0, refunds: 0, activeStudents: 0 },
    ]),
  );
  for (const r of clicks) out.get(r.marketerId)!.clicks = r._count;
  for (const u of signups) {
    const f = out.get(u.referredByMarketerId!)!;
    f.signups++;
    if (done.has(u.id)) f.finishedStage1++;
  }
  for (const r of firsts) out.get(r.marketerId)!.firstPayments = r._count;
  for (const r of refunds) out.get(r.marketerId)!.refunds = r._count;
  for (const r of active) out.get(r.referredByMarketerId!)!.activeStudents = r._count;
  return out;
}
