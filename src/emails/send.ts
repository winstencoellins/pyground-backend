import { render } from "@react-email/render";
import type { ReactElement } from "react";

export type Mail = { to: string; subject: string; react: ReactElement; locale: string };

export const HOSTINGER_MAIL_API = "https://api.mail.hostinger.com/api/v1";

/**
 * Sends through the Hostinger Mail API, from the mailbox HOSTINGER_MAILBOX_ID (its resource ID from
 * GET /api/v1/me), shown as EMAIL_FROM_NAME. Without HOSTINGER_MAIL_API_TOKEN or the mailbox: development
 * prints the email (so links can be clicked locally); production logs only that it wasn't sent, never the
 * content or recipient. Never throws: callers (auth hooks, webhook) must not fail because email is down.
 */
export async function sendEmail(mail: Mail): Promise<boolean> {
  const text = await render(mail.react, { plainText: true });
  const token = process.env.HOSTINGER_MAIL_API_TOKEN;
  const mailbox = process.env.HOSTINGER_MAILBOX_ID;
  if (!token || !mailbox) {
    if (process.env.NODE_ENV === "production") {
      console.warn(
        `[email] "${mail.subject}" not sent: HOSTINGER_MAIL_API_TOKEN or HOSTINGER_MAILBOX_ID is not set`,
      );
    } else {
      console.info(`[email] (${mail.locale}) "${mail.subject}" to ${mail.to}\n${text}`);
    }
    return false;
  }
  try {
    const res = await fetch(`${HOSTINGER_MAIL_API}/mailboxes/${encodeURIComponent(mailbox)}/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        to: [mail.to],
        displayName: process.env.EMAIL_FROM_NAME || "Pyground",
        subject: mail.subject,
        html: await render(mail.react),
        text,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    // 204 No Content on success; errors carry { error, code }.
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
      throw new Error(`${res.status} ${body.code ?? ""} ${body.error ?? ""}`.trim());
    }
    return true;
  } catch (err) {
    console.error(`[email] "${mail.subject}" failed:`, (err as Error).message);
    return false;
  }
}
