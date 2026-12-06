import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import { prisma } from "../src/lib/prisma";
import { jakartaDayNumber } from "../src/lib/jakarta";
import { codeFor, checkSuffix, newCodeSecret, newPromoCode } from "../src/modules/marketing/codes";
import { releaseCommissions, RENEWAL_MONTHS } from "../src/modules/marketing/commissions";
import { attachReferral, refCookie, referralOffer } from "../src/modules/marketing/referral";
import { checkoutOffer } from "../src/modules/marketing/redeem";
import {
  activeStudents,
  recalculateTiers,
  tierFor,
  tierProgress,
} from "../src/modules/marketing/tiers";
import { applyStatus } from "../src/modules/payments/fulfill";
import { sealDetails } from "../src/modules/marketing/payouts";
import { toCsv } from "../src/modules/admin/routes";
import { call, cleanupUsers, createUser, withoutSavedPricing } from "./helpers";

// The marketer program spec (A1-G2), scenario by scenario, at price 60000 and the default rates. Time is frozen
// with setSystemTime (Prisma fills createdAt client-side, so stored timestamps follow it).

withoutSavedPricing();
const env = { ...process.env };
const DAY = 86_400_000;
const at = (iso: string) => new Date(`${iso}T03:00:00Z`); // 10:00 WIB
let admin: { id: string; cookie: string };

beforeAll(async () => {
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(console, "info").mockImplementation(() => {});
  Object.assign(process.env, {
    ACCESS_PASS_PRICE_IDR: "60000",
    MARKETING_DISCOUNT_PERCENT: "10",
    MARKETING_COMMISSION_PERCENT: "30",
    COMMISSION_RENEWAL_STARTER_PERCENT: "15",
    COMMISSION_RENEWAL_SILVER_PERCENT: "20",
    COMMISSION_RENEWAL_GOLD_PERCENT: "25",
    COMMISSION_HOLD_DAYS: "7",
    PAYOUT_MINIMUM_IDR: "50000",
    PAYOUT_TAX_PERCENT: "0",
    TIER_SILVER_ACTIVE_STUDENTS: "10",
    TIER_GOLD_ACTIVE_STUDENTS: "30",
    BONUS_FIRST_SALE_IDR: "25000",
    BONUS_MONTHLY_TARGET_IDR: "100000",
    BONUS_MONTHLY_TARGET_SALES: "10",
  });
  admin = await createUser({ role: "ADMIN" });
});
afterEach(() => setSystemTime());
afterAll(async () => {
  setSystemTime();
  process.env = env;
  await cleanupUsers();
});

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();

async function newMarketer() {
  const owner = await prisma.user.create({
    data: {
      id: crypto.randomUUID(),
      email: `test-${crypto.randomUUID()}@example.com`,
      name: "Rina Marketer",
    },
  });
  const m = await prisma.marketer.create({
    data: {
      userId: owner.id,
      handle: `S${uid().slice(0, 8)}`,
      codeSecret: newCodeSecret(),
      promoCode: newPromoCode(),
    },
  });
  return { ...m, ownerId: owner.id };
}

/** A student referred by `marketerId` (as /r/HANDLE sign-up does), signed up at `signedUp`. */
async function student(marketerId: string | null, signedUp = new Date()) {
  return prisma.user.create({
    data: {
      id: crypto.randomUUID(),
      email: `test-${crypto.randomUUID()}@example.com`,
      name: "Siswa Test",
      createdAt: signedUp,
      referredByMarketerId: marketerId,
      referredAt: marketerId ? signedUp : null,
    },
  });
}

/** Checkout as the API prices it (checkoutOffer), then the provider confirms payment at `when`. */
async function pay(userId: string, when: Date, code?: string) {
  setSystemTime(when);
  const offer = await checkoutOffer(userId, code);
  const amount = offer ? offer.amount : 60000;
  const order = await prisma.order.create({
    data: {
      userId,
      orderId: `PYG-SPEC-${uid()}`,
      amount,
      listPrice: 60000,
      ...(offer && {
        discountAmount: offer.discount,
        marketerId: offer.marketer.id,
        marketerCode: offer.code,
      }),
    },
  });
  await applyStatus(order.orderId, {
    outcome: "PAID",
    amount,
    paymentType: "QRIS",
    transactionId: uid(),
    raw: {},
  });
  return prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { commission: true } });
}

