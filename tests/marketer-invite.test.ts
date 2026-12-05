import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { prisma } from "../src/lib/prisma";
import { call, cleanupUsers, createUser, type ErrorBody } from "./helpers";

// An admin adds a new person as a marketer: an account without a password, and an email with a link to create
// one through better-auth's own reset-password endpoint.

let admin: { cookie: string };
const email = `test-invite-${crypto.randomUUID()}@example.com`;
const printed: string[] = [];

beforeAll(async () => {
  // Without a mail API token, development "sends" by printing the email: that's where the link is.
  spyOn(console, "info").mockImplementation(
    (...args: unknown[]) => void printed.push(args.join(" ")),
  );
  admin = await createUser({ role: "ADMIN" });
});
afterAll(cleanupUsers);

const asAdmin = (path: string, json?: unknown) =>
  call(path, { method: "POST", json, headers: { cookie: admin.cookie } });
const lastLink = () => {
  const mail = printed.findLast((p) => p.includes(email));
  return mail?.match(/https?:\/\/\S+reset-password\?token=([\w-]+)&invite=1/);
};

describe("adding a new marketer", () => {
  let id: string;

  it("creates the account from first and last name, with a random handle, and emails a create-password link", async () => {
    const res = await asAdmin("/api/admin/marketers", {
      email: email.toUpperCase(),
      firstName: " Rina ",
      lastName: "Wijaya",
      locale: "en",
    });
    expect(res.status).toBe(200);
    const m = (await res.json()) as {
      id: string;
      handle: string;
      invited: boolean;
      user: { name: string };
    };
    id = m.id;
    expect(m).toMatchObject({ invited: true, user: { name: "Rina Wijaya" } });
    expect(m.handle).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user).toMatchObject({ emailVerified: true, locale: "EN", role: "STUDENT" });
    expect(printed.findLast((p) => p.includes(email))).toContain(
      "Create your Pyground partner password",
    );
    expect(lastLink()?.[0]).toContain("/en/reset-password?token=");
  });

  it("can't sign in before the password exists", async () => {
    const res = await call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email, password: "whatever-123" },
    });
    expect(res.ok).toBe(false);
  });

  it("the link's token creates the password (valid for days, not an hour), then sign-in works", async () => {
    const token = lastLink()![1]!;
    const row = await prisma.verification.findFirstOrThrow({
      where: { identifier: `reset-password:${token}` },
    });
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(6 * 86_400_000);
    const set = await call("/api/auth/reset-password", {
      method: "POST",
      json: { token, newPassword: "marketer-pass-123" },
    });
    expect(set.status).toBe(200);
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      json: { email, password: "marketer-pass-123" },
    });
    expect(signIn.status).toBe(200);
    // Used once.
    const again = await call("/api/auth/reset-password", {
      method: "POST",
      json: { token, newPassword: "another-pass-123" },
    });
    expect(again.ok).toBe(false);
  });

  it("resending is refused once the password exists; unknown marketers are a 404", async () => {
    const res = await asAdmin(`/api/admin/marketers/${id}/invite`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorBody).error.code).toBe("HAS_PASSWORD");
    expect((await asAdmin("/api/admin/marketers/nope/invite")).status).toBe(404);
  });
});

describe("resending an invite", () => {
  it("sends a fresh link to a marketer who hasn't created a password", async () => {
    const other = `test-invite-${crypto.randomUUID()}@example.com`;
    const m = (await (
      await asAdmin("/api/admin/marketers", { email: other, firstName: "Budi" })
    ).json()) as {
      id: string;
    };
    const before = printed.filter((p) => p.includes(other)).length;
    // No email provider in tests: the link is printed and the endpoint reports it wasn't delivered.
    const res = await asAdmin(`/api/admin/marketers/${m.id}/invite`);
    expect(res.status).toBe(502);
    expect(printed.filter((p) => p.includes(other)).length).toBe(before + 1);
    const detail = await call(`/api/admin/marketers/${m.id}`, {
      headers: { cookie: admin.cookie },
    });
    expect(((await detail.json()) as { hasPassword: boolean }).hasPassword).toBe(false);
  });
});
