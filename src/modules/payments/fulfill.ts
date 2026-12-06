import type { Prisma } from "../../generated/prisma/client";
import { receiptEmail } from "../../emails";
import { sendEmail } from "../../emails/send";
import { prisma } from "../../lib/prisma";
import { creditCommission, voidCommission } from "../marketing/commissions";
import { PASS_DAYS, PAYMENT_WINDOW_HOURS } from "./products";

const HOUR = 3_600_000;

export type Outcome = "PAID" | "PENDING" | "FAILED" | "EXPIRED" | "REFUNDED" | "IGNORE";

/**
 * A payment provider's confirmed status, already mapped (doku.ts toPaymentStatus). NOT_FOUND: the payment page
 * was opened but never used, so the provider has no transaction for the order.
 */
export type PaymentStatus = {
  outcome: Outcome | "NOT_FOUND";
  /** What the provider says was charged, in Rupiah. */
  amount: number;
  paymentType: string | null;
  transactionId: string | null;
  raw: unknown;
};

/**
 * Applies a provider's confirmed status to our order. Idempotent: marking PAID and extending access
 * happen in one transaction that only proceeds if this call is the one that flipped the order to PAID.
 * Returns what changed, for logging/tests.
 */
export async function applyStatus(orderId: string, status: PaymentStatus) {
  const order = await prisma.order.findUnique({ where: { orderId } });
  if (!order) return { result: "unknown-order" as const };

  // The payment page was opened but never used, so there is no transaction. Once the payment window (plus an
  // hour of slack for clock skew) has closed there never will be.
  if (status.outcome === "NOT_FOUND") {
    if (Date.now() - order.createdAt.getTime() < (PAYMENT_WINDOW_HOURS + 1) * HOUR) {
      return { result: "ignored" as const };
    }
    const expired = await prisma.order.updateMany({
      where: { id: order.id, status: "PENDING" },
      data: { status: "EXPIRED" },
    });
    if (expired.count) await voidCommission({ orderId: order.id }, "expired");
    return { result: expired.count ? ("set-expired" as const) : ("unchanged" as const) };
  }

  const { outcome } = status;
  if (outcome === "IGNORE") return { result: "ignored" as const };
  // Never trust an amount we didn't charge.
  if (status.amount !== order.amount) {
    console.error(`[payments] amount mismatch for ${orderId}: ${status.amount} vs ${order.amount}`);
    return { result: "amount-mismatch" as const };
  }

  const details = {
    paymentType: status.paymentType,
    providerTransactionId: status.transactionId,
    rawNotification: status.raw as Prisma.InputJsonValue,
  };

  if (outcome === "PAID") {
    const days = PASS_DAYS;
    return prisma.$transaction(async (tx) => {
      const flipped = await tx.order.updateMany({
        where: { id: order.id, status: { not: "PAID" } },
        data: { ...details, status: "PAID", paidAt: new Date() },
      });
      if (flipped.count === 0) return { result: "already-paid" as const };
      // The marketer's commission (first payment or renewal), held through the refund window.
      await creditCommission(tx, order);
      // A first purchase with a code makes the buyer that marketer's student (renewals earn them commission too).
      if (order.marketerId)
        await tx.user.updateMany({
          where: { id: order.userId, referredByMarketerId: null },
          data: { referredByMarketerId: order.marketerId, referredAt: new Date() },
        });
      // accessUntil = max(now, accessUntil) + 30 days, atomically in SQL (safe with concurrent orders).
      await tx.$executeRaw`
        UPDATE users
        SET access_until = GREATEST(COALESCE(access_until, now()), now()) + make_interval(days => ${days}),
            updated_at = now()
        WHERE id = ${order.userId}`;
      return { result: "paid" as const };
    });
  }

  // REFUNDED may follow PAID; nothing else may overwrite a PAID order.
  const updated = await prisma.order.updateMany({
    where: { id: order.id, ...(outcome === "REFUNDED" ? {} : { status: { not: "PAID" } }) },
    data: {
      ...details,
      status: outcome,
      ...(outcome === "REFUNDED" && { refundedAt: new Date() }),
    },
  });
  if (updated.count) await voidCommission({ orderId: order.id }, outcome.toLowerCase());
  // shortcut: a refund doesn't shorten accessUntil; an admin revokes access manually (AccessGrant) if needed.
  return {
    result: updated.count ? (`set-${outcome.toLowerCase()}` as const) : ("unchanged" as const),
  };
}

/** Emails the receipt for a PAID order. Never throws. */
export async function sendReceipt(orderId: string): Promise<boolean> {
  try {
    const order = await prisma.order.findUniqueOrThrow({
      where: { orderId },
      include: { user: true },
    });
    if (order.status !== "PAID" || !order.paidAt || !order.user.accessUntil) return false;
    return await sendEmail(
      receiptEmail(order.user, {
        orderId: order.orderId,
        amount: order.amount,
        paidAt: order.paidAt,
        paymentType: order.paymentType,
        accessUntil: order.user.accessUntil,
        listPrice: order.listPrice,
        discountAmount: order.discountAmount,
        marketerCode: order.marketerCode,
      }),
    );
  } catch (err) {
    console.error(`[email] receipt for ${orderId} failed:`, (err as Error).message);
    return false;
  }
}