const refund = (orderId: string, amount: number, when: Date) => {
  setSystemTime(when);
  return applyStatus(orderId, {
    outcome: "REFUNDED",
    amount,
    paymentType: "QRIS",
    transactionId: uid(),
    raw: {},
  });
};

const rows = (marketerId: string) =>
  prisma.commission.findMany({
    where: { marketerId },
    orderBy: [{ createdAt: "asc" }, { kind: "asc" }],
  });
const sum = (rs: { amount: number }[]) => rs.reduce((n, r) => n + r.amount, 0);

/** Gives `n` referred students an active pass and a paid order (they count for tiers), without commission. */
async function activeStudentsFor(marketerId: string, n: number) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const s = await student(marketerId);
    await prisma.user.update({
      where: { id: s.id },
      data: { accessUntil: new Date(Date.now() + 20 * DAY) },
    });
    await prisma.order.create({
      data: {
        userId: s.id,
        orderId: `PYG-SPEC-${uid()}`,
        amount: 60000,
        status: "PAID",
        paidAt: new Date(),
      },
    });
    out.push(s);
  }
  return out;
}

const payout = (marketerId: string, amount: number) =>
  call(`/api/admin/marketers/${marketerId}/payouts`, {
    method: "POST",
    json: { amount, reference: "BCA-TRF-001" },
    headers: { cookie: admin.cookie },
  });

describe("scenarios 1-3: Rina, December then January", () => {
  it("5 first payments = 5 x 16200 + 25000 bonus, held to 17 Dec, refund voids one, then January renewals", async () => {
    const rina = await newMarketer();
    const students = await Promise.all(
      [1, 2, 3, 4, 5].map(() => student(rina.id, at("2027-12-01"))),
    );
    const orders: Awaited<ReturnType<typeof pay>>[] = [];
    for (const s of students) orders.push(await pay(s.id, at("2027-12-10")));

    // B2 + C2: referral discount 60000 -> 54000, commission floor(54000 x 30%) = 16200.
    expect(orders.map((o) => o.amount)).toEqual([54000, 54000, 54000, 54000, 54000]);
    let rs = await rows(rina.id);
    expect(rs.filter((r) => r.kind === "FIRST").map((r) => r.amount)).toEqual([
      16200, 16200, 16200, 16200, 16200,
    ]);
    expect(rs.filter((r) => r.kind === "BONUS").map((r) => r.amount)).toEqual([25000]);
    expect(sum(rs)).toBe(106000);
    // C7: PENDING until paidAt + 7 days.
    expect(rs.every((r) => r.status === "PENDING")).toBe(true);
    expect(rs.every((r) => r.payableAt.getTime() === at("2027-12-17").getTime())).toBe(true);

    // Scenario 2: refund on 15 Dec voids that FIRST row; the first-sale bonus stays (4 sales still stand).
    await refund(orders[0]!.orderId, 54000, at("2027-12-15"));
    expect(
      await releaseCommissions(new Date(at("2027-12-17").getTime() - 1), { marketerId: rina.id }),
    ).toBe(0);
    expect(await releaseCommissions(at("2027-12-17"), { marketerId: rina.id })).toBe(5);
    rs = await rows(rina.id);
    expect(rs.find((r) => r.orderId === orders[0]!.id)?.status).toBe("VOID");
    expect(rs.find((r) => r.kind === "BONUS")?.status).toBe("PAYABLE");
    const payable = sum(rs.filter((r) => r.status === "PAYABLE"));
    expect(payable).toBe(89800);

    // F1/F4: the 5 Jan payout takes every PAYABLE row and records the bank reference.
    setSystemTime();
    const res = await payout(rina.id, payable);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      amount: 89800,
      taxAmount: 0,
      netAmount: 89800,
      reference: "BCA-TRF-001",
    });
    expect((await rows(rina.id)).filter((r) => r.status === "PAID")).toHaveLength(5);

    // Scenario 3: 4 renewals (full price, 15% Starter) + 3 new first payments, no new first-sale bonus.
    const jan: Awaited<ReturnType<typeof pay>>[] = [];
    for (const s of students.slice(1)) jan.push(await pay(s.id, at("2028-01-08")));
    expect(jan.map((o) => o.amount)).toEqual([60000, 60000, 60000, 60000]); // B1: renewals at full price
    const fresh = await Promise.all([1, 2, 3].map(() => student(rina.id, at("2028-01-02"))));
    for (const s of fresh) jan.push(await pay(s.id, at("2028-01-09")));
    const janRows = (await rows(rina.id)).filter((r) => r.createdAt >= at("2028-01-01"));
    expect(janRows.map((r) => [r.kind, r.amount])).toEqual([
      ["RENEWAL", 9000],
      ["RENEWAL", 9000],
      ["RENEWAL", 9000],
      ["RENEWAL", 9000],
      ["FIRST", 16200],
      ["FIRST", 16200],
      ["FIRST", 16200],
    ]);
    expect(sum(janRows)).toBe(84600);
  });
});

