-- One row, and only sane values (the API validates too).
ALTER TABLE "pricing_settings" ADD CONSTRAINT "pricing_settings_single_row" CHECK ("id" = 1);
ALTER TABLE "pricing_settings" ADD CONSTRAINT "pricing_settings_values" CHECK (
  "pass_price" >= 1000 AND "discount_percent" BETWEEN 0 AND 90 AND "commission_percent" BETWEEN 0 AND 100
);
