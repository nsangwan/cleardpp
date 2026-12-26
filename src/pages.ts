import { BILLING_CURRENCIES, upgrade, offers, type Tier } from "./pro";
import { base, compile, documents, link } from "./compiler";
import { lgm50, lgmCsv, samples, supplierFields, type Row } from "./samples";
import { verify } from "./verifier";
const industrial = "/industrial-battery-passport-2kwh";
const generator = "/gs1-digital-link-battery-qr-generator";
const regulation = "/eu-battery-regulation-2023-1542-checker";
const oem = "/b2b-oem-api";
const diagnostics: Record<
  string,
  { intro: string; preset: string; benefit: string }
> = {
  [industrial]: {
    intro:
      "Check a BESS rack or industrial forklift battery against Article 77. Edit rated energy under Electrical properties to compare an exempt 2.00 kWh pack against a mandatory >2 kWh unit.",
    preset: "5.12 kWh BESS rack",
    benefit:
      "Publish a shipment of verified BESS or forklift packs from one CSV, with a hosted passport for each serial.",
  },
  [generator]: {
    intro:
      "Enter a GTIN and serial to verify the GS1 Mod-10 check digit and generate an ISO/IEC 18975 Digital Link at /01/:gtin/21/:serial. Download a scannable SVG QR before label printing.",
    preset: "GS1 serial QR",
    benefit:
      "Keep printed labels connected to hosted GS1 resolvers and generate QR codes in bulk.",
  },
  [regulation]: {
    intro:
      "Run the 26-rule technical audit for Article 77, Annex XIII, and EU DPP Registry readiness under Implementing Regulation (EU) 2026/1778. Validate public JSON-LD separately below.",
    preset: "EV registry checklist",
    benefit:
      "Compile tiered JSON-LD and draft registry records for up to 50 verified packs at a time.",
  },
};
export const routes: Record<string, string> = {
  "/": "EU Battery Passport Compiler, 26-Rule Verifier & GS1 QR Generator",
  "/eu-battery-passport-qr-checker":
    "Free GS1 Digital Link QR & JSON-LD Compliance Checker",
  "/ebike-lmt-battery-passport-2027":
    "2027 E-Bike & LMT Battery Passport Generator",
  [industrial]: "Industrial Battery Passport Verifier · Over 2 kWh",
  [generator]: "GS1 Digital Link Battery QR Generator",
  [regulation]: "EU Battery Regulation 2023/1542 Checker",
  [oem]: "White-label battery passport API for OEMs and importers",
  "/gs1-digital-link-dpp-validator":
    "GS1 Digital Link URI, GTIN Mod-10 & JSON-LD Validator",
  "/ev-battery-passport-validator": "EV Traction Battery Passport Validator",
  "/battery-carbon-footprint-dpp-checker":
    "Battery Carbon Footprint & Recycled Content Checker",
  "/pricing": "Pricing",
  "/docs": "Developer documentation",
  "/security": "Security & data handling",
  "/privacy": "Privacy",
  "/terms": "Terms of use",
};
const esc = (x: unknown) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function checkoutBanner(path: string) {
  const linkHtml =
    path === "/pricing"
      ? ' <a href="#license-activation">Go to license key →</a>'
      : ' <a href="/pricing#license-activation">Activate license key →</a>';
  return `<section id="checkout-exit" class="checkout-banner" hidden aria-label="Checkout feedback"><strong>What stopped you?</strong>
<button class="secondary" value="price">Price</button>
<button class="secondary" value="need_approval">Need approval</button>
<button class="secondary" value="missing_feature">Missing feature</button>
<button class="secondary" value="dont_trust_output">Don’t trust output</button></section>
<section id="checkout-success-banner" class="checkout-banner" role="status" aria-live="polite" hidden><div><strong>Activate ClearDPP</strong><p>Enter the license key from your Polar email to activate your plan in this tab.${linkHtml}</p></div><button type="button" id="checkout-success-dismiss" class="secondary">Dismiss</button></section>`;
}
function shell(path: string, title: string, body: string, privatePage = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} | ClearDPP</title><meta name="description" content="${esc(title)}. Audit battery pack data against 26 Reg. (EU) 2023/1542 rules, verify GS1 Digital Link QR labels, and compile tiered JSON-LD before 18 February 2027."><link rel="icon" href="/favicon.png"><link rel="stylesheet" href="/style.css">${privatePage ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${base + path}"><script src="/metrics.js"></script>`}<script defer src="/app.js"></script>${privatePage ? "" : '<script defer src="https://ops.pistacks.com/beacon.js" data-app="cleardpp"></script>'}</head><body>
<header class="site-header"><nav><a class="brand" href="/"><img src="/logo.png" width="33" height="33" alt=""><span class="brand-copy"><span class="brand-name">ClearDPP</span><span class="brand-sub">Reg. (EU) 2023/1542 · Art. 77 Battery Dossier</span></span></a><a href="/#checker">Compiler</a><a href="/eu-battery-passport-qr-checker">QR Checker</a><a href="/docs">Docs</a><a href="/pricing" class="upgrade">Pricing ↗</a></nav></header>
<main>${privatePage ? "" : checkoutBanner(path)}${body}</main><footer><div><strong>ClearDPP</strong> · EU Battery Passport Dossier</div><a href="/ebike-lmt-battery-passport-2027">E-bikes &amp; LMT</a><a href="/industrial-battery-passport-2kwh">Industrial &amp; ESS</a><a href="/gs1-digital-link-dpp-validator">GS1 validator</a><a href="/ev-battery-passport-validator">EV batteries</a><a href="/battery-carbon-footprint-dpp-checker">Carbon footprint</a><a href="${generator}">Battery QR generator</a><a href="${regulation}">Regulation checker</a><a href="${oem}">OEM API</a><a href="https://hub.pistacks.com">by PiStack</a><a href="/terms">Terms</a><a href="/security">Security</a><a href="/privacy">Privacy</a><p>For quality review, we may store scrubbed inputs and outputs from real runs for up to 30 days. Sample and internal runs are excluded.</p><p>Technical Regulation (EU) 2023/1542 Annex XIII &amp; ISO/IEC 18975 checks only. Verify conformity declarations and customs filings independently. Not legal advice or notified-body certification.</p></footer></body></html>`;
}
const labels: Row = {
  gtin: "GTIN",
  serial: "Serial number",
  taricCode: "CN / TARIC code",
  economicOperatorEori: "Economic operator EORI",
  ceMarked: "CE and separate collection marks confirmed",
  ratedEnergyKwh: "Rated energy (kWh)",
  carbonFootprintKgCo2ePerKwh: "Carbon footprint (kg CO₂e/kWh)",
  cfRawMaterialsPct: "Raw materials share (%)",
  bmsGuidance: "BMS diagnostics & repair guide",
};
const label = (k: string) =>
  labels[k] ||
  k[0].toUpperCase() +
    k
      .slice(1)
      .replace(/([A-Z])/g, " $1")
      .replace(" Pct", " (%)");
function fields(keys: string[], r: Row) {
  return keys
    .map(
      (k) =>
        `<label>${label(k)}<input name="${k}" type="${k === "ceMarked" ? "checkbox" : typeof samples[0][k] === "number" ? "number" : "text"}" step="any" value="${esc(r[k])}" ${k === "ceMarked" && r[k] ? "checked" : ""}></label>`,
    )
    .join("");
}
const presets = [
  "E-bike LMT pack",
  "Industrial 5.12 kWh ESS",
  "Failing DPP-05 record",
  "EV 60 kWh pack",
];
function packButton() {
  return `<a class="btn upgrade" data-upgrade-tier="pack49" data-upgrade-cta="pack49" href="/checkout/pack49">Get the $49 one-time EU Battery Passport Readiness Pack →</a>`;
}
function packOffer() {
  return `<div id="pack-offer">${packButton()}${priceFeedback("pack", "pack49")}</div>`;
}
function starterButton() {
  return `<a class="secondary upgrade" data-upgrade-tier="starter29" data-upgrade-cta="starter29" href="/checkout/starter29">Starter · $29/mo →</a>`;
}
function proButton() {
  return `<a class="secondary upgrade" data-polar-checkout="1" data-upgrade-tier="pro" data-upgrade-cta="post_run_pro" href="/checkout/pro">Upgrade to Pro · $99/mo ↗</a>`;
}

export function invoiceFallback(tier: Tier = "pro") {
  return shell(
    "/checkout/" + tier,
    "Request a Wise B2B invoice",
    `<article><h1>Request a Wise B2B invoice</h1><p>Online checkout is temporarily unavailable. Request ${offers[tier].plan} by bank transfer.</p>${priceFeedback("checkout", tier)}${wiseInvoicePanel("checkout", tier)}<a href="/pricing">← Back to pricing</a></article>`,
    true,
  );
}

function priceFeedback(prefix: string, tier: Tier) {
  return `<details class="price-feedback">
<summary>Need a lower price? Tell us what's fair.</summary>
<form id="${prefix}-price-feedback" method="post">
<input type="hidden" name="plan" value="${tier}">
<label>Email<input type="email" name="email" autocomplete="email" maxlength="254" required></label>
<label>What would you pay, or what was missing? (optional)<textarea name="note" rows="2" maxlength="1000"></textarea></label>
<button class="secondary" type="submit">Send feedback</button>
</form>
<div role="status"></div></details>`;
}

function wiseInvoicePanel(prefix: string, tier: Tier = "pack49") {
  const currencyOptions = BILLING_CURRENCIES.map(
    (ccy) => `<option value="${ccy}">${ccy}</option>`,
  ).join("");
  return `<details${prefix === "checkout" ? " open" : ""} class="wise-panel" id="${prefix}-wise-panel"><summary data-upgrade-cta="wise_invoice_toggle" data-upgrade-tier="wise_invoice">Need a multi-currency Wise B2B invoice? Request an invoice in EUR, GBP, USD, or CAD</summary><form class="wise-form" data-wise-form="1" id="${prefix}-wise-form"><p>We send a Wise Business invoice payable by local bank transfer (SEPA, Faster Payments, ACH, or EFT) within 1 business day.</p><div class="wise-grid"><label>Work email<input name="email" type="email" required autocomplete="email" placeholder="compliance@importer.eu"></label><label>Company or importer<input name="company" type="text" required maxlength="120" autocomplete="organization" placeholder="Nordic Mobility GmbH"></label></div><div class="wise-grid"><label>Plan<select name="plan">${(Object.keys(offers) as Tier[]).map((key) => `<option value="${key}"${key === tier ? " selected" : ""}>${offers[key].plan}</option>`).join("")}<option value="team">ClearDPP Team — $249/mo</option><option value="enterprise">OEM / Enterprise — custom</option></select></label><label>Billing currency<select name="currency">${currencyOptions}</select></label></div><label>Notes (optional)<textarea name="notes" rows="2" maxlength="1000" placeholder="Monthly battery pack volume, VAT ID, or billing contact"></textarea></label><input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" class="hp-field"><div class="wise-actions"><button type="submit" class="secondary">Send Wise invoice request</button><p class="wise-status" role="status" aria-live="polite"></p></div></form></details>`;
}

