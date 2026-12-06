import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { prisma } from "../src/lib/prisma";
import { expireOrders } from "../src/cron/expire-orders";
import { signature, toPaymentStatus, verifyNotification } from "../src/modules/payments/doku";
import { NOTIFICATION_PATH } from "../src/modules/payments/routes";
import { call, cleanupUsers, createUser, type ErrorBody } from "./helpers";

const CLIENT_ID = "BRN-WEBHOOK-TEST";
const SECRET = "SK-WEBHOOK-TEST";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const realFetch = globalThis.fetch;
const env = { ...process.env };
/** What the fake Check Status API returns, per invoice number (none: 404, like a page never used). */
const statuses = new Map<string, Record<string, unknown>>();
let statusCalls = 0;
let dokuDown = false;

beforeAll(() => {
  spyOn(console, "info").mockImplementation(() => {});
  spyOn(console, "warn").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
  Object.assign(process.env, {
    DOKU_CLIENT_ID: CLIENT_ID,
    DOKU_SECRET_KEY: SECRET,
    DOKU_IS_PRODUCTION: "false",
    ACCESS_PASS_PRICE_IDR: "49000",
  });
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const m = /api-sandbox\.doku\.com\/orders\/v1\/status\/([^/?]+)$/.exec(url);
    if (!m) return realFetch(input, init);
    statusCalls++;
    if (dokuDown) return new Response("unavailable", { status: 503 });
    const s = statuses.get(decodeURIComponent(m[1]!));
    return s ? Response.json(s) : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  statuses.clear();
  statusCalls = 0;
  dokuDown = false;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  process.env = env;
  await cleanupUsers();
});

/** A DOKU transaction for one of our orders, as a notification body or a Check Status answer. */
const doku = (orderId: string, status = "SUCCESS", amount = 49000, channel = "QRIS") => ({
  order: { invoice_number: orderId, amount },
  transaction: { status, date: new Date().toISOString(), original_request_id: "doku-req-1" },
  service: { id: channel === "QRIS" ? "QRIS" : "VIRTUAL_ACCOUNT" },
  channel: { id: channel },
});

/** POSTs a notification signed like DOKU does (over the raw body and our path), unless `secret` is wrong. */
function notify(body: unknown, opts: { secret?: string; clientId?: string; raw?: string } = {}) {
  const raw = opts.raw ?? JSON.stringify(body);
  const requestId = crypto.randomUUID();
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const clientId = opts.clientId ?? CLIENT_ID;
  return call(NOTIFICATION_PATH, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Client-Id": clientId,
      "Request-Id": requestId,
      "Request-Timestamp": timestamp,
      Signature: signature(
        { clientId, requestId, timestamp, target: NOTIFICATION_PATH, body: raw },
        opts.secret ?? SECRET,
      ),
    },
    body: raw,
  });
}
const paid = (orderId: string, amount = 49000) => notify(doku(orderId, "SUCCESS", amount));

