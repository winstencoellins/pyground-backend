import { Elysia } from "elysia";

type Level = "info" | "warn" | "error";

/** Tests flip `silent` off to assert on output; otherwise every in-process request in the suite would print. */
export const logger = { silent: process.env.NODE_ENV === "test" };

/** One JSON line per event: Railway parses it, so logs filter by any field (e.g. @reqId:abc, @level:error). */
export function log(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  if (logger.silent) return;
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

type Trace = { reqId: string; start: number; userId?: string; code?: string; status?: number };
const traces = new WeakMap<Request, Trace>();

/** Request id for log lines outside the request hook (e.g. the error handler). */
export const reqIdOf = (request: Request) => traces.get(request)?.reqId;

/** Called once the session is known, so the request line says who acted. */
export function noteUser(request: Request, userId: string) {
  const t = traces.get(request);
  if (t) t.userId = userId;
}

/** Called by the error handler, so the request line carries the API error code (e.g. FORBIDDEN) and its status. */
export function noteError(request: Request, code: string, status: number) {
  const t = traces.get(request);
  if (t) Object.assign(t, { code, status });
}

// Accept the caller's id (pyground-web can forward one) only if it is short and plain.
const REQ_ID = /^[\w-]{1,64}$/;

/**
 * Logs every request once it has been answered: method, path (never the query: verify/reset tokens live there),
 * status, duration, user and error code. The id is echoed in `x-request-id` so a failing call can be found in the logs.
 */
export const requestLog = new Elysia({ name: "request-log" })
  .onRequest(({ request, set }) => {
    const given = request.headers.get("x-request-id");
    const reqId = given && REQ_ID.test(given) ? given : crypto.randomUUID();
    traces.set(request, { reqId, start: performance.now() });
    set.headers["x-request-id"] = reqId;
  })
  .onAfterResponse({ as: "global" }, ({ request, responseValue, set }) => {
    const t = traces.get(request);
    const path = new URL(request.url).pathname;
    if (!t || path === "/health") return;
    // The error handler's Response isn't the responseValue seen here, so it reports its status via noteError.
    const status =
      t.status ??
      (responseValue instanceof Response ? responseValue.status : Number(set.status) || 200);
    log(
      status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      `${request.method} ${path} ${status}`,
      {
        reqId: t.reqId,
        method: request.method,
        path,
        status,
        ms: Math.round(performance.now() - t.start),
        userId: t.userId,
        code: t.code,
      },
    );
  });
