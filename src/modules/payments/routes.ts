import { Elysia, t } from "elysia";
import { ApiError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { limit } from "../../lib/rate-limit";
import { sessionPlugin } from "../../plugins/session";
import { checkoutOffer, redeemCode } from "../marketing/redeem";
import {
  createCheckout,
  getPaymentStatus,
  PAYMENT_METHODS,
  toPaymentStatus,
  verifyNotification,
} from "./doku";
import type { DokuTransaction, PaymentMethod } from "./doku";
import { applyStatus, sendReceipt } from "./fulfill";
import { accessPass, PAYMENT_WINDOW_HOURS } from "./products";

const HOUR = 3_600_000;
/** The path DOKU posts notifications to (set as the Notification URL in the DOKU Back Office). */
export const NOTIFICATION_PATH = "/api/payments/doku/notification";

const orderView = (o: {
  orderId: string;
  amount: number;
  status: string;
  paymentType: string | null;
  createdAt: Date;
  paidAt: Date | null;
  paymentUrl: string | null;
}) => {
  const payUntil = new Date(o.createdAt.getTime() + PAYMENT_WINDOW_HOURS * HOUR);
  return {
    orderId: o.orderId,
    amount: o.amount,
    status: o.status as "PENDING" | "PAID" | "FAILED" | "EXPIRED" | "REFUNDED",
    paymentType: o.paymentType,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    /** When DOKU's payment page stops accepting payment. */
    payUntil,
    /** DOKU's payment page, to finish paying; only while the order is PENDING and the window is open. */
    paymentUrl: o.status === "PENDING" && payUntil > new Date() ? o.paymentUrl : null,
  };
};

// PYG-<base36 time>-<random>: unique, sortable, 21 chars (DOKU allows 30 when cards are active).
const newOrderId = () =>
  `PYG-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

/**
 * The user's unfinished order, if its DOKU page can still be paid, so Pay resumes it instead of making a
 * duplicate. DOKU is asked first: an order that was meanwhile paid, expired or failed is updated and not
 * reused. Needs an hour left on the clock, the current price, the same marketer code (or none) and the same
 * payment method.
 */
async function resumableOrder(
  userId: string,
  price: number,
  marketerId: string | null,
  method: string,
) {
  const order = await prisma.order.findFirst({
    where: {
      userId,
      status: "PENDING",
      amount: price,
      marketerId,
      paymentType: method,
      paymentUrl: { not: null },
      createdAt: { gt: new Date(Date.now() - (PAYMENT_WINDOW_HOURS - 1) * HOUR) },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!order?.paymentUrl) return null;
  const status = await getPaymentStatus(order.orderId).catch(() => null);
  if (!status) return null; // can't confirm it is still open: start a fresh one
  if (status.outcome === "NOT_FOUND" || status.outcome === "PENDING") {
    return { orderId: order.orderId, paymentUrl: order.paymentUrl };
  }
  const { result } = await applyStatus(order.orderId, status);
  if (result === "paid") void sendReceipt(order.orderId);
  return null;
}

export const paymentRoutes = new Elysia({ prefix: "/api/payments" })
  .use(sessionPlugin)
  // Public: the landing page shows the real price from the same config checkout charges.
  .get("/pass", async () => {
    const { id, days, price } = await accessPass();
    return { id, days, price, currency: "IDR" as const };
  })
  // The billing page on load: a referred buyer's automatic discount, or null. No marketer details: to the buyer it's
  // just a promo.
  .get(
    "/offer",
    async ({ user }) => {
      const o = await checkoutOffer(user.id);
      return {
        offer: o && {
          code: o.code,
          via: o.via,
          listPrice: o.listPrice,
          discount: o.discount,
          amount: o.amount,
          discountPercent: o.discountPercent,
        },
      };
    },
    { auth: true },
  )
  // Typed into checkout before paying: shows the discounted price, or why the code doesn't apply.
  .post(
    "/code",
    async ({ user, body }) => {
      const o = await redeemCode(body.code, user.id);
      const { code, listPrice, discount, amount, discountPercent, via } = o;
      return { code, listPrice, discount, amount, discountPercent, via };
    },
    {
      auth: true,
      body: t.Object({ code: t.String({ maxLength: 40 }) }),
      beforeHandle: limit("marketer-code", 20, 60_000),
    },
  )
  .post(
    "/checkout",
    async ({ user, body }) => {
      const product = await accessPass();
      const code = await checkoutOffer(user.id, body?.code);
      const price = code ? code.amount : product.price;
      const open = await resumableOrder(user.id, price, code?.marketer.id ?? null, body.method);
      if (open) return { redirectUrl: open.paymentUrl, orderId: open.orderId };
      const order = await prisma.order.create({
        data: {
          userId: user.id,
          orderId: newOrderId(),
          amount: price,
          listPrice: product.price,
          paymentType: body.method,
          // Commission is recorded once it's paid (creditCommission in applyStatus).
          ...(code && {
            discountAmount: code.discount,
            marketerId: code.marketer.id,
            marketerCode: code.code,
          }),
        },
      });
      try {
        const { paymentUrl } = await createCheckout({
          orderId: order.orderId,
          amount: order.amount,
          method: body.method,
          item: product,
          customer: { id: user.id, name: user.name, email: user.email },
          returnUrl: `${process.env.WEB_URL}/payment/result?orderId=${order.orderId}`,
          locale: (user as { locale?: string }).locale === "EN" ? "en" : "id",
        });
        await prisma.order.update({ where: { id: order.id }, data: { paymentUrl } });
        return { redirectUrl: paymentUrl, orderId: order.orderId };
      } catch (err) {
        await prisma.order.update({ where: { id: order.id }, data: { status: "FAILED" } });
        throw err;
      }
    },
    {
      auth: true,
      body: t.Object({
        // A union of literals, not t.UnionEnum: that one fills in its first value when the field is missing.
        // t.Unsafe keeps the union's schema (and validation) and gives it the PaymentMethod type.
        method: t.Unsafe<PaymentMethod>(t.Union(PAYMENT_METHODS.map((m) => t.Literal(m)))),
        code: t.Optional(t.String({ maxLength: 40 })),
      }),
      beforeHandle: limit("checkout", 10, 60_000),
    },
  )
  .get(
    "/orders",
    async ({ user }) =>
      (
        await prisma.order.findMany({
          where: { userId: user.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        })
      ).map(orderView),
    { auth: true },
  )
  .get(
    "/orders/:orderId",
    async ({ user, params }) => {
      const order = await prisma.order.findUnique({ where: { orderId: params.orderId } });
      // Someone else's order looks exactly like a missing one.
      if (!order || order.userId !== user.id) {
        throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
      }
      return orderView(order);
    },
    {
      auth: true,
      params: t.Object({ orderId: t.String({ pattern: "^[A-Z0-9-]+$", maxLength: 50 }) }),
    },
  )
  .post(
    "/orders/:orderId/sync",
    async ({ user, params }) => {
      const order = await prisma.order.findUnique({ where: { orderId: params.orderId } });
      if (!order || order.userId !== user.id) {
        throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
      }
      // The result page asks DOKU directly instead of waiting for the notification (which can lag, and
      // needs a public URL locally). Same confirmed-status path as the notification, so it stays idempotent.
      if (order.status !== "PAID" && order.status !== "REFUNDED") {
        const status = await getPaymentStatus(order.orderId).catch((err) => {
          console.warn(`[doku] sync ${order.orderId}: ${(err as Error).message}`);
          return null; // DOKU unreachable: report what we have
        });
        if (status) {
          const { result } = await applyStatus(order.orderId, status);
          if (result === "paid") void sendReceipt(order.orderId);
        }
      }
      return orderView(await prisma.order.findUniqueOrThrow({ where: { id: order.id } }));
    },
    {
      auth: true,
      params: t.Object({ orderId: t.String({ pattern: "^[A-Z0-9-]+$", maxLength: 50 }) }),
      beforeHandle: limit("order-sync", 30, 60_000),
    },
  )
  .post(
    "/doku/notification",
    async ({ body, headers }) => {
      // Signed over the raw body and our own path, so the body is read as text and parsed only once verified.
      if (!verifyNotification(headers, body, NOTIFICATION_PATH)) {
        console.warn("[doku] notification with a bad signature");
        throw new ApiError(401, "INVALID_SIGNATURE", "Signature does not match");
      }
      let n: DokuTransaction;
      try {
        n = JSON.parse(body) as DokuTransaction;
      } catch {
        throw new ApiError(400, "INVALID_BODY", "Body is not JSON");
      }
      const orderId = n.order?.invoice_number;
      if (!orderId) throw new ApiError(400, "INVALID_BODY", "order.invoice_number is missing");
      // A verified notification is DOKU's own word (DOKU asks merchants to wait 60s before Check Status).
      const status = toPaymentStatus(n);
      const { result } = await applyStatus(orderId, status);
      console.info(`[doku] ${orderId}: ${n.transaction?.status} -> ${result}`);
      // Only the call that flipped the order to PAID sends the receipt; not awaited so DOKU gets 200 fast.
      if (result === "paid") void sendReceipt(orderId);
      return { ok: true };
    },
    {
      parse: "text",
      body: t.String({ maxLength: 20_000 }),
      beforeHandle: limit("doku-notification", 120, 60_000),
    },
  );
