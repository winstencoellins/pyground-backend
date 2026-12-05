import { ActionEmail } from "./ActionEmail";
import { ExpiryEmail } from "./ExpiryEmail";
import { copy, emailLocale, fill } from "./i18n";
import { PaymentReceipt, type ReceiptProps } from "./PaymentReceipt";
import type { Mail } from "./send";
import { StatementEmail, type StatementProps } from "./StatementEmail";

type Recipient = { email: string; name: string; locale?: unknown };

export function authEmail(
  kind: "verification" | "passwordReset" | "marketerInvite",
  user: Recipient,
  url: string,
): Mail {
  const locale = emailLocale(user);
  return {
    to: user.email,
    locale,
    subject: copy[kind].subject[locale],
    react: <ActionEmail kind={kind} locale={locale} name={user.name} url={url} />,
  };
}

export function receiptEmail(
  user: Recipient,
  order: Omit<ReceiptProps, "locale" | "name" | "lessonsUrl">,
): Mail {
  const locale = emailLocale(user);
  return {
    to: user.email,
    locale,
    subject: fill(copy.receipt.subject[locale], { orderId: order.orderId }),
    react: (
      <PaymentReceipt
        {...order}
        locale={locale}
        name={user.name}
        lessonsUrl={`${process.env.WEB_URL}/lessons`}
      />
    ),
  };
}

export function expiryEmail(
  kind: "expiresSoon" | "expiresToday",
  user: Recipient,
  accessUntil: Date,
): Mail {
  const locale = emailLocale(user);
  return {
    to: user.email,
    locale,
    subject: copy[kind].subject[locale],
    react: (
      <ExpiryEmail
        kind={kind}
        locale={locale}
        name={user.name}
        accessUntil={accessUntil}
        renewUrl={`${process.env.WEB_URL}/billing`}
      />
    ),
  };
}

export function statementEmail(
  user: Recipient,
  statement: Omit<StatementProps, "locale" | "name" | "portalUrl" | "month">,
  month: Date, // any instant inside the month, shown in Jakarta time
): Mail {
  const locale = emailLocale(user);
  const label = new Intl.DateTimeFormat(locale === "id" ? "id-ID" : "en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  }).format(month);
  return {
    to: user.email,
    locale,
    subject: fill(copy.statement.subject[locale], { month: label }),
    react: (
      <StatementEmail
        {...statement}
        locale={locale}
        name={user.name}
        month={label}
        portalUrl={`${process.env.WEB_URL}/marketer`}
      />
    ),
  };
}
