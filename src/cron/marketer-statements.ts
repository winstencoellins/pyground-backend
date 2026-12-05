// Monthly cron on the 5th (Railway: 0 1 5 * * = 08:00 WIB), the payout run: emails each marketer a statement of
// the previous Jakarta month and says whether their balance is paid out now (>= the minimum) or rolls over. Admins
// then pay the due balances from /admin/marketers. Safe to re-run: one statement per marketer and month.
import { statementEmail } from "../emails";
import { sendEmail } from "../emails/send";
import { prisma } from "../lib/prisma";
import { earningsOf } from "../modules/marketing/commissions";
import { payoutDetails, payoutQuote } from "../modules/marketing/payouts";

const WIB = 7 * 3_600_000;

/** [start, end) as UTC instants of the Jakarta calendar month before `now`'s, and its "YYYY-MM" key. */
export function previousJakartaMonth(now: Date): { from: Date; to: Date; key: string } {
  const j = new Date(now.getTime() + WIB);
  const to = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - WIB;
  const from = Date.UTC(j.getUTCFullYear(), j.getUTCMonth() - 1, 1) - WIB;
  return {
    from: new Date(from),
    to: new Date(to),
    key: new Date(from + WIB).toISOString().slice(0, 7),
  };
}

export async function sendStatements(now = new Date(), only?: string[]) {
  const { from, to, key } = previousJakartaMonth(now);
  const marketers = await prisma.marketer.findMany({
    where: { ...(only && { id: { in: only } }), statements: { none: { month: key } } },
    include: { user: true },
  });
  const earnings = await earningsOf(marketers.map((m) => m.id));
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (const m of marketers) {
    const range = { gte: from, lt: to };
    const [month, firsts, paid] = await Promise.all([
      prisma.commission.aggregate({
        where: { marketerId: m.id, createdAt: range, status: { not: "VOID" } },
        _sum: { amount: true },
      }),
      prisma.commission.count({
        where: { marketerId: m.id, createdAt: range, status: { not: "VOID" }, kind: "FIRST" },
      }),
      prisma.payout.aggregate({
        where: { marketerId: m.id, paidAt: range },
        _sum: { netAmount: true },
      }),
    ]);
    const e = earnings.get(m.id)!;
    const earned = month._sum.amount ?? 0;
    const paidOut = paid._sum.netAmount ?? 0;
    // Nothing happened and nothing is owed: no email.
    if (!earned && !paidOut && !e.pending && !e.payable) {
      counts.skipped++;
      continue;
    }
    const claimed = await prisma.marketerStatement.createMany({
      data: [{ marketerId: m.id, month: key }],
      skipDuplicates: true,
    });
    if (claimed.count === 0) continue;
    const sent = await sendEmail(
      statementEmail(
        m.user,
        {
          earned,
          students: firsts,
          paidOut,
          held: e.pending,
          payable: e.payable,
          payout: payoutQuote(e.payable),
          hasBank: payoutDetails(m) !== null,
        },
        from,
      ),
    );
    if (sent) counts.sent++;
    else {
      // Not delivered: release the claim so a re-run retries.
      await prisma.marketerStatement.delete({
        where: { marketerId_month: { marketerId: m.id, month: key } },
      });
      counts.failed++;
    }
  }
  return counts;
}

if (import.meta.main) {
  const counts = await sendStatements();
  console.log(`[marketer-statements] ${JSON.stringify(counts)}`);
  await prisma.$disconnect();
  process.exit(counts.failed ? 1 : 0);
}
