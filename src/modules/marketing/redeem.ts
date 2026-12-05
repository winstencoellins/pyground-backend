import { ApiError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { checkSuffix, parseCode } from "./codes";
import { referralOffer } from "./referral";
import { codePricing, getPricing } from "./settings";

type MarketerRow = NonNullable<Awaited<ReturnType<typeof prisma.marketer.findUnique>>>;

async function priced(marketer: MarketerRow, code: string, via: "referral" | "code") {
  const rates = await getPricing();
  return {
    marketer,
    code,
    via,
    discountPercent: rates.discountPercent,
    ...codePricing(rates.passPrice, rates),
  };
}

/**
 * A promo code a buyer typed, checked for this buyer. Two kinds: the permanent one (the marketer's promoCode) and
 * the daily one (PROMOCODE-XXXXX, see checkSuffix). Not their own, not another marketer's when the buyer already belongs to
 * one (a referral is never overridden), and only on a first purchase (the discount is for new learners).
 */
export async function redeemCode(input: string, buyerId: string) {
  const parsed = parseCode(input);
  const marketer = parsed
    ? await prisma.marketer.findUnique({ where: { promoCode: parsed.promoCode } })
    : null;
  let check: "valid" | "expired" | "invalid" = "invalid";
  if (marketer && parsed) check = parsed.suffix ? checkSuffix(marketer, parsed.suffix) : "valid";
  // An inactive marketer's codes look like any wrong code: there is nothing the buyer can do about it.
  if (!marketer?.active) check = "invalid";
  if (check === "expired")
    throw new ApiError(400, "CODE_EXPIRED", "That code has expired; ask for today's code");
  if (check !== "valid" || !marketer)
    throw new ApiError(400, "CODE_INVALID", "That code doesn't exist");
  if (marketer.userId === buyerId)
    throw new ApiError(400, "CODE_OWN", "You can't use your own code");
  const buyer = await prisma.user.findUniqueOrThrow({ where: { id: buyerId } });
  if (buyer.referredByMarketerId && buyer.referredByMarketerId !== marketer.id)
    throw new ApiError(409, "CODE_ATTRIBUTED", "You already joined through another partner");
  const bought = await prisma.order.count({
    where: { userId: buyerId, status: { in: ["PAID", "REFUNDED"] } },
  });
  if (bought) throw new ApiError(409, "CODE_FIRST_ONLY", "Codes are for a first purchase only");
  return priced(
    marketer,
    parsed!.suffix ? `${marketer.promoCode}-${parsed!.suffix}` : marketer.promoCode,
    "code",
  );
}

/** What this buyer pays at checkout: their referral discount if they have one (a typed code can't replace it), else the typed code's, else null. */
export async function checkoutOffer(buyerId: string, typed?: string) {
  const referral = await referralOffer(buyerId);
  if (referral) return priced(referral, referral.promoCode, "referral");
  return typed?.trim() ? redeemCode(typed, buyerId) : null;
}

/** "budi.santoso@gmail.com" -> "b***@gmail.com": enough for a marketer to recognise a buyer, not to contact them. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 1 ? "***" : `${email[0]}***${email.slice(at)}`;
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] || "?";
