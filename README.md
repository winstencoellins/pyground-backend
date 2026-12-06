# pyground-api

Backend for Pyground (Bun + Elysia). Full setup and deployment docs land with the deploy task.

```bash
bun install
bun run dev        # http://localhost:3001/health
bun run typecheck && bun run lint && bun run format:check
bun test                       # needs local Postgres running + migrated
```

## Local database

```bash
cp .env.example .env
docker compose up -d --wait   # Postgres 17 on localhost:5434 (set POSTGRES_PORT to change)
bun run db:generate           # Prisma client -> src/generated/prisma
bun run db:migrate            # apply migrations (local only; production uses db:deploy)
bun run db:seed               # admin from SEED_ADMIN_* + sample student (sample data skipped in production)
```

## Errors

Every error is `{ "error": { "code": "STABLE_CODE", "message": "for developers" } }`.
The web translates `code`; never show `message` to users. Base codes: `VALIDATION_ERROR`,
`INVALID_BODY`, `NOT_FOUND`, `RATE_LIMITED` (with `Retry-After`), `INTERNAL_ERROR`.

## Auth

Better Auth (email + password, email verification required) is served at `/api/auth/*`.
pyground-web proxies `/api/*` here, so `WEB_URL` is used as Better Auth's `baseURL` and trusted origin.
Without the Hostinger Mail API token, verification and reset links are printed to the console (never in production).
Protected routes use `{ auth: true }` (401 `UNAUTHORIZED`) or `{ admin: true }` (403 `FORBIDDEN`).

## API types package (`@winstencoellins/pyground-api-types`)

`src/app.ts` exports `type App` (the routes, without the error handler). `bun run types:build` writes
`types-package/dist/index.d.ts`: declarations only, no runtime code, and it fails if the contract
would need any module other than `elysia`. On every push to `main`, the "Publish API types" workflow
publishes it to GitHub Packages **if** `types-package/package.json` has a new version.

**When routes or response shapes change, bump `types-package/package.json` `version`** (minor for new
routes/fields, major for breaking changes) and note the version in the Notion task.

Consuming it from pyground-web:

```ini
# .npmrc (token needs read:packages; in CI use the workflow's GITHUB_TOKEN or a PAT secret)
@winstencoellins:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```ts
import { treaty } from "@elysiajs/eden";
import type { App } from "@winstencoellins/pyground-api-types";
const api = treaty<App>(process.env.API_URL!);
```

## Payments (DOKU Checkout)

Pyground's own payment page (pyground-web `/checkout`) shows the order, the promo code and a method picker.
`POST /api/payments/checkout` with `{ method, code? }` creates a PENDING `Order` (price from the pricing settings or
`ACCESS_PASS_PRICE_IDR`), creates a DOKU Checkout payment with that single method (so DOKU opens it straight away
instead of its own method list) and returns `{ redirectUrl, orderId }`. DOKU sends the buyer back to
`${WEB_URL}/payment/result?orderId=…`, which calls `POST /api/payments/orders/:orderId/sync`: owner-only, it asks
DOKU's Check Status API and applies the result through the same idempotent path as the notification, so access turns
on even if the notification is late. Methods: `PAYMENT_METHODS` in `src/modules/payments/doku.ts` (QRIS, BCA/Mandiri/
BRI/BNI/Permata VA, ShopeePay, OVO, DANA, card); each must be active for the merchant in DOKU's Back Office.
Paying again with the same method, price and code within the window resumes the open order.

Every DOKU request is signed (non-SNAP): `Signature: HMACSHA256=base64(HMAC-SHA256(DOKU_SECRET_KEY, lines))` over
`Client-Id`, `Request-Id`, `Request-Timestamp`, `Request-Target` (the path) and, with a body, `Digest`
(base64 SHA-256 of the exact body), joined by `\n`. Sandbox vs production is `DOKU_IS_PRODUCTION` plus the matching
keys (Back Office > Integrations > API Keys).

### Payment notifications

`POST /api/payments/doku/notification` (read as raw text):

1. Verifies DOKU's signature with Request-Target = this path and the Digest of the raw body (401 otherwise).
2. Applies `transaction.status`: `SUCCESS` -> in one transaction: order `PAID` (only if it wasn't already) and
   `accessUntil = max(now, accessUntil) + 30 days`. Duplicates/retries are no-ops. `PENDING`/`REDIRECT` -> PENDING,
   `FAILED` -> FAILED, `EXPIRED`/`TIMEOUT` -> EXPIRED, `REFUNDED` -> REFUNDED. Nothing but a refund changes a PAID
   order. Amount mismatches are refused. Unknown orders get 200.

**Notification URL** (DOKU Back Office > Settings > Payment Settings, per channel; sandbox and production are
separate): `https://<your-api-domain>/api/payments/doku/notification`. DOKU can't reach localhost; test notifications
against staging, or use the result page's sync locally.

