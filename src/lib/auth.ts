import { betterAuth, type User } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { authEmail } from "../emails";
import { sendEmail } from "../emails/send";
import { prisma } from "./prisma";
import { attachReferral, refHandle } from "../modules/marketing/referral";

type AuthUser = User & { locale?: unknown };

const webUrl = process.env.WEB_URL;
if (!webUrl) throw new Error("WEB_URL is not set");
const cookieDomain = process.env.COOKIE_DOMAIN; // e.g. ".pyground.id" once on a custom domain

// Awaited but never throws (sendEmail swallows failures), so auth flows don't break if email is down.
const deliver = (kind: "verification" | "passwordReset", user: AuthUser, url: string) =>
  sendEmail(authEmail(kind, user, url)).then(() => undefined);

export const MAX_NAME = 80;

/** Display names are trimmed, 1-80 characters (shown in the header, emails and the admin list). */
function cleanName(value: unknown) {
  const name = String(value ?? "").trim();
  if (!name || name.length > MAX_NAME) {
    throw new APIError("BAD_REQUEST", {
      code: "INVALID_NAME",
      message: `Name must be 1-${MAX_NAME} characters`,
    });
  }
  return name;
}

/** Sign-up and update-user may send "id"/"en" (any case); store the enum, default ID. */
const normalizeLocale = (value: unknown) => (String(value).toUpperCase() === "EN" ? "EN" : "ID");

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  // The browser only talks to pyground-web, which proxies /api/* here, so links and cookies use WEB_URL.
  baseURL: webUrl,
  trustedOrigins: [webUrl],
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // While the site is landing-only (e.g. a payment gateway review), no new accounts, even via the API.
    disableSignUp: process.env.SIGNUPS_CLOSED === "true",
    minPasswordLength: 8,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => deliver("passwordReset", user, url),
  },
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true, // unverified sign-in attempts get a fresh link
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => deliver("verification", user, url),
  },
  user: {
    // Exposed on the session user. role/accessUntil: input false, so clients can never set them.
    // locale: optional at sign-up so verification emails go out in the visitor's language.
    additionalFields: {
      role: { type: "string", required: false, input: false },
      accessUntil: { type: "date", required: false, input: false },
      locale: { type: "string", required: false, input: true },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => ({
          data: { ...user, name: cleanName(user.name), locale: normalizeLocale(user.locale) },
        }),
        // Signed up through a marketer's /r/HANDLE link: this student is theirs (marketing/referral.ts).
        after: async (user, ctx) => {
          await attachReferral(
            user.id,
            refHandle(ctx?.headers?.get("cookie") ?? ctx?.request?.headers.get("cookie")),
          );
        },
      },
      update: {
        before: async (data) => ({
          data: {
            ...data,
            ...("name" in data && { name: cleanName(data.name) }),
            ...("locale" in data && { locale: normalizeLocale(data.locale) }),
          },
        }),
      },
    },
  },
  hooks: {
    // With requireEmailVerification, Better Auth answers a taken email with a fake success (no email sent),
    // leaving the visitor waiting for nothing. We say so instead; the web app shows "try signing in".
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-up/email") return;
      const email = String(ctx.body?.email ?? "").toLowerCase();
      if (email && (await prisma.user.findUnique({ where: { email }, select: { id: true } }))) {
        throw new APIError("UNPROCESSABLE_ENTITY", {
          code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
          message: "User already exists. Use another email.",
        });
      }
    }),
  },
  // Our own limiter (src/lib/rate-limit.ts) guards /api/auth/* with proxy-aware client IPs.
  rateLimit: { enabled: false },
  advanced: {
    useSecureCookies: webUrl.startsWith("https://"),
    crossSubDomainCookies: { enabled: Boolean(cookieDomain), domain: cookieDomain },
  },
});
