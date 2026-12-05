import { Elysia, t } from "elysia";
import { ApiError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { clientIp, limit } from "../../lib/rate-limit";
import { sessionPlugin } from "../../plugins/session";
import { HANDLE_RE, todaysCode } from "../marketing/codes";
import { commissionOf, earningsOf } from "../marketing/commissions";
import { funnelOf } from "../marketing/funnel";
import { tierProgress } from "../marketing/tiers";
import { payoutDetails, payoutQuote, sealDetails } from "../marketing/payouts";
import { firstName, maskEmail } from "../marketing/redeem";
import { recordClick, refCookie } from "../marketing/referral";
import { codePricing, getPricing } from "../marketing/settings";

/** The marketer portal (/marketer in the web app): a marketer sees their own code, buyers and payouts only. */
export const marketerRoutes = new Elysia({ prefix: "/api/marketer" })
  .use(sessionPlugin)
  .get(
    "/",
    async ({ user, marketer }) => {
      const [rates, earnings, tier, bonuses] = await Promise.all([
        getPricing(),
        earningsOf([marketer.id]),
        tierProgress(marketer),
        prisma.commission.findMany({
          where: { marketerId: marketer.id, kind: "BONUS" },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { id: true, amount: true, note: true, status: true, createdAt: true },
        }),
      ]);
      const sale = codePricing(rates.passPrice, rates);
      return {
        name: user.name,
        handle: marketer.handle,
        active: marketer.active,
        // The permanent link and code come first; today's rotating code is an extra for flash promos. The code is
        // opaque (promoCode): buyers see a plain voucher, not who it belongs to.
        // A deactivated marketer keeps their history but has nothing to share.
        permanent: marketer.active
          ? { code: marketer.promoCode, path: `/r/${marketer.handle}` }
          : null,
        today: marketer.active ? todaysCode(marketer) : null,
        rates: {
          discountPercent: rates.discountPercent,
          commissionPercent: rates.commissionPercent,
          listPrice: sale.listPrice,
          buyerPays: sale.amount,
          commissionPerSale: sale.commission,
        },
        earnings: earnings.get(marketer.id)!,
        bank: payoutDetails(marketer),
        payout: payoutQuote(earnings.get(marketer.id)!.payable),
        tier,
        bonuses: bonuses.map((b) => ({ ...b, status: b.status as string })),
        showOnPartners: marketer.showOnPartners,
      };
    },
    { marketer: true },
  )
  .get(
    "/referrals",
    async ({ marketer, query }) => {
      const limit = query.limit ?? 20;
      // Their code/referral orders (unpaid ones too: "someone used your code"; abandoned ones aren't) and
      // renewals they earn on.
      const where = {
        OR: [{ marketerId: marketer.id }, { commission: { marketerId: marketer.id } }],
        status: { in: ["PENDING", "PAID", "REFUNDED"] as ("PENDING" | "PAID" | "REFUNDED")[] },
      };
      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          orderBy: { createdAt: "desc" },
          include: { user: { select: { name: true, email: true } }, commission: true },
          skip: ((query.page ?? 1) - 1) * limit,
          take: limit,
        }),
        prisma.order.count({ where }),
      ]);
      return {
        referrals: orders.map((o) => ({
          id: o.orderId,
          // First name and a masked email only: buyers' contact details stay with Pyground.
          buyer: { name: firstName(o.user.name), email: maskEmail(o.user.email) },
          status: o.status as "PENDING" | "PAID" | "REFUNDED",
          amount: o.amount,
          ...commissionOf(o),
          createdAt: o.createdAt,
          paidAt: o.paidAt,
        })),
        total,
        page: query.page ?? 1,
        limit,
      };
    },
    {
      marketer: true,
      query: t.Object({
        page: t.Optional(t.Integer({ minimum: 1, default: 1 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100, default: 20 })),
      }),
    },
  )
  .get(
    "/funnel",
    async ({ marketer, query }) => ({
      days: query.days ?? null,
      funnel: (await funnelOf([marketer.id], query.days ?? null)).get(marketer.id)!,
    }),
    {
      marketer: true,
      // Omitted = all time.
      query: t.Object({ days: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })) }),
    },
  )
  .get(
    "/payouts",
    async ({ marketer }) => ({
      payouts: (
        await prisma.payout.findMany({
          where: { marketerId: marketer.id },
          orderBy: { paidAt: "desc" },
          include: { _count: { select: { commissions: true } } },
        })
      ).map((p) => ({
        id: p.id,
        amount: p.amount,
        taxAmount: p.taxAmount,
        netAmount: p.netAmount,
        reference: p.reference,
        paidAt: p.paidAt,
        orders: p._count.commissions,
      })),
    }),
    { marketer: true },
  )
  .put(
    "/partners",
    async ({ marketer, body }) => {
      // Joining the list is for Gold marketers; leaving it is always allowed.
      if (body.show && marketer.tier !== "GOLD")
        throw new ApiError(409, "NOT_GOLD", "The Partners page is for Gold partners");
      await prisma.marketer.update({
        where: { id: marketer.id },
        data: { showOnPartners: body.show },
      });
      return { showOnPartners: body.show };
    },
    { marketer: true, body: t.Object({ show: t.Boolean() }) },
  )
  .put(
    "/bank",
    async ({ marketer, body }) => {
      const digits = (s?: string) => s?.replace(/[\s.-]/g, "") || null;
      const details = {
        bankName: body.bankName.trim(),
        accountNumber: digits(body.accountNumber)!,
        accountName: body.accountName.trim(),
        nik: digits(body.nik),
        npwp: digits(body.npwp),
      };
      if (details.nik && !/^\d{16}$/.test(details.nik))
        throw new ApiError(400, "INVALID_NIK", "NIK is 16 digits");
      if (details.npwp && !/^\d{15,16}$/.test(details.npwp))
        throw new ApiError(400, "INVALID_NPWP", "NPWP is 15 or 16 digits");
      await prisma.marketer.update({
        where: { id: marketer.id },
        data: { payoutDetails: sealDetails(details) },
      });
      return details;
    },
    {
      marketer: true,
      body: t.Object({
        bankName: t.String({ minLength: 2, maxLength: 60 }),
        accountNumber: t.String({ minLength: 5, maxLength: 34, pattern: "^[0-9 -]+$" }),
        accountName: t.String({ minLength: 2, maxLength: 80 }),
        // Tax IDs: optional until the withholding rules are confirmed.
        nik: t.Optional(t.String({ maxLength: 24 })),
        npwp: t.Optional(t.String({ maxLength: 24 })),
      }),
    },
  );