**Testing in sandbox:** pay on `/checkout`, then complete the payment in DOKU's simulator
(`https://sandbox.doku.com/integration/simulator/`, QRIS: `https://sandbox.doku.com/qris-simulator/`) and watch the
API log `[doku] PYG-…: SUCCESS -> paid`.

## Marketer codes (freelance marketing)

- A marketer is an ordinary user with a row in `marketers` (handle, per-marketer code secret, active flag,
  bank details for payouts). No separate role, so marketers can study like everyone else.
- Their code is `HANDLE-XXXXX`. `XXXXX` is derived from their secret and the Asia/Jakarta date
  (`src/modules/marketing/codes.ts`), so it changes every day at 00:00 WIB with nothing stored or scheduled.
  Yesterday's code still works until 06:00 WIB; codes from the last 30 days are reported as expired.
  Replacing a marketer's secret revokes all their codes; deactivating them stops the codes too.
- The buyer's discount is the same for every marketer: `MARKETING_DISCOUNT_PERCENT` (default 10).
- Commission (`commissions` table, `src/modules/marketing/commissions.ts`), one row per paid order: the
  student's first payment earns `MARKETING_COMMISSION_PERCENT` (default 30; admins can change it at
  /admin/pricing), their renewals in the next 6 months earn the marketer's tier rate
  (`COMMISSION_RENEWAL_{STARTER,SILVER,GOLD}_PERCENT`, 15/20/25). The rate used is stored on the row, so
  rate changes never alter past commission. Deactivated marketers earn nothing new. Amounts round down.
  Invalid values stop the API from starting in production.
- Commission status: `PENDING` (held `COMMISSION_HOLD_DAYS`, default 7) → `PAYABLE` (the
  release-commissions cron) → `PAID` (in a `payouts` row, manual bank transfer), or `VOID` on refund.
  Marketers, their commissions and payouts use `onDelete: Restrict` so history is never lost.
- Payouts (`src/modules/marketing/payouts.ts`): on the 5th the marketer-statements cron emails each marketer last
  month's statement. Balances of at least `PAYOUT_MINIMUM_IDR` (default 50.000) are due; smaller ones roll over.
  An admin transfers the net amount and records it at /admin/marketers/:id: each payout stores gross, tax withheld
  (`PAYOUT_TAX_PERCENT`, 0 until the accountant confirms), net, the bank reference, date and admin.
- Bank details and NIK/NPWP are AES-256-GCM encrypted in `marketers.payout_details` with `DATA_ENCRYPTION_KEY`
  (`src/lib/sealed.ts`). Shown in full only to the marketer and on the admin detail page; masked in lists.
- Tiers (`src/modules/marketing/tiers.ts`): Starter, Silver (`TIER_SILVER_ACTIVE_STUDENTS`, 10) and Gold
  (`TIER_GOLD_ACTIVE_STUDENTS`, 30) by active paying referred students; the marketer-tiers cron recalculates them
  daily, and the tier at payment time sets the renewal rate. An admin can pin a tier with a reason (`tierNote`).
  Gold marketers who opt in are listed by `GET /api/referrals/partners`.
- Bonuses: a marketer's first paid sale (`BONUS_FIRST_SALE_IDR`) and `BONUS_MONTHLY_TARGET_SALES` first payments
  in a Jakarta month (`BONUS_MONTHLY_TARGET_IDR`) each create one `BONUS` commission row, held and paid out
  like any commission.

## Emails (Hostinger Mail API + React Email)

Templates live in `src/emails/` (copy for both languages in `i18n.ts`, shared layout and
footer). Each email goes out in the recipient's `User.locale`:

| Email                                                   | Sent when                                         |
| ------------------------------------------------------- | ------------------------------------------------- |
| Verification                                            | sign-up, and unverified sign-in attempts          |
| Password reset                                          | `POST /api/auth/request-password-reset`           |
| Payment receipt ("Payments are processed through DOKU") | the webhook flips an order to PAID (exactly once) |