function summaryCapture(mode: string) {
  return `<details hidden class="capture" id="capture-${mode}">
<summary>Email me this DPP check summary</summary>
<form method="post"><label>Email address<input name="email" type="email" autocomplete="email" maxlength="254" required></label>
<p>Optional. Our team will reply with your score. We receive only your email and check totals.</p>
<button class="secondary">Request summary</button> <span role="status"></span></form></details>`;
}

const proof = `<section class="proof" aria-label="Sample receipts and policies">
<span>Samples verified <time datetime="2026-12-21">21 Dec 2026</time></span>
<span>Live GS1 / JSON-LD passports &nbsp; <a href="${new URL(link(samples[0])).pathname}">E-bike ↗</a> · <a href="${new URL(link(samples[1])).pathname}">Industrial ↗</a></span>
<a href="/security">Security &amp; data handling</a>
<a href="/security#refund">14-day 1-click refund request</a></section>`;

function checkerResult(shared = false) {
  return `<div id="result" role="status"></div>${summaryCapture("check")}<aside hidden id="check-offer"><h3>Publish your own GS1 QR links</h3><p>25 SKUs · $49 one-time · zero auto-renewal.</p>${shared ? "" : packOffer()}${starterButton()} ${proButton()}${wiseInvoicePanel("check")}</aside>`;
}

