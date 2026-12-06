import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { jakartaDayNumber } from "../src/lib/jakarta";
import { prisma } from "../src/lib/prisma";
import { codeFor, newCodeSecret, newPromoCode } from "../src/modules/marketing/codes";
import { creditCommission, releaseCommissions } from "../src/modules/marketing/commissions";
import { recalculateTiers, tierProgress } from "../src/modules/marketing/tiers";
import { maskEmail } from "../src/modules/marketing/redeem";
import { previousJakartaMonth, sendStatements } from "../src/cron/marketer-statements";
import { seal, unseal } from "../src/lib/sealed";
import { codePricing, getPricing } from "../src/modules/marketing/settings";
import { applyStatus } from "../src/modules/payments/fulfill";
import { getCatalog } from "../src/modules/lessons/content";
import { call, cleanupUsers, createUser, type ErrorBody } from "./helpers";

// Marketer codes end to end: redeeming at checkout, commission following the payment, the marketer portal,
// and an admin paying the commission out.

const realFetch = globalThis.fetch;
const env = { ...process.env };
type U = { id: string; cookie: string; email: string };
let admin: U, owner: U, buyer: U, repeat: U, student: U;
let marketerId: string;
let secret: string;
const handle = `T${crypto.randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
const promo = newPromoCode();
const today = () => codeFor({ promoCode: promo, codeSecret: secret }, jakartaDayNumber(new Date()));
let sale: ReturnType<typeof codePricing>;
let rates: Awaited<ReturnType<typeof getPricing>>;

const json = async <T>(res: Response) => (await res.json()) as T;
const errorCode = async (res: Response) => (await json<ErrorBody>(res)).error.code;
const post = (path: string, who: U, body?: unknown) =>
  call(path, { method: "POST", json: body, headers: { cookie: who.cookie } });
const get = (path: string, who: U) => call(path, { headers: { cookie: who.cookie } });
const settle = (
  orderId: string,
  gross: number,
  outcome: "PAID" | "EXPIRED" | "REFUNDED" = "PAID",
) =>
  applyStatus(orderId, {
    outcome,
    amount: gross,
    paymentType: "QRIS",
    transactionId: crypto.randomUUID(),
    raw: {},
  });

beforeAll(async () => {
  spyOn(console, "info").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
  Object.assign(process.env, {
    DOKU_CLIENT_ID: "BRN-TEST",
    DOKU_SECRET_KEY: "SK-TEST",
    // Bonuses have their own test below; off here so the commission amounts stay exact.
    BONUS_FIRST_SALE_IDR: "0",
    BONUS_MONTHLY_TARGET_IDR: "0",
  });
  // DOKU Checkout always opens a page; Check Status always says "no transaction yet" (nothing resumed or settled).
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("doku.com")) return realFetch(input, init);
    if (url.includes("/orders/v1/status/")) return new Response("not found", { status: 404 });
    return Response.json({
      response: { payment: { url: "https://sandbox.doku.com/checkout-link-v2/x" } },
    });
  }) as unknown as typeof fetch;
  [admin, owner, buyer, repeat, student] = await Promise.all([
    createUser({ role: "ADMIN" }),
    createUser(),
    createUser(),
    createUser(),
    createUser(),
  ]);
  await prisma.user.update({ where: { id: buyer.id }, data: { name: "Budi Santoso" } });
  secret = newCodeSecret();
  marketerId = (
    await prisma.marketer.create({
      data: { userId: owner.id, handle, codeSecret: secret, promoCode: promo },
    })
  ).id;
  await prisma.order.create({
    data: {
      userId: repeat.id,
      orderId: `PYG-REP-${handle}`,
      amount: 49000,
      status: "PAID",
      paidAt: new Date(),
    },
  });
  rates = await getPricing();
  sale = codePricing(rates.passPrice, rates);
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  process.env = env;
  await cleanupUsers();
});

describe("POST /api/payments/code", () => {
  it("prices a valid code (discount off the list price)", async () => {
    const res = await post("/api/payments/code", buyer, { code: ` ${today().toLowerCase()} ` });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      code: today(),
      listPrice: sale.listPrice,
      discount: sale.discount,
      amount: sale.amount,
    });
  });

  it("refuses wrong, expired, own and repeat-purchase codes with a reason", async () => {
    const old = codeFor({ promoCode: promo, codeSecret: secret }, jakartaDayNumber(new Date()) - 3);
    const cases: [U, string, string][] = [
      [buyer, `${promo}-AAAAA`, "CODE_INVALID"],
      [buyer, handle, "CODE_INVALID"], // the handle is not a code: codes don't reveal the marketer
      [buyer, "NOTACODE", "CODE_INVALID"],
      [buyer, old, "CODE_EXPIRED"],
      [owner, today(), "CODE_OWN"],
      [repeat, today(), "CODE_FIRST_ONLY"],
    ];
    for (const [who, code, expected] of cases) {
      expect(await errorCode(await post("/api/payments/code", who, { code }))).toBe(expected);
    }
  });

  it("treats a deactivated marketer's code as invalid", async () => {
    await prisma.marketer.update({ where: { id: marketerId }, data: { active: false } });
    expect(
      await errorCode(
        await post("/api/payments/code", buyer, { code: today(), method: "VIRTUAL_ACCOUNT_BCA" }),
      ),
    ).toBe("CODE_INVALID");
    await prisma.marketer.update({ where: { id: marketerId }, data: { active: true } });
  });
});

describe("checkout with a code, then payment", () => {
  let orderId: string;

  it("charges the discounted price and records the marketer (no commission until it's paid)", async () => {
    const res = await post("/api/payments/checkout", buyer, {
      code: today(),
      method: "VIRTUAL_ACCOUNT_BCA",
    });
    expect(res.status).toBe(200);
    orderId = (await json<{ orderId: string }>(res)).orderId;
    const order = await prisma.order.findUniqueOrThrow({ where: { orderId } });
    expect(order).toMatchObject({
      amount: sale.amount,
      listPrice: sale.listPrice,
      discountAmount: sale.discount,
      marketerId,
      marketerCode: today(),
    });
    expect(await prisma.commission.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("checkout refuses a bad code instead of charging full price", async () => {
    const res = await post("/api/payments/checkout", student, {
      code: `${promo}-AAAAA`,
      method: "VIRTUAL_ACCOUNT_BCA",
    });
    expect(res.status).toBe(400);
    expect(await prisma.order.count({ where: { userId: student.id } })).toBe(0);
  });

  it("the marketer sees the buyer masked while the order is unpaid", async () => {
    const { referrals } = await json<{ referrals: Record<string, unknown>[] }>(
      await get("/api/marketer/referrals", owner),
    );
    expect(referrals).toEqual([
      expect.objectContaining({
        buyer: { name: "Budi", email: maskEmail(buyer.email) },
        status: "PENDING",
        commissionStatus: "PENDING",
      }),
    ]);
    expect(JSON.stringify(referrals)).not.toContain(buyer.email);
  });

  it("payment earns the first-payment commission, held through the refund window", async () => {
    expect((await settle(orderId, sale.amount)).result).toBe("paid");
    const earnings = async () =>
      (await json<{ earnings: Record<string, number> }>(await get("/api/marketer", owner)))
        .earnings;
    expect(await earnings()).toEqual({ buyers: 1, pending: sale.commission, payable: 0, paid: 0 });
    const c = await prisma.commission.findFirstOrThrow({ where: { order: { orderId } } });
    expect(c).toMatchObject({
      kind: "FIRST",
      ratePercent: rates.commissionPercent,
      baseAmount: sale.amount,
    });
    // The release job leaves it alone until the hold ends.
    expect(await releaseCommissions(new Date(), { marketerId })).toBe(0);
    expect(await releaseCommissions(c.payableAt, { marketerId })).toBe(1);
    expect(await earnings()).toEqual({ buyers: 1, pending: 0, payable: sale.commission, paid: 0 });
  });

  it("renewals earn the tier rate for 6 months, never after a deactivation; a refund voids them", async () => {
    const renew = async (n: number) => {
      const o = await prisma.order.create({
        data: { userId: buyer.id, orderId: `PYG-RN${n}-${handle}`, amount: 49000 },
      });
      expect((await settle(o.orderId, 49000)).result).toBe("paid");
      return prisma.commission.findUnique({ where: { orderId: o.id } });
    };
    const c = await renew(1);
    expect(c).toMatchObject({ kind: "RENEWAL", ratePercent: 15, amount: 7350, status: "PENDING" });
    expect(
      (
        await json<{ referrals: { commissionKind: string }[] }>(
          await get("/api/marketer/referrals", owner),
        )
      ).referrals[0]!.commissionKind,
    ).toBe("RENEWAL");
    await settle(`PYG-RN1-${handle}`, 49000, "REFUNDED");
    expect((await prisma.commission.findUniqueOrThrow({ where: { id: c!.id } })).status).toBe(
      "VOID",
    );

    await prisma.marketer.update({ where: { id: marketerId }, data: { active: false } });
    expect(await renew(2)).toBeNull();
    await prisma.marketer.update({ where: { id: marketerId }, data: { active: true } });

    const later = new Date(Date.now() + 200 * 86_400_000);
    const order = { id: "none", userId: buyer.id, amount: 49000, marketerId: null };
    expect(await prisma.$transaction((tx) => creditCommission(tx, order, later))).toBeNull();
  });

  it("an admin pays out exactly what is owed (net of tax), once, and only above the minimum", async () => {
    const path = `/api/admin/marketers/${marketerId}/payouts`;
    process.env.PAYOUT_MINIMUM_IDR = String(sale.commission + 1);
    const small = await post(path, admin, { amount: sale.commission, reference: "BCA 123" });
    expect(await errorCode(small)).toBe("BELOW_MINIMUM");
    process.env.PAYOUT_MINIMUM_IDR = "1000";
    process.env.PAYOUT_TAX_PERCENT = "2";
    const tax = Math.floor((sale.commission * 2) / 100);
    const wrong = await post(path, admin, { amount: sale.commission + 1, reference: "BCA 123" });
    expect(await errorCode(wrong)).toBe("PAYABLE_CHANGED");
    const res = await post(path, admin, { amount: sale.commission, reference: "BCA 123" });
    expect(res.status).toBe(200);
    expect(
      await errorCode(await post(path, admin, { amount: sale.commission, reference: "BCA 123" })),
    ).toBe("NOTHING_PAYABLE");
    const c = await prisma.commission.findFirstOrThrow({ where: { order: { orderId } } });
    expect(c.status).toBe("PAID");
    const me = await json<{ earnings: Record<string, number> }>(await get("/api/marketer", owner));
    expect(me.earnings).toEqual({ buyers: 1, pending: 0, payable: 0, paid: sale.commission });
    const { payouts } = await json<{ payouts: { amount: number; orders: number }[] }>(
      await get("/api/marketer/payouts", owner),
    );
    expect(payouts).toEqual([
      expect.objectContaining({
        amount: sale.commission,
        taxAmount: tax,
        netAmount: sale.commission - tax,
        orders: 1,
      }),
    ]);
    delete process.env.PAYOUT_TAX_PERCENT;
  });

  it("a refund after the payout leaves the paid commission alone", async () => {
    await settle(orderId, sale.amount, "REFUNDED");
    const c = await prisma.commission.findFirstOrThrow({ where: { order: { orderId } } });
    expect(c.status).toBe("PAID");
  });
});

describe("marketer portal", () => {
  it("is for marketers only", async () => {
    for (const path of ["/api/marketer", "/api/marketer/referrals", "/api/marketer/payouts"]) {
      expect((await call(path)).status).toBe(401);
      expect(await errorCode(await get(path, student))).toBe("NOT_MARKETER");
    }
  });

  it("saves bank details", async () => {
    const res = await call("/api/marketer/bank", {
      method: "PUT",
      json: { bankName: "BCA", accountNumber: "123 456-7890", accountName: "Rina" },
      headers: { cookie: owner.cookie },
    });
    expect(await res.json()).toEqual({
      bankName: "BCA",
      accountNumber: "1234567890",
      accountName: "Rina",
      nik: null,
      npwp: null,
    });
    // Encrypted at rest.
    const row = await prisma.marketer.findUniqueOrThrow({ where: { id: marketerId } });
    expect(row.payoutDetails).not.toContain("1234567890");
    expect(row.payoutDetails).not.toContain("Rina");
    const withIds = await call("/api/marketer/bank", {
      method: "PUT",
      json: {
        bankName: "BCA",
        accountNumber: "1234567890",
        accountName: "Rina",
        nik: "3201 0123 4567 8901",
        npwp: "01.234.567.8-901.000",
      },
      headers: { cookie: owner.cookie },
    });
    expect(await withIds.json()).toMatchObject({
      nik: "3201012345678901",
      npwp: "012345678901000",
    });
    const me = await json<{ bank: { nik: string } }>(await get("/api/marketer", owner));
    expect(me.bank.nik).toBe("3201012345678901");
    const badNik = await call("/api/marketer/bank", {
      method: "PUT",
      json: { bankName: "BCA", accountNumber: "1234567890", accountName: "Rina", nik: "123" },
      headers: { cookie: owner.cookie },
    });
    expect(await errorCode(badNik)).toBe("INVALID_NIK");
    const bad = await call("/api/marketer/bank", {
      method: "PUT",
      json: { bankName: "BCA", accountNumber: "abc", accountName: "Rina" },
      headers: { cookie: owner.cookie },
    });
    expect(bad.status).toBe(400);
  });
});

describe("admin views", () => {
  it("marketer list and detail show earnings, bank and full buyer details", async () => {
    const { marketers } = await json<{
      marketers: { id: string; earnings: unknown; bank: { accountNumber: string; nik: string } }[];
    }>(await get(`/api/admin/marketers?q=${handle}`, admin));
    // Masked in the list.
    expect(marketers.find((m) => m.id === marketerId)?.bank).toMatchObject({
      accountNumber: "•••• 7890",
      nik: "•••• 8901",
    });
    expect(marketers.find((m) => m.id === marketerId)?.earnings).toEqual({
      buyers: 1,
      pending: 0,
      payable: 0,
      paid: sale.commission,
    });
    const detail = await json<{
      orders: { user: { email: string } }[];
      payouts: unknown[];
      bank: unknown;
      daily: { amount: number; orders: number; referred: number }[];
      ordersTotal: number;
    }>(await get(`/api/admin/marketers/${marketerId}`, admin));
    expect(detail.orders.map((o) => o.user.email)).toContain(buyer.email);
    // The 30-day strip ends today; by now both of this marketer's sales were refunded, and refunds don't count.
    expect(detail.daily).toHaveLength(30);
    expect(detail.daily.at(-1)).toMatchObject({ orders: 0, referred: 0, amount: 0 });
    expect(detail.payouts).toHaveLength(1);
    expect(detail).toMatchObject({
      ordersTotal: detail.orders.length,
      payoutsTotal: 1,
      buyersPage: 1,
    });
    const page2 = await json<{ orders: unknown[]; buyersPage: number }>(
      await get(`/api/admin/marketers/${marketerId}?buyersPage=2`, admin),
    );
    expect(page2).toMatchObject({ orders: [], buyersPage: 2 });
    expect(detail.bank).toMatchObject({ bankName: "BCA", accountNumber: "1234567890" });
  });

  it("users can be filtered, and a user's detail shows the code they bought with", async () => {
    const { users } = await json<{ users: { id: string; marketerHandle: string | null }[] }>(
      await get(`/api/admin/users?filter=marketer&limit=100`, admin),
    );
    expect(users.find((u) => u.id === owner.id)?.marketerHandle).toBe(handle);
    expect(users.some((u) => u.id === buyer.id)).toBe(false);
    const detail = await json<{ orders: { code: string | null }[]; stages: unknown[] }>(
      await get(`/api/admin/users/${buyer.id}`, admin),
    );
    expect(detail.orders.map((o) => o.code)).toContain(today()); // renewals (no code) are newer
    expect(detail.stages.length).toBeGreaterThan(0);
  });
});

describe("referral links and sign-up attribution (Marketing 7)", () => {
  const signUp = async (cookie?: string) => {
    const email = `test-${crypto.randomUUID()}@example.com`;
    const res = await call("/api/auth/sign-up/email", {
      method: "POST",
      json: { email, password: "test-password-123", name: "Referred Student" },
      headers: cookie ? { cookie } : {},
    });
    expect(res.ok).toBe(true);
    return prisma.user.findUniqueOrThrow({ where: { email } });
  };

  it("a visit records a click and sets the referral cookie; unknown or inactive links 404", async () => {
    const res = await call(`/api/referrals/${handle.toLowerCase()}/visit`, {
      method: "POST",
      json: { locale: "id" },
      headers: { "user-agent": "Mozilla/5.0", "x-forwarded-for": "203.0.113.9" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ handle, discountPercent: expect.any(Number) });
    expect(res.headers.get("set-cookie")).toContain(`pyg_ref=${handle}`);
    const click = await prisma.referralClick.findFirstOrThrow({
      where: { marketerId },
      orderBy: { createdAt: "desc" },
    });
    expect(click.ipHash).not.toContain("203.0.113.9");
    expect(click.bot).toBe(false);
    expect((await call("/api/referrals/NOSUCHX1/visit", { method: "POST" })).status).toBe(404);
  });

  it("an account created with the cookie belongs to the marketer and gets the discount automatically", async () => {
    const u = await signUp(`pyg_ref=${handle}`);
    expect(u.referredByMarketerId).toBe(marketerId);
    await prisma.user.update({ where: { id: u.id }, data: { emailVerified: true } });
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: u.email, password: "test-password-123" },
    });
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const who = { id: u.id, email: u.email, cookie };
    const { offer } = await json<{ offer: Record<string, unknown> | null }>(
      await get("/api/payments/offer", who),
    );
    expect(offer).toMatchObject({ via: "referral", code: promo, amount: sale.amount });
    // A typed code from another marketer can't replace the referral.
    const other = await createUser();
    const otherHandle = `O${handle.slice(1)}`;
    const otherPromo = newPromoCode();
    await prisma.marketer.create({
      data: {
        userId: other.id,
        handle: otherHandle,
        codeSecret: newCodeSecret(),
        promoCode: otherPromo,
      },
    });
    expect(await errorCode(await post("/api/payments/code", who, { code: otherPromo }))).toBe(
      "CODE_ATTRIBUTED",
    );
    // Checkout credits the referring marketer even with a typed code.
    const res = await post("/api/payments/checkout", who, {
      code: otherHandle,
      method: "VIRTUAL_ACCOUNT_BCA",
    });
    const order = await prisma.order.findUniqueOrThrow({
      where: { orderId: (await json<{ orderId: string }>(res)).orderId },
    });
    expect(order).toMatchObject({ marketerId, amount: sale.amount, marketerCode: promo });
  });

  it("no cookie, an unknown handle, or an inactive marketer: no attribution", async () => {
    expect((await signUp()).referredByMarketerId).toBeNull();
    expect((await signUp("pyg_ref=NOSUCHX1")).referredByMarketerId).toBeNull();
    await prisma.marketer.update({ where: { id: marketerId }, data: { active: false } });
    expect((await signUp(`pyg_ref=${handle}`)).referredByMarketerId).toBeNull();
    await prisma.marketer.update({ where: { id: marketerId }, data: { active: true } });
  });

  it("the permanent promo code works, and a paid code purchase attaches the buyer", async () => {
    const fresh = await createUser();
    const res = await post("/api/payments/code", fresh, { code: promo.toLowerCase() });
    expect(await res.json()).toMatchObject({ code: promo, via: "code", amount: sale.amount });
    // The buyer from the checkout tests paid with today's code, so they now belong to the marketer.
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: buyer.id } })).referredByMarketerId,
    ).toBe(marketerId);
  });
});

describe("monthly statements", () => {
  it("covers the previous Jakarta month", () => {
    // 5 Dec 2026 08:00 WIB -> November, from 1 Nov 00:00 WIB.
    const m = previousJakartaMonth(new Date("2026-12-05T01:00:00Z"));
    expect(m).toEqual({
      from: new Date("2026-10-31T17:00:00Z"),
      to: new Date("2026-11-30T17:00:00Z"),
      key: "2026-11",
    });
    expect(previousJakartaMonth(new Date("2026-01-01T00:00:00Z")).key).toBe("2025-12");
  });

  it("emails marketers with activity; an undelivered one is released for the next run", async () => {
    spyOn(console, "warn").mockImplementation(() => {});
    const next = new Date(Date.now() + 31 * 86_400_000);
    // No mail API token in tests: the send fails and the claim is released.
    const counts = await sendStatements(next, [marketerId]);
    expect(counts).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(await prisma.marketerStatement.count({ where: { marketerId } })).toBe(0);
  });
});

describe("sealed data", () => {
  it("round-trips, and refuses tampering or another key", () => {
    const text = seal({ a: 1 });
    expect(unseal(text)).toEqual({ a: 1 });
    const [v, iv, tag, data] = text.split(".");
    expect(() => unseal([v, iv, tag, data!.slice(0, -2) + "AA"].join("."))).toThrow();
    expect(() => unseal(text, Buffer.alloc(32, 1))).toThrow();
  });
});

describe("referral funnel (Marketing 8)", () => {
  it("counts the marketer's own funnel; admins see every marketer's; bots don't count", async () => {
    await prisma.referralClick.create({
      data: { marketerId, ipHash: "x", userAgent: "Googlebot", bot: true },
    });
    // The buyer finishes Stage 1.
    const stage1 = [...getCatalog().byLocale.id.values()].filter((l) => l.stage === 1);
    await prisma.lessonProgress.createMany({
      data: stage1.map((l) => ({ userId: buyer.id, lessonSlug: l.slug })),
    });
    const own = await json<{ funnel: Record<string, number> }>(
      await get("/api/marketer/funnel?days=30", owner),
    );
    // Sign-ups: the buyer (attributed by their code purchase) and the link sign-up. Refunds: the first payment
    // (after its payout) and a renewal. Active: the buyer's paid pass.
    expect(own.funnel).toEqual({
      clicks: 1,
      signups: 2,
      finishedStage1: 1,
      firstPayments: 1,
      refunds: 2,
      activeStudents: 1,
    });
    const all = await json<{ marketers: { id: string; clicks: number }[] }>(
      await get("/api/admin/marketers/funnel", admin),
    );
    expect(all.marketers.find((m) => m.id === marketerId)).toMatchObject(own.funnel);
    expect(await errorCode(await get("/api/marketer/funnel", student))).toBe("NOT_MARKETER");
    expect((await get("/api/admin/marketers/funnel", owner)).status).toBe(403);
  });
});

describe("tiers and bonuses (Marketing 9)", () => {
  let m2: string;
  let owner2: U;
  const handle2 = `${handle.slice(0, 7)}B`;

  beforeAll(async () => {
    owner2 = await createUser();
    m2 = (
      await prisma.marketer.create({
        data: { userId: owner2.id, handle: handle2, codeSecret: secret },
      })
    ).id;
  });

  it("a first sale and the monthly target each earn one bonus", async () => {
    Object.assign(process.env, {
      BONUS_FIRST_SALE_IDR: "25000",
      BONUS_MONTHLY_TARGET_IDR: "100000",
      BONUS_MONTHLY_TARGET_SALES: "2",
    });
    for (let i = 1; i <= 3; i++) {
      const s = await createUser({ accessUntil: new Date(Date.now() + 20 * 86_400_000) });
      await prisma.user.update({ where: { id: s.id }, data: { referredByMarketerId: m2 } });
      const order = await prisma.order.create({
        data: {
          userId: s.id,
          orderId: `PYG-T${i}-${handle2}`,
          amount: 49000,
          marketerId: m2,
          status: "PAID",
        },
      });
      await prisma.$transaction((tx) => creditCommission(tx, order));
    }
    const bonuses = await prisma.commission.findMany({
      where: { marketerId: m2, kind: "BONUS" },
      orderBy: { amount: "asc" },
    });
    expect(bonuses.map((b) => [b.amount, b.status])).toEqual([
      [25000, "PENDING"],
      [100000, "PENDING"],
    ]);
    const me = await json<{ bonuses: unknown[] }>(await get("/api/marketer", owner2));
    expect(me.bonuses).toHaveLength(2);
    Object.assign(process.env, { BONUS_FIRST_SALE_IDR: "0", BONUS_MONTHLY_TARGET_IDR: "0" });
  });

  it("the daily job sets the tier from active paying students; an admin can pin it with a reason", async () => {
    const optIn = await call("/api/marketer/partners", {
      method: "PUT",
      json: { show: true },
      headers: { cookie: owner2.cookie },
    });
    expect(await errorCode(optIn)).toBe("NOT_GOLD"); // still Starter
    process.env.TIER_SILVER_ACTIVE_STUDENTS = "3";
    expect(await recalculateTiers(new Date(), [m2])).toBe(1);
    const m = await prisma.marketer.findUniqueOrThrow({ where: { id: m2 } });
    expect(m.tier).toBe("SILVER");
    expect(await tierProgress(m)).toMatchObject({
      tier: "SILVER",
      renewalPercent: 20,
      activeStudents: 3,
      next: { tier: "GOLD", needed: 27 },
    });

    const patch = (json: unknown) =>
      call(`/api/admin/marketers/${m2}`, {
        method: "PATCH",
        json,
        headers: { cookie: admin.cookie },
      });
    expect(await errorCode(await patch({ tier: "GOLD" }))).toBe("TIER_REASON_REQUIRED");
    const pinned = await json<{ tier: string; tierNote: string }>(
      await patch({ tier: "GOLD", tierNote: "Partner kampus" }),
    );
    expect(pinned).toMatchObject({ tier: "GOLD", tierNote: "Partner kampus" });
    expect(await recalculateTiers(new Date(), [m2])).toBe(0); // pinned: left alone

    // Gold + opted in: on the public Partners page.
    const partners = async () =>
      (await json<{ partners: { handle: string }[] }>(await call("/api/referrals/partners")))
        .partners;
    expect((await partners()).map((p) => p.handle)).not.toContain(handle2);
    await call("/api/marketer/partners", {
      method: "PUT",
      json: { show: true },
      headers: { cookie: owner2.cookie },
    });
    expect((await partners()).map((p) => p.handle)).toContain(handle2);

    expect(
      await json<{ tier: string; tierNote: null }>(await patch({ tierNote: null })),
    ).toMatchObject({
      tier: "SILVER",
      tierNote: null,
    });
    delete process.env.TIER_SILVER_ACTIVE_STUDENTS;
  });
});

describe("program health (Marketing 12)", () => {
  it("monthly totals, retention, leaderboard; a quick refund is flagged and can be reviewed", async () => {
    const program = await json<{
      months: { month: string; referredRevenue: number; commissionCost: number }[];
      retention: { referred: { payingStudents: number } };
      leaderboard: { handle: string; activeStudents: number }[];
    }>(await get("/api/admin/program", admin));
    expect(program.months).toHaveLength(6);
    expect(program.months.at(-1)!.referredRevenue).toBeGreaterThan(0);
    expect(program.months.at(-1)!.commissionCost).toBeGreaterThan(0);
    expect(program.retention.referred.payingStudents).toBeGreaterThan(0);
    expect(program.leaderboard.map((l) => l.handle)).toContain(`${handle.slice(0, 7)}B`);

    // The code purchase was refunded seconds after paying (earlier test): flagged.
    const flags = async () =>
      (
        await json<{ flags: { key: string; kind: string; review: unknown }[] }>(
          await get("/api/admin/program/flags", admin),
        )
      ).flags;
    const refunded = await prisma.order.findFirstOrThrow({
      where: { marketerId, status: "REFUNDED", marketerCode: { not: null } },
    });
    const quick = (await flags()).find((f) => f.key === `quick-refund:${refunded.orderId}`);
    expect(quick).toMatchObject({ kind: "QUICK_REFUND", review: null });
    await post("/api/admin/program/flags/review", admin, { key: quick!.key, note: "Sudah dicek" });
    expect((await flags()).find((f) => f.key === quick!.key)?.review).toMatchObject({
      note: "Sudah dicek",
    });
    expect((await get("/api/admin/program", owner)).status).toBe(403);
  });

  it("an admin voids held commission with a reason, never paid-out commission", async () => {
    const held = await prisma.commission.findFirstOrThrow({
      where: { status: "PENDING", kind: "FIRST" },
      orderBy: { createdAt: "desc" },
    });
    const res = await post(`/api/admin/commissions/${held.id}/void`, admin, {
      reason: "Akun ganda",
    });
    expect(res.status).toBe(200);
    expect(await prisma.commission.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({
      status: "VOID",
      note: "Dibatalkan admin: Akun ganda",
    });
    const paid = await prisma.commission.findFirstOrThrow({ where: { status: "PAID" } });
    expect(
      await errorCode(
        await post(`/api/admin/commissions/${paid.id}/void`, admin, { reason: "x".repeat(5) }),
      ),
    ).toBe("NOT_VOIDABLE");
  });
});
