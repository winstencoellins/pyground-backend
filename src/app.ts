import { Elysia } from "elysia";
import { auth } from "./lib/auth";
import { errorBody, errorHandler } from "./lib/errors";
import { requestLog } from "./lib/log";
import { prisma } from "./lib/prisma";
import { limit } from "./lib/rate-limit";
import { adminRoutes } from "./modules/admin/routes";
import { lessonRoutes } from "./modules/lessons/routes";
import { marketerRoutes, referralRoutes } from "./modules/marketer/routes";
import { meRoutes } from "./modules/me/routes";
import { paymentRoutes } from "./modules/payments/routes";
import { progressRoutes } from "./modules/progress/routes";

/** Better Auth replies { code, message } on errors; rewrap into our { error: { code, message } }. */
async function authHandler(request: Request) {
  const res = await auth.handler(request);
  if (res.ok || !res.headers.get("content-type")?.includes("application/json")) return res;
  const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return Response.json(errorBody(body.code ?? "AUTH_ERROR", body.message ?? res.statusText), {
    status: res.status,
    headers,
  });
}

// All routes live here; `App` is their type, so the error handler (added below) stays out of the
// Eden Treaty contract and errors land in Eden's `error`, not in every route's `data`.
const routes = new Elysia()
  .use(meRoutes)
  .use(lessonRoutes)
  .use(progressRoutes)
  .use(paymentRoutes)
  .use(adminRoutes)
  .use(marketerRoutes)
  .use(referralRoutes)
  .get("/health", async ({ set }) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: "ok" };
    } catch {
      set.status = 503;
      return { status: "degraded", database: "unreachable" };
    }
  })
  .get("/api/auth/*", ({ request }) => authHandler(request), { parse: "none" })
  .post("/api/auth/*", ({ request }) => authHandler(request), {
    parse: "none",
    beforeHandle: limit("auth", 10, 60_000),
  });

// JSON-only API: nothing may be framed, sniffed, cached by shared caches, or load sub-resources.
const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

export const app = new Elysia()
  .use(requestLog)
  .use(errorHandler)
  // Every response is per-user (session, paid lessons, locked flags): no shared/CDN/browser caching.
  // A route may override this explicitly.
  .onRequest(({ set }) => {
    Object.assign(set.headers, SECURITY_HEADERS);
  })
  .use(routes);

/** Eden Treaty contract (published as @winstencoellins/pyground-api-types). */
export type App = typeof routes;
