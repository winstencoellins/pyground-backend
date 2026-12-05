-- AlterTable
-- Bank details move into the encrypted payout_details. Plain-text ones can't be encrypted in SQL, so they are
-- dropped (the program had no live marketers yet); marketers re-enter them in the portal.
ALTER TABLE "marketers" DROP COLUMN "bank_account_name",
DROP COLUMN "bank_account_number",
DROP COLUMN "bank_name",
ADD COLUMN     "payout_details" TEXT;

-- AlterTable
ALTER TABLE "payouts" ADD COLUMN     "net_amount" INTEGER,
ADD COLUMN     "tax_amount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tax_percent" INTEGER NOT NULL DEFAULT 0;
-- Payouts so far withheld no tax: net = gross.
UPDATE "payouts" SET "net_amount" = "amount";
ALTER TABLE "payouts" ALTER COLUMN "net_amount" SET NOT NULL;

-- CreateTable
CREATE TABLE "marketer_statements" (
    "marketer_id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketer_statements_pkey" PRIMARY KEY ("marketer_id","month")
);

-- AddForeignKey
ALTER TABLE "marketer_statements" ADD CONSTRAINT "marketer_statements_marketer_id_fkey" FOREIGN KEY ("marketer_id") REFERENCES "marketers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

