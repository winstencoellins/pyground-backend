import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "../../lib/errors";
import type { PaymentStatus } from "./fulfill";
import { PAYMENT_WINDOW_HOURS } from "./products";

/**
 * The methods our payment page offers (DOKU Checkout payment_method_types). Sending exactly one makes DOKU skip
 * its own method list and open that method straight away. Each must be active for the merchant in DOKU's
 * Back Office, or DOKU rejects the payment.
 */
export const PAYMENT_METHODS = [
  "VIRTUAL_ACCOUNT_BCA",
  "VIRTUAL_ACCOUNT_BANK_MANDIRI",
  "VIRTUAL_ACCOUNT_BRI",
  "VIRTUAL_ACCOUNT_BNI",
  "VIRTUAL_ACCOUNT_BANK_PERMATA",
  // Any bank: the buyer transfers to it from a bank that has no VA of its own here.
  "VIRTUAL_ACCOUNT_DOKU",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

function credentials() {
  const clientId = process.env.DOKU_CLIENT_ID;
  const secretKey = process.env.DOKU_SECRET_KEY;
  if (!clientId || !secretKey)
    throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "Payments are not configured");
  return { clientId, secretKey };
}

export const dokuApiUrl = () =>
  process.env.DOKU_IS_PRODUCTION === "true"
    ? "https://api.doku.com"
    : "https://api-sandbox.doku.com";

/**
 * DOKU's non-SNAP signature: HMAC-SHA256 (base64, with the Secret Key) over the lines
 * "Client-Id:…\nRequest-Id:…\nRequest-Timestamp:…\nRequest-Target:<path>" plus "\nDigest:<base64 SHA-256 of the
 * exact body>" when there is a body. No trailing newline. Sent as "HMACSHA256=<base64>".
 */
export function signature(
  p: { clientId: string; requestId: string; timestamp: string; target: string; body?: string },
  secretKey: string,
) {
  const lines = [
    `Client-Id:${p.clientId}`,
    `Request-Id:${p.requestId}`,
    `Request-Timestamp:${p.timestamp}`,
    `Request-Target:${p.target}`,
  ];
  if (p.body !== undefined)
    lines.push(`Digest:${createHash("sha256").update(p.body).digest("base64")}`);
  return `HMACSHA256=${createHmac("sha256", secretKey).update(lines.join("\n")).digest("base64")}`;
}

/** UTC ISO 8601 without milliseconds, as DOKU wants it: 2026-12-06T08:45:42Z. */
const timestamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function signedHeaders(target: string, body?: string) {
  const { clientId, secretKey } = credentials();
  const requestId = crypto.randomUUID();
  const ts = timestamp();
  return {
    "Client-Id": clientId,
    "Request-Id": requestId,
    "Request-Timestamp": ts,
    Signature: signature({ clientId, requestId, timestamp: ts, target, body }, secretKey),
    ...(body !== undefined && { "Content-Type": "application/json" }),
  };
}

export type CheckoutRequest = {
  orderId: string;
  amount: number;
  method: PaymentMethod;
  item: { id: string; name: string };
  customer: { id: string; name: string; email: string };
  /** Where DOKU sends the buyer back to (our result page). */
  returnUrl: string;
  locale: "id" | "en";
};

/** Creates a DOKU Checkout payment. Throws 502 PAYMENT_PROVIDER_ERROR without leaking provider details. */
export async function createCheckout(req: CheckoutRequest): Promise<{ paymentUrl: string }> {
  const target = "/checkout/v1/payment";
  const body = JSON.stringify({
    order: {
      amount: req.amount,
      invoice_number: req.orderId,
      currency: "IDR",
      callback_url: req.returnUrl,
      callback_url_result: req.returnUrl,
      callback_url_cancel: req.returnUrl,
      language: req.locale === "en" ? "EN" : "ID",
      auto_redirect: true,
      line_items: [
        { id: req.item.id, name: req.item.name.slice(0, 50), quantity: 1, price: req.amount },
      ],
    },
    // An explicit deadline, so "older than the window and never paid" reliably means dead.
    payment: { payment_due_date: PAYMENT_WINDOW_HOURS * 60, payment_method_types: [req.method] },
    customer: {
      id: req.customer.id,
      name: req.customer.name.slice(0, 255),
      email: req.customer.email,
    },
  });
  const res = await fetch(`${dokuApiUrl()}${target}`, {
    method: "POST",
    headers: signedHeaders(target, body),
    body,
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const json = (await res?.json().catch(() => null)) as {
    response?: { payment?: { url?: string } };
    error_messages?: string[];
    message?: string[];
  } | null;
  const paymentUrl = json?.response?.payment?.url;
  if (!res?.ok || !paymentUrl) {
    console.error(
      `[doku] checkout ${res?.status ?? "network error"} for ${req.orderId}:`,
      json?.error_messages ?? json?.message,
    );
    throw new ApiError(502, "PAYMENT_PROVIDER_ERROR", "Could not start the payment, try again");
  }
  return { paymentUrl };
}

/** What DOKU sends in a notification and returns from Check Status (the fields we use). */
export type DokuTransaction = {
  order?: { invoice_number?: string; amount?: number | string };
  transaction?: { status?: string; original_request_id?: string };
  channel?: { id?: string };
  service?: { id?: string };
};

/** DOKU's transaction.status -> what we do with the order. */
export function toPaymentStatus(t: DokuTransaction): PaymentStatus {
  const outcome = (
    {
      SUCCESS: "PAID",
      PENDING: "PENDING",
      REDIRECT: "PENDING", // the buyer is at the bank/e-wallet's own page
      FAILED: "FAILED",
      EXPIRED: "EXPIRED",
      TIMEOUT: "EXPIRED",
      REFUNDED: "REFUNDED",
    } as const
  )[t.transaction?.status ?? ""];
  return {
    outcome: outcome ?? "IGNORE",
    amount: Number(t.order?.amount),
    paymentType: t.channel?.id ?? null,
    transactionId: t.transaction?.original_request_id ?? null,
    raw: t,
  };
}

/**
 * DOKU Check Status. A payment page that was never used has no transaction: DOKU answers 404, which we report
 * as NOT_FOUND. Other failures throw (callers decide whether to retry).
 */
export async function getPaymentStatus(orderId: string): Promise<PaymentStatus> {
  const target = `/orders/v1/status/${encodeURIComponent(orderId)}`;
  const res = await fetch(`${dokuApiUrl()}${target}`, {
    headers: signedHeaders(target),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404)
    return { outcome: "NOT_FOUND", amount: NaN, paymentType: null, transactionId: null, raw: null };
  if (!res.ok) throw new Error(`DOKU status ${res.status} for ${orderId}`);
  return toPaymentStatus((await res.json()) as DokuTransaction);
}

/**
 * Verifies a DOKU HTTP Notification: same signature recipe, with Request-Target = the path of our notification
 * URL and the Digest over the raw body exactly as received.
 */
export function verifyNotification(
  headers: Record<string, string | undefined>,
  rawBody: string,
  target: string,
): boolean {
  const { clientId, secretKey } = credentials();
  const given = headers["signature"];
  const requestId = headers["request-id"];
  const ts = headers["request-timestamp"];
  if (!given || !requestId || !ts || headers["client-id"] !== clientId) return false;
  const expected = signature(
    { clientId, requestId, timestamp: ts, target, body: rawBody },
    secretKey,
  );
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
