// Marketer accounts are created by an admin, without a password. The marketer gets an email with a link to
// create one; it lands on the web app's reset-password page, so better-auth's own reset endpoint sets the password
// (and creates the credential account when there is none).
import { randomBytes } from "node:crypto";
import { authEmail } from "../../emails";
import { sendEmail } from "../../emails/send";
import { prisma } from "../../lib/prisma";

export const INVITE_DAYS = 7;

/** Whether the user can already sign in with a password (then no invite is needed). */
export const hasPassword = async (userId: string) =>
  (await prisma.account.count({
    where: { userId, providerId: "credential", password: { not: null } },
  })) > 0;

/**
 * Email a create-your-password link, valid for INVITE_DAYS (a normal reset link lasts an hour).
 * shortcut: writes the same verification row better-auth 1.7's requestPasswordReset does ("reset-password:<token>"),
 * because that endpoint can't take a longer expiry per call; tests/marketer-invite.test.ts breaks if the format
 * changes on an upgrade.
 */
export async function sendMarketerInvite(user: {
  id: string;
  email: string;
  name: string;
  locale?: unknown;
}) {
  const token = randomBytes(24).toString("base64url");
  await prisma.verification.create({
    data: {
      id: randomBytes(16).toString("hex"),
      identifier: `reset-password:${token}`,
      value: user.id,
      expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
    },
  });
  const locale = user.locale === "EN" ? "en" : "id";
  const url = `${process.env.WEB_URL}/${locale}/reset-password?token=${token}&invite=1`;
  return sendEmail(authEmail("marketerInvite", user, url));
}

const HANDLE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A random handle for the marketer's /r/HANDLE link: 8 unambiguous characters, not already taken. */
export async function newHandle() {
  for (let i = 0; i < 5; i++) {
    const handle = [...randomBytes(8)].map((b) => HANDLE_ALPHABET[b & 31]).join("");
    if (!(await prisma.marketer.findUnique({ where: { handle } }))) return handle;
  }
  throw new Error("Could not find a free marketer handle"); // 32^8: practically unreachable
}