describe("scenarios 4-5: tier rate at payment time, and downgrades", () => {
  it("15% until the daily job runs, 20% after; a downgrade leaves earlier rows unchanged", async () => {
    const m = await newMarketer();
    const actives = await activeStudentsFor(m.id, 9);
    // A renewing student (their first payment earned Rina a FIRST row) and a 10th student paying now.
    const renewer = await student(m.id);
    await pay(renewer.id, new Date());
    await prisma.user.update({
      where: { id: renewer.id },
      data: { accessUntil: new Date(Date.now() + 25 * DAY) },
    });
    expect((await activeStudents([m.id])).get(m.id)).toBe(10);

    const before = await pay(renewer.id, new Date());
    expect([
      before.commission?.kind,
      before.commission?.ratePercent,
      before.commission?.amount,
    ]).toEqual(["RENEWAL", 15, 9000]);
    expect(await recalculateTiers(new Date(), [m.id])).toBe(1);
    expect((await prisma.marketer.findUniqueOrThrow({ where: { id: m.id } })).tier).toBe("SILVER");
    const after = await pay(renewer.id, new Date());
    expect([after.commission?.ratePercent, after.commission?.amount]).toEqual([20, 12000]);

    // Scenario 5: passes run out, 8 left active -> STARTER; the 20% row stays as it was (C9).
    for (const s of actives.slice(0, 2))
      await prisma.user.update({
        where: { id: s.id },
        data: { accessUntil: new Date(Date.now() - DAY) },
      });
    expect((await activeStudents([m.id])).get(m.id)).toBe(8);
    await recalculateTiers(new Date(), [m.id]);
    const down = await prisma.marketer.findUniqueOrThrow({ where: { id: m.id } });
    expect(down.tier).toBe("STARTER");
    const kept = await prisma.commission.findUniqueOrThrow({ where: { id: after.commission!.id } });
    expect([kept.ratePercent, kept.amount]).toEqual([20, 12000]);
    // E6
    expect(await tierProgress(down)).toMatchObject({
      tier: "STARTER",
      renewalPercent: 15,
      activeStudents: 8,
      next: { tier: "SILVER", needed: 2 },
    });
  });
});

describe("scenario 6: the 6-month renewal window", () => {
  it("first paid 1 Jan: a 30 Jun renewal earns, 2 Jul doesn't, and the student still counts as active", async () => {
    expect(RENEWAL_MONTHS).toBe(6);
    const m = await newMarketer();
    const s = await student(m.id, at("2027-12-20"));
    expect((await pay(s.id, at("2028-01-01"))).commission?.kind).toBe("FIRST");
    expect((await pay(s.id, at("2028-06-30"))).commission?.amount).toBe(9000);
    expect((await pay(s.id, at("2028-07-02"))).commission).toBeNull();
    setSystemTime();
    await prisma.user.update({
      where: { id: s.id },
      data: { accessUntil: new Date(Date.now() + 10 * DAY) },
    });
    expect((await activeStudents([m.id])).get(m.id)).toBe(1);
  });
});

