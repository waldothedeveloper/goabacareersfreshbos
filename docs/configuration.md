# Configuration

Everything is optional. Business details (name, address, currency, tax numbers, invoice defaults) are set in the app under Settings, not here.

## Environment variables and secrets

Configuration comes from the Worker's environment: plain settings as
`bindings.text()` entries under `env` in `cloudflare.config.ts`, secrets with
`pnpm exec cf workers secrets update NAME --type secret_text`, and `.dev.vars` for
local development (`pnpm run dev`). Every variable is optional and is validated
on the first request; an invalid value fails with a clear error in the Worker
logs (`pnpm exec cf observability tail --worker freshbos`).

| Variable                                                          | Kind   | Purpose                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                         | var    | Public URL, e.g. `https://books.example.com`. Used for links in emails, share links and Stripe redirects                                                                                                                                                                                    |
| `ENVIRONMENT`                                                     | var    | `development` locally (relaxes origin checks, shows error details). Anything else is production                                                                                                                                                                                             |
| `ALLOWED_ORIGINS`                                                 | var    | Extra origins allowed to call the API with credentials (comma separated)                                                                                                                                                                                                                    |
| `APP_EVENTS_RETENTION_DAYS`                                       | var    | Days to keep the activity log. Default 365, `0` keeps it forever                                                                                                                                                                                                                            |
| `SETTINGS_ENCRYPTION_KEY`                                         | secret | 32+ characters. Encrypts secrets saved in Settings (SMTP password, API keys), live bank credentials and the FreshBooks import's client secret and tokens. Required to connect a bank through SimpleFIN or Plaid, and to connect FreshBooks in production                                    |
| `EMAIL_PROVIDER`                                                  | var    | `smtp` (default), `cloudflare`, `resend` or `postmark`. Overrides the choice in Settings → Email                                                                                                                                                                                            |
| `EMAIL_API_KEY`                                                   | secret | Resend API key or Postmark server token                                                                                                                                                                                                                                                     |
| `EMAIL_FROM` / `SMTP_FROM`                                        | var    | Sender address. Defaults to the business email in Settings                                                                                                                                                                                                                                  |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | secret | SMTP server. Can also be set in Settings → Email                                                                                                                                                                                                                                            |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                      | secret | Stripe Checkout ("Pay now") on the client portal, and charging saved cards for recurring invoices. Both are required, and Stripe must be switched on in Settings → Payments. Webhook: `/api/webhooks/stripe` (see [Stripe](#stripe) for the events). Can also be set in Settings → Payments |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`                                 | secret | Plaid bank feeds. Can also be set in Settings → Payments                                                                                                                                                                                                                                    |
| `PLAID_ENV`                                                       | var    | `sandbox` (default) or `production`                                                                                                                                                                                                                                                         |
| `PLAID_COUNTRY_CODES`                                             | var    | Countries for Plaid Link, comma separated (e.g. `US,CA`). Defaults to the business country                                                                                                                                                                                                  |
| `SIMPLEFIN_ALLOWED_HOSTS`                                         | var    | Hosts a SimpleFIN access URL may point at. Default `simplefin.org,*.simplefin.org`                                                                                                                                                                                                          |
| `FRESHBOS_ENCRYPTION_KEY`                                         | secret | Optional, 32+ characters. An older, separate key for bank credentials; when unset they use `SETTINGS_ENCRYPTION_KEY`                                                                                                                                                                        |
| `SETUP_TOKEN`                                                     | secret | 12+ characters. The first-run setup wizard asks for it. Without it, a deployed Worker asks for a one-time code printed to its log (`pnpm exec cf observability tail --worker freshbos`)                                                                                                     |
| `ADMIN_SEED_TOKEN`                                                | secret | 16+ characters. Enables `/api/admin/*`, used to load an imported database. Those endpoints don't exist without it                                                                                                                                                                           |

## Email

Choose a provider in Settings → Email (or with `EMAIL_PROVIDER`).

- **SMTP** works with almost any email provider (Gmail, Fastmail, Amazon SES,
  Mailgun, SendGrid, Postmark, Resend…). It runs on Workers through Cloudflare
  TCP sockets, on port 587 (STARTTLS) or 465 (TLS); Cloudflare blocks port 25.
- **Cloudflare Email Service** sends through the Worker's `EMAIL` binding, with
  no API key. Onboard your From address's domain in the Cloudflare dashboard
  under Email Service → Email Sending (it must use Cloudflare DNS). Sending to
  customers needs the Workers Paid plan.
- **Resend** or **Postmark** over their HTTP APIs, with `EMAIL_API_KEY` or the
  key entered in Settings.

Without any email configuration, sending is disabled and the app says so;
nothing is marked as sent.

## Stripe

Payments are recorded only from Stripe's signed webhook. In the Stripe
dashboard, add a webhook endpoint at `<APP_URL>/api/webhooks/stripe` and send it
these events:

| Event                                      | Used for                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `checkout.session.completed`               | "Pay now" payments, and saving the card of clients on automatic billing |
| `checkout.session.async_payment_succeeded` | "Pay now" payments that clear later (bank debits)                       |
| `payment_intent.succeeded`                 | Saved cards charged for recurring invoices                              |
| `payment_intent.payment_failed`            | A saved-card charge that failed after Stripe accepted it                |
| `payment_method.detached`                  | A saved card removed in Stripe, so Freshbos stops charging it           |
| `charge.refunded`                          | Refunds, including ones made in the Stripe dashboard                    |
| `refund.updated`                           | A refund that finishes, or fails, after it was started                  |

A standard secret key (`sk_live_…`) can do everything. With a restricted key
(`rk_live_…`), give it **Write** on Checkout Sessions, Customers,
PaymentIntents, PaymentMethods and Refunds. "Pay now" alone needs only Checkout
Sessions.

Owners and admins can refund a Stripe payment, in full or in part, from the
invoice's payments or the Payments list (**Refund**). The payment's amount drops
by what was refunded and the invoice goes back to Partially Paid, Sent or
Overdue, as in FreshBooks.

Saved cards stay in Stripe. Freshbos keeps Stripe's customer and card IDs, plus
the card brand, last 4 digits and expiry so you can see which card is on file.
See [docs/recurring-invoices.md](recurring-invoices.md#charging-a-saved-card-automatically).

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.
