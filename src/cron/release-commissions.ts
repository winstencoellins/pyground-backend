// Hourly cron (Railway: 45 * * * *): commission whose refund-window hold has ended becomes PAYABLE, so admins
// can pay it out. Safe to re-run.
import { prisma } from "../lib/prisma";
import { releaseCommissions } from "../modules/marketing/commissions";

if (import.meta.main) {
  const count = await releaseCommissions();
  console.log(`[release-commissions] ${count} released`);
  await prisma.$disconnect();
}