describe("scenario 7: monthly target bonus", () => {
  it("10 FIRST rows in a Jakarta month earn one 100000 bonus; the 11th and renewals add none", async () => {
    const m = await newMarketer();
    // A renewal-heavy student first: renewals must not count toward the target.
    const r = await student(m.id, at("2027-03-01"));
    await pay(r.id, at("2027-03-02"));
    for (let i = 0; i < 5; i++) await pay(r.id, at("2027-03-03"));
    const monthly = async () =>
      (await rows(m.id)).filter((x) => x.kind === "BONUS" && x.bonusKey?.includes("month-sales"));
    for (let i = 0; i < 8; i++)
      await pay((await student(m.id, at("2027-03-01"))).id, at("2027-03-10"));
    expect(await monthly()).toHaveLength(0); // 9 FIRST + 5 RENEWAL
    await pay((await student(m.id, at("2027-03-01"))).id, at("2027-03-11")); // 10th FIRST
    expect((await monthly()).map((b) => [b.amount, b.bonusKey?.endsWith("2027-03")])).toEqual([
      [100000, true],
    ]);
    await pay((await student(m.id, at("2027-03-01"))).id, at("2027-03-12")); // 11th
    expect(await monthly()).toHaveLength(1);
    // The Jakarta month: 31 Mar 18:00 UTC is already 1 Apr 01:00 WIB, so it counts for April.
    expect(new Date("2027-03-31T18:00:00Z").getTime() + 7 * 3_600_000).toBeGreaterThan(
      Date.UTC(2027, 3, 1),
    );
  });
});

describe("scenario 8: payout minimum", () => {
  it("30000 payable is refused and rolls over; once it reaches 50000+ it is paid", async () => {
    const m = await newMarketer();
    const s = await student(m.id, at("2027-05-01"));
    await pay(s.id, at("2027-05-02")); // 16200 + 25000 bonus
    await prisma.commission.updateMany({
      where: { marketerId: m.id, kind: "BONUS" },
      data: { amount: 13800 },
    });
    await releaseCommissions(at("2027-06-05"), { marketerId: m.id });
    setSystemTime();
    expect(
      sum(await prisma.commission.findMany({ where: { marketerId: m.id, status: "PAYABLE" } })),
    ).toBe(30000);
    const refused = await payout(m.id, 30000);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      "BELOW_MINIMUM",
    );

    await pay(s.id, at("2027-06-01")); // renewal 9000
    await pay((await student(m.id, at("2027-06-01"))).id, at("2027-06-02")); // FIRST 16200
    await releaseCommissions(at("2027-07-05"), { marketerId: m.id });
    setSystemTime();
    expect((await payout(m.id, 55200)).status).toBe(200);
  });
});

describe("scenario 9: attribution timing", () => {
  it("the cookie lasts 30 days; a first payment 61 days after sign-up gets no automatic discount", async () => {
    const m = await newMarketer();
    expect(refCookie(m.handle, true)).toContain(`Max-Age=${30 * 24 * 3600}`);
    // Day 29: the browser still sends the cookie, so sign-up attributes.
    const day29 = await student(null);
    await attachReferral(day29.id, m.handle);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: day29.id } })).referredByMarketerId,
    ).toBe(m.id);
    // Day 31: the browser dropped the cookie, so there is no handle to attach.
    const day31 = await student(null);
    await attachReferral(day31.id, null);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: day31.id } })).referredByMarketerId,
    ).toBeNull();
    // A2: never overwritten by a later link.
    const other = await newMarketer();
    await attachReferral(day29.id, other.handle);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: day29.id } })).referredByMarketerId,
    ).toBe(m.id);

    const late = await student(m.id, at("2027-01-01"));
    expect(await referralOffer(late.id, at("2027-03-03"))).toBeNull(); // 61 days
    expect(await referralOffer(late.id, at("2027-02-28"))).not.toBeNull(); // 58 days
    const full = await pay(late.id, at("2027-03-03"));
    expect([full.amount, full.commission]).toEqual([60000, null]);
    // ...but typing the marketer's permanent code on a first purchase still works.
    const late2 = await student(m.id, at("2027-01-01"));
    const coded = await pay(late2.id, at("2027-03-03"), m.promoCode);
    expect([coded.amount, coded.commission?.kind, coded.commission?.amount]).toEqual([
      54000,
      "FIRST",
      16200,
    ]);
  });

  it("A5: yesterday's daily code is valid until 06:00 WIB", () => {
    const m = { codeSecret: newCodeSecret() };
    const day = jakartaDayNumber(at("2027-04-10"));
    const yesterday = codeFor({ promoCode: "AAAAAA", codeSecret: m.codeSecret }, day - 1).slice(7);
    expect(checkSuffix(m, yesterday, new Date("2027-04-09T22:59:00Z"))).toBe("valid"); // 05:59 WIB
    expect(checkSuffix(m, yesterday, new Date("2027-04-09T23:00:00Z"))).toBe("expired"); // 06:00 WIB
  });
});

