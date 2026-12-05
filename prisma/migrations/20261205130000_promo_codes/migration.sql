-- Opaque promo codes: buyers no longer type the marketer's handle. The default backfills existing marketers;
-- the app sets new and reset codes itself (crypto randomness), the default is a fallback.
CREATE FUNCTION pyground_promo_code() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
  FROM generate_series(1, 6)
$$;

ALTER TABLE "marketers" ADD COLUMN "promo_code" TEXT NOT NULL DEFAULT pyground_promo_code();

CREATE UNIQUE INDEX "marketers_promo_code_key" ON "marketers"("promo_code");