async function newOrder(accessUntil: Date | null = null, createdAt = new Date()) {
  const user = await createUser({ accessUntil });
  const orderId = `PYG-TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await prisma.order.create({ data: { userId: user.id, orderId, amount: 49000, createdAt } });
  return { userId: user.id, orderId };
}
const accessOf = async (userId: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).accessUntil!.getTime();
const statusOf = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { orderId } })).status;

describe("signature", () => {
  const sign = (body: string, secret = SECRET, target = NOTIFICATION_PATH) => {
    const h = {
      "client-id": CLIENT_ID,
      "request-id": "req-1",
      "request-timestamp": "2026-12-06T01:00:00Z",
    };
    return {
      ...h,
      signature: signature(
        {
          clientId: CLIENT_ID,
          requestId: "req-1",
          timestamp: h["request-timestamp"],
          target,
          body,
        },
        secret,
      ),
    };
  };
  const body = JSON.stringify(doku("PYG-1"));

  it("accepts HMAC-SHA256 over Client-Id, Request-Id, Request-Timestamp, Request-Target and Digest", () => {
    expect(verifyNotification(sign(body), body, NOTIFICATION_PATH)).toBe(true);
  });
  it("rejects a wrong secret, a tampered body, another path, another client or a missing header", () => {
    expect(verifyNotification(sign(body, "other"), body, NOTIFICATION_PATH)).toBe(false);
    expect(verifyNotification(sign(body), body.replace("49000", "1000"), NOTIFICATION_PATH)).toBe(
      false,
    );
    expect(verifyNotification(sign(body, SECRET, "/elsewhere"), body, NOTIFICATION_PATH)).toBe(
      false,
    );
    expect(
      verifyNotification({ ...sign(body), "client-id": "BRN-OTHER" }, body, NOTIFICATION_PATH),
    ).toBe(false);
    expect(
      verifyNotification({ ...sign(body), signature: undefined }, body, NOTIFICATION_PATH),
    ).toBe(false);
  });
  it("a notification with a bad signature -> 401 and nothing changes", async () => {
    const { orderId } = await newOrder();
    const res = await notify(doku(orderId), { secret: "attacker-guess" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorBody).error.code).toBe("INVALID_SIGNATURE");
    expect(await statusOf(orderId)).toBe("PENDING");
  });
  it("a correctly signed body that isn't JSON -> 400", async () => {
    expect((await notify(null, { raw: "not json" })).status).toBe(400);
  });
});

describe("access extension: accessUntil = max(now, accessUntil) + 30 days", () => {
  const near = (actual: number, expected: number) =>
    expect(Math.abs(actual - expected)).toBeLessThan(5_000);

  it("no access yet -> now + 30 days, with DOKU's channel and request id stored", async () => {
    const { userId, orderId } = await newOrder(null);
    expect((await notify(doku(orderId, "SUCCESS", 49000, "VIRTUAL_ACCOUNT_BCA"))).status).toBe(200);
    near(await accessOf(userId), Date.now() + 30 * DAY);
    const order = await prisma.order.findUniqueOrThrow({ where: { orderId } });
    expect(order).toMatchObject({
      status: "PAID",
      paymentType: "VIRTUAL_ACCOUNT_BCA",
      providerTransactionId: "doku-req-1",
    });
    expect(order.paidAt).not.toBeNull();
    expect(order.rawNotification).toMatchObject({ transaction: { status: "SUCCESS" } });
  });

  it("active pass -> stacks on top of the current expiry", async () => {
    const current = Date.now() + 10 * DAY;
    const { userId, orderId } = await newOrder(new Date(current));
    await paid(orderId);
    near(await accessOf(userId), current + 30 * DAY);
  });

  it("expired pass -> starts from now, not from the old expiry", async () => {
    const { userId, orderId } = await newOrder(new Date(Date.now() - 5 * DAY));
    await paid(orderId);
    near(await accessOf(userId), Date.now() + 30 * DAY);
  });

  it("two different orders paid at the same time both count (+60 days)", async () => {
    const { userId, orderId } = await newOrder(null);
    const second = `PYG-TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await prisma.order.create({ data: { userId, orderId: second, amount: 49000 } });
    await Promise.all([paid(orderId), paid(second)]);
    near(await accessOf(userId), Date.now() + 60 * DAY);
  });
});