const specimenDossier = `<aside class="specimen" aria-label="Caught EU Battery Passport Pre-Print Defect Dossier">
<div class="specimen-head">
  <span class="specimen-kicker">PRE-PRINT LABEL AUDIT · ART. 77 &amp; ANNEX XIII</span>
  <span class="specimen-stamp">4 DEFECTS CAUGHT</span>
</div>
<div class="specimen-meta">
  <span><strong>Pack:</strong> LMT E-Bike 48 V · 15 Ah</span>
  <span><strong>CN:</strong> 8507 60 00</span>
  <span><strong>Mandate:</strong> 18 Feb 2027</span>
</div>
<div class="specimen-rows">
  <div class="spec-row spec-crimson">
    <div class="spec-top"><span class="spec-code">DPP-02 · GTIN-14 MOD-10</span><span class="spec-pill pill-crimson">BAD CHECK DIGIT</span></div>
    <p><code>0426073142001<u>5</u></code> fails GS1 Mod-10 (expected <code>…0</code>) — printed QR rejects on ISO/IEC 18975 scan.</p>
  </div>
  <div class="spec-row spec-crimson">
    <div class="spec-top"><span class="spec-code">DPP-06 · OPERATOR EORI</span><span class="spec-pill pill-crimson">REGISTRY BLOCK</span></div>
    <p>Blank importer <code>economicOperatorEori</code> blocks EU DPP Registry (<code>Reg. 2026/1778</code>) customs link.</p>
  </div>
  <div class="spec-row spec-crimson">
    <div class="spec-top"><span class="spec-code">DPP-11 · ENERGY TOLERANCE</span><span class="spec-pill pill-crimson">Wh vs kWh DRIFT</span></div>
    <p>Declared <code>720 kWh</code> violates <code>48 V × 15 Ah = 0.72 kWh</code> (±5% electrical cross-check).</p>
  </div>
  <div class="spec-row spec-brass">
    <div class="spec-top"><span class="spec-code">DPP-17 · CARBON CLASS</span><span class="spec-pill pill-brass">SUPPLIER GAP</span></div>
    <p><code>62 kg CO₂e/kWh</code> (<code>55/35/6/4%</code> lifecycle split) carries placeholder class <code>"X"</code>.</p>
  </div>
</div>
<div class="specimen-foot">
  <span>3 JSON-LD Access Tiers (Public / Repair / Authority)</span>
  <span>26 Rules</span>
</div>
</aside>`;

