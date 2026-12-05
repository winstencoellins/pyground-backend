-- AlterTable
ALTER TABLE "commissions" ADD COLUMN     "bonus_key" TEXT;

-- AlterTable
ALTER TABLE "marketers" ADD COLUMN     "show_on_partners" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "commissions_bonus_key_key" ON "commissions"("bonus_key");