describe("idempotency", () => {
  it("the same success delivered 5 times concurrently extends access once", async () => {
    const { userId, orderId } = await newOrder(null);
    const results = await Promise.all(Array.from({ length: 5 }, () => paid(orderId)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(Math.abs((await accessOf(userId)) - (Date.now() + 30 * DAY))).toBeLessThan(5_000);
  });

  it("the receipt email is sent exactly once, in the user's language", async () => {
    const user = await createUser({ locale: "EN" });
    const orderId = `PYG-TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await prisma.order.create({ data: { userId: user.id, orderId, amount: 49000 } });
    const info = console.info as unknown as { mock: { calls: unknown[][] } };
    const receipts = () =>
      info.mock.calls.filter((c) => String(c[0]).includes(`"Pyground payment receipt ${orderId}"`));
    await Promise.all(Array.from({ length: 5 }, () => paid(orderId)));
    await paid(orderId);
    for (let i = 0; i < 40 && receipts().length === 0; i++) await Bun.sleep(25); // sent after the 200
    await Bun.sleep(100);
    expect(receipts()).toHaveLength(1);
    expect(String(receipts()[0]![0])).toContain("Payments are processed through DOKU.");
  });

  it("a later retry after PAID changes nothing", async () => {
    const { userId, orderId } = await newOrder(null);
    await paid(orderId);
    const first = await accessOf(userId);
    await paid(orderId);
    expect(await accessOf(userId)).toBe(first);
  });

  it("a stale pending/expired/failed notification can't un-pay an order", async () => {
    const { orderId } = await newOrder(null);
    await paid(orderId);
    for (const s of ["PENDING", "EXPIRED", "FAILED"]) {
      await notify(doku(orderId, s));
      expect(await statusOf(orderId)).toBe("PAID");
    }
  });
});

describe("status handling", () => {
  it("maps every documented DOKU status", () => {
    const outcome = (status: string) => toPaymentStatus({ transaction: { status } }).outcome;
    expect(outcome("SUCCESS")).toBe("PAID");
    expect(outcome("PENDING")).toBe("PENDING");
    expect(outcome("REDIRECT")).toBe("PENDING");
    expect(outcome("FAILED")).toBe("FAILED");
    expect(outcome("EXPIRED")).toBe("EXPIRED");
    expect(outcome("TIMEOUT")).toBe("EXPIRED");
    expect(outcome("REFUNDED")).toBe("REFUNDED");
    expect(outcome("SOMETHING_NEW")).toBe("IGNORE");
  });

  it("EXPIRED -> EXPIRED; FAILED -> FAILED; REFUNDED after PAID -> REFUNDED", async () => {
    const a = await newOrder(null);
    await notify(doku(a.orderId, "EXPIRED"));
    expect(await statusOf(a.orderId)).toBe("EXPIRED");

    const b = await newOrder(null);
    await notify(doku(b.orderId, "FAILED"));
    expect(await statusOf(b.orderId)).toBe("FAILED");

    const c = await newOrder(null);
    await paid(c.orderId);
    await notify(doku(c.orderId, "REFUNDED"));
    expect(await statusOf(c.orderId)).toBe("REFUNDED");
  });

  it("a late success on an EXPIRED order still pays (the customer did pay)", async () => {
    const { userId, orderId } = await newOrder(null);
    await prisma.order.update({ where: { orderId }, data: { status: "EXPIRED" } });
    await paid(orderId);
    expect(await statusOf(orderId)).toBe("PAID");
    expect(await accessOf(userId)).toBeGreaterThan(Date.now());
  });

  it("amount mismatch -> not paid", async () => {
    const { orderId } = await newOrder(null);
    await paid(orderId, 1000);
    expect(await statusOf(orderId)).toBe("PENDING");
  });

  it("unknown order with a valid signature -> 200 (DOKU's test notification), nothing created", async () => {
    expect((await paid("PYG-NOT-OURS")).status).toBe(200);
    expect(await prisma.order.findUnique({ where: { orderId: "PYG-NOT-OURS" } })).toBeNull();
  });

  it("no invoice number -> 400", async () => {
    expect((await notify({ transaction: { status: "SUCCESS" } })).status).toBe(400);
  });
});

describe("POST /api/payments/orders/:orderId/sync", () => {
  async function ownOrder() {
    const user = await createUser();
    const orderId = `PYG-TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await prisma.order.create({ data: { userId: user.id, orderId, amount: 49000 } });
    return { ...user, orderId };
  }
  const sync = (orderId: string, cookie?: string) =>
    call(`/api/payments/orders/${orderId}/sync`, {
      method: "POST",
      headers: cookie ? { cookie } : {},
    });

  it("asks DOKU and pays the owner's order (no notification needed), once", async () => {
    const o = await ownOrder();
    statuses.set(o.orderId, doku(o.orderId));
    const res = await sync(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("PAID");
    const until = await accessOf(o.id);
    expect(until).toBeGreaterThan(Date.now() + 29 * DAY);
    await sync(o.orderId, o.cookie); // already PAID: no second extension, no DOKU call
    expect(await accessOf(o.id)).toBe(until);
    expect(statusCalls).toBe(1);
  });

  it("no transaction yet / DOKU down -> still PENDING, 200", async () => {
    const o = await ownOrder();
    const res = await sync(o.orderId, o.cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("PENDING");
    dokuDown = true;
    expect(((await (await sync(o.orderId, o.cookie)).json()) as { status: string }).status).toBe(
      "PENDING",
    );
  });

  it("no transaction after the 24h payment window -> EXPIRED", async () => {
    const o = await ownOrder();
    await prisma.order.update({
      where: { orderId: o.orderId },
      data: { createdAt: new Date(Date.now() - 26 * HOUR) },
    });
    const res = await sync(o.orderId, o.cookie);
    expect(((await res.json()) as { status: string }).status).toBe("EXPIRED");
    expect(await accessOf(o.id).catch(() => null)).toBeNull(); // no access granted
  });

  it("someone else's order looks missing; signed out is 401", async () => {
    const o = await ownOrder();
    const other = await createUser();
    statuses.set(o.orderId, doku(o.orderId));
    expect((await sync(o.orderId, other.cookie)).status).toBe(404);
    expect((await sync(o.orderId)).status).toBe(401);
    expect(await statusOf(o.orderId)).toBe("PENDING");
  });
});

describe("expire-orders cron (abandoned or missed payments)", () => {
  const old = () => new Date(Date.now() - 26 * HOUR);

  it("settles only PENDING orders past the payment window, checking DOKU for each", async () => {
    const abandoned = await newOrder(null, old()); // DOKU page opened, never used
    const missedPayment = await newOrder(null, old()); // paid, but the notification never arrived
    statuses.set(missedPayment.orderId, doku(missedPayment.orderId));
    const stillPending = await newOrder(null, old()); // DOKU still calls it pending
    statuses.set(stillPending.orderId, doku(stillPending.orderId, "PENDING"));
    const fresh = await newOrder(null); // inside the window: not touched, not even asked about
    const ids = [abandoned, missedPayment, stillPending, fresh].map((o) => o.userId);

    const counts = await expireOrders(new Date(), { userId: { in: ids } });
    expect(counts).toEqual({ "set-expired": 1, paid: 1, "set-pending": 1 });
    expect(statusCalls).toBe(3);
    expect(await statusOf(abandoned.orderId)).toBe("EXPIRED");
    expect(await statusOf(missedPayment.orderId)).toBe("PAID");
    expect(await accessOf(missedPayment.userId)).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(await statusOf(stillPending.orderId)).toBe("PENDING");
    expect(await statusOf(fresh.orderId)).toBe("PENDING");

    // Re-running only revisits the one DOKU still calls pending.
    statusCalls = 0;
    expect(await expireOrders(new Date(), { userId: { in: ids } })).toEqual({ "set-pending": 1 });
    expect(statusCalls).toBe(1);
  });

  it("DOKU down -> orders stay PENDING and the run reports them", async () => {
    const o = await newOrder(null, old());
    dokuDown = true;
    expect(await expireOrders(new Date(), { userId: o.userId })).toEqual({ unreachable: 1 });
    expect(await statusOf(o.orderId)).toBe("PENDING");
  });
});
