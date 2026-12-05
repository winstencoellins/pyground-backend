import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { jakartaDayNumber, jakartaDayStart } from "../../lib/jakarta";

// Marketer promo codes. Buyers see an ordinary voucher, never the marketer's handle:
// - permanent: the marketer's promoCode, 6 random characters ("K7Q2MX");
// - daily: PROMOCODE-XXXXX, XXXXX = HMAC(marketer's secret, Jakarta day number), so there is nothing to store per
//   day. Resetting a marketer replaces both the secret and the promoCode, revoking every code they shared.

/** No I or O (read as 1 and 0); 32 symbols, so each 5-bit chunk maps to exactly one, without bias. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SUFFIX = 5; // 32^5 = 33.5 million per day, behind a rate limit
const PROMO = 6; // 32^6 = 1 billion
/** Yesterday's code still works until 06:00 WIB, so a code shared late in the evening isn't wasted. */
const GRACE_MS = 6 * 3_600_000;
/** How far back an old code is still recognised, to tell the buyer it expired rather than "invalid". */
const EXPIRED_LOOKBACK_DAYS = 30;

export const HANDLE_RE = /^[A-Z0-9]{3,12}$/;

export const newCodeSecret = () => randomBytes(32).toString("base64url");

/** A fresh permanent code. Each byte & 31 picks one of 32 symbols without bias. */
export const newPromoCode = () => [...randomBytes(PROMO)].map((b) => ALPHABET[b & 31]).join("");

export function suffixFor(secret: string, day: number): string {
  const mac = createHmac("sha256", secret).update(`pyground-marketer-code:${day}`).digest();
  let out = "";
  for (let i = 0; i < SUFFIX; i++) out += ALPHABET[mac[i]! & 31];
  return out;
}

export const codeFor = (m: { promoCode: string; codeSecret: string }, day: number) =>
  `${m.promoCode}-${suffixFor(m.codeSecret, day)}`;

/** Today's code, plus when it stops being today's (the next 00:00 WIB). */
export function todaysCode(m: { promoCode: string; codeSecret: string }, now = new Date()) {
  const day = jakartaDayNumber(now);
  return { code: codeFor(m, day), rotatesAt: jakartaDayStart(day + 1) };
}

/**
 * "k7q2mx" -> { promoCode: "K7Q2MX", suffix: null } (permanent); "k7q2mx-7k3qx", " K7Q2MX 7K3QX " ->
 * { promoCode: "K7Q2MX", suffix: "7K3QX" } (daily); null if it can't be a code.
 */
export function parseCode(input: string): { promoCode: string; suffix: string | null } | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, "");
  if (compact.length !== PROMO && compact.length !== PROMO + SUFFIX) return null;
  if (![...compact].every((c) => ALPHABET.includes(c))) return null;
  return { promoCode: compact.slice(0, PROMO), suffix: compact.slice(PROMO) || null };
}

const same = (a: string, b: string) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Whether `suffix` is this marketer's code right now: today's, or yesterday's before 06:00 WIB.
 * "expired" when it is one of their codes from the last 30 days, so the buyer can be told so.
 */
export function checkSuffix(
  m: { codeSecret: string },
  suffix: string,
  now = new Date(),
): "valid" | "expired" | "invalid" {
  const today = jakartaDayNumber(now);
  const inGrace = now.getTime() - jakartaDayStart(today).getTime() < GRACE_MS;
  if (same(suffix, suffixFor(m.codeSecret, today))) return "valid";
  if (same(suffix, suffixFor(m.codeSecret, today - 1))) return inGrace ? "valid" : "expired";
  for (let d = 2; d <= EXPIRED_LOOKBACK_DAYS; d++) {
    if (same(suffix, suffixFor(m.codeSecret, today - d))) return "expired";
  }
  return "invalid";
}