const publicMarketer = async (handle: string) => {
  const m = HANDLE_RE.test(handle)
    ? await prisma.marketer.findUnique({
        where: { handle },
        include: { user: { select: { name: true } } },
      })
    : null;
  // A deactivated marketer's link falls back to the normal site: it looks like an unknown one.
  if (!m?.active) throw new ApiError(404, "MARKETER_NOT_FOUND", "No such partner");
  const rates = await getPricing();
  return {
    m,
    // First name only: this is a public page.
    card: {
      handle: m.handle,
      name: firstName(m.user.name),
      discountPercent: rates.discountPercent,
    },
  };
};

/** Public: the marketer behind a /r/HANDLE link (their landing page shows name and the discount). */
export const referralRoutes = new Elysia({ prefix: "/api/referrals" })
  // The public Partners page: Gold marketers who opted in. First name and handle only.
  .get("/partners", async () => ({
    partners: (
      await prisma.marketer.findMany({
        where: { active: true, tier: "GOLD", showOnPartners: true },
        orderBy: { createdAt: "asc" },
        include: { user: { select: { name: true } } },
      })
    ).map((m) => ({ handle: m.handle, name: firstName(m.user.name), path: `/r/${m.handle}` })),
  }))
  .get("/:handle", async ({ params }) => (await publicMarketer(params.handle.toUpperCase())).card, {
    params: t.Object({ handle: t.String({ maxLength: 20 }) }),
  })
  // The landing page calls this once per visit: counts the click and sets the referral cookie (last click wins).
  .post(
    "/:handle/visit",
    async ({ params, request, server, set, body }) => {
      const { m, card } = await publicMarketer(params.handle.toUpperCase());
      await recordClick(
        m.id,
        clientIp(request, server?.requestIP(request)?.address),
        request.headers.get("user-agent"),
        body?.locale ?? null,
      );
      set.headers["set-cookie"] = refCookie(
        m.handle,
        (process.env.WEB_URL ?? "").startsWith("https://"),
      );
      return card;
    },
    {
      params: t.Object({ handle: t.String({ maxLength: 20 }) }),
      body: t.Optional(t.Object({ locale: t.Optional(t.String({ maxLength: 10 })) })),
      beforeHandle: limit("referral-visit", 30, 60_000),
    },
  );
