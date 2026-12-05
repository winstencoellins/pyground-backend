import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { prisma } from "../src/lib/prisma";
import { call, cleanupUsers, createUser, type ErrorBody } from "./helpers";

const DAY = 86_400_000;
let admin: { id: string; cookie: string; email: string };
let student: { id: string; cookie: string; email: string };
const tag = crypto.randomUUID().slice(0, 8);

beforeAll(async () => {
  spyOn(console, "info").mockImplementation(() => {});
  [admin, student] = await Promise.all([createUser({ role: "ADMIN" }), createUser()]);
  await prisma.user.update({ where: { id: student.id }, data: { name: `Siti ${tag}` } });
  await prisma.order.createMany({
    data: [
      {
        userId: student.id,
        orderId: `PYG-ADM-${tag}-1`.toUpperCase(),
        amount: 49000,
        status: "PAID",
        paidAt: new Date(),
      },
      {
        userId: student.id,
        orderId: `PYG-ADM-${tag}-2`.toUpperCase(),
        amount: 49000,
        status: "EXPIRED",
      },
    ],
  });
});
afterAll(cleanupUsers);

const asAdmin = (path: string, init: RequestInit & { json?: unknown } = {}) =>
  call(path, { ...init, headers: { cookie: admin.cookie, ...init.headers } });
const access = (userId: string, json: unknown, cookie = admin.cookie) =>
  call(`/api/admin/users/${userId}/access`, { method: "POST", json, headers: { cookie } });

describe("admin guard on every admin route", () => {
  const routes: [string, RequestInit & { json?: unknown }][] = [
    ["/api/admin/users", {}],
    ["/api/admin/orders", {}],
    ["/api/admin/stats", {}],
    ["/api/admin/users/x/access", { method: "POST", json: { action: "revoke", reason: "test" } }],
    ["/api/admin/pricing", {}],
    [
      "/api/admin/pricing",
      { method: "PUT", json: { passPrice: 1000, discountPercent: 0, commissionPercent: 0 } },
    ],
    ["/api/admin/marketers", {}],
    ["/api/admin/attention", {}],
    ["/api/admin/marketers", { method: "POST", json: { email: "x@example.com", firstName: "X" } }],
    ["/api/admin/marketers/x", { method: "PATCH", json: { active: false } }],
    ["/api/admin/marketers/x", {}],
    ["/api/admin/marketers/x/payouts", { method: "POST", json: { amount: 1, reference: "ref" } }],
    ["/api/admin/users/x", {}],
  ];
  it("anonymous -> 401, student -> 403", async () => {
    for (const [path, init] of routes) {
      expect((await call(path, init)).status).toBe(401);
      const res = await call(path, { ...init, headers: { cookie: student.cookie } });
      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
    }
  });
});

describe("GET /api/admin/users", () => {
  type Users = {
    users: { id: string; email: string; hasAccess: boolean; locale: string }[];
    total: number;
    page: number;
    limit: number;
  };

  it("searches by name or email (case-insensitive) and returns safe fields only", async () => {
    const body = (await (await asAdmin(`/api/admin/users?q=SITI%20${tag}`)).json()) as Users;
    expect(body.total).toBe(1);
    expect(body.users[0]).toMatchObject({
      id: student.id,
      email: student.email,
      hasAccess: false,
      locale: "id",
    });
    expect(Object.keys(body.users[0]!).sort()).toEqual([
      "accessUntil",
      "createdAt",
      "email",
      "emailVerified",
      "hasAccess",
      "id",
      "lessonsDone",
      "locale",
      "marketerHandle",
      "name",
      "role",
    ]);
    const byEmail = (await (
      await asAdmin(`/api/admin/users?q=${student.email.slice(0, 20)}`)
    ).json()) as Users;
    expect(byEmail.users.map((u) => u.id)).toContain(student.id);
  });

  it("paginates (query numbers coerced from strings), newest first", async () => {
    const p1 = (await (await asAdmin("/api/admin/users?limit=1&page=1")).json()) as Users;
    const p2 = (await (await asAdmin("/api/admin/users?limit=1&page=2")).json()) as Users;
    expect([p1.users.length, p1.limit, p2.page]).toEqual([1, 1, 2]);
    expect(p1.users[0]!.id).not.toBe(p2.users[0]!.id);
    expect((await asAdmin("/api/admin/users?limit=500")).status).toBe(400);
    expect((await asAdmin("/api/admin/users?page=0")).status).toBe(400);
  });
});

