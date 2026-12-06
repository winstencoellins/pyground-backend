import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { prisma } from "../src/lib/prisma";
import { signature } from "../src/modules/payments/doku";
import { call, cleanupUsers, createUser, type ErrorBody, withoutSavedPricing } from "./helpers";

const realFetch = globalThis.fetch;
const env = { ...process.env };
let alice: { id: string; cookie: string; email: string };
let bob: { id: string; cookie: string };
const sent: { url: string; init: RequestInit }[] = [];
const PAGE = "https://sandbox.doku.com/checkout-link-v2/abc";

/**
 * Only DOKU calls are faked; everything else goes to the real fetch. Checkout gets `body`; Check Status gets
 * `statusBody`, or a 404 like the real API for a payment page that was never used.
 */
function fakeDoku(status: number, body: unknown, statusBody?: unknown) {
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("doku.com")) return realFetch(input, init);
    sent.push({ url, init: init ?? {} });
    if (url.includes("/orders/v1/status/"))
      return statusBody ? Response.json(statusBody) : new Response("not found", { status: 404 });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
}
const page = (url = PAGE) => ({ message: ["SUCCESS"], response: { payment: { url } } });
withoutSavedPricing();

const checkoutCalls = () => sent.filter((s) => s.url.endsWith("/checkout/v1/payment"));

beforeAll(async () => {
  spyOn(console, "info").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
  Object.assign(process.env, {
    DOKU_CLIENT_ID: "BRN-TEST-0001",
    DOKU_SECRET_KEY: "SK-TEST-SECRET",
    DOKU_IS_PRODUCTION: "false",
    ACCESS_PASS_PRICE_IDR: "49000",
  });
  [alice, bob] = await Promise.all([createUser(), createUser()]);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  sent.length = 0;
});
afterAll(async () => {
  process.env = env;
  await cleanupUsers();
});

describe("GET /api/payments/pass", () => {
  it("is public and returns the configured price", async () => {
    process.env.ACCESS_PASS_PRICE_IDR = "59000";
    const res = await call("/api/payments/pass");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: "access-pass-30d",
      days: 30,
      price: 59000,
      currency: "IDR",
    });
    process.env.ACCESS_PASS_PRICE_IDR = "49000";
  });
});

const checkout = (cookie?: string, body: unknown = { method: "VIRTUAL_ACCOUNT_BANK_MANDIRI" }) =>
  call("/api/payments/checkout", {
    method: "POST",
    headers: cookie ? { cookie } : {},
    json: body,
  });

