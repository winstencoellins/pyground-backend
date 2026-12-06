import { Elysia, t } from "elysia";
import { ApiError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { sessionPlugin } from "../../plugins/session";
import { DAY, jakartaDate, jakartaDayNumber, jakartaDayStart } from "../../lib/jakarta";
import { hasAccess } from "../lessons/access";
import { getCatalog } from "../lessons/content";
import { newCodeSecret, newPromoCode, todaysCode } from "../marketing/codes";
import { commissionOf, earningsOf, voidCommission } from "../marketing/commissions";
import { funnelOf } from "../marketing/funnel";
import { fraudFlags, leaderboard, programTotals, retention } from "../marketing/health";
import { recalculateTiers, tierProgress } from "../marketing/tiers";
import { maskedDetails, payoutDetails, payoutQuote } from "../marketing/payouts";
import { getPricing, LIMITS, savePricing } from "../marketing/settings";
import { hasPassword, newHandle, sendMarketerInvite } from "../marketing/invite";
import { MAX_NAME } from "../../lib/auth";

/**
 * RFC 4180 CSV. Text cells are quoted, and one that a spreadsheet would run as a formula (=, +, -, @ first) gets a
 * leading apostrophe; a long digit string (an account number) gets a tab so it isn't turned into 1.9E+15.
 */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    if (typeof v === "number") return String(v);
    const safe = /^[=+\-@]/.test(v) ? `'${v}` : /^\d{9,}$/.test(v) ? `\t${v}` : v;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

const page = {
  page: t.Optional(t.Integer({ minimum: 1, default: 1 })),
  limit: t.Optional(t.Integer({ minimum: 1, maximum: 100, default: 20 })),
  q: t.Optional(t.String({ maxLength: 100 })),
};
/** A calendar date, YYYY-MM-DD (read as a Jakarta day). */
const isoDate = t.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const MAX_RANGE_DAYS = 366;
/** Rows per page for the lists on a detail page (a marketer's buyers and payouts). */
const DETAIL_PAGE = 20;
const skipTake = (q: { page?: number; limit?: number }) => {
  const limit = q.limit ?? 20;
  return { skip: ((q.page ?? 1) - 1) * limit, take: limit };
};

type U = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role: "STUDENT" | "ADMIN";
  accessUntil: Date | null;
  locale: "ID" | "EN";
  createdAt: Date;
};
const userView = (u: U) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  emailVerified: u.emailVerified,
  role: u.role,
  accessUntil: u.accessUntil,
  hasAccess: hasAccess(u),
  locale: (u.locale === "EN" ? "en" : "id") as "id" | "en",
  createdAt: u.createdAt,
});

const marketerView = (m: {
  id: string;
  handle: string;
  promoCode: string;
  codeSecret: string;
  active: boolean;
  createdAt: Date;
  payoutDetails: string | null;
  tier: string;
  tierNote: string | null;
  user: { id: string; name: string; email: string };
}) => ({
  tier: m.tier as "STARTER" | "SILVER" | "GOLD",
  // Set = an admin pinned the tier (the daily recalculation skips it); null = automatic.
  tierNote: m.tierNote,
  id: m.id,
  handle: m.handle,
  promoCode: m.promoCode,
  active: m.active,
  createdAt: m.createdAt,
  user: m.user,
  // Masked here (lists); the marketer's detail page shows them in full for the transfer.
  bank: maskedDetails(m),
  // An inactive marketer's codes are refused at checkout, so there is no code to hand out.
  today: m.active ? todaysCode(m) : null,
});
const marketerUser = { user: { select: { id: true, name: true, email: true } } };
const isUniqueViolation = (e: unknown, field: string) =>
  (e as { code?: string; meta?: { target?: unknown } }).code === "P2002" &&
  JSON.stringify((e as { meta?: unknown }).meta ?? "").includes(field);

const ORDER_STATUSES = ["PENDING", "PAID", "FAILED", "EXPIRED", "REFUNDED"] as const;
const USER_FILTERS = ["all", "active", "none", "admin", "marketer"] as const;

