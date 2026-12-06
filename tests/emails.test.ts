import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { render } from "@react-email/render";
import { authEmail, expiryEmail, receiptEmail } from "../src/emails";
import { sendEmail } from "../src/emails/send";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.HOSTINGER_MAIL_API_TOKEN;
  delete process.env.HOSTINGER_MAILBOX_ID;
  delete process.env.EMAIL_FROM_NAME;
});

const user = (locale: "ID" | "EN") => ({ email: "budi@example.com", name: "Budi", locale });
const order = {
  orderId: "PYG-ABC-12345678",
  amount: 49000,
  paidAt: new Date("2026-11-23T03:00:00Z"), // 10:00 WIB
  paymentType: "QRIS",
  accessUntil: new Date("2026-12-23T03:00:00Z"),
};
const text = (mail: { react: Parameters<typeof render>[0] }) =>
  render(mail.react, { plainText: true });

describe("templates (both languages)", () => {
  it("verification: subject, greeting, link, no third-party name", async () => {
    const id = authEmail(
      "verification",
      user("ID"),
      "http://localhost:3000/api/auth/verify-email?token=t1",
    );
    const en = authEmail(
      "verification",
      user("EN"),
      "http://localhost:3000/api/auth/verify-email?token=t1",
    );
    expect([id.subject, en.subject]).toEqual([
      "Verifikasi email Pyground-mu",
      "Verify your Pyground email",
    ]);
    expect(await text(id)).toContain("Halo Budi,");
    expect(await text(id)).not.toContain("Trixync");
    expect(await text(en)).toContain("Hi Budi,");
    expect(await text(en)).not.toContain("Trixync");
    expect(await text(en)).toContain("verify-email?token=t1");
    expect(await render(en.react)).toContain('lang="en"');
  });

  it("password reset: both languages, mentions signing out everywhere", async () => {
    const id = authEmail("passwordReset", user("ID"), "http://x/reset?token=r");
    const en = authEmail("passwordReset", user("EN"), "http://x/reset?token=r");
    expect(id.subject).toBe("Atur ulang kata sandi Pyground-mu");
    expect(await text(id)).toContain("keluar dari semua perangkat");
    expect(en.subject).toBe("Reset your Pyground password");
    expect(await text(en)).toContain("signed out on all devices");
  });

  it("receipt: order details in Rupiah and WIB, processed through DOKU", async () => {
    const id = await text(receiptEmail(user("ID"), order));
    expect(receiptEmail(user("ID"), order).subject).toBe(
      "Kwitansi pembayaran Pyground PYG-ABC-12345678",
    );
    expect(id).toMatch(/Rp\s?49\.000/);
    expect(id).toContain("10.00 WIB");
    expect(id).toContain("QRIS");
    expect(id).toContain("Pembayaran diproses melalui DOKU.");
    expect(id).not.toContain("Trixync");

    expect(id).not.toContain("Diskon");
    // Bought with a promo code: the price, the discount and the code are on the receipt.
    const coded = {
      ...order,
      amount: 54000,
      listPrice: 60000,
      discountAmount: 6000,
      marketerCode: "K7Q2MX",
    };
    const withCode = await text(receiptEmail(user("ID"), coded));
    expect(withCode).toContain("Diskon (K7Q2MX)");
    expect(withCode).toMatch(/-Rp\s?6\.000/);
    expect(withCode).toMatch(/Rp\s?60\.000/);

    const en = await text(receiptEmail(user("EN"), order));
    expect(en).toContain("Payments are processed through DOKU.");
    expect(en).toContain("23 December 2026");
    expect(en).not.toContain("Trixync");
  });

  it("expiry: the renew button opens the billing page (there is no /pricing route)", async () => {
    for (const kind of ["expiresSoon", "expiresToday"] as const) {
      const html = await render(expiryEmail(kind, user("ID"), new Date()).react);
      expect(html).toContain(`href="${process.env.WEB_URL}/billing"`);
    }
  });

  it("unknown user locale falls back to Indonesian", () => {
    expect(authEmail("verification", { email: "a@b.c", name: "A", locale: null }, "u").locale).toBe(
      "id",
    );
  });
});

