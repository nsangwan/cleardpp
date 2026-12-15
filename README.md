# ClearDPP — EU Battery Passport Edition

[Workbench](https://dpp.pistacks.com) · [Berlin sample](https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001) · [Developer docs](https://dpp.pistacks.com/docs)

Run with Node 22.15.0 and npm. Use `npm ci`, `npm run types`, `npm run typecheck`, `npm test`, then `npm run dev` on port 5101. Use `npx wrangler deploy` to publish the Worker. The AI binding accesses Cloudflare even in local development. Tests use the deterministic extractor only.

## Data flow

Start with [template.csv](public/template.csv) and retain leading zeros. POST a row as JSON to `/api/verify` before publishing. POST to `/api/compile` to publish the public projection permanently and receive the two private Bearer tokens once. Store these securely. The demo pairs are reserved and expose fictional data in every tier. Identifiers are first-come, first-served. ClearDPP does not establish ownership of GS1 prefixes or validate documentary evidence.

The public-registry Durable Object stores records and hashed tokens in SQLite, enforces per-network free quotas and uses a private signing key for single-use invitations. POST a row to `/api/invite` and share only the returned URL. GET `/api/v1/supplier/{token}` with the receipt as a Bearer token to collect the result within seven days.

Pro can use a Worker secret named PRO_KEY or Polar validation via POLAR_ORGANIZATION_ID and POLAR_BENEFIT_ID. The default activation link opens email. Pro accepts a rows array with up to 50 entries per request. Monthly allowances follow UTC.

## Technical profile

[Article 77 and Annex XIII](https://eur-lex.europa.eu/eli/reg/2023/1542/oj/eng) define the statutory scope and data requirements. The 26 checks are application rules. The JSON-LD vocabulary and [Registry](https://eur-lex.europa.eu/eli/reg_impl/2026/1778/oj/eng) envelope are implementation profiles for review. There is no automatic EU filing. Check the applicable EU interface, material-specific exemptions and label readability before use. The checker accepts both batch-first and serial-first paths. ClearDPP publishes the requested serial-first route.

For MCP use Streamable HTTP at https://dpp.pistacks.com/mcp. The compile tool publishes data. The scope and URL tools are read-only.