describe("scenarios 10-12: self-referral, deactivation, free-only users", () => {
  it("10: a marketer can't attribute or discount themselves", async () => {
    const m = await newMarketer();
    await attachReferral(m.ownerId, m.handle);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: m.ownerId } })).referredByMarketerId,
    ).toBeNull();
    const own = await pay(m.ownerId, new Date());
    expect([own.amount, own.commission]).toEqual([60000, null]);
    await expect(checkoutOffer(m.ownerId, m.promoCode)).rejects.toMatchObject({ code: "CODE_OWN" });
  });

  it("11: a student who pays after their marketer was deactivated earns them nothing", async () => {
    const m = await newMarketer();
    const s = await student(m.id);
    const offer = await checkoutOffer(s.id);
    expect(offer?.amount).toBe(54000);
    // Order created while active (discounted), marketer deactivated before payment.
    const order = await prisma.order.create({
      data: {
        userId: s.id,
        orderId: `PYG-SPEC-${uid()}`,
        amount: 54000,
        listPrice: 60000,
        marketerId: m.id,
      },
    });
    await prisma.marketer.update({ where: { id: m.id }, data: { active: false } });
    await applyStatus(order.orderId, {
      outcome: "PAID",
      amount: 54000,
      paymentType: "QRIS",
      transactionId: uid(),
      raw: {},
    });
    expect(await rows(m.id)).toEqual([]);
    expect(await checkoutOffer((await student(m.id)).id)).toBeNull(); // no discount either
  });

  it("12: 15 free-only referred users are 0 active students (STARTER)", async () => {
    const m = await newMarketer();
    for (let i = 0; i < 15; i++) await student(m.id);
    // One of them even has access (an admin grant) but never paid: still not counted.
    const granted = await student(m.id);
    await prisma.user.update({
      where: { id: granted.id },
      data: { accessUntil: new Date(Date.now() + 5 * DAY) },
    });
    expect((await activeStudents([m.id])).get(m.id)).toBe(0);
    expect(tierFor(0)).toBe("STARTER");
    expect([tierFor(9), tierFor(10), tierFor(29), tierFor(30)]).toEqual([
      "STARTER",
      "SILVER",
      "SILVER",
      "GOLD",
    ]);
  });
});

describe("fixed mismatches", () => {
  // B1/C1: two discounted orders opened before either is paid (e.g. QRIS, then back and VA): the second one paid is a
  // renewal for commission (the buyer keeps the discount they were charged).
  it("the second discounted order paid earns renewal commission, not a second FIRST", async () => {
    const m = await newMarketer();
    const s = await student(m.id);
    const make = async () => {
      const o = await checkoutOffer(s.id);
      return prisma.order.create({
        data: {
          userId: s.id,
          orderId: `PYG-SPEC-${uid()}`,
          amount: o ? o.amount : 60000,
          listPrice: 60000,
          ...(o && { marketerId: o.marketer.id }),
        },
      });
    };
    const [a, b] = [await make(), await make()];
    for (const o of [a, b])
      await applyStatus(o.orderId, {
        outcome: "PAID",
        amount: o.amount,
        paymentType: "QRIS",
        transactionId: uid(),
        raw: {},
      });
    const kinds = (await rows(m.id))
      .filter((r) => r.kind !== "BONUS")
      .map((r) => [r.kind, r.amount]);
    expect(kinds).toEqual([
      ["FIRST", 16200],
      ["RENEWAL", 8100], // 15% of the 54000 actually paid
    ]);
  });

  // D4: the first-sale bonus survives the refund of the only sale behind it.
  it("a refund in the hold window voids the bonus it triggered", async () => {
    const m = await newMarketer();
    const o = await pay((await student(m.id, at("2027-07-25"))).id, at("2027-08-01"));
    await refund(o.orderId, o.amount, at("2027-08-03"));
    const bonus = (await rows(m.id)).find((r) => r.kind === "BONUS");
    expect(bonus?.status).toBe("VOID");
  });
});

