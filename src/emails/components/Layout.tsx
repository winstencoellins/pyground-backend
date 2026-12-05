import {
  Body,
  Column,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Row,
  Section,
  Text,
} from "@react-email/components";
import type { CSSProperties, ReactNode } from "react";
import { copy, type EmailLocale } from "../i18n";

/** The web app's palette (pyground-frontend globals.css), so emails look like the product. */
export const colors = {
  primary: "#0f766e",
  ink: "#0a1f1c",
  inkText: "#d7f0ea",
  inkMuted: "#8fb3ab",
  accent: "#bef264",
  text: "#0f172a",
  muted: "#556070",
  line: "#e2e8f0",
  page: "#eef3f1",
  tint: "#f0f7f5",
};

// Plus Jakarta Sans where it's installed; mail clients that block web fonts fall back to the system face.
const sans =
  "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
export const mono = "'JetBrains Mono', SFMono-Regular, Menlo, Consolas, 'Courier New', monospace";

export function Layout(props: {
  locale: EmailLocale;
  preview: string;
  heading: string;
  children: ReactNode;
  ignoreNote?: boolean;
}) {
  const { locale } = props;
  return (
    <Html lang={locale}>
      <Head>
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />
      </Head>
      <Preview>{props.preview}</Preview>
      <Body
        style={{ backgroundColor: colors.page, fontFamily: sans, margin: 0, padding: "24px 12px" }}
      >
        <Container style={{ maxWidth: 560, margin: "0 auto" }}>
          {/* Ink header with the "py" mark, like the app's auth panel. Solid color first for Outlook. */}
          <Section
            style={{
              backgroundColor: colors.ink,
              backgroundImage: "linear-gradient(160deg, #0a1f1c 0%, #0f5f58 60%, #3f6212 100%)",
              borderRadius: "20px 20px 0 0",
              padding: "22px 24px",
            }}
          >
            <Row>
              <Column style={{ width: 36 }}>
                <div
                  style={{
                    width: 32,
                    height: 32,
                    lineHeight: "32px",
                    borderRadius: 16,
                    backgroundColor: "#ffffff",
                    color: colors.ink,
                    fontFamily: mono,
                    fontSize: 12,
                    fontWeight: 700,
                    textAlign: "center",
                  }}
                >
                  py
                </div>
              </Column>
              <Column style={{ paddingLeft: 10 }}>
                <Text style={{ color: "#ffffff", fontSize: 18, fontWeight: 700, margin: 0 }}>
                  Pyground
                </Text>
              </Column>
            </Row>
            <Text
              style={{
                color: colors.inkMuted,
                fontSize: 13,
                lineHeight: "20px",
                margin: "14px 0 0",
              }}
            >
              {copy.layout.tagline[locale]}
            </Text>
          </Section>

          <Section
            style={{
              backgroundColor: "#ffffff",
              padding: "28px 24px 24px",
              color: colors.text,
              fontSize: 15,
              lineHeight: "25px",
            }}
          >
            <Heading
              as="h1"
              style={{
                fontSize: 26,
                lineHeight: "32px",
                fontWeight: 700,
                letterSpacing: "-0.02em",
                margin: "0 0 16px",
              }}
            >
              {props.heading}
            </Heading>
            {props.children}
          </Section>

          <Section
            style={{
              backgroundColor: "#ffffff",
              borderTop: `1px solid ${colors.line}`,
              borderRadius: "0 0 20px 20px",
              padding: "18px 24px 22px",
            }}
          >
            {props.ignoreNote ? (
              <Text
                style={{ color: colors.muted, fontSize: 12, lineHeight: "18px", margin: "0 0 8px" }}
              >
                {copy.layout.ignore[locale]}
              </Text>
            ) : null}
            <Text style={{ color: colors.muted, fontSize: 12, lineHeight: "18px", margin: 0 }}>
              Pyground · {copy.layout.supportedBy[locale]}
            </Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

/** Pill button, the same shape as the app's primary buttons. */
export const buttonStyle: CSSProperties = {
  backgroundColor: colors.primary,
  color: "#ffffff",
  borderRadius: 999,
  padding: "14px 28px",
  fontSize: 15,
  fontWeight: 700,
  textDecoration: "none",
  display: "inline-block",
};

/** A tinted box for the facts that matter (receipt rows, an end date). */
export function Panel({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <Section
      style={{
        backgroundColor: colors.tint,
        border: `1px solid ${colors.line}`,
        borderRadius: 16,
        padding: "16px 20px",
        margin: "20px 0 24px",
        ...style,
      }}
    >
      {children}
    </Section>
  );
}
