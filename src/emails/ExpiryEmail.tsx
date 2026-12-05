import { Button, Text } from "@react-email/components";
import { buttonStyle, colors, Layout, Panel } from "./components/Layout";
import { copy, fill, formatDate, type EmailLocale } from "./i18n";

export function ExpiryEmail(props: {
  kind: "expiresSoon" | "expiresToday";
  locale: EmailLocale;
  name: string;
  accessUntil: Date;
  renewUrl: string;
}) {
  const c = copy[props.kind];
  const l = props.locale;
  const until = formatDate(props.accessUntil, l);
  return (
    <Layout locale={l} preview={c.preview[l]} heading={c.heading[l]}>
      <Text style={{ margin: "0 0 12px" }}>{fill(c.greeting[l], { name: props.name })}</Text>
      <Text style={{ margin: 0 }}>{fill(c.body[l], { accessUntil: until })}</Text>
      <Panel>
        <Text style={{ color: colors.muted, fontSize: 13, margin: 0 }}>{c.endsOn[l]}</Text>
        <Text style={{ fontSize: 20, lineHeight: "28px", fontWeight: 700, margin: "2px 0 0" }}>
          {until}
        </Text>
      </Panel>
      <Button href={props.renewUrl} style={buttonStyle}>
        {c.button[l]}
      </Button>
      <Text style={{ color: colors.muted, fontSize: 13, lineHeight: "20px", margin: "24px 0 0" }}>
        {c.note[l]}
      </Text>
    </Layout>
  );
}