describe("GET /api/admin/orders", () => {
  type Orders = {
    orders: {
      orderId: string;
      status: string;
      user: { id: string; email: string; name: string };
    }[];
    total: number;
  };

  it("filters by status and searches by order id or user email", async () => {
    const paid = (await (await asAdmin(`/api/admin/orders?status=PAID&q=${tag}`)).json()) as Orders;
    expect(paid.orders.map((o) => o.status)).toEqual(["PAID"]);
    expect(paid.orders[0]!.user).toEqual({
      id: student.id,
      email: student.email,
      name: `Siti ${tag}`,
    });
    const all = (await (await asAdmin(`/api/admin/orders?q=${student.email}`)).json()) as Orders;
    expect(all.total).toBe(2);
    expect((await asAdmin("/api/admin/orders?status=WHATEVER")).status).toBe(400);
  });
});

describe("POST /api/admin/users/:id/access", () => {
  const accessOf = async (id: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id } })).accessUntil;

  it("grant on a user without access -> now + days, logged with admin and reason", async () => {
    const res = await access(student.id, { action: "grant", days: 7, reason: "Beta tester" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: student.id, hasAccess: true });
    expect(Math.abs((await accessOf(student.id))!.getTime() - (Date.now() + 7 * DAY))).toBeLessThan(
      5_000,
    );
    const grant = await prisma.accessGrant.findFirstOrThrow({
      where: { userId: student.id },
      orderBy: { createdAt: "desc" },
    });
    expect(grant).toMatchObject({ grantedById: admin.id, days: 7, reason: "Beta tester" });
  });

  it("grant stacks on an active pass", async () => {
    const before = (await accessOf(student.id))!.getTime();
    await access(student.id, { action: "grant", days: 3, reason: "Compensation for downtime" });
    expect(Math.abs((await accessOf(student.id))!.getTime() - (before + 3 * DAY))).toBeLessThan(
      5_000,
    );
  });

  it("revoke ends access now and logs the remaining days as negative", async () => {
    const res = await access(student.id, {
      action: "revoke",
      reason: "Refunded via bank transfer",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hasAccess: false, accessUntil: null });
    const grant = await prisma.accessGrant.findFirstOrThrow({
      where: { userId: student.id },
      orderBy: { createdAt: "desc" },
    });
    expect(grant.days).toBe(-10);
    expect(
      (await call("/api/lessons/for-loops", { headers: { cookie: student.cookie } })).status,
    ).toBe(403);
  });

  it("revoke without an active pass logs 0 days", async () => {
    await access(student.id, { action: "revoke", reason: "Double check" });
    const grant = await prisma.accessGrant.findFirstOrThrow({
      where: { userId: student.id },
      orderBy: { createdAt: "desc" },
    });
    expect(grant.days).toBe(0);
  });

  it("validates input and target", async () => {
    for (const json of [
      { action: "grant", days: 0, reason: "zero" },
      { action: "grant", days: 366, reason: "too long" },
      { action: "grant", days: 5 },
      { action: "grant", days: 5, reason: "x" },
      { action: "extend", days: 5, reason: "unknown action" },
    ]) {
      expect((await access(student.id, json)).status).toBe(400);
    }
    const missing = await access("no-such-user", { action: "grant", days: 1, reason: "nobody" });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ErrorBody).error.code).toBe("USER_NOT_FOUND");
  });
});

