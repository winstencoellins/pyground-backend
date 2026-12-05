import { Button, Column, Row, Text } from "@react-email/components";
import { buttonStyle, colors, Layout, Panel } from "./components/Layout";
import { copy, fill, formatRupiah, type EmailLocale } from "./i18n";

export type StatementProps = {
  locale: EmailLocale;
  name: string;
  month: string; // "November 2026"
  earned: number;
  students: number;
  paidOut: number;
  held: number;
  payable: number;
  payout: { due: boolean; net: number; tax: number; minimum: number };
  hasBank: boolean;
  portalUrl: string;
};

export function StatementEmail(p: StatementProps) {
  const c = copy.statement;
  const l = p.locale;
  const rows: [string, string][] = [
    [c.earned[l], formatRupiah(p.earned)],
    [c.students[l], String(p.students)],
    [c.paidOut[l], formatRupiah(p.paidOut)],
    [c.held[l], formatRupiah(p.held)],
  ];
  const cell = { fontSize: 14, lineHeight: "20px", padding: "7px 0" } as const;
  const minimum = formatRupiah(p.payout.minimum);
  return (
    <Layout
      locale={l}
      preview={fill(c.preview[l], { month: p.month })}
      heading={fill(c.heading[l], { month: p.month })}
    >
      <Text style={{ margin: "0 0 12px" }}>{fill(c.greeting[l], { name: p.name })}</Text>
      <Text style={{ margin: 0 }}>{c.body[l]}</Text>
      <Panel>
        <Text style={{ color: colors.muted, fontSize: 13, margin: 0 }}>{c.payable[l]}</Text>
        <Text style={{ fontSize: 28, lineHeight: "34px", fontWeight: 700, margin: 0 }}>
          {formatRupiah(p.payable)}
        </Text>
        <div style={{ borderTop: `1px solid ${colors.line}`, margin: "14px 0 6px" }} />
        {rows.map(([label, value]) => (
          <Row key={label}>
            <Column style={{ ...cell, color: colors.muted, fontSize: 13, width: "60%" }}>
              {label}
            </Column>
            <Column align="right" style={cell}>
              {value}
            </Column>
          </Row>
        ))}
      </Panel>
      <Text style={{ margin: "0 0 16px" }}>
        {p.payout.due
          ? fill(c.due[l], { minimum, net: formatRupiah(p.payout.net) }) +
            (p.payout.tax ? ` ${fill(c.tax[l], { tax: formatRupiah(p.payout.tax) })}` : "")
          : fill(c.rollover[l], { minimum })}
      </Text>
      {!p.hasBank && <Text style={{ margin: "0 0 16px", fontWeight: 700 }}>{c.noBank[l]}</Text>}
      <Button href={p.portalUrl} style={buttonStyle}>
        {c.button[l]}
      </Button>
    </Layout>
  );
}