Set `HOSTINGER_MAIL_API_TOKEN` (Agentic Mail > API access), `HOSTINGER_MAILBOX_ID` (the sending mailbox's
resource ID from `GET https://api.mail.hostinger.com/api/v1/me`) and `EMAIL_FROM_NAME`. Without them,
development prints each email to the console; production logs only that it wasn't sent.
Sending never throws, so auth and payments keep working if the mail API is down.

## Security

- **Startup check (production):** the API refuses to boot if `BETTER_AUTH_SECRET` is under 32 chars,
  `WEB_URL` isn't https (localhost allowed for DEV), or `TRUSTED_PROXY_HOPS` is outside 1–5.
  Missing mail/DOKU keys only warn.
- **Headers on every response:** `no-store`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `CSP: default-src 'none'` (JSON only; the page CSP for Pyodide belongs to pyground-web).
- **Limits:** 1 MB request bodies; per-IP rate limits on auth, checkout, webhook, progress and quiz.
- **No account enumeration:** sign-up with an existing email and password reset for an unknown email
  answer exactly like the normal case. Foreign `redirectTo` / `Origin` are refused.
- **Shutdown:** SIGTERM finishes in-flight requests, then exits 0.
- `bun audit` is clean (`effect` is pinned to a patched 3.x via `overrides` until Prisma bumps it).

## Cron jobs

All run as separate Railway cron services from the same image (schedules are UTC):

| Service             | Command                            | Schedule                      |
| ------------------- | ---------------------------------- | ----------------------------- |
| Expiry reminders    | `bun run cron:reminders`           | `0 1 * * *` (08:00 WIB)       |
| Database backup     | `bun run cron:backup`              | e.g. `0 20 * * *` (03:00 WIB) |
| Expire orders       | `bun run cron:expire-orders`       | `15 * * * *` (hourly)         |
| Release commissions | `bun run cron:release-commissions` | `45 * * * *` (hourly)         |
| Marketer statements | `bun run cron:marketer-statements` | `0 1 5 * *` (5th, 08:00 WIB)  |
| Marketer tiers      | `bun run cron:marketer-tiers`      | `30 17 * * *` (00:30 WIB)     |

**Reminders** email STUDENTs with a verified email whose pass ends in 3 days or today (Asia/Jakarta
calendar), in their language. Each `(user, kind, accessUntil)` is recorded in `reminder_emails`, so
re-runs never double-send and a renewal re-arms them. Undelivered emails (mail API down or no token) are
released for the next run and make the job exit non-zero.

**Expire orders** settles `PENDING` orders older than the payment window (24 h, sent to DOKU as
`payment_due_date`, plus 1 h of slack). Each is checked with DOKU Check Status first: paid -> `PAID` + access +
receipt (a missed notification), no transaction (payment page never used) -> `EXPIRED`, still pending -> left
for DOKU's own expire notification. Exits non-zero if DOKU was unreachable; the next run retries.

**Backups** run `pg_dump --format=custom` (credentials passed as `PG*` env vars, never argv) and upload
`pyground/YYYY/MM/pyground-YYYYMMDD-HHMMSSZ.dump` to the bucket. `pg_dump` must match the server's
major version (Postgres 17 locally). Set a lifecycle rule on the bucket to expire old dumps.
Restore: `pg_restore --clean --no-owner -d "$DATABASE_PUBLIC_URL" pyground-….dump`.

## Environments: DEV → staging → production

|           | DEV (local)                                  | Staging (Railway)                    | Production (Railway)             |
| --------- | -------------------------------------------- | ------------------------------------ | -------------------------------- |
| Runs      | `docker compose --profile app up -d --build` | Railway environment `staging`        | Railway environment `production` |
| Database  | `pyground_dev` in the compose Postgres       | its own Railway Postgres             | its own Railway Postgres         |
| DOKU      | sandbox                                      | sandbox (`DOKU_IS_PRODUCTION=false`) | production keys (`true`)         |
| `WEB_URL` | `http://localhost:3000`                      | staging web URL                      | production web URL               |

Promote only what passed the previous stage: DEV runs the exact production image (same Dockerfile,
`NODE_ENV=production`, pre-deploy migration, health check, cron commands), so if it works in DEV it
deploys the same way on Railway.

### DEV (local, production image)

