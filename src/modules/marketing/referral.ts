import { createHmac } from "node:crypto";
import { prisma } from "../../lib/prisma";
import { HANDLE_RE } from "./codes";

// Permanent referral links: /r/HANDLE (web) records a click and sets this first-party cookie; the account created
// while it is set belongs to that marketer for good (users.referred_by_marketer_id).

export const REF_COOKIE = "pyg_ref";
export const REF_COOKIE_DAYS = 30;
/** A referred student's first payment within this many days of sign-up gets the discount automatically. */
export const ATTRIBUTION_DAYS = 60;
const DAY = 86_400_000;

/** The handle in the referral cookie, if the Cookie header has a well-formed one. */
export function refHandle(cookieHeader: string | null | undefined): string | null {
  const m = /(?:^|;\s*)pyg_ref=([A-Za-z0-9]{3,12})(?:;|$)/.exec(cookieHeader ?? "");
  const handle = m?.[1]?.toUpperCase();
  return handle && HANDLE_RE.test(handle) ? handle : null;
}

/** Set-Cookie for a referral (last click wins). HttpOnly: page scripts never need it, the API reads it. */
export function refCookie(handle: string, secure: boolean): string {
  const maxAge = REF_COOKIE_DAYS * 24 * 3600;
  return `${REF_COOKIE}=${handle}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** On sign-up: attach the new account to the marketer in the cookie, if that marketer is active. Never overwrites. */
export async function attachReferral(userId: string, handle: string | null) {
  if (!handle) return;
  const marketer = await prisma.marketer.findUnique({ where: { handle } });
  if (!marketer?.active || marketer.userId === userId) return;
  await prisma.user.updateMany({
    where: { id: userId, referredByMarketerId: null },
    data: { referredByMarketerId: marketer.id, referredAt: new Date() },
  });
}

/**
 * The marketer whose referral gives this buyer the discount automatically: the one they signed up through, while
 * active, on a first purchase within ATTRIBUTION_DAYS of sign-up. Null otherwise (a typed code may still apply).
 */
export async function referralOffer(userId: string, now = new Date()) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { referredBy: { include: { user: { select: { name: true } } } } },
  });
  const m = user.referredBy;
  if (!m?.active || now.getTime() - user.createdAt.getTime() > ATTRIBUTION_DAYS * DAY) return null;
  const bought = await prisma.order.count({
    where: { userId, status: { in: ["PAID", "REFUNDED"] } },
  });
  return bought ? null : m;
}

const BOT =
  /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|curl|wget|python-requests|headless/i;

/** Records a visit to /r/HANDLE. The IP is kept only as a salted hash (to spot repeats and fraud). */
export function recordClick(
  marketerId: string,
  ip: string,
  userAgent: string | null,
  locale: string | null,
) {
  const ipHash = createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? "")
    .update(`referral-ip:${ip}`)
    .digest("base64url")
    .slice(0, 22);
  return prisma.referralClick.create({
    data: {
      marketerId,
      ipHash,
      userAgent: userAgent?.slice(0, 300) ?? null,
      locale: locale?.slice(0, 10) ?? null,
      bot: BOT.test(userAgent ?? ""),
    },
  });
}
