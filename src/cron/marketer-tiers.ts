// Daily cron (Railway: 30 17 * * * = 00:30 WIB): recalculates marketer tiers from their active paying students.
// Pinned tiers (an admin's override with a reason) are left alone. Safe to re-run.
import { prisma } from "../lib/prisma";
import { recalculateTiers } from "../modules/marketing/tiers";

if (import.meta.main) {
  const changed = await recalculateTiers();
  console.log(`[marketer-tiers] ${changed} changed`);
  await prisma.$disconnect();
}