export const adminRoutes = new Elysia({ prefix: "/api/admin" })
  .use(sessionPlugin)
  .get(
    "/users",
    async ({ query }) => {
      const now = new Date();
      const filter = {
        all: {},
        active: { OR: [{ accessUntil: { gt: now } }, { role: "ADMIN" as const }] },
        none: {
          role: "STUDENT" as const,
          OR: [{ accessUntil: null }, { accessUntil: { lte: now } }],
        },
        admin: { role: "ADMIN" as const },
        marketer: { marketer: { isNot: null } },
      }[query.filter ?? "all"];
      const search = query.q
        ? {
            OR: [
              { email: { contains: query.q, mode: "insensitive" as const } },
              { name: { contains: query.q, mode: "insensitive" as const } },
            ],
          }
        : {};
      const where = { AND: [filter, search] };
      const [users, total] = await Promise.all([
        prisma.user.findMany({
          where,
          orderBy: { createdAt: "desc" },
          include: {
            marketer: { select: { handle: true } },
            _count: { select: { lessonProgress: true } },
          },
          ...skipTake(query),
        }),
        prisma.user.count({ where }),
      ]);
      return {
        users: users.map((u) => ({
          ...userView(u),
          lessonsDone: u._count.lessonProgress,
          marketerHandle: u.marketer?.handle ?? null,
        })),
        total,
        page: query.page ?? 1,
        limit: query.limit ?? 20,
      };
    },
    {
      admin: true,
      query: t.Object({
        ...page,
        filter: t.Optional(t.Union(USER_FILTERS.map((f) => t.Literal(f)))),
      }),
    },
  )
  .get(
    "/users/:id",
    async ({ params }) => {
      const u = await prisma.user.findUnique({
        where: { id: params.id },
        include: {
          marketer: { select: { id: true, handle: true, active: true } },
          orders: {
            orderBy: { createdAt: "desc" },
            take: 50,
            include: { marketer: { select: { id: true, handle: true } } },
          },
          accessGrants: {
            orderBy: { createdAt: "desc" },
            take: 50,
            include: { grantedBy: { select: { name: true } } },
          },
          lessonProgress: { select: { lessonSlug: true, completedAt: true } },
        },
      });
      if (!u) throw new ApiError(404, "USER_NOT_FOUND", "User not found");
      // Progress per stage, against the Indonesian catalog (both locales have the same lessons).
      const lessons = [...getCatalog().byLocale.id.values()];
      const done = new Set(u.lessonProgress.map((p) => p.lessonSlug));
      const stages = [...new Set(lessons.map((l) => l.stage))]
        .sort((a, b) => a - b)
        .map((stage) => {
          const inStage = lessons.filter((l) => l.stage === stage);
          return {
            stage,
            total: inStage.length,
            done: inStage.filter((l) => done.has(l.slug)).length,
          };
        });
      const lastActive = u.lessonProgress.reduce<Date | null>(
        (max, p) => (!max || p.completedAt > max ? p.completedAt : max),
        null,
      );
      return {
        ...userView(u),
        marketer: u.marketer,
        lastActive,
        stages,
        orders: u.orders.map((o) => ({
          orderId: o.orderId,
          amount: o.amount,
          listPrice: o.listPrice,
          discount: o.discountAmount,
          status: o.status as (typeof ORDER_STATUSES)[number],
          paymentType: o.paymentType,
          createdAt: o.createdAt,
          paidAt: o.paidAt,
          code: o.marketerCode,
          marketer: o.marketer,
        })),
        grants: u.accessGrants.map((g) => ({
          id: g.id,
          days: g.days,
          reason: g.reason,
          by: g.grantedBy.name,
          createdAt: g.createdAt,
        })),
      };
    },
    { admin: true, params: t.Object({ id: t.String({ maxLength: 64 }) }) },
  )
  .get(
    "/orders",
    async ({ query }) => {
      const where = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.q
          ? {
              OR: [
                { orderId: { contains: query.q, mode: "insensitive" as const } },
                { user: { email: { contains: query.q, mode: "insensitive" as const } } },
              ],
            }
          : {}),
      };
      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          orderBy: { createdAt: "desc" },
          include: { user: { select: { id: true, email: true, name: true } } },
          ...skipTake(query),
        }),
        prisma.order.count({ where }),
      ]);
      return {
        orders: orders.map((o) => ({
          orderId: o.orderId,
          amount: o.amount,
          status: o.status as (typeof ORDER_STATUSES)[number],
          paymentType: o.paymentType,
          providerTransactionId: o.providerTransactionId,
          createdAt: o.createdAt,
          paidAt: o.paidAt,
          user: o.user,
          code: o.marketerCode,
          discount: o.discountAmount,
        })),
        total,
        page: query.page ?? 1,
        limit: query.limit ?? 20,
      };
    },
    {
      admin: true,
      query: t.Object({
        ...page,
        status: t.Optional(t.Union(ORDER_STATUSES.map((s) => t.Literal(s)))),
      }),
    },
  )
  .get(
    "/stats",
    async ({ query }) => {
      // A Jakarta date range, both ends included; the last 30 days by default.
      const today = jakartaDayNumber(new Date());
      // NaN for a date that doesn't exist (Date.parse would roll 02-31 over into March).
      const dayOf = (d: string) => {
        const n = Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY);
        return jakartaDate(n) === d ? n : NaN;
      };
      const lastDay = query.to ? dayOf(query.to) : today;
      const firstDay = query.from ? dayOf(query.from) : lastDay - 29;
      const days = lastDay - firstDay + 1;
      if (Number.isNaN(days) || days < 1 || days > MAX_RANGE_DAYS)
        throw new ApiError(
          400,
          "BAD_RANGE",
          `Pick a start on or before the end, at most ${MAX_RANGE_DAYS} days`,
        );
      const from = jakartaDayStart(firstDay);
      const until = jakartaDayStart(lastDay + 1);
      const paid = { status: "PAID" as const };

      const [
        allTime,
        windowOrders,
        previous,
        totalUsers,
        activePasses,
        newUsers,
        completions,
        quiz,
      ] = await Promise.all([
        prisma.order.aggregate({ where: paid, _sum: { amount: true }, _count: true }),
        // shortcut: buckets paid orders in JS; move to a SQL GROUP BY if a window ever holds 10k+ orders.
        prisma.order.findMany({
          where: { ...paid, paidAt: { gte: from, lt: until } },
          select: { amount: true, paidAt: true, commission: { select: { kind: true } } },
        }),
        // The same-length period just before, for the change figure.
        prisma.order.aggregate({
          where: { ...paid, paidAt: { gte: jakartaDayStart(firstDay - days), lt: from } },
          _sum: { amount: true },
        }),
        prisma.user.count(),
        prisma.user.count({ where: { role: "STUDENT", accessUntil: { gt: new Date() } } }),
        prisma.user.count({ where: { createdAt: { gte: from, lt: until } } }),
        prisma.lessonProgress.groupBy({ by: ["lessonSlug"], _count: true }),
        prisma.quizAttempt.groupBy({ by: ["lessonSlug"], _count: true, _avg: { score: true } }),
      ]);

      const daily = Array.from({ length: days }, (_, i) => ({
        date: jakartaDate(firstDay + i),
        amount: 0,
        orders: 0,
        referred: 0, // paid orders a marketer earns on (first payment or renewal)
      }));
      for (const o of windowOrders) {
        const d = daily[jakartaDayNumber(o.paidAt!) - firstDay];
        if (!d) continue;
        d.amount += o.amount;
        d.orders++;
        if (o.commission) d.referred++;
      }
      const done = new Map(completions.map((c) => [c.lessonSlug, c._count]));
      const quizBy = new Map(quiz.map((q) => [q.lessonSlug, q]));

      return {
        from: jakartaDate(firstDay),
        to: jakartaDate(lastDay),
        today: jakartaDate(today), // the date pickers' latest day
        days,
        revenue: {
          allTime: allTime._sum.amount ?? 0,
          allTimeOrders: allTime._count,
          window: daily.reduce((s, d) => s + d.amount, 0),
          windowOrders: windowOrders.length,
          previousWindow: previous._sum.amount ?? 0,
          daily,
        },
        users: { total: totalUsers, activePasses, newInWindow: newUsers },
        // Every lesson in course order, including ones nobody has finished yet.
        lessons: getCatalog().ordered.map((l) => {
          const q = quizBy.get(l.slug);
          return {
            slug: l.slug,
            title: l.title,
            module: l.module, // checkpoints share a title; the module tells them apart
            stage: l.stage,
            completions: done.get(l.slug) ?? 0,
            quizAttempts: q?._count ?? 0,
            avgQuizScore: q?._avg.score == null ? null : Math.round(q._avg.score),
          };
        }),
      };
    },
    {
      admin: true,
      query: t.Object({ from: t.Optional(isoDate), to: t.Optional(isoDate) }),
    },
  )
  .post(
    "/users/:id/access",
    async ({ user: admin, params, body }) => {
      const target = await prisma.user.findUnique({ where: { id: params.id } });
      if (!target) throw new ApiError(404, "USER_NOT_FOUND", "User not found");

      const updated = await prisma.$transaction(async (tx) => {
        let days: number;
        if (body.action === "grant") {
          days = body.days;
          // Same rule as a payment: accessUntil = max(now, accessUntil) + days, atomically.
          await tx.$executeRaw`
            UPDATE users
            SET access_until = GREATEST(COALESCE(access_until, now()), now()) + make_interval(days => ${days}),
                updated_at = now()
            WHERE id = ${target.id}`;
        } else {
          // Revoke ends access now; the grant log stores the remaining days as a negative number.
          const remainingMs = target.accessUntil ? target.accessUntil.getTime() - Date.now() : 0;
          days = -Math.max(0, Math.ceil(remainingMs / DAY));
          await tx.user.update({ where: { id: target.id }, data: { accessUntil: null } });
        }
        await tx.accessGrant.create({
          data: { userId: target.id, grantedById: admin.id, days, reason: body.reason },
        });
        return tx.user.findUniqueOrThrow({ where: { id: target.id } });
      });
      return userView(updated);
    },
    {
      admin: true,
      params: t.Object({ id: t.String({ maxLength: 64 }) }),
      body: t.Union([
        t.Object({
          action: t.Literal("grant"),
          days: t.Integer({ minimum: 1, maximum: 365 }),
          reason: t.String({ minLength: 3, maxLength: 500 }),
        }),
        t.Object({
          action: t.Literal("revoke"),
          reason: t.String({ minLength: 3, maxLength: 500 }),
        }),
      ]),
    },
  )
  .get("/pricing", () => getPricing(), { admin: true })
  .put(
    "/pricing",
    async ({ user: admin, body }) => {
      await savePricing(body, admin.id);
      return getPricing();
    },
    {
      admin: true,
      body: t.Object({
        passPrice: t.Integer({ minimum: LIMITS.passPrice.min, maximum: LIMITS.passPrice.max }),
        discountPercent: t.Integer({
          minimum: LIMITS.discountPercent.min,
          maximum: LIMITS.discountPercent.max,
        }),
        commissionPercent: t.Integer({
          minimum: LIMITS.commissionPercent.min,
          maximum: LIMITS.commissionPercent.max,
        }),
      }),
    },
  )
  // What needs an admin now: the workspace's nav badges and the overview's "Perlu kamu" list.
  .get(
    "/attention",
    async () => {
      const weekAgo = new Date(Date.now() - 7 * DAY);
      const [marketers, flags, failed, pending] = await Promise.all([
        prisma.marketer.findMany({ include: { user: { select: { name: true } } } }),
        fraudFlags(),
        prisma.order.count({ where: { status: "FAILED", createdAt: { gte: weekAgo } } }),
        // Unpaid for over an hour: the buyer may be stuck at the payment page.
        prisma.order.count({
          where: {
            status: "PENDING",
            createdAt: { gte: weekAgo, lt: new Date(Date.now() - 3_600_000) },
          },
        }),
      ]);
      const earnings = await earningsOf(marketers.map((m) => m.id));
      const payouts = marketers
        .map((m) => ({ id: m.id, name: m.user.name, amount: earnings.get(m.id)!.payable }))
        .filter((m) => payoutQuote(m.amount).due)
        .sort((a, b) => b.amount - a.amount);
      return {
        payouts,
        openFlags: flags.filter((f) => !f.review).length,
        failedPayments: failed, // last 7 days
        stuckPayments: pending, // last 7 days, pending over an hour
      };
    },
    { admin: true },
  )
  // The payout run as a spreadsheet: every marketer whose payable balance has reached the minimum, with the bank
  // account to transfer to. Admins already see these details one marketer at a time.
  .get(
    "/marketers/payouts.csv",
    async () => {
      const marketers = await prisma.marketer.findMany({
        include: { user: { select: { name: true, email: true } } },
        orderBy: { handle: "asc" },
      });
      const earnings = await earningsOf(marketers.map((m) => m.id));
      const rows = marketers.flatMap((m) => {
        const quote = payoutQuote(earnings.get(m.id)!.payable);
        if (!quote.due) return [];
        const bank = payoutDetails(m);
        return [
          [
            m.handle,
            m.user.name,
            m.user.email,
            bank?.bankName ?? "",
            bank?.accountNumber ?? "",
            bank?.accountName ?? "",
            quote.gross,
            quote.tax,
            quote.net,
          ],
        ];
      });
      const header = [
        "handle",
        "name",
        "email",
        "bank",
        "account_number",
        "account_name",
        "gross",
        "tax",
        "net",
      ];
      return new Response(toCsv([header, ...rows]), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="pyground-payouts-${jakartaDate(jakartaDayNumber(new Date()))}.csv"`,
        },
      });
    },
    { admin: true },
  )
  .get(
    "/marketers",
    async ({ query }) => {
      const q = query.q?.trim();
      const where = q
        ? {
            OR: [
              { handle: { contains: q.toUpperCase() } },
              { user: { name: { contains: q, mode: "insensitive" as const } } },
              { user: { email: { contains: q, mode: "insensitive" as const } } },
            ],
          }
        : {};
      const { skip, take } = skipTake(query);
      let marketers;
      let total;
      if (query.owing) {
        // Who to pay: only marketers with commission ready now, most owed first. Ordered by a sum, so the page is
        // cut from the grouped ids (one row per owing marketer, a short list).
        const owed = await prisma.commission.groupBy({
          by: ["marketerId"],
          where: { status: "PAYABLE", marketer: where },
          _sum: { amount: true },
          orderBy: { _sum: { amount: "desc" } },
        });
        const ids = owed.slice(skip, skip + take).map((r) => r.marketerId);
        const rows = await prisma.marketer.findMany({
          where: { id: { in: ids } },
          include: marketerUser,
        });
        marketers = ids.map((id) => rows.find((m) => m.id === id)!);
        total = owed.length;
      } else {
        [marketers, total] = await Promise.all([
          prisma.marketer.findMany({
            where,
            orderBy: { createdAt: "desc" },
            include: marketerUser,
            skip,
            take,
          }),
          prisma.marketer.count({ where }),
        ]);
      }
      const [earnings, owedTotal, activeCount, allCount] = await Promise.all([
        earningsOf(marketers.map((m) => m.id)),
        prisma.commission.aggregate({ where: { status: "PAYABLE" }, _sum: { amount: true } }),
        prisma.marketer.count({ where: { active: true } }),
        prisma.marketer.count(),
      ]);
      return {
        marketers: marketers.map((m) => {
          const e = earnings.get(m.id)!;
          return { ...marketerView(m), earnings: e, payoutDue: payoutQuote(e.payable).due };
        }),
        total,
        page: query.page ?? 1,
        limit: take,
        // Across all marketers, not just this page.
        owedTotal: owedTotal._sum.amount ?? 0,
        activeCount,
        allCount,
      };
    },
    { admin: true, query: t.Object({ ...page, owing: t.Optional(t.Boolean()) }) },
  )
  .get(
    "/program",
    async ({ query }) => {
      const [months, kept, leaders] = await Promise.all([
        programTotals(query.months ?? 6),
        retention(),
        leaderboard(),
      ]);
      return { months, retention: kept, leaderboard: leaders };
    },
    {
      admin: true,
      query: t.Object({ months: t.Optional(t.Integer({ minimum: 1, maximum: 24 })) }),
    },
  )
  .get("/program/flags", async () => ({ flags: await fraudFlags() }), { admin: true })
  .post(
    "/program/flags/review",
    async ({ user: admin, body }) => {
      const r = await prisma.flagReview.upsert({
        where: { key: body.key },
        create: { key: body.key, note: body.note.trim(), reviewedById: admin.id },
        update: { note: body.note.trim(), reviewedById: admin.id, reviewedAt: new Date() },
      });
      return { key: r.key, note: r.note, at: r.reviewedAt };
    },
    {
      admin: true,
      body: t.Object({
        key: t.String({ minLength: 3, maxLength: 120 }),
        note: t.String({ minLength: 3, maxLength: 300 }),
      }),
    },
  )
  .post(
    "/commissions/:id/void",
    async ({ params, body }) => {
      // Held or owed commission only: once paid out it's settled outside the app.
      const count = await voidCommission(
        { id: params.id },
        `Dibatalkan admin: ${body.reason.trim()}`,
      );
      if (count === 0)
        throw new ApiError(409, "NOT_VOIDABLE", "Only held or owed commission can be voided");
      return { id: params.id, status: "VOID" as const };
    },
    {
      admin: true,
      params: t.Object({ id: t.String({ maxLength: 64 }) }),
      body: t.Object({ reason: t.String({ minLength: 3, maxLength: 200 }) }),
    },
  )
  .get(
    "/marketers/funnel",
    async ({ query }) => {
      const marketers = await prisma.marketer.findMany({
        orderBy: { createdAt: "desc" },
        include: marketerUser,
      });
      const funnel = await funnelOf(
        marketers.map((m) => m.id),
        query.days ?? null,
      );
      return {
        days: query.days ?? null,
        marketers: marketers.map((m) => ({
          id: m.id,
          handle: m.handle,
          name: m.user.name,
          active: m.active,
          ...funnel.get(m.id)!,
        })),
      };
    },
    {
      admin: true,
      query: t.Object({ days: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })) }),
    },
  )
  .post(
    "/marketers",
    async ({ body }) => {
      // A new person gets an account without a password and an email to create one; an existing user (a student
      // becoming a marketer) keeps their account and name. The handle (their /r/HANDLE link) is random.
      const email = body.email.trim().toLowerCase();
      const name = `${body.firstName.trim()} ${body.lastName?.trim() ?? ""}`.trim();
      if (!body.firstName.trim() || name.length > MAX_NAME)
        throw new ApiError(400, "BAD_NAME", `Name must be 1-${MAX_NAME} characters`);
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing && (await prisma.marketer.findUnique({ where: { userId: existing.id } })))
        throw new ApiError(409, "ALREADY_MARKETER", "This user is already a marketer");
      const handle = await newHandle();
      const m = await prisma
        .$transaction(async (tx) => {
          const user =
            existing ??
            (await tx.user.create({
              data: {
                id: crypto.randomUUID(),
                name,
                email,
                locale: body.locale === "en" ? "EN" : "ID",
                // Only the emailed link can set the password, so opening it proves the address.
                emailVerified: true,
              },
            }));
          return tx.marketer.create({
            data: {
              userId: user.id,
              handle,
              codeSecret: newCodeSecret(),
              promoCode: newPromoCode(),
            },
            include: { user: { select: { id: true, name: true, email: true, locale: true } } },
          });
        })
        .catch((e) => {
          // Two admins adding the same person at once.
          if (isUniqueViolation(e, "user") || isUniqueViolation(e, "email"))
            throw new ApiError(409, "ALREADY_MARKETER", "This user is already a marketer");
          throw e;
        });
      const invited = !(await hasPassword(m.userId));
      // invited && !emailSent: the account exists but the email failed; the admin can resend from the detail page.
      const emailSent = invited ? await sendMarketerInvite(m.user) : false;
      return { ...marketerView(m), invited, emailSent };
    },
    {
      admin: true,
      body: t.Object({
        firstName: t.String({ maxLength: 40 }),
        lastName: t.Optional(t.String({ maxLength: 40 })),
        email: t.String({ format: "email", maxLength: 254 }),
        // The invite email's language; the marketer can change it later.
        locale: t.Optional(t.Union([t.Literal("id"), t.Literal("en")])),
      }),
    },
  )
  // A fresh create-password link, for a marketer whose invite expired or got lost.
  .post(
    "/marketers/:id/invite",
    async ({ params }) => {
      const m = await prisma.marketer.findUnique({
        where: { id: params.id },
        include: { user: { select: { id: true, name: true, email: true, locale: true } } },
      });
      if (!m) throw new ApiError(404, "MARKETER_NOT_FOUND", "No such marketer");
      if (await hasPassword(m.userId))
        throw new ApiError(409, "HAS_PASSWORD", "This marketer already has a password");
      if (!(await sendMarketerInvite(m.user)))
        throw new ApiError(502, "EMAIL_FAILED", "The email could not be sent");
      return { sent: true };
    },
    { admin: true },
  )
  .patch(
    "/marketers/:id",
    async ({ params, body }) => {
      // Pinning a tier needs a reason; `tierNote: null` hands the tier back to the daily recalculation.
      const note = body.tierNote?.trim();
      if (body.tier && !note)
        throw new ApiError(400, "TIER_REASON_REQUIRED", "Give a reason for the tier override");
      const m = await prisma.marketer
        .update({
          where: { id: params.id },
          // A new secret revokes every code this marketer has shared, today's included.
          data: {
            ...(body.active === undefined ? {} : { active: body.active }),
            ...(body.resetCode ? { codeSecret: newCodeSecret(), promoCode: newPromoCode() } : {}),
            ...(body.tier ? { tier: body.tier, tierNote: note } : {}),
            ...(body.tierNote === null ? { tierNote: null } : {}),
          },
          include: marketerUser,
        })
        .catch((e: { code?: string }) => {
          if (e.code === "P2025")
            throw new ApiError(404, "MARKETER_NOT_FOUND", "Marketer not found");
          throw e;
        });
      if (body.tierNote === null && !body.tier) {
        await recalculateTiers(new Date(), [m.id]);
        return marketerView(
          await prisma.marketer.findUniqueOrThrow({ where: { id: m.id }, include: marketerUser }),
        );
      }
      return marketerView(m);
    },
    {
      admin: true,
      params: t.Object({ id: t.String({ maxLength: 64 }) }),
      body: t.Object({
        active: t.Optional(t.Boolean()),
        resetCode: t.Optional(t.Literal(true)),
        tier: t.Optional(t.Union([t.Literal("STARTER"), t.Literal("SILVER"), t.Literal("GOLD")])),
        tierNote: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
      }),
    },
  )
  .get(
    "/marketers/:id",
    async ({ params, query }) => {
      const m = await prisma.marketer.findUnique({
        where: { id: params.id },
        include: marketerUser,
      });
      if (!m) throw new ApiError(404, "MARKETER_NOT_FOUND", "Marketer not found");
      const today = jakartaDayNumber(new Date());
      const orderWhere = {
        OR: [{ marketerId: m.id }, { commission: { marketerId: m.id } }],
        status: { in: ["PENDING" as const, "PAID" as const, "REFUNDED" as const] },
      };
      const buyersPage = query.buyersPage ?? 1;
      const payoutsPage = query.payoutsPage ?? 1;
      const [earnings, orders, ordersTotal, recent, payouts, payoutsTotal, bonuses] =
        await Promise.all([
          earningsOf([m.id]),
          prisma.order.findMany({
            where: orderWhere,
            orderBy: { createdAt: "desc" },
            skip: (buyersPage - 1) * DETAIL_PAGE,
            take: DETAIL_PAGE,
            include: { user: { select: { id: true, name: true, email: true } }, commission: true },
          }),
          prisma.order.count({ where: orderWhere }),
          // The strip's 30 days, whatever page of buyers is open.
          prisma.order.findMany({
            where: {
              status: "PAID",
              commission: { marketerId: m.id },
              paidAt: { gte: jakartaDayStart(today - 29) },
            },
            select: { amount: true, paidAt: true, commission: { select: { kind: true } } },
          }),
          prisma.payout.findMany({
            where: { marketerId: m.id },
            skip: (payoutsPage - 1) * DETAIL_PAGE,
            take: DETAIL_PAGE,
            orderBy: { paidAt: "desc" },
            include: {
              createdBy: { select: { name: true } },
              _count: { select: { commissions: true } },
            },
          }),
          prisma.payout.count({ where: { marketerId: m.id } }),
          prisma.commission.findMany({
            where: { marketerId: m.id, kind: "BONUS" },
            orderBy: { createdAt: "desc" },
            take: 20,
            select: { id: true, amount: true, note: true, status: true, createdAt: true },
          }),
        ]);
      // The last 30 Jakarta days of sales this marketer earns on, for the page's daily strip. The same shape as
      // /stats daily: amount and orders per day, referred = first sales (a new buyer).
      const daily = Array.from({ length: 30 }, (_, i) => ({
        date: jakartaDate(today - 29 + i),
        amount: 0,
        orders: 0,
        referred: 0,
      }));
      for (const o of recent) {
        const d = daily[jakartaDayNumber(o.paidAt!) - (today - 29)];
        if (!d) continue;
        d.amount += o.amount;
        d.orders++;
        if (o.commission?.kind === "FIRST") d.referred++;
      }
      return {
        ...marketerView(m),
        daily,
        // False until they open the invite and create a password (the admin can resend it).
        hasPassword: await hasPassword(m.userId),
        bank: payoutDetails(m),
        earnings: earnings.get(m.id)!,
        payout: payoutQuote(earnings.get(m.id)!.payable),
        tierProgress: await tierProgress(m),
        bonuses: bonuses.map((b) => ({ ...b, status: b.status as string })),
        // Admins see who bought (full details); the marketer's own portal masks them.
        orders: orders.map((o) => ({
          orderId: o.orderId,
          user: o.user,
          code: o.marketerCode,
          status: o.status as "PENDING" | "PAID" | "REFUNDED",
          amount: o.amount,
          ...commissionOf(o),
          createdAt: o.createdAt,
          paidAt: o.paidAt,
        })),
        payouts: payouts.map((p) => ({
          id: p.id,
          amount: p.amount,
          taxAmount: p.taxAmount,
          netAmount: p.netAmount,
          reference: p.reference,
          paidAt: p.paidAt,
          by: p.createdBy.name,
          orders: p._count.commissions,
        })),
        ordersTotal,
        payoutsTotal,
        buyersPage,
        payoutsPage,
        pageSize: DETAIL_PAGE,
      };
    },
    {
      admin: true,
      params: t.Object({ id: t.String({ maxLength: 64 }) }),
      query: t.Object({
        buyersPage: t.Optional(t.Integer({ minimum: 1 })),
        payoutsPage: t.Optional(t.Integer({ minimum: 1 })),
      }),
    },
  )
  .post(
    "/marketers/:id/payouts",
    async ({ user: admin, params, body }) => {
      // Pays every commission owed right now in one transfer (net of tax). `amount` is the gross the admin saw on
      // screen: if more became payable in the meantime the totals differ and nothing is recorded (409), so the
      // payout always matches the transfer the admin made. Balances under the minimum roll over to next month.
      return prisma.$transaction(async (tx) => {
        const owed = await tx.commission.findMany({
          where: { marketerId: params.id, status: "PAYABLE" },
          select: { id: true, amount: true },
        });
        const total = owed.reduce((sum, c) => sum + c.amount, 0);
        if (owed.length === 0) throw new ApiError(409, "NOTHING_PAYABLE", "No commission is owed");
        if (total !== body.amount)
          throw new ApiError(
            409,
            "PAYABLE_CHANGED",
            "The amount owed changed; reload and try again",
          );
        const quote = payoutQuote(total);
        if (!quote.due)
          throw new ApiError(409, "BELOW_MINIMUM", "The balance is under the payout minimum");
        const payout = await tx.payout.create({
          data: {
            marketerId: params.id,
            amount: total,
            taxPercent: quote.taxPercent,
            taxAmount: quote.tax,
            netAmount: quote.net,
            reference: body.reference.trim(),
            createdById: admin.id,
          },
        });
        const marked = await tx.commission.updateMany({
          where: { id: { in: owed.map((c) => c.id) }, status: "PAYABLE" },
          data: { status: "PAID", payoutId: payout.id },
        });
        // A concurrent payout or refund got to one of them first: roll back rather than pay twice.
        if (marked.count !== owed.length)
          throw new ApiError(
            409,
            "PAYABLE_CHANGED",
            "The amount owed changed; reload and try again",
          );
        return {
          id: payout.id,
          amount: payout.amount,
          taxAmount: payout.taxAmount,
          netAmount: payout.netAmount,
          reference: payout.reference,
          paidAt: payout.paidAt,
        };
      });
    },
    {
      admin: true,
      params: t.Object({ id: t.String({ maxLength: 64 }) }),
      body: t.Object({
        amount: t.Integer({ minimum: 1 }),
        reference: t.String({ minLength: 3, maxLength: 100 }),
      }),
    },
  );
