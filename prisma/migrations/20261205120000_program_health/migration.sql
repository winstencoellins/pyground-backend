-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "refunded_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "flag_reviews" (
    "key" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "reviewed_by_id" TEXT NOT NULL,
    "reviewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "flag_reviews_pkey" PRIMARY KEY ("key")
);

-- AddForeignKey
ALTER TABLE "flag_reviews" ADD CONSTRAINT "flag_reviews_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

