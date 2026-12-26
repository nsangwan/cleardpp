# ClearDPP — EU Battery Passport Edition

[ClearDPP](https://cleardpp.pistacks.com) · [Berlin sample](https://cleardpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001) · [Developer docs](https://cleardpp.pistacks.com/docs)

Run with Node 22.15.0 and npm. Use `npm ci`, `npm run types`, `npm run typecheck`, `npm test`, then `npm run dev` on port 5101. Use `npx wrangler deploy` to publish the Worker. The AI binding accesses Cloudflare even in local development. Tests use the local extractor only.

## Data flow

Start with [template.csv](public/template.csv) and retain leading zeros. POST a row as JSON to `/api/verify` before publishing. POST to `/api/compile` to publish the public projection permanently and receive the two private Bearer tokens once. Store these securely. The demo pairs are reserved and expose fictional data in every tier. Identifiers are first-come, first-served. ClearDPP does not establish ownership of GS1 prefixes or validate documentary evidence.

The public-registry Durable Object stores records and hashed tokens in SQLite, enforces per-network free quotas and uses a private signing key for single-use invitations. POST a row to `/api/invite` and share only the returned URL. GET `/api/v1/supplier/{token}` with the receipt as a Bearer token to collect the result within seven days.

Pro can use a Worker secret named PRO_KEY or Polar validation via POLAR_ORGANIZATION_ID and POLAR_BENEFIT_ID. The default activation link opens email. Pro accepts a rows array with up to 50 entries per request. Monthly allowances follow UTC.

## Technical profile

[Article 77 and Annex XIII](https://eur-lex.europa.eu/eli/reg/2023/1542/oj/eng) define the statutory scope and data requirements. The 26 checks are application rules. The JSON-LD vocabulary and [Registry](https://eur-lex.europa.eu/eli/reg_impl/2026/1778/oj/eng) envelope are implementation profiles for review. There is no automatic EU filing. Check the applicable EU interface, material-specific exemptions and label readability before use. The checker accepts both batch-first and serial-first paths. ClearDPP publishes the requested serial-first route.

For MCP use Streamable HTTP at https://cleardpp.pistacks.com/mcp. The compile tool publishes data. The scope and URL tools are read-only. On each stateless request, pass the client name in `params._meta.clientInfo.name` or the `MCP-Client-Name` header. Discovery and tool attempts use allowlisted names. Unrecognized labels become `unknown`. Invalid resolvers return MCP `-32602` or HTTP 400 on `/api/check-url`, `/api/verify` and `/api/compile` with a `repairHint`. Use HTTPS without credentials or omit the passport link to generate it.

## Polar fulfillment

1. Confirm the live ClearDPP Pro product grants the License Keys benefit identified by `POLAR_BENEFIT_ID` under `POLAR_ORGANIZATION_ID`. Polar issues the key. Customers use it as their bearer credential.
2. In the live Polar organization, open **Settings → Webhooks → Add Endpoint**. Use `https://cleardpp.pistacks.com/api/webhooks/polar`, **Raw** format, API version **2026-10**, and select `benefit_grant.created`, `benefit_grant.updated`, `benefit_grant.cycled`, `benefit_grant.revoked`, `order.paid`, and `order.refunded`. Save the endpoint.
3. Run `npx wrangler secret put POLAR_WEBHOOK_SECRET` in this repository and paste the endpoint signing secret at the hidden prompt. Keep it out of source control and command arguments.
4. Redeliver a matching grant from the endpoint delivery history and confirm HTTP 200. Verify the corresponding key through POST /api/license with a bearer header and an empty JSON object. Check revocation with a controlled test license.

The Worker verifies Standard Webhooks signatures within five minutes and accepts up to 256 KiB. The polar-licenses instance of DPP_DO stores license and related order/subscription IDs, event times and revocation/refund state. Duplicate and older events cannot reverse a newer decision. Unrelated events are acknowledged and ignored. Every Polar key still requires live validation, including keys issued before the webhook was configured.

For positive first purchases, the license ledger commits the order and pending `checkout_paid` together. Ops failures return 503. Polar redelivery and the recovery alarm share one in-flight send per order. A successful response clears the pending row. Each delivery sends the same `Idempotency-Key` (`cleardpp:checkout_paid:` plus the SHA-256 hex digest of the order ID), so Ops can deduplicate retries after a lost acknowledgement within its 30-day window.

The checkout return URL only directs buyers to license activation. A checkout ID alone cannot authenticate a buyer. Use the license key from Polar to activate Pro in the current tab.

POST `/api/v1/entitlement` with Authorization Bearer and no body or an empty JSON object. It returns only `{"pro":true}` or `{"pro":false}`. The same decision controls bulk publication, monthly allowances and MCP publishing. Private passport tiers still require their own access tokens. Verification, batch checks and client-side exports remain free.

GET `/checkout/pro` or `/api/checkout/pro` redirects to the configured Polar checkout. Only user-activated browser GET navigations with Fetch Metadata qualify for click telemetry. ClearDPP pages send `Referrer-Policy: no-referrer`, so requests claiming a ClearDPP referrer redirect without attribution. A 30-second host-only cookie suppresses repeats across checkout aliases. HEAD and other probes still redirect. Missing or invalid configuration offers a Wise B2B invoice for HTML requests and returns 503 JSON for API clients. Set the Polar success URL to `https://cleardpp.pistacks.com/pricing?checkout=success`. Order events require the configured product and organization. A full refund blocks the linked order or latest subscription invoice. Partial refunds preserve access. Redeliver grants and related orders for older licenses to populate these links. Use `X-PiStack-Internal: 1` for synthetic HTTP probes.

## Summary requests and checkout feedback

The optional summary form sends only email, check type and totals to POST
`/api/v1/summary`. The destination-restricted `INTAKE_EMAIL` binding forwards
a prepared score summary to the team. Reply to the requester from that inbox.
Internal requests dry-run without delivery. Refund requests open an email
draft for manual handling.

Use `https://cleardpp.pistacks.com/pricing?checkout=canceled` as the checkout
cancel return where supported. A selection emits `checkout_exit_reason` and
successful intake emits `email_capture` to Ops `/v1/event`. The route fragment
stores the selected reason or check type for daily aggregation. Neither event
includes the email, input, score or query string. The Ops digest needs separate
stage support to display these counts.

## Cell and experiment CSV imports

Both `/api/extract` and `/api/v1/batch-verify` read a single PyBaMM parameter
sheet with the header `Name [units],Value,Reference,Notes`. Use one sheet per
request. The importer reads cell geometry notes for form factor and experiment
voltage cut-offs in volts for minimum and maximum voltage. Confirm these test
limits against the product specification before publication. The extraction API
returns nominal cell Ah as `nominalCellCapacityAh` for reference only. The form
and validator still require the battery's separately declared `ratedCapacityAh`.

### Polar setup for the readiness pack and Starter

Use separate Polar checkout links and products in the existing organization with the same license key benefit. Configure each link in Polar with success URL `https://cleardpp.pistacks.com/pricing?checkout=success` and cancel return URL `https://cleardpp.pistacks.com/pricing?checkout=canceled`. The Worker redirects to the configured hosted link. It does not create checkout sessions.

| Product | Product ID | Checkout link |
| --- | --- | --- |
| $49 one-time, 25 publications total, no renewal | POLAR_PACK49_PRODUCT_ID | POLAR_PACK49_CHECKOUT_URL |
| $29 monthly, 25 publications per UTC month | POLAR_STARTER29_PRODUCT_ID | POLAR_STARTER29_CHECKOUT_URL |
| $99 monthly Pro | POLAR_PRODUCT_ID | POLAR_CHECKOUT_URL |

Before enabling the new tiers, replay historical Pro orders and grants for any unlinked licenses. When multiple products share the benefit, a live Polar key also needs a matching signed order and grant. Bind product IDs before enabling links. Missing checkout links leave the corresponding Wise invoice form available.
