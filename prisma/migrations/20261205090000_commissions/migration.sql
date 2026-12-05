-- CreateEnum
CREATE TYPE "MarketerTier" AS ENUM ('STARTER', 'SILVER', 'GOLD');

-- CreateEnum
CREATE TYPE "CommissionKind" AS ENUM ('FIRST', 'RENEWAL', 'BONUS');

-- DropIndex
DROP INDEX "orders_marketer_id_commission_status_idx";

-- AlterTable
ALTER TABLE "marketers" ADD COLUMN     "tier" "MarketerTier" NOT NULL DEFAULT 'STARTER',
ADD COLUMN     "tier_note" TEXT;

-- CreateTable
CREATE TABLE "commissions" (
    "id" TEXT NOT NULL,
    "marketer_id" TEXT NOT NULL,
    "order_id" TEXT,
    "kind" "CommissionKind" NOT NULL,
    "rate_percent" INTEGER,
    "base_amount" INTEGER,
    "amount" INTEGER NOT NULL,
    "status" "CommissionStatus" NOT NULL DEFAULT 'PENDING',
    "payable_at" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "payout_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commissions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "commissions_order_id_key" ON "commissions"("order_id");

-- CreateIndex
CREATE INDEX "commissions_marketer_id_status_idx" ON "commissions"("marketer_id", "status");

-- CreateIndex
CREATE INDEX "commissions_status_payable_at_idx" ON "commissions"("status", "payable_at");

-- CreateIndex
CREATE INDEX "orders_marketer_id_idx" ON "orders"("marketer_id");

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_marketer_id_fkey" FOREIGN KEY ("marketer_id") REFERENCES "marketers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "payouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Copy existing order commission into the ledger. PENDING meant "order not paid yet": no commission until it is.
-- Already-paid ones were past checkout long ago, so they keep their state (no new hold). Voids only for refunds.
INSERT INTO "commissions" ("id", "marketer_id", "order_id", "kind", "base_amount", "amount", "status", "payable_at", "payout_id", "created_at")
SELECT 'mig_' || o."id", o."marketer_id", o."id", 'FIRST', o."amount", o."commission_amount", o."commission_status",
       COALESCE(o."paid_at", o."created_at"), o."payout_id", COALESCE(o."paid_at", o."created_at")
FROM "orders" o
WHERE o."marketer_id" IS NOT NULL AND o."commission_amount" IS NOT NULL
  AND (o."commission_status" IN ('PAYABLE', 'PAID') OR (o."commission_status" = 'VOID' AND o."status" = 'REFUNDED'));

-- DropForeignKey
ALTER TABLE "orders" DROP CONSTRAINT "orders_payout_id_fkey";

-- AlterTable
ALTER TABLE "orders" DROP COLUMN "commission_amount",
DROP COLUMN "commission_status",
DROP COLUMN "payout_id";