```bash
cp .env.example .env                                  # DOKU sandbox / Hostinger mail keys are read from here
docker compose --profile app up -d --build --wait    # migrate (pre-deploy) -> api on http://localhost:3002
docker compose --profile app run --rm api bun run db:seed   # admin from SEED_ADMIN_* (no sample data: NODE_ENV=production)
docker compose --profile app run --rm reminders      # cron: expiry reminders
docker compose --profile app run --rm backup         # cron: needs BACKUP_S3_* in .env
docker compose --profile app run --rm expire-orders  # cron: settles stale PENDING orders
docker compose --profile app run --rm release-commissions  # cron: held commission -> PAYABLE
docker compose --profile app run --rm marketer-statements  # cron: last month's statement emails
docker compose --profile app run --rm marketer-tiers  # cron: recalculates marketer tiers
docker compose --profile app down                    # stop (data stays in the volume)
```

## Deployment (Railway)

One Railway project with environments `staging` and `production`. Each environment has:

| Service                             | Source                    | Config file (Settings → Config-as-code)                                                                                       |
| ----------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Postgres                            | Railway Postgres template | —                                                                                                                             |
| `pyground-api`                      | this repo                 | `railway.json`: Dockerfile build, pre-deploy `bunx --bun prisma migrate deploy` (never `migrate dev`), health check `/health` |
| `pyground-cron-reminders`           | this repo                 | `railway.cron-reminders.json`: `bun run cron:reminders` at `0 1 * * *` (08:00 WIB)                                            |
| `pyground-cron-backup`              | this repo                 | `railway.cron-backup.json`: `bun run cron:backup` at `0 20 * * *` (03:00 WIB)                                                 |
| `pyground-cron-expire-orders`       | this repo                 | `railway.cron-expire-orders.json`: `bun run cron:expire-orders` at `15 * * * *` (hourly)                                      |
| `pyground-cron-release-commissions` | this repo                 | `railway.cron-release-commissions.json`: `bun run cron:release-commissions` at `45 * * * *` (hourly)                          |
| `pyground-cron-marketer-statements` | this repo                 | `railway.cron-marketer-statements.json`: `bun run cron:marketer-statements` at `0 1 5 * *` (5th, 08:00 WIB)                   |
| `pyground-cron-marketer-tiers`      | this repo                 | `railway.cron-marketer-tiers.json`: `bun run cron:marketer-tiers` at `30 17 * * *` (00:30 WIB)                                |
| `pyground-web`                      | pyground-frontend repo    | proxies `/api/*` to `pyground-api` over the private network                                                                   |

**Variables** (set per environment; see `.env.example` for all of them):

- All backend services: `DATABASE_URL=${{Postgres.DATABASE_URL}}` (private network), `WEB_URL`,
  `BETTER_AUTH_SECRET` (`openssl rand -base64 32`, different per environment), `HOSTINGER_MAIL_API_TOKEN`, `HOSTINGER_MAILBOX_ID`, `EMAIL_FROM_NAME`.
- `pyground-api`: `DOKU_CLIENT_ID`, `DOKU_SECRET_KEY`, `DOKU_IS_PRODUCTION`, `ACCESS_PASS_PRICE_IDR`,
  `TRUSTED_PROXY_HOPS`, optional `COOKIE_DOMAIN`. Railway sets `PORT`; the API listens on `::`.
- `pyground-cron-backup`: `BACKUP_S3_*`.
- `pyground-cron-expire-orders`: `DOKU_CLIENT_ID`, `DOKU_SECRET_KEY`, `DOKU_IS_PRODUCTION`, `ACCESS_PASS_PRICE_IDR`
  (same values as `pyground-api`). It and `pyground-api` also need the `MARKETING_*` and `COMMISSION_*` values
  (a payment confirmed there records commission). `pyground-api` and `pyground-cron-marketer-statements` need
  `DATA_ENCRYPTION_KEY` (the same value) and the `PAYOUT_*` values.
- `DATABASE_PUBLIC_URL` is only for running migrations or restores from your machine:
  `DATABASE_URL="$DATABASE_PUBLIC_URL" bun run db:deploy`.

After the first deploy of an environment: seed the admin once (`railway run --service pyground-api bun run db:seed`
with `SEED_ADMIN_EMAIL`/`SEED_ADMIN_PASSWORD`), then set the DOKU Notification URL in that environment's
Back Office (sandbox for staging, production for production) to `https://<api-domain>/api/payments/doku/notification`.

The image pins Bun 1.4.4 (CI uses the same). Bun 1.3.x can't load react-dom's production server build, which
breaks every email when `NODE_ENV=production`; `tests/emails.test.ts` guards this.
