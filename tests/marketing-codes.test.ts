import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { checkProductionConfig } from "../src/lib/config-check";
import { prisma } from "../src/lib/prisma";
import {
  checkSuffix,
  codeFor,
  newCodeSecret,
  newPromoCode,
  parseCode,
  suffixFor,
  todaysCode,
} from "../src/modules/marketing/codes";
import {
  codePricing,
  commissionPercent,
  discountPercent,
  passPrice,
} from "../src/modules/marketing/settings";
import { cleanupUsers, createUser } from "./helpers";

const rina = { promoCode: "K7Q2MX", codeSecret: newCodeSecret() };
const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});

/** 2026-11-26 00:00 WIB = 2026-11-25T17:00Z. */
const midnightWib = new Date("2026-11-25T17:00:00Z");
const at = (iso: string) => new Date(iso);

describe("daily codes", () => {
  it("PROMOCODE-XXXXX with 5 unambiguous characters, stable within a Jakarta day", () => {
    const { code } = todaysCode(rina, at("2026-11-25T17:00:00Z"));
    expect(code).toMatch(/^K7Q2MX-[A-HJ-NP-Z2-9]{5}$/);
    expect(todaysCode(rina, at("2026-11-26T16:59:59Z")).code).toBe(code); // 23:59:59 WIB, same day
  });

  it("changes at exactly 00:00 WIB and says when", () => {
    const before = todaysCode(rina, new Date(midnightWib.getTime() - 1));
    const after = todaysCode(rina, midnightWib);
    expect(after.code).not.toBe(before.code);
    expect(before.rotatesAt).toEqual(midnightWib);
    expect(after.rotatesAt).toEqual(at("2026-11-26T17:00:00Z"));
  });

  it("differs per marketer, even with the same promo code", () => {
    const other = { promoCode: "K7Q2MX", codeSecret: newCodeSecret() };
    expect(codeFor(other, 20000)).not.toBe(codeFor(rina, 20000));
  });

  it("today's code is valid; yesterday's until 06:00 WIB, then expired", () => {
    const yesterday = todaysCode(rina, new Date(midnightWib.getTime() - 1)).code.slice(7);
    const today = todaysCode(rina, midnightWib).code.slice(7);
    expect(checkSuffix(rina, today, midnightWib)).toBe("valid");
    expect(checkSuffix(rina, yesterday, at("2026-11-25T22:59:59Z"))).toBe("valid"); // 05:59:59 WIB
    expect(checkSuffix(rina, yesterday, at("2026-11-25T23:00:00Z"))).toBe("expired"); // 06:00 WIB
    expect(checkSuffix(rina, today, new Date(midnightWib.getTime() - 1))).toBe("invalid"); // tomorrow's
  });

  it("codes from the last 30 days read as expired, older ones and guesses as invalid", () => {
    const day = Math.floor((midnightWib.getTime() + 7 * 3_600_000) / 86_400_000);
    expect(checkSuffix(rina, suffixFor(rina.codeSecret, day - 10), midnightWib)).toBe("expired");
    expect(checkSuffix(rina, suffixFor(rina.codeSecret, day - 31), midnightWib)).toBe("invalid");
    const guess = suffixFor(newCodeSecret(), day);
    expect(checkSuffix(rina, guess, midnightWib)).toBe("invalid");
  });

  it("a new secret revokes every code", () => {
    const { code } = todaysCode(rina, midnightWib);
    const reset = { ...rina, codeSecret: newCodeSecret() };
    expect(checkSuffix(reset, code.slice(7), midnightWib)).toBe("invalid");
  });
});

describe("newPromoCode", () => {
  it("6 unambiguous characters, different each time", () => {
    const codes = Array.from({ length: 50 }, newPromoCode);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(new Set(codes).size).toBe(50);
  });
});

describe("parseCode", () => {
  it("reads a daily code, accepting case, spaces and a missing hyphen", () => {
    for (const input of ["K7Q2MX-7K3QX", "k7q2mx-7k3qx", "  K7Q2MX 7K3QX ", "k7q2mx7k3qx"]) {
      expect(parseCode(input)).toEqual({ promoCode: "K7Q2MX", suffix: "7K3QX" });
    }
  });
  it("reads a permanent code", () => {
    expect(parseCode(" k7q2mx ")).toEqual({ promoCode: "K7Q2MX", suffix: null });
  });
  it("rejects what can't be a code, including a marketer's handle", () => {
    for (const input of [
      "",
      "RINA",
      "RINA-7K3QX",
      "K7Q2M-7K3QX",
      "K7Q2MX-7K3Q0",
      "K7Q2MX-7K3QI",
      "K7Q2MX-7K3QXX",
      "K7Q2M_-7K3QX",
    ]) {
      expect(parseCode(input)).toBeNull();
    }
  });
});

describe("pricing", () => {
  it("10% off for the buyer, 20% of the paid amount for the marketer", () => {
    expect(codePricing(49000, { discountPercent: 10, commissionPercent: 20 })).toEqual({
      listPrice: 49000,
      discount: 4900,
      amount: 44100,
      commission: 8820,
    });
  });
  it("rounds down so the buyer never pays more and amount + discount = list price", () => {
    const p = codePricing(49999, { discountPercent: 15, commissionPercent: 25 }); // 15% = 7499.85
    expect(p).toEqual({ listPrice: 49999, discount: 7499, amount: 42500, commission: 10625 });
  });
  it("env defaults (used until an admin saves); bad env values fail the production config check", () => {
    delete process.env.MARKETING_DISCOUNT_PERCENT;
    delete process.env.MARKETING_COMMISSION_PERCENT;
    delete process.env.ACCESS_PASS_PRICE_IDR;
    expect([passPrice(), discountPercent(), commissionPercent()]).toEqual([79000, 10, 30]);
    const { errors } = checkProductionConfig({
      ...env,
      BETTER_AUTH_SECRET: "x".repeat(32),
      WEB_URL: "https://pyground.id",
      DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      ACCESS_PASS_PRICE_IDR: "49.000",
      MARKETING_DISCOUNT_PERCENT: "ten",
      MARKETING_COMMISSION_PERCENT: "101",
    });
    expect(errors).toEqual([
      'ACCESS_PASS_PRICE_IDR must be an integer Rupiah amount >= 1000, got "49.000"',
      'MARKETING_DISCOUNT_PERCENT must be a whole percentage from 0 to 90, got "ten"',
      'MARKETING_COMMISSION_PERCENT must be a whole percentage from 0 to 100, got "101"',
    ]);
  });
});

describe("marketers table", () => {
  afterAll(cleanupUsers);

  it("one marketer per user, unique handles", async () => {
    const [a, b] = await Promise.all([createUser(), createUser()]);
    const handle = `T${crypto
      .randomUUID()
      .slice(0, 8)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")}`;
    await prisma.marketer.create({ data: { userId: a.id, handle, codeSecret: newCodeSecret() } });
    await expect(
      Promise.resolve(
        prisma.marketer.create({ data: { userId: b.id, handle, codeSecret: newCodeSecret() } }),
      ),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(
        prisma.marketer.create({
          data: { userId: a.id, handle: `${handle}X`, codeSecret: newCodeSecret() },
        }),
      ),
    ).rejects.toThrow();
  });
});
