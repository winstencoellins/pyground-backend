// Verification, password reset and the marketer invite share one shape: heading, greeting, text, button, raw link.
import { Button, Link, Section, Text } from "@react-email/components";
import { buttonStyle, colors, Layout, mono } from "./components/Layout";
import { copy, fill, type EmailLocale } from "./i18n";

export function ActionEmail(props: {
  kind: "verification" | "passwordReset" | "marketerInvite";
  locale: EmailLocale;
  name: string;
  url: string;
}) {
  const c = copy[props.kind];
  const l = props.locale;
  return (
    <Layout locale={l} preview={c.preview[l]} heading={c.heading[l]} ignoreNote>
      <Text style={{ margin: "0 0 12px" }}>{fill(c.greeting[l], { name: props.name })}</Text>
      <Text style={{ margin: "0 0 24px" }}>{c.body[l]}</Text>
      <Button href={props.url} style={buttonStyle}>
        {c.button[l]}
      </Button>
      {/* New learners see the program they'll write first: the course in one line. */}
      {"codeCaption" in c ? (
        <FirstProgram name={props.name} hello={c.codeHello[l]} caption={c.codeCaption[l]} />
      ) : null}
      {"signedOut" in c ? (
        <Text style={{ color: colors.muted, fontSize: 13, margin: "24px 0 0" }}>
          {c.signedOut[l]}
        </Text>
      ) : null}
      <Text style={{ color: colors.muted, fontSize: 13, lineHeight: "20px", margin: "24px 0 0" }}>
        {c.fallback[l]}{" "}
        <Link href={props.url} style={{ color: colors.primary, wordBreak: "break-all" }}>
          {props.url}
        </Link>
      </Text>
    </Layout>
  );
}

function FirstProgram({ name, hello, caption }: { name: string; hello: string; caption: string }) {
  // Quotes inside the name would break the Python string; drop them rather than escape.
  const who = name.replace(/["\\]/g, "").trim() || "Pyground";
  return (
    <Section style={{ margin: "28px 0 0" }}>
      <Section
        style={{
          backgroundColor: colors.ink,
          borderRadius: 16,
          padding: "16px 20px",
          fontFamily: mono,
          fontSize: 14,
          lineHeight: "22px",
        }}
      >
        <Text style={{ color: colors.inkMuted, fontFamily: mono, fontSize: 12, margin: "0 0 8px" }}>
          main.py
        </Text>
        <Text style={{ color: colors.inkText, fontFamily: mono, fontSize: 14, margin: 0 }}>
          <span style={{ color: colors.accent }}>print</span>(&quot;{hello}, {who}!&quot;)
        </Text>
        <Text style={{ color: "#ffffff", fontFamily: mono, fontSize: 14, margin: "10px 0 0" }}>
          <span style={{ color: colors.inkMuted }}>&gt;</span> {hello}, {who}!
        </Text>
      </Section>
      <Text style={{ color: colors.muted, fontSize: 13, margin: "10px 0 0" }}>{caption}</Text>
    </Section>
  );
}
