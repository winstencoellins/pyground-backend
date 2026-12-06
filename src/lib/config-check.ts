import { dataKey } from "./sealed";
import { payoutMinimum, payoutTaxPercent } from "../modules/marketing/payouts";
import { tierThresholds } from "../modules/marketing/tiers";
import { bonusAmounts, holdDays, renewalPercent } from "../modules/marketing/commissions";
import { commissionPercent, discountPercent, passPrice } from "../modules/marketing/settings";

/**
 * Production startup check: refuse to boot with config that would be unsafe or silently broken.
 * Returns { errors, warnings }; src/index.ts exits on errors. Localhost WEB_URL is allowed for DEV.
 */
export function checkProductionConfig(env: Record<string, string | undefined> = process.env) {
  const errors: string[] = [];
  const warnings: string[] = [];

  const secret = env.BETTER_AUTH_SECRET ?? "";
  if (secret.length < 32)
    errors.push("BETTER_AUTH_SECRET must be at least 32 characters (openssl rand -base64 32)");

  let web: URL | undefined;
  try {
    web = new URL(env.WEB_URL ?? "");
  } catch {
    errors.push("WEB_URL must be a valid URL");
  }
  if (web && web.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(web.hostname)) {
    errors.push("WEB_URL must use https (secure cookies depend on it)");
  }

  if (!env.DOKU_CLIENT_ID || !env.DOKU_SECRET_KEY)
    warnings.push("DOKU_CLIENT_ID or DOKU_SECRET_KEY is not set: checkout returns 503");

  const hops = Number(env.TRUSTED_PROXY_HOPS ?? 1);
  if (!Number.isInteger(hops) || hops < 1 || hops > 5)
    errors.push("TRUSTED_PROXY_HOPS must be an integer from 1 to 5");

  const renewals = (["STARTER", "SILVER", "GOLD"] as const).map(
    (tier) => (e: typeof env) => renewalPercent(tier, e),
  );
  const checks = [passPrice, discountPercent, commissionPercent, holdDays, ...renewals];
  checks.push(
    (e) => Object.keys(bonusAmounts(e)).length,
    (e) => tierThresholds(e).GOLD,
    payoutMinimum,
    payoutTaxPercent,
    (e) => dataKey({ ...e, NODE_ENV: "production" }).length,
  );
  for (const rate of checks) {
    try {
      rate(env);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }

  if (!env.HOSTINGER_MAIL_API_TOKEN || !env.HOSTINGER_MAILBOX_ID)
    warnings.push(
      "HOSTINGER_MAIL_API_TOKEN or HOSTINGER_MAILBOX_ID is not set: no emails are sent (users can't verify)",
    );

  return { errors, warnings };
}
