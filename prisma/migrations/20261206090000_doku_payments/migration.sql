-- DOKU replaces Midtrans. Renames keep existing orders' data; the Snap token has no use anymore.
ALTER TABLE "orders" RENAME COLUMN "midtrans_transaction_id" TO "provider_transaction_id";
ALTER TABLE "orders" RENAME COLUMN "snap_redirect_url" TO "payment_url";
ALTER TABLE "orders" DROP COLUMN "snap_token";