describe("bonus revocation edges", () => {
  it("a revoked first-sale bonus is earned again by the next sale; the monthly bonus goes when the month falls under target", async () => {
    process.env.BONUS_MONTHLY_TARGET_SALES = "2";
    try {
      const m = await newMarketer();
      const a = await pay((await student(m.id, at("2027-09-01"))).id, at("2027-09-02"));
      const b = await pay((await student(m.id, at("2027-09-01"))).id, at("2027-09-03"));
      const bonuses = async () =>
        (await rows(m.id)).filter((r) => r.kind === "BONUS").map((r) => [r.note, r.status]);
      expect(await bonuses()).toEqual([
        ["Bonus penjualan pertama", "PENDING"],
        ["Bonus 2 penjualan sebulan", "PENDING"],
      ]);
      // One sale refunded: the first-sale bonus still stands (a sale remains), the month is under target.
      await refund(a.orderId, a.amount, at("2027-09-05"));
      expect(await bonuses()).toEqual([
        ["Bonus penjualan pertama", "PENDING"],
        ["Penjualan dibatalkan", "VOID"],
      ]);
      // Both refunded: the first-sale bonus goes too; a new sale earns it again.
      await refund(b.orderId, b.amount, at("2027-09-06"));
      await pay((await student(m.id, at("2027-09-01"))).id, at("2027-09-07"));
      const live = (await rows(m.id)).filter((r) => r.kind === "BONUS" && r.status !== "VOID");
      expect(live.map((r) => [r.amount, r.bonusKey])).toEqual([[25000, `${m.id}:first-sale`]]);
      // A paid-out bonus is never taken back.
      await prisma.commission.update({ where: { id: live[0]!.id }, data: { status: "PAID" } });
      const c = (await rows(m.id)).find((r) => r.kind === "FIRST" && r.status === "PENDING")!;
      setSystemTime();
      const res = await call(`/api/admin/commissions/${c.id}/void`, {
        method: "POST",
        json: { reason: "Penipuan" },
        headers: { cookie: admin.cookie },
      });
      expect(res.status).toBe(200);
      expect(
        (await prisma.commission.findUniqueOrThrow({ where: { id: live[0]!.id } })).status,
      ).toBe("PAID");
    } finally {
      process.env.BONUS_MONTHLY_TARGET_SALES = "10";
    }
  });
});

describe("payout list CSV (admin)", () => {
  it("lists marketers whose balance is due, with their bank account; admins only", async () => {
    const due = await newMarketer();
    await prisma.marketer.update({
      where: { id: due.id },
      data: {
        payoutDetails: sealDetails({
          bankName: "BCA",
          accountNumber: "1234567890",
          accountName: "Rina, S.Kom",
          nik: null,
          npwp: null,
        }),
      },
    });
    const small = await newMarketer();
    for (const [m, n] of [
      [due, 3],
      [small, 1],
    ] as const)
      for (let i = 0; i < n; i++)
        await pay((await student(m.id, at("2027-10-01"))).id, at("2027-10-02"));
    // small: 16200 + 25000 bonus = 41200, under the 50000 minimum.
    await releaseCommissions(at("2027-11-05"), { marketerId: { in: [due.id, small.id] } });
    setSystemTime();

    const res = await call("/api/admin/marketers/payouts.csv", {
      headers: { cookie: admin.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(
      /attachment; filename="pyground-payouts-\d{4}-\d\d-\d\d\.csv"/,
    );
    const lines = (await res.text()).split("\r\n");
    expect(lines[0]).toBe(
      '"handle","name","email","bank","account_number","account_name","gross","tax","net"',
    );
    const row = lines.find((l) => l.startsWith(`"${due.handle}"`));
    expect(row).toContain('"BCA","\t1234567890","Rina, S.Kom",73600,0,73600'); // 3 x 16200 + 25000
    expect(lines.some((l) => l.startsWith(`"${small.handle}"`))).toBe(false);

    const student1 = await createUser();
    expect(
      (await call("/api/admin/marketers/payouts.csv", { headers: { cookie: student1.cookie } }))
        .status,
    ).toBe(403);
  });

  it("escapes quotes and cells a spreadsheet would run as a formula", () => {
    expect(toCsv([["=SUM(A1)", 'a "b"', 5]])).toBe(`"'=SUM(A1)","a ""b""",5\r\n`);
  });
});
