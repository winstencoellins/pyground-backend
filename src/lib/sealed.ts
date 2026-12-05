// Application-level encryption for personal data at rest (marketers' bank accounts and tax IDs): AES-256-GCM
// with DATA_ENCRYPTION_KEY (base64 of 32 random bytes: `openssl rand -base64 32`). Stored as "v1.iv.tag.data".
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

type Env = Record<string, string | undefined>;

/** The key, or why it's unusable. Outside production a key derived from BETTER_AUTH_SECRET stands in. */
export function dataKey(env: Env = process.env): Buffer {
  const raw = env.DATA_ENCRYPTION_KEY;
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("DATA_ENCRYPTION_KEY must be base64 of 32 bytes");
    return key;
  }
  if (env.NODE_ENV === "production") throw new Error("DATA_ENCRYPTION_KEY is required");
  return createHash("sha256")
    .update(`pyground-dev-data:${env.BETTER_AUTH_SECRET ?? ""}`)
    .digest();
}

const b64 = (b: Buffer) => b.toString("base64url");

export function seal(value: unknown, key = dataKey()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", b64(iv), b64(cipher.getAuthTag()), b64(data)].join(".");
}

/** Throws if the text was tampered with or sealed with another key. */
export function unseal<T>(text: string, key = dataKey()): T {
  const [version, iv, tag, data] = text.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Not a sealed value");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const plain = Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as T;
}