describe("GET /api/admin/stats", () => {
  type Stats = {
    from: string;
    to: string;
    days: number;
    revenue: {
      allTime: number;
      allTimeOrders: number;
      window: number;
      windowOrders: number;
      previousWindow: number;
      daily: { date: string; amount: number; orders: number; referred: number }[];
    };
    users: { total: number; activePasses: number; newInWindow: number };
    lessons: {
      slug: string;
      stage: number;
      completions: number;
      quizAttempts: number;
      avgQuizScore: number | null;
    }[];
  };
  const stats = async (q = "") => (await (await asAdmin(`/api/admin/stats${q}`)).json()) as Stats;
  const lesson = (s: Stats, slug: string) => s.lessons.find((l) => l.slug === slug)!;
  /** Jakarta date `n` days before today, YYYY-MM-DD. */
  const ago = (n: number) =>
    new Date(Date.now() + 7 * 3_600_000 - n * DAY).toISOString().slice(0, 10);
  const week = `?from=${ago(6)}&to=${ago(0)}`;

  it("counts only PAID orders, by Jakarta day, plus per-lesson completions and quiz scores", async () => {
    const before = await stats(week);
    const buyer = await createUser({ accessUntil: new Date(Date.now() + 5 * DAY) });
    await prisma.order.createMany({
      data: [
        {
          userId: buyer.id,
          orderId: `PYG-ST-${tag}-1`.toUpperCase(),
          amount: 12345,
          status: "PAID",
          paidAt: new Date(),
        },
        // Paid 40 days ago: all-time only, outside the 7-day window.
        {
          userId: buyer.id,
          orderId: `PYG-ST-${tag}-2`.toUpperCase(),
          amount: 1000,
          status: "PAID",
          paidAt: new Date(Date.now() - 40 * DAY),
        },
        {
          userId: buyer.id,
          orderId: `PYG-ST-${tag}-3`.toUpperCase(),
          amount: 99999,
          status: "REFUNDED",
          paidAt: new Date(),
        },
      ],
    });
    await prisma.lessonProgress.create({ data: { userId: buyer.id, lessonSlug: "tuples" } });
    await prisma.quizAttempt.createMany({
      data: [
        { userId: buyer.id, lessonSlug: "tuples", score: 100, answers: [] },
        { userId: buyer.id, lessonSlug: "tuples", score: 50, answers: [] },
      ],
    });
    const after = await stats(week);

    expect(after).toMatchObject({ days: 7, from: ago(6), to: ago(0) });
    expect(after.revenue.daily).toHaveLength(7);
    expect(after.revenue.allTime - before.revenue.allTime).toBe(13345);
    expect(after.revenue.allTimeOrders - before.revenue.allTimeOrders).toBe(2);
    expect(after.revenue.window - before.revenue.window).toBe(12345);
    expect(after.revenue.windowOrders - before.revenue.windowOrders).toBe(1);
    expect(after.revenue.daily.at(-1)!.amount - before.revenue.daily.at(-1)!.amount).toBe(12345);
    expect(after.revenue.window).toBe(after.revenue.daily.reduce((s, d) => s + d.amount, 0));
    // No marketer on these orders; the 40-day-old one is outside the previous 7 days too.
    expect(after.revenue.daily.at(-1)!.referred - before.revenue.daily.at(-1)!.referred).toBe(0);
    expect(after.revenue.previousWindow).toBe(before.revenue.previousWindow);
    expect(after.users.total - before.users.total).toBe(1);
    expect(after.users.activePasses - before.users.activePasses).toBe(1);

    expect(after.lessons.length).toBeGreaterThan(50); // every lesson, in course order
    expect(after.lessons[0]!.slug).toBe("what-is-programming");
    expect(lesson(after, "tuples").completions - lesson(before, "tuples").completions).toBe(1);
    expect(lesson(after, "tuples").quizAttempts - lesson(before, "tuples").quizAttempts).toBe(2);
    if (lesson(before, "tuples").quizAttempts === 0) {
      expect(lesson(after, "tuples").avgQuizScore).toBe(75);
    }
  });

  it("lists what needs attention", async () => {
    const res = await asAdmin("/api/admin/attention");
    expect(res.status).toBe(200);
    const a = (await res.json()) as {
      payouts: { id: string; name: string; amount: number }[];
      openFlags: number;
      failedPayments: number;
      stuckPayments: number;
    };
    expect(Array.isArray(a.payouts)).toBe(true);
    for (const n of [a.openFlags, a.failedPayments, a.stuckPayments])
      expect(n).toBeGreaterThanOrEqual(0);
  });

  it("takes a date range: the last 30 days by default, start on or before the end, at most 366 days", async () => {
    const d = await stats();
    expect(d.revenue.daily).toHaveLength(30);
    expect(d).toMatchObject({ from: ago(29), to: ago(0) });
    // An older range: only its own days, and an order paid 40 days ago falls in it.
    const buyer = await createUser();
    await prisma.order.create({
      data: {
        userId: buyer.id,
        orderId: `PYG-RG-${tag}`.toUpperCase(),
        amount: 1000,
        status: "PAID",
        paidAt: new Date(Date.now() - 40 * DAY),
      },
    });
    const old = await stats(`?from=${ago(45)}&to=${ago(35)}`);
    expect(old.revenue.daily).toHaveLength(11);
    expect(old.revenue.daily[0]!.date).toBe(ago(45));
    expect(old.revenue.window).toBeGreaterThanOrEqual(1000);
    expect((await stats(`?from=${ago(3)}&to=${ago(3)}`)).revenue.daily).toHaveLength(1);
    for (const q of [
      `?from=${ago(1)}&to=${ago(2)}`,
      `?from=${ago(400)}&to=${ago(0)}`,
      "?from=2026-02-31",
      "?from=yesterday",
    ])
      expect((await asAdmin(`/api/admin/stats${q}`)).status).toBe(400);
  });
});