function bench(index: number, carbon: boolean, path: string) {
  const diagnostic = diagnostics[path];
  const order = presets.map((_, i) => i);
  if (diagnostic) order.unshift(...order.splice(index, 1));
  const offer = upgrade();
  const r = samples[index],
    keys = Object.keys(r),
    starts = [0, 5, 11, 22, 28, 32, 39, 42];
  return `<section id="checker"><div class="bar"><h2>Battery passport checker &amp; compiler</h2><a href="/template.csv" download>↓ CSV template</a></div>
<div class="modes" role="group" aria-label="Verification mode"><button aria-controls="single" aria-pressed="true">Single pack</button><button aria-controls="batch" aria-pressed="false">Batch CSV</button></div>
<article id="batch" hidden>
<h3>Audit up to 25 packs</h3>
<p>Paste CSV with the template header or a JSON array. Runs all 26 Annex XIII &amp; GS1 rules per row without publishing.</p>
<label>Choose a CSV or JSON file<input type="file" id="batch-file" accept=".csv,.json"></label>
<textarea id="batch-input" aria-label="Batch CSV or JSON" placeholder="model,gtin,serial,…"></textarea>
<button id="batch-run">Verify batch →</button>
<p id="batch-summary" role="status"></p><div id="batch-results"></div>
${summaryCapture("batch")}<aside hidden id="batch-offer"><h3>${offer.plan}</h3><p>25 SKUs · JSON-LD, GS1 Digital Link and Annex XIII checks · zero auto-renewal.</p>${starterButton()} ${proButton()}${wiseInvoicePanel("batch")}</aside>
</article>
<div id="single"><div class="presets" role="group" aria-label="Load and verify a sample">${order.map((i) => `<button type="button" data-preset="${i}" aria-controls="data verification">${i === 2 ? "Load" : "Load &amp; verify"} ${i === index && diagnostic ? diagnostic.preset : presets[i]}<span>${i === 2 ? "See 4 caught defects →" : "26/26 PASS →"}</span></button>`).join("")}</div>
<div class="grid"><article><div class="bar"><h3>Pack &amp; supplier ledger</h3><button id="importBtn" class="secondary">↑ Import data</button></div>
<div hidden id="import"><textarea id="raw" placeholder="Paste CSV, JSON, JSON-LD or key: value lines"></textarea><label class="file-drop"><span>Upload supplier .xlsx, .csv, .tsv, or .pdf</span><input type="file" id="file" accept=".xlsx,.xls,.csv,.tsv,.pdf,.json,.jsonld,.txt"></label><button id="parse">Import</button> <button id="ai" class="secondary">Auto-extract text</button><p id="importMsg" role="status"></p><div id="evidence-summary" hidden></div></div>
<select id="sample" aria-label="Load sample">${samples.map((s, i) => `<option value="${i}" ${i === index ? "selected" : ""}>${esc(s.model)}</option>`).join("")}<option value="">Start blank</option></select>
<form id="data">${["Identification", "Manufacturer & dates", "Electrical properties", "Carbon footprint", "Recycled content", "Safety & repair", "Conformity"].map((t, i) => `<details ${(carbon ? i === 3 || i === 4 : i === 0 || (path === industrial && i === 2)) ? "open" : ""}><summary>${t}</summary><div class="fields">${fields(keys.slice(starts[i], starts[i + 1]), r)}</div></details>`).join("")}</form>
<button class="secondary" id="invite">Create 7-day cell supplier link ↗</button><div id="invitation"></div></article>
<article id="verification"><div class="bar"><h3>Annex XIII verification</h3><div class="bar-actions"><button type="button" id="open-advisor" class="secondary">Ask Passport Engineer</button><strong id="score" role="status">26 / 26 passed</strong></div></div>
<p id="diagnosis" hidden></p>
<div id="deliverables-bar" class="deliverables-bar" hidden>
  <small>AUDITOR-READY DELIVERABLES (DRAFT / PRE-FLIGHT)</small>
  <div class="deliverables-actions">
    <button type="button" id="dl-workbook" class="secondary">↓ Readiness Workbook (.xlsx)</button>
    <button type="button" id="dl-label" class="secondary">↓ Housing Label Proof (.svg)</button>
    <button type="button" id="dl-cert-public" class="secondary">↓ Audit Certificate (.html)</button>
    <button type="button" id="dl-chase" class="secondary">↓ Supplier Chase Pack (.md)</button>
    <button type="button" id="dl-draft-jsonld" class="secondary">↓ Draft JSON-LD (.json)</button>
  </div>
  <p id="deliverables-msg" role="status"></p>
</div>
<aside hidden id="pro-result">${path === "/" ? "" : packOffer()}<p>25 SKUs · zero auto-renewal<br>JSON-LD, GS1 Digital Link and Annex XIII report</p><p id="pro-context" class="pro-context" hidden></p>${diagnostic ? `<p>${diagnostic.benefit}</p>` : ""}
${starterButton()} ${proButton()}${wiseInvoicePanel("result")}</aside>
<div class="preview"><div id="qr">${compile(r).qrSvg}</div><div><small>GS1 DIGITAL LINK (ISO/IEC 18975)</small><div id="uri">${link(r)}</div><p id="scope">Article 77 · Mandatory from 18 Feb 2027</p></div></div>
${path === generator ? '<button class="secondary" id="svg" disabled>Download SVG QR</button><p>New links resolve after publication. Test the printed label before production.</p>' : ""}
<details ${path === regulation ? "open" : ""}><summary>Inspect all 26 statutory &amp; GS1 checks</summary><div id="checks"></div></details><div id="errors" role="status"></div>
<p>Compile to publish public fields at the QR resolver and issue repair &amp; authority bearer tokens. Samples are already live.</p>
<button id="compile">Compile &amp; publish →</button><div id="output"></div><p><a id="demo" href="${link(r)}">Open live sample passport ↗</a></p>
${summaryCapture("single")}</article></div></div>
<script type="application/json" id="samples">${JSON.stringify(samples)}</script></section>
<div id="advisor-root" hidden></div>
<dialog id="publish-confirm-dialog" class="confirm-dialog" aria-labelledby="publish-dialog-title">
  <h3 id="publish-dialog-title">Publish permanent QR passport?</h3>
  <p id="publish-dialog-copy">Publishing creates a permanent public JSON-LD passport at the GS1 QR URL and issues one-time Repair and Authority bearer tokens. Save those tokens before leaving this tab.</p>
  <div class="confirm-dialog-actions">
    <button type="button" id="publish-confirm-ok">Confirm &amp; publish</button>
    <button type="button" id="publish-confirm-cancel" class="secondary">Cancel</button>
  </div>
</dialog>`;
}
const anchor = `<section class="note"><h2>Statutory threshold on 18 February 2027</h2><p>Under <a href="https://eur-lex.europa.eu/eli/reg/2023/1542/oj/eng">Regulation (EU) 2023/1542 (Article 77 &amp; Annex XIII)</a>, every EV battery, every Light Means of Transport (LMT) e-bike or e-scooter battery (with zero kWh floor), and every industrial or BESS battery strictly above 2 kWh placed on the EU market requires a machine-readable Digital Battery Passport. An industrial unit rated at exactly 2.00 kWh falls outside Article 77.</p><p>Lock GTIN-14 check digits, importer EORI numbers, and cell-maker recycled-content declarations before printing housing labels. The <a href="https://single-market-economy.ec.europa.eu/single-market/digital-product-passport_en">European Commission DPP schedule</a> targets 20 July 2026 for EU DPP Registry operation under <a href="https://eur-lex.europa.eu/eli/reg_impl/2026/1778/oj/eng">Implementing Regulation (EU) 2026/1778</a>.</p></section>`;
export function page(path: string, polar: boolean) {
  const title = routes[path] || "Supplier submission",
    carbon = path === "/battery-carbon-footprint-dpp-checker",
    ev = path === "/ev-battery-passport-validator" || path === regulation,
    index = ev ? 3 : carbon || path.includes("industrial") ? 1 : 0;
  const intro = ev
    ? "Audit EV traction pack data against Annex XIII, cross-checking rated Ah, nominal voltage, and kWh within ±5%."
    : carbon
      ? "Audit kg CO₂e/kWh, 100% lifecycle stage shares, and recycled Co, Li, Ni, and Pb declarations."
      : index === 1
        ? "Audit industrial and BESS packs strictly over 2 kWh before customs entry."
        : path === "/"
          ? "A single wrong GTIN Mod-10 digit, a Wh-for-kWh typo, or a missing importer EORI turns printed battery labels into customs holds on 18 February 2027."
          : "Audit LMT packs — including e-bike and e-scooter batteries below 1 kWh — against all 26 Article 77 checks.";
  let body = "";
  if (path === "/supplier")
    return shell(
      path,
      title,
      `<article class="narrow"><h2>Cell supplier declaration</h2><p>Provide all fields. A successful submission locks this single-use link.</p><form id="supplier"><div class="fields">${fields(supplierFields, {})}</div><button>Submit once</button></form><p id="message"></p></article>`,
      true,
    );
  if (path === oem)
    body = `<p>Issue one serialised passport per pack for EU e-bike OEMs, pack assemblers, and BESS importers preparing for 18 February 2027.</p>
<div class="grid"><article><small>SELF-SERVE</small><h2>${offers.pro.plan}</h2><p>Publish unlimited passports on ClearDPP. Compile up to 50 packs per request with a Bearer key.</p><a class="btn upgrade" data-ops-upgrade="b2b-oem-api" href="/checkout/pro">Start self-serve Pro ↗</a></article>
<article><small>OEM LICENSING</small><h2>OEM Volume / White-Label Pilot</h2><p>Discuss custom GS1 resolver domains and production line rollout. Include monthly volume, battery categories, and target launch date.</p><a class="secondary" href="mailto:hello@pistacks.com?subject=ClearDPP%20OEM%20Pilot">Email hello@pistacks.com ↗</a></article></div>
<article><h2>From cell supplier to printed housing label</h2><ol>
<li>Invite cell makers via <code>POST /api/invite</code>. Each zero-login portal at <code>/supplier/:token</code> accepts one declaration and expires after seven days.</li>
<li>Pre-flight production batches via <code>POST /api/v1/batch-verify</code>. Resolve defect codes before compiling serials at <code>POST /api/compile</code> or over MCP at <code>${base}/mcp</code>.</li>
<li>Engrave or print the returned SVG QR. Hosted resolvers at <code>/01/:gtin/21/:serial</code> serve public JSON-LD while legitimate-interest and authority tiers enforce Bearer tokens.</li></ol>
<a href="/docs">Read integration docs ↗</a></article>${proof}${anchor}`;
  else if (path === "/pricing")
    body = `<article class="pack"><small>18 FEBRUARY 2027 MANDATE</small><h2>EU Battery Passport Readiness Pack</h2><h3>$49 one-time · 25 SKUs · zero auto-renewal</h3><p>Publish verified records and export 3-tier JSON-LD, a GS1 Digital Link URI, and an Annex XIII verification report for each passport.</p>${packOffer()}${wiseInvoicePanel("pricing")}</article>
<div class="grid"><article><h2>Starter</h2><h3>$29/mo</h3><p>Publish 25 passports per UTC month with full JSON-LD and SVG QR exports.</p>${starterButton()}</article>
<article><h2>ClearDPP Pro</h2><h3>$99/mo</h3><p>Unlimited publishing, 50 packs per request, 100 monthly AI extractions, and hosted MCP automation.</p>${proButton()}</article></div>
<article><h2>Free verification</h2><p>Unlimited 26-rule checks, two test publications per network, and two AI extractions per month.</p><a href="/#checker">Open passport checker →</a></article><article id="license-activation"><h3>${polar ? "Polar license" : "Access key"}</h3><input id="key" type="password" placeholder="Key for this browser tab"><button id="activate">Validate key</button><p id="message" role="status"></p></article>`;
  else if (path === "/docs")
    body = `<article><h2>From pack specification to GS1 QR</h2><p>Use the <a href="/template.csv">CSV template</a> with GTIN and CN stored as text. POST 1–25 rows to <code>/api/v1/batch-verify</code> as <code>text/csv</code> with headers or an <code>application/json</code> array for ordered results without publication. POST a JSON row to <code>/api/verify</code> for a preview or <code>/api/compile</code> to publish. Send a paid license as a Bearer token for bulk publishing. The Pack covers 25 records total, Starter covers 25 per UTC month, and Pro accepts up to 50 per request.</p><p>Scan the <a href="${link(samples[0])}">Berlin demo</a> or request <code>application/ld+json</code>. Add <code>?tier=legitimate_interest</code> or <code>?tier=authority</code> with the corresponding Bearer token. Demos expose all tiers. SHA-256 covers the compact public response.</p><p>ClearDPP uses a W3C JSON-LD vocabulary aligned with DIN DKE SPEC 99100 and an ISO/IEC 18975 GS1 Digital Link profile. The EU DPP Registry export under Reg. (EU) 2026/1778 is a pre-filing draft, not a direct customs submission.</p><h2>MCP integration</h2><p>Connect via Streamable HTTP at <code>${base}/mcp</code>. Call <code>tools/list</code> for schemas. Verification and compilation enforce the same tier rules as the web checker.</p></article>${proof}${anchor}`;
  else if (path === "/security")
    body = `<article class="narrow">
<h2>Zero model training</h2><p>ClearDPP never uses your battery specifications to train models. Annex XIII &amp; GS1 checks run without AI. Only optional unstructured extraction sends pasted text to Cloudflare Workers AI.</p>
<h2>Verification and retention</h2><p>Pre-flight verification runs in memory. We may keep scrubbed inputs and outputs from real runs for up to 30 days for quality review. Close the tab to clear the form.</p>
<p>Publishing creates a persistent passport with a public JSON-LD tier. Supplier declarations also persist after the seven-day invitation expires. Store repair and authority tokens securely.</p>
<p>Summary requests send only your email and rule score to our inbox. See our <a href="/privacy">privacy notice</a> for deletion requests.</p>
<h2 id="refund">Billing &amp; W-8BEN-E</h2><p>W-8BEN-E available <a href="mailto:hello@pistacks.com?subject=W-8BEN-E">on request</a>.</p>
<p><a href="mailto:hello@pistacks.com?subject=ClearDPP%20refund%20request">14-day 1-click refund request</a> · Email from your purchase address within 14 days for a prompt refund.</p></article>`;
  else if (path === "/privacy")
    body =
      "<article>Checks execute on Cloudflare Workers. Summary requests send only your email and score to our inbox. Anonymous check stages and checkout exit reasons report to PiStack Ops. Published passports and submitted supplier declarations persist in Cloudflare SQLite; the public tier is world-readable by design, while repair and authority tiers require Bearer tokens. Supplier invitation links expire after seven days. Free allowances use a hashed network address. Contact hello@pistacks.com for deletion.</article>";
  else if (path === "/terms")
    body =
      "<article>Only publish specifications you are authorised to disclose. You remain responsible for GS1 company prefixes, conformity evidence, EU DPP Registry filings, and physical QR scan testing. Samples are illustrative. Verification covers the 26 stated technical rules only. Contact hello@pistacks.com regarding billing, corrections, or removal.</article>";
  else if (
    path === "/eu-battery-passport-qr-checker" ||
    path === "/gs1-digital-link-dpp-validator"
  )
    body = `<article><label>Paste a scanned GS1 Digital Link URL or JSON-LD BatteryPassport<textarea id="input" placeholder="${link(samples[0])}"></textarea></label><button id="check">Audit link or JSON-LD →</button> <button class="secondary" id="example">Try sample</button>${checkerResult()}</article>${proof}${anchor}`;
  else
    return shell(
      path,
      title,
      `<section class="hero"><div><small><i></i> REGULATION (EU) 2023/1542 · ARTICLE 77 &amp; ANNEX XIII</small><h1>${path === "/" ? "Catch GS1 QR, EORI &amp; Annex XIII battery defects before labels print<span>.</span>" : esc(title) + "<span>.</span>"}</h1><p>${diagnostics[path]?.intro ?? `${intro} Audit all 26 technical rules — GTIN-14 Mod-10, Wh/kWh electrical tolerance, carbon lifecycle shares, and 3-tier JSON-LD redaction — free in your browser.`}</p><div class="actions">${path === "/" ? `<button id="lgm" aria-controls="verification">Load Sample Battery CSV</button><script type="application/json" id="lgm-data">${JSON.stringify({ row: lgm50, csv: lgmCsv, report: verify(lgm50) }).replaceAll("<", "\\u003c")}</script>` : '<a class="btn" href="#checker">Audit a live sample ↓</a>'}<a class="secondary" href="/eu-battery-passport-qr-checker">Check a QR link ↗</a></div>${path === "/" ? `<div id="pack-home">${packOffer()}</div>` : ""}</div>${specimenDossier}</section>
<div class="deadline"><strong>18 FEB 2027</strong> <span>Mandatory passport enforcement for EV, all LMT (e-bike / scooter), and industrial batteries &gt; 2 kWh</span><a href="/docs">Article 77 scope ↗</a></div>${bench(index, carbon, path)}
${path === regulation ? `<article><h2>Public JSON-LD validator</h2><label>Check structure and identifiers<textarea id="input">${esc(JSON.stringify(documents(samples[index]).tiers.public, null, 2))}</textarea></label><button id="check">Validate JSON-LD</button> <button class="secondary" id="example">Try EV sample</button>${checkerResult(true)}</article>` : ""}
${proof}${anchor}`,
    );
  return shell(path, title, `<h1 class="sub">${esc(title)}</h1>${body}`);
}
export function badge(r: Row) {
  const passed = verify(r).checks.filter((c) => c.status === "pass").length;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="356" height="32" role="img" aria-label="EU Battery Passport | ${passed}/26 Verified | Class ${esc(r.carbonFootprintClass)}"><rect width="356" height="32" rx="5" fill="#0f2942"/><path fill="#8a6518" d="M154 0h124v32H154z"/><g font-family="Arial,sans-serif" font-size="13" fill="white" font-weight="bold" y="21"><text x="12" y="21">EU Battery Passport</text><text x="168" y="21" fill="#fff">${passed}/26 Verified</text><text x="289" y="21">Class ${esc(r.carbonFootprintClass || "–")}</text></g></svg>`;
}
export function passport(r: Row, demo: boolean) {
  const c = compile(r);
  return shell(
    new URL(link(r)).pathname,
    "EU Digital Battery Passport",
    `<article class="narrow"><small>EU DIGITAL BATTERY PASSPORT ${demo ? " · DEMO" : ""}</small><h1 class="sub">${esc(r.model || r.serial)}</h1><div class="preview"><div id="qr">${c.qrSvg}</div><div>${esc(r.manufacturerName)} · ${esc(r.manufacturingCountry)}<p>GTIN ${c.tiers.public.gtin}<br>Serial ${esc(r.serial)}</p><a href="?format=jsonld">Public JSON-LD ↗</a></div></div>
<p>${[r.batteryCategory, r.chemistry, r.nominalVoltageV + " V", r.ratedCapacityAh + " Ah", r.ratedEnergyKwh + " kWh", r.massKg + " kg"].map(esc).join(" · ")}</p><strong class="tag">Class ${esc(r.carbonFootprintClass || "–")} · ${r.carbonFootprintKgCo2ePerKwh} kg CO₂e/kWh</strong><h3>Recycled content</h3>${[
      "Lithium",
      "Nickel",
      "Cobalt",
      "Lead",
    ]
      .map((m) => {
        const n = r["recycled" + m + "Pct"];
        return `<p>${m} · ${n}%<progress max="100" value="${n}"></progress></p>`;
      })
      .join(
        "",
      )}<h3>Safety &amp; recycling</h3><p>${esc(r.extinguishingAgent)}. ${esc(r.recyclingInstructions)}</p><a href="/">Compiled &amp; Verified by ClearDPP</a></article>`,
  );
}