describe("sendEmail", () => {
  const mail = () =>
    authEmail("verification", user("EN"), "http://localhost:3000/verify?token=abc");

  it("posts html + text to the Hostinger mailbox with EMAIL_FROM_NAME", async () => {
    process.env.HOSTINGER_MAIL_API_TOKEN = "hm_test_123";
    process.env.HOSTINGER_MAILBOX_ID = "AC1a2b3c";
    process.env.EMAIL_FROM_NAME = "Pyground Test";
    const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      calls.push({
        url: req.url,
        body: (await req.json()) as Record<string, unknown>,
        auth: req.headers.get("authorization"),
      });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    expect(await sendEmail(mail())).toBe(true);
    // Ignore background emails from other test files that may hit the mock meanwhile.
    const mine = calls.filter((c) => String(c.body.to) === "budi@example.com");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.url).toBe("https://api.mail.hostinger.com/api/v1/mailboxes/AC1a2b3c/send");
    expect(mine[0]!.auth).toBe("Bearer hm_test_123");
    expect(mine[0]!.body).toMatchObject({
      displayName: "Pyground Test",
      to: ["budi@example.com"],
      subject: "Verify your Pyground email",
    });
    expect(String(mine[0]!.body.html)).toContain("<html");
    expect(String(mine[0]!.body.text)).toContain("verify?token=abc");
  });

  it("a Hostinger failure returns false and never throws", async () => {
    process.env.HOSTINGER_MAIL_API_TOKEN = "hm_test_123";
    process.env.HOSTINGER_MAILBOX_ID = "AC1a2b3c";
    const err = spyOn(console, "error").mockImplementation(() => {});
    globalThis.fetch = mock(async () =>
      Response.json(
        { error: "Validation failed.", code: "ERR_VALIDATION_FAILED", params: {} },
        { status: 422 },
      ),
    ) as unknown as typeof fetch;
    expect(await sendEmail(mail())).toBe(false);
    globalThis.fetch = mock(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await sendEmail(mail())).toBe(false);
    expect(String(err.mock.calls.at(-1))).not.toContain("hm_test_123");
    err.mockRestore();
  });

  it("no API key in development: prints the email instead", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    expect(await sendEmail(mail())).toBe(false);
    // Other files' background emails may log meanwhile, so look for this one specifically.
    const logged = info.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.includes("budi@example.com"));
    expect(logged).toContain('(en) "Verify your Pyground email" to budi@example.com');
    info.mockRestore();
  });
});

describe("production mode", () => {
  // React loads different builds when NODE_ENV=production (Bun 1.3.5 couldn't load react-dom's).
  // A fresh process is needed: the mode is fixed when React is first imported.
  it.skipIf(Bun.semver.order(Bun.version, "1.4.4") < 0)(
    "renders every email with NODE_ENV=production",
    () => {
      const script = `
      const { authEmail, receiptEmail, expiryEmail } = await import("./src/emails/index.tsx");
      const { render } = await import("@react-email/render");
      const u = { email: "a@b.c", name: "A", locale: "EN" };
      const mails = [
        authEmail("verification", u, "http://x/verify"),
        authEmail("passwordReset", u, "http://x/reset"),
        receiptEmail(u, { orderId: "PYG-1", amount: 49000, paidAt: new Date(), paymentType: "QRIS", accessUntil: new Date() }),
        expiryEmail("expiresSoon", u, new Date()),
        expiryEmail("expiresToday", u, new Date()),
      ];
      for (const m of mails) if (!(await render(m.react)).includes("Pyground")) throw new Error(m.subject);
      console.log("rendered", mails.length);`;
      const proc = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, NODE_ENV: "production" },
        cwd: `${import.meta.dir}/..`,
      });
      expect(proc.stderr.toString()).toBe("");
      expect(proc.stdout.toString().trim()).toBe("rendered 5");
    },
  );
});