describe("admin pricing", () => {
  // Tests share the dev database: put back whatever pricing row was there.
  let before: Awaited<ReturnType<typeof prisma.pricingSettings.findUnique>>;
  beforeAll(async () => {
    before = await prisma.pricingSettings.findUnique({ where: { id: 1 } });
  });
  afterAll(async () => {
    if (before) await prisma.pricingSettings.update({ where: { id: 1 }, data: before });
    else await prisma.pricingSettings.deleteMany();
  });
  const put = (json: unknown) => asAdmin("/api/admin/pricing", { method: "PUT", json });

  it("saves price and rates; checkout's public price follows at once", async () => {
    const res = await put({ passPrice: 59000, discountPercent: 15, commissionPercent: 25 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      passPrice: 59000,
      discountPercent: 15,
      commissionPercent: 25,
      source: "admin",
      updatedBy: { email: expect.stringMatching(/^test-/) },
    });
    const pass = (await (await call("/api/payments/pass")).json()) as { price: number };
    expect(pass.price).toBe(59000);
  });

  it("rejects out-of-range or fractional values", async () => {
    for (const json of [
      { passPrice: 999, discountPercent: 10, commissionPercent: 20 },
      { passPrice: 49000.5, discountPercent: 10, commissionPercent: 20 },
      { passPrice: 49000, discountPercent: 91, commissionPercent: 20 },
      { passPrice: 49000, discountPercent: 10, commissionPercent: 101 },
      { passPrice: 49000, discountPercent: -1, commissionPercent: 20 },
      { passPrice: 49000 },
    ]) {
      expect((await put(json)).status).toBe(400);
    }
  });
});

describe("admin marketers", () => {
  type M = {
    id: string;
    handle: string;
    promoCode: string;
    active: boolean;
    invited?: boolean;
    user: { name: string };
    today: { code: string } | null;
  };
  let marketer: M;

  it("makes an existing user a marketer with a random handle and today's code (no invite)", async () => {
    const res = await asAdmin("/api/admin/marketers", {
      method: "POST",
      json: { email: student.email.toUpperCase(), firstName: "Ignored", lastName: "Name" },
    });
    expect(res.status).toBe(200);
    marketer = (await res.json()) as M;
    expect(marketer.handle).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    // They already have a password and keep their own name.
    expect(marketer.invited).toBe(false);
    expect(marketer.user.name).not.toBe("Ignored Name");
    const handle = marketer.handle;
    // An opaque voucher: the promo code plus today's part, never the handle.
    expect(marketer.today?.code).toMatch(/^[A-HJ-NP-Z2-9]{6}-[A-HJ-NP-Z2-9]{5}$/);
    expect(marketer.today?.code).toStartWith(`${marketer.promoCode}-`);
    expect(marketer.today?.code).not.toContain(handle);
    expect(JSON.stringify(marketer)).not.toContain("codeSecret");
  });

  it("refuses a second marketer for the same user, a blank name and a bad email", async () => {
    const post = (json: unknown) => asAdmin("/api/admin/marketers", { method: "POST", json });
    const code = async (r: Response) => ((await r.json()) as ErrorBody).error.code;
    expect(await code(await post({ email: student.email, firstName: "Again" }))).toBe(
      "ALREADY_MARKETER",
    );
    expect(await code(await post({ email: admin.email, firstName: "   " }))).toBe("BAD_NAME");
    expect((await post({ email: "not-an-email", firstName: "X" })).status).toBe(400);
  });

  it("deactivates (no code) and resets the codes (new permanent and daily code)", async () => {
    const patch = (json: unknown) =>
      asAdmin(`/api/admin/marketers/${marketer.id}`, { method: "PATCH", json });
    expect(((await (await patch({ active: false })).json()) as M).today).toBeNull();
    const reset = (await (await patch({ active: true, resetCode: true })).json()) as M;
    expect(reset.today?.code).not.toBe(marketer.today?.code);
    expect(reset.promoCode).not.toBe(marketer.promoCode); // the permanent code is revoked too
    expect(
      (await asAdmin("/api/admin/marketers/nope", { method: "PATCH", json: { active: true } }))
        .status,
    ).toBe(404);
  });

  it("lists marketers with their user, a page at a time, searchable by name, email or handle", async () => {
    type List = {
      marketers: (M & { user: { email: string } })[];
      total: number;
      limit: number;
      allCount: number;
    };
    const list = async (q: string) =>
      (await (await asAdmin(`/api/admin/marketers${q}`)).json()) as List;
    for (const q of [student.email, marketer.handle.toLowerCase()]) {
      const body = await list(`?q=${encodeURIComponent(q)}`);
      expect(body.total).toBe(1);
      expect(body.marketers[0]?.user.email).toBe(student.email);
    }
    const one = await list("?limit=1&page=1");
    expect(one.marketers).toHaveLength(1);
    expect(one.total).toBe(one.allCount);
    const owing = await list("?owing=true");
    expect(
      owing.marketers.every(
        (m) => (m as unknown as { earnings: { payable: number } }).earnings.payable > 0,
      ),
    ).toBe(true);
  });
});
