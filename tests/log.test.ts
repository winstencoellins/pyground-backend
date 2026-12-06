import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { logger } from "../src/lib/log";
import { call, cleanupUsers, createUser } from "./helpers";

type Line = Record<string, unknown>;
let lines: Line[] = [];
const spies: ReturnType<typeof spyOn>[] = [];

beforeEach(() => {
  lines = [];
  logger.silent = false;
  for (const m of ["log", "warn", "error"] as const) {
    spies.push(
      spyOn(console, m).mockImplementation((s: unknown) => void lines.push(JSON.parse(String(s)))),
    );
  }
});
afterEach(() => {
  logger.silent = true;
  while (spies.length) spies.pop()!.mockRestore();
});
afterAll(cleanupUsers);

// onAfterResponse runs after the response is handed back: give it a tick.
const settle = () => new Promise((r) => setTimeout(r, 10));
const lineFor = (reqId: string | null) => lines.find((l) => l.reqId === reqId);

describe("request log", () => {
  it("logs one line per request with an id that is echoed back, never the query string", async () => {
    const res = await call("/api/lessons?token=secret-token");
    await settle();
    const reqId = res.headers.get("x-request-id");
    expect(reqId).toMatch(/^[\w-]+$/);
    const line = lineFor(reqId)!;
    expect(line).toMatchObject({ level: "info", method: "GET", path: "/api/lessons", status: 200 });
    expect(typeof line.ms).toBe("number");
    expect(JSON.stringify(lines)).not.toContain("secret-token");
  });

  it("keeps a plain caller id, replaces a malformed one", async () => {
    const kept = await call("/api/lessons", { headers: { "x-request-id": "web-abc_123" } });
    expect(kept.headers.get("x-request-id")).toBe("web-abc_123");
    const replaced = await call("/api/lessons", {
      headers: { "x-request-id": "has spaces & symbols!" },
    });
    expect(replaced.headers.get("x-request-id")).not.toContain(" ");
  });

  it("records the error code and the signed-in user", async () => {
    const missing = await call("/api/nope");
    const { id, cookie } = await createUser();
    const forbidden = await call("/api/admin/pricing", { headers: { cookie } });
    await settle();
    expect(lineFor(missing.headers.get("x-request-id"))).toMatchObject({
      level: "warn",
      status: 404,
      code: "NOT_FOUND",
    });
    expect(lineFor(forbidden.headers.get("x-request-id"))).toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      userId: id,
    });
  });

  it("skips the health check", async () => {
    const res = await call("/health");
    await settle();
    expect(lineFor(res.headers.get("x-request-id"))).toBeUndefined();
  });
});
