-- AlterTable
ALTER TABLE "users" ADD COLUMN     "referred_at" TIMESTAMP(3),
ADD COLUMN     "referred_by_marketer_id" TEXT;

-- CreateTable
CREATE TABLE "referral_clicks" (
    "id" TEXT NOT NULL,
    "marketer_id" TEXT NOT NULL,
    "ip_hash" TEXT NOT NULL,
    "user_agent" TEXT,
    "locale" TEXT,
    "bot" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_clicks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "referral_clicks_marketer_id_created_at_idx" ON "referral_clicks"("marketer_id", "created_at");

-- CreateIndex
CREATE INDEX "users_referred_by_marketer_id_idx" ON "users"("referred_by_marketer_id");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_referred_by_marketer_id_fkey" FOREIGN KEY ("referred_by_marketer_id") REFERENCES "marketers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_clicks" ADD CONSTRAINT "referral_clicks_marketer_id_fkey" FOREIGN KEY ("marketer_id") REFERENCES "marketers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
