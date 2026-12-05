import { Button, Column, Row, Text } from "@react-email/components";
import { buttonStyle, colors, Layout, Panel } from "./components/Layout";
import { copy, fill, formatDate, formatRupiah, type EmailLocale } from "./i18n";

export type ReceiptProps = {
  locale: EmailLocale;
  name: string;
  orderId: string;
  amount: number;
  paidAt: Date;
  paymentType: string | null;
  accessUntil: Date;
  lessonsUrl: string;
};

const METHODS: Record<string, string> = {
  qris: "QRIS",
  gopay: "GoPay",
  shopeepay: "ShopeePay",
  bank_transfer: "Virtual Account",
  echannel: "Mandiri Bill",
  credit_card: "Credit card",
};

export function PaymentReceipt(p: ReceiptProps) {
  const c = copy.receipt;
  const l = p.locale;
  const rows: [string, string][] = [
    [c.item[l], c.itemName[l]],
    [c.orderId[l], p.orderId],
    [c.paidAt[l], formatDate(p.paidAt, l)],
    [c.method[l], p.paymentType ? (METHODS[p.paymentType] ?? p.paymentType) : "-"],
    [c.accessUntil[l], formatDate(p.accessUntil, l)],
  ];
  const cell = {
    fontSize: 14,
    lineHeight: "20px",
    padding: "7px 0",
    verticalAlign: "top",
  } as const;
  return (
    <Layout
      locale={l}
      preview={fill(c.preview[l], { accessUntil: formatDate(p.accessUntil, l) })}
      heading={c.heading[l]}
    >
      <Text style={{ margin: "0 0 12px" }}>{fill(c.greeting[l], { name: p.name })}</Text>
      <Text style={{ margin: 0 }}>{c.body[l]}</Text>
      <Panel>
        {/* The total first and big: it's what people check a receipt for. */}
        <Row>
          <Column>
            <Text style={{ color: colors.muted, fontSize: 13, margin: 0 }}>{c.total[l]}</Text>
            <Text
              style={{
                fontSize: 28,
                lineHeight: "34px",
                fontWeight: 700,
                letterSpacing: "-0.02em",
                margin: 0,
              }}
            >
              {formatRupiah(p.amount)}
            </Text>
          </Column>
          <Column align="right" style={{ verticalAlign: "top" }}>
            <span
              style={{
                display: "inline-block",
                backgroundColor: "#dcfce7",
                color: "#166534",
                borderRadius: 999,
                padding: "4px 12px",
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              {c.paid[l]}
            </span>
          </Column>
        </Row>
        <div style={{ borderTop: `1px solid ${colors.line}`, margin: "14px 0 6px" }} />
        {rows.map(([label, value]) => (
          <Row key={label}>
            <Column
              style={{ ...cell, color: colors.muted, fontSize: 13, width: "42%", paddingRight: 12 }}
            >
              {label}
            </Column>
            <Column style={{ ...cell, wordBreak: "break-word" }}>{value}</Column>
          </Row>
        ))}
      </Panel>
      <Button href={p.lessonsUrl} style={buttonStyle}>
        {c.button[l]}
      </Button>
      <Text style={{ color: colors.muted, fontSize: 13, margin: "24px 0 0" }}>
        {c.processedBy[l]}
      </Text>
    </Layout>
  );
}