describe("POST /api/payments/checkout", () => {
  it("creates a PENDING order and returns DOKU's page for the chosen method, signed", async () => {
    fakeDoku(200, page());
    const res = await checkout(alice.cookie, { method: "VIRTUAL_ACCOUNT_BCA" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { redirectUrl: string; orderId: string };
    expect(body.redirectUrl).toBe(PAGE);
    expect(body.orderId).toMatch(/^PYG-[A-Z0-9]+-[A-Z0-9]{8}$/);
    expect(body.orderId.length).toBeLessThanOrEqual(30);

    const order = await prisma.order.findUniqueOrThrow({ where: { orderId: body.orderId } });
    expect(order).toMatchObject({
      userId: alice.id,
      amount: 49000,
      status: "PENDING",
      paymentType: "VIRTUAL_ACCOUNT_BCA",
      paymentUrl: PAGE,
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://api-sandbox.doku.com/checkout/v1/payment");
    const headers = sent[0]!.init.headers as Record<string, string>;
    const raw = String(sent[0]!.init.body);
    expect(headers["Client-Id"]).toBe("BRN-TEST-0001");
    expect(headers["Request-Timestamp"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(headers.Signature).toBe(
      signature(
        {
          clientId: "BRN-TEST-0001",
          requestId: headers["Request-Id"]!,
          timestamp: headers["Request-Timestamp"]!,
          target: "/checkout/v1/payment",
          body: raw,
        },
        "SK-TEST-SECRET",
      ),
    );
    const payload = JSON.parse(raw);
    expect(payload.order).toMatchObject({
      amount: 49000,
      invoice_number: body.orderId,
      callback_url: `${process.env.WEB_URL}/payment/result?orderId=${body.orderId}`,
    });
    expect(payload.order.line_items[0]).toMatchObject({ price: 49000, quantity: 1 });
    expect(payload.payment).toEqual({
      payment_due_date: 24 * 60,
      payment_method_types: ["VIRTUAL_ACCOUNT_BCA"],
    });
    expect(payload.customer.email).toBe(alice.email);
  });

  it("uses the production endpoint when DOKU_IS_PRODUCTION=true", async () => {
    process.env.DOKU_IS_PRODUCTION = "true";
    fakeDoku(200, page());
    await checkout((await createUser()).cookie); // a user with no open order, so a new payment is created
    expect(sent[0]!.url).toBe("https://api.doku.com/checkout/v1/payment");
    process.env.DOKU_IS_PRODUCTION = "false";
  });

  it("a missing, unknown or switched-off method (QRIS, e-wallets, cards for now) is refused before any order or DOKU call", async () => {
    fakeDoku(200, page());
    const before = await prisma.order.count({ where: { userId: bob.id } });
    for (const body of [
      {},
      { method: "BITCOIN" },
      { method: "QRIS" },
      { method: "EMONEY_OVO" },
      { method: "CREDIT_CARD" },
    ]) {
      const res = await checkout(bob.cookie, body);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect(await prisma.order.count({ where: { userId: bob.id } })).toBe(before);
    expect(sent).toHaveLength(0);
  });

  it("DOKU error -> 502 PAYMENT_PROVIDER_ERROR, order marked FAILED, no details leaked", async () => {
    fakeDoku(400, { error_messages: ["payment_method_types VIRTUAL_ACCOUNT_BRI is not active"] });
    const before = await prisma.order.count({ where: { userId: bob.id } });
    const res = await checkout(bob.cookie);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect((JSON.parse(text) as ErrorBody).error.code).toBe("PAYMENT_PROVIDER_ERROR");
    expect(text).not.toContain("not active");
    const orders = await prisma.order.findMany({ where: { userId: bob.id } });
    expect(orders).toHaveLength(before + 1);
    expect(orders.at(-1)!.status).toBe("FAILED");
  });

  it("no DOKU keys -> 503 PAYMENTS_UNAVAILABLE", async () => {
    delete process.env.DOKU_SECRET_KEY;
    const res = await checkout(bob.cookie);
    expect(res.status).toBe(503);
    expect(((await res.json()) as ErrorBody).error.code).toBe("PAYMENTS_UNAVAILABLE");
    process.env.DOKU_SECRET_KEY = "SK-TEST-SECRET";
  });

  it("requires a session", async () => {
    expect((await checkout()).status).toBe(401);
  });

  it("network failure talking to DOKU -> 502, order FAILED", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("doku.com")) throw new TypeError("fetch failed");
      return realFetch(input, init);
    }) as unknown as typeof fetch;
    const res = await checkout(bob.cookie);
    expect(res.status).toBe(502);
    const latest = await prisma.order.findFirstOrThrow({
      where: { userId: bob.id },
      orderBy: { createdAt: "desc" },
    });
    expect(latest.status).toBe("FAILED");
  });

  it("invalid ACCESS_PASS_PRICE_IDR -> no order, nothing sent to DOKU", async () => {
    fakeDoku(200, page());
    const before = await prisma.order.count({ where: { userId: bob.id } });
    for (const price of ["49.000", "abc", "500"]) {
      process.env.ACCESS_PASS_PRICE_IDR = price;
      expect((await checkout(bob.cookie)).status).toBe(500);
    }
    process.env.ACCESS_PASS_PRICE_IDR = "49000";
    expect(await prisma.order.count({ where: { userId: bob.id } })).toBe(before);
    expect(sent).toHaveLength(0);
  });
});

describe("orders", () => {
  it("GET /orders lists only my orders, newest first", async () => {
    const res = await call("/api/payments/orders", { headers: { cookie: alice.cookie } });
    const orders = (await res.json()) as { orderId: string; createdAt: string; amount: number }[];
    const mine = await prisma.order.findMany({ where: { userId: alice.id } });
    expect(orders.map((o) => o.orderId).sort()).toEqual(mine.map((o) => o.orderId).sort());
    expect([...orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt))).toEqual(orders);
    expect(Object.keys(orders[0]!).sort()).toEqual([
      "amount",
      "createdAt",
      "orderId",
      "paidAt",
      "payUntil",
      "paymentType",
      "paymentUrl",
      "status",
    ]);
  });

  it("GET /orders/:orderId returns my order; someone else's is 404", async () => {
    const order = await prisma.order.findFirstOrThrow({ where: { userId: alice.id } });
    const mine = await call(`/api/payments/orders/${order.orderId}`, {
      headers: { cookie: alice.cookie },
    });
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ orderId: order.orderId, status: order.status });

    const theirs = await call(`/api/payments/orders/${order.orderId}`, {
      headers: { cookie: bob.cookie },
    });
    expect(theirs.status).toBe(404);
    expect(((await theirs.json()) as ErrorBody).error.code).toBe("ORDER_NOT_FOUND");
  });
});

describe("continuing an unfinished payment", () => {
  type Order = { orderId: string; status: string; paymentUrl: string | null; payUntil: string };
  type Checkout = { orderId: string; redirectUrl: string };
  const order = async (cookie: string, orderId: string) =>
    (await (
      await call(`/api/payments/orders/${orderId}`, { headers: { cookie } })
    ).json()) as Order;
  const status = (s: string) => ({ order: { amount: 49000 }, transaction: { status: s } });

  it("a pending order exposes its DOKU page and deadline; paying again with the same method resumes it", async () => {
    const u = await createUser();
    fakeDoku(200, page());
    const first = (await (await checkout(u.cookie)).json()) as Checkout;
    const o = await order(u.cookie, first.orderId);
    expect(o.paymentUrl).toBe(PAGE);
    const left = new Date(o.payUntil).getTime() - Date.now();
    expect(left).toBeGreaterThan(23.9 * 3_600_000);
    expect(left).toBeLessThanOrEqual(24 * 3_600_000);

    sent.length = 0;
    const again = (await (await checkout(u.cookie)).json()) as Checkout;
    expect(again).toEqual({ orderId: first.orderId, redirectUrl: PAGE });
    expect(checkoutCalls()).toHaveLength(0); // no new DOKU payment
    expect(await prisma.order.count({ where: { userId: u.id } })).toBe(1);
  });

  it("a different method starts a new payment", async () => {
    const u = await createUser();
    fakeDoku(200, page());
    const first = (await (await checkout(u.cookie)).json()) as Checkout;
    fakeDoku(200, page(`${PAGE}-va`));
    const va = (await (
      await checkout(u.cookie, { method: "VIRTUAL_ACCOUNT_BNI" })
    ).json()) as Checkout;
    expect(va.orderId).not.toBe(first.orderId);
    expect(va.redirectUrl).toBe(`${PAGE}-va`);
  });

  it("a method already in progress at DOKU (PENDING) is resumed too", async () => {
    const u = await createUser();
    fakeDoku(200, page());
    const first = (await (await checkout(u.cookie)).json()) as Checkout;
    fakeDoku(200, page(), status("PENDING"));
    expect(((await (await checkout(u.cookie)).json()) as Checkout).orderId).toBe(first.orderId);
  });

  it("an order DOKU has meanwhile expired is closed and a new one is made", async () => {
    const u = await createUser();
    fakeDoku(200, page());
    const first = (await (await checkout(u.cookie)).json()) as Checkout;
    fakeDoku(200, page(`${PAGE}-2`), status("EXPIRED"));
    const second = (await (await checkout(u.cookie)).json()) as Checkout;
    expect(second.orderId).not.toBe(first.orderId);
    expect(second.redirectUrl).toBe(`${PAGE}-2`);
    const old = await order(u.cookie, first.orderId);
    expect(old.status).toBe("EXPIRED");
    expect(old.paymentUrl).toBeNull();
  });

  it("not resumed when under an hour is left, the price changed, or DOKU can't confirm", async () => {
    const u = await createUser();
    fakeDoku(200, page());
    const first = (await (await checkout(u.cookie)).json()) as Checkout;

    process.env.ACCESS_PASS_PRICE_IDR = "59000";
    const pricier = (await (await checkout(u.cookie)).json()) as Checkout;
    expect(pricier.orderId).not.toBe(first.orderId);
    process.env.ACCESS_PASS_PRICE_IDR = "49000";
    await prisma.order.update({ where: { orderId: pricier.orderId }, data: { status: "FAILED" } });

    await prisma.order.update({
      where: { orderId: first.orderId },
      data: { createdAt: new Date(Date.now() - 23.5 * 3_600_000) },
    });
    const late = (await (await checkout(u.cookie)).json()) as Checkout;
    expect(late.orderId).not.toBe(first.orderId);
    expect((await order(u.cookie, first.orderId)).paymentUrl).toBe(PAGE); // still payable

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/orders/v1/status/")) return new Response("down", { status: 503 });
      if (url.includes("doku.com")) return Response.json(page(`${PAGE}-3`));
      return realFetch(input, init);
    }) as unknown as typeof fetch;
    const unconfirmed = (await (await checkout(u.cookie)).json()) as Checkout;
    expect(unconfirmed.orderId).not.toBe(late.orderId);
  });
});
