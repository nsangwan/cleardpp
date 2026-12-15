import { proUpgrade } from "./pro";
import { base, compile, link } from "./compiler";
import { samples, supplierFields, type Row } from "./samples";
import { verify } from "./verifier";
export const routes: Record<string, string> = {
  "/": "EU Battery Passport Compiler, 26-Rule Verifier & GS1 QR Generator",
  "/eu-battery-passport-qr-checker":
    "Free GS1 Digital Link QR & JSON-LD Compliance Checker",
  "/ebike-lmt-battery-passport-2027":
    "2027 E-Bike & LMT Battery Passport Generator",
  "/industrial-battery-passport-2kwh":
    "Industrial & ESS Battery Passport Compiler • Over 2 kWh",
  "/gs1-digital-link-dpp-validator":
    "GS1 Digital Link URI, GTIN Mod-10 & JSON-LD Validator",
  "/ev-battery-passport-validator": "EV Traction Battery Passport Validator",
  "/battery-carbon-footprint-dpp-checker":
    "Battery Carbon Footprint & Recycled Content Checker",
  "/pricing": "Pricing",
  "/docs": "Developer documentation",
  "/privacy": "Privacy",
  "/terms": "Terms of use",
};
const esc = (x: unknown) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function shell(path: string, title: string, body: string, privatePage = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} | ClearDPP</title><meta name="description" content="${esc(title)}. Check battery data against 26 technical rules, generate a GS1 QR and export tiered JSON-LD for 18 February 2027."><link rel="icon" href="/favicon.png"><link rel="stylesheet" href="/style.css">${privatePage ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${base + path}"><script src="/metrics.js"></script><script defer src="https://ops.preps.in/beacon.js" data-app="cleardpp"></script>`}<script defer src="/app.js"></script></head><body>
<header><nav><a class="brand" href="/"><img src="/logo.png" width="33" height="33" alt="">ClearDPP</a><a href="/#workbench">Compiler</a><a href="/eu-battery-passport-qr-checker">QR checker</a><a href="/docs">Docs</a><a href="/pricing" class="upgrade">Pricing ↗</a></nav></header>
<main>${body}</main><footer><div><strong>ClearDPP</strong> · EU Battery Passport Edition</div><a href="/ebike-lmt-battery-passport-2027">E-bikes & LMT</a><a href="/industrial-battery-passport-2kwh">Industrial & ESS</a><a href="/gs1-digital-link-dpp-validator">GS1 validator</a><a href="/ev-battery-passport-validator">EV batteries</a><a href="/battery-carbon-footprint-dpp-checker">Carbon footprint</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><p>Technical checks only. Verify declarations, applicable dates and customs requirements independently. This is not legal advice or EU certification.</p></footer></body></html>`;
}
const labels: Row = {
  gtin: "GTIN",
  serial: "Serial number",
  taricCode: "CN / TARIC code",
  economicOperatorEori: "Economic operator EORI",
  ceMarked: "CE and separate collection marks confirmed",
  ratedEnergyKwh: "Rated energy (kWh)",
  carbonFootprintKgCo2ePerKwh: "Carbon footprint (kg CO₂e/kWh)",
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
function bench(index: number, checkout: string, carbon: boolean) {
  const offer = proUpgrade(checkout);
  const r = samples[index],
    keys = Object.keys(r),
    starts = [0, 5, 11, 22, 28, 32, 39, 42];
  return `<section id="workbench"><div class="bar"><h2>Passport workbench</h2><a href="/template.csv" download>↓ CSV template</a></div>
<div class="presets" role="group" aria-label="Load and verify a sample">${presets.map((name, i) => `<button type="button" data-preset="${i}" aria-controls="data verification">${i === 2 ? "Load" : "Load &amp; verify"} ${name}<span>${i === 2 ? "See remediation →" : "26/26 PASS →"}</span></button>`).join("")}</div>
<div class="grid"><article><div class="bar"><h3>Battery data</h3><button id="importBtn" class="secondary">↑ Import data</button></div>
<div hidden id="import"><textarea id="raw" placeholder="Paste CSV, JSON, JSON-LD or key: value lines"></textarea><input type="file" id="file" accept=".csv,.json,.jsonld,.txt"><button id="parse">Import</button> <button id="ai" class="secondary">Try Workers AI</button><p id="importMsg"></p></div>
<select id="sample" aria-label="Load sample">${samples.map((s, i) => `<option value="${i}" ${i === index ? "selected" : ""}>${esc(s.model)}</option>`).join("")}<option value="">Start blank</option></select>
<form id="data">${["Identification", "Manufacturer & dates", "Electrical properties", "Carbon footprint", "Recycled content", "Safety & repair", "Conformity"].map((t, i) => `<details ${(carbon ? i === 3 || i === 4 : i === 0) ? "open" : ""}><summary>${t}</summary><div class="fields">${fields(keys.slice(starts[i], starts[i + 1]), r)}</div></details>`).join("")}</form>
<button class="secondary" id="invite">Create supplier link ↗</button><div id="invitation"></div></article>
<article id="verification"><div class="bar"><h3>Verification</h3><strong id="score" role="status">26 / 26 passed</strong></div>
<div class="preview"><div id="qr">${compile(r).qrSvg}</div><div><small>GS1 DIGITAL LINK</small><div id="uri">${link(r)}</div><p id="scope">Article 77 · Mandatory from 18 Feb 2027</p></div></div>
<details><summary>View all 26 checks</summary><div id="checks"></div></details><div id="errors" role="status"></div>
<p>Compile to publish public fields at the QR address. Save your private access tokens after publishing. Samples are already live.</p>
<button id="compile">Compile & publish →</button><div id="output"></div><p><a id="demo" href="${link(r)}">Open live sample ↗</a></p>
<aside hidden id="pro-result"><h3>${offer.plan}</h3><ul>${offer.deliverables.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>
<a class="btn upgrade" data-upgrade-cta="post-verify-result" href="${esc(checkout?.trim() || "/pricing")}">Upgrade to Pro ↗</a></aside></article></div>
<script type="application/json" id="samples">${JSON.stringify(samples)}</script></section>`;
}
const anchor = `<section class="note"><h2>What changes on 18 February 2027?</h2><p>Under <a href="https://eur-lex.europa.eu/eli/reg/2023/1542/oj/eng">Regulation (EU) 2023/1542, Article 77 and Annex XIII</a>, every EV and LMT battery placed on the market or put into service from this date needs a passport. That includes e-bikes and e-scooters with no kWh minimum. Industrial batteries qualify above 2 kWh. Exactly 2 kWh falls outside this threshold.</p><p>Prepare identifiers and supplier evidence before import. The <a href="https://single-market-economy.ec.europa.eu/single-market/digital-product-passport_en">European Commission timeline</a> lists 20 July 2026 as the EU DPP Registry operational date. Review filing arrangements under <a href="https://eur-lex.europa.eu/eli/reg_impl/2026/1778/oj/eng">Regulation (EU) 2026/1778</a> against the current filing interface. A successful check does not guarantee customs release.</p></section>`;
export function page(path: string, checkout: string, polar: boolean) {
  const title = routes[path] || "Supplier submission",
    carbon = path === "/battery-carbon-footprint-dpp-checker",
    ev = path === "/ev-battery-passport-validator",
    index = ev ? 3 : carbon || path.includes("industrial") ? 1 : 0;
  const intro = ev
    ? "Check EV traction pack data for Annex XIII, including capacity, voltage and rated energy."
    : carbon
      ? "Check kg CO₂e/kWh, lifecycle shares and recycled Co, Li, Ni and Pb percentages."
      : index === 1
        ? "Check industrial and ESS packs over 2 kWh."
        : path === "/"
          ? "Importers and OEMs can catch supplier data errors before publishing."
          : "Check LMT packs, including e-bike batteries below 1 kWh.";
  let body = "";
  if (path === "/supplier")
    return shell(
      path,
      title,
      `<article class="narrow"><h2>Cell supplier declaration</h2><p>Provide all fields. A successful submission locks this link.</p><form id="supplier"><div class="fields">${fields(supplierFields, {})}</div><button>Submit once</button></form><p id="message"></p></article>`,
      true,
    );
  if (path === "/pricing")
    body = `<div class="grid"><article><h2>Free</h2><h3>$0 / month</h3><p>2 published passports per month per network, unlimited checks, live GS1 checker, supplier links and 2 AI attempts.</p><a href="/#workbench">Start compiling →</a></article><article><h2>ClearDPP Pro</h2><h3>$99 / month</h3><p>Unlimited passports with hosted GS1 resolution, CSV and JSON bulk publishing, 100 AI extractions per month and unlimited MCP compilations.</p><a class="btn upgrade" href="${esc(checkout)}">${polar ? "Subscribe with Polar ↗" : "Request activation ↗"}</a></article></div><article><h3>${polar ? "Polar license" : "Pro access key"}</h3><input id="key" type="password" placeholder="Key for this browser tab"><button id="activate">Validate key</button><p id="message"></p></article>`;
  else if (path === "/docs")
    body = `<article><h2>From pack data to QR</h2><p>Use the <a href="/template.csv">CSV template</a> with GTIN and CN stored as text. POST a JSON row to /api/verify for a preview or /api/compile to publish. Pro accepts up to 50 records in a rows array. Send a Pro key as a Bearer token.</p><p>Scan the <a href="${link(samples[0])}">Berlin demo</a> or request application/ld+json. Add ?tier=legitimate_interest or ?tier=authority and the corresponding Bearer token. Demos expose all tiers. SHA-256 covers the compact public response. The supplier hash covers the declared supplier fields.</p><p>ClearDPP uses a local W3C JSON-LD vocabulary inspired by DIN DKE SPEC 99100 and a GS1 Digital Link (ISO/IEC 18975) profile. Batched links use the ClearDPP serial-first route. Check qualifier order with external resolvers. The EU DPP Registry export is a draft, not an official schema or filing.</p><h2>MCP integration</h2><p>Connect via Streamable HTTP at ${base}/mcp. Call tools/list for schemas. Verification and compilation publishes the public tier and uses the same quota as the web app.</p></article>${anchor}`;
  else if (path === "/privacy")
    body =
      "<article>Checks send data to Cloudflare Workers. Published records and submitted supplier data persist in Cloudflare SQLite. The public tier is accessible to anyone. Protect repair, authority and collection tokens. Supplier links expire after seven days. Free allowances use a hashed network address. Optional AI sends pasted text to Workers AI. We use Preps analytics and Sentry for usage and errors. Contact hello@preps.in for deletion.</article>";
  else if (path === "/terms")
    body =
      "<article>Only publish data you are authorised to share. You remain responsible for identifiers, evidence, regulatory filings and label testing. Samples are fictional. Verification covers the stated technical checks only. Contact hello@preps.in about billing, corrections or removal.</article>";
  else if (
    path === "/eu-battery-passport-qr-checker" ||
    path === "/gs1-digital-link-dpp-validator"
  )
    body = `<article><label>Paste the URL from a QR scan or a JSON-LD passport<textarea id="input" placeholder="${link(samples[0])}"></textarea></label><button id="check">Check now →</button> <button class="secondary" id="example">Try sample</button><div id="result" role="status"></div></article>${anchor}`;
  else
    return shell(
      path,
      title,
      `<section class="hero"><div><small><i></i> REGULATION (EU) 2023/1542</small><h1>${path === "/" ? "EU Battery Passport<br>Compiler" : esc(title)}<span>.</span></h1><p>${intro} Verify 26 EU 2023/1542 battery passport rules, including GS1 Digital Link and GTIN Mod-10. Choose a sample for a live QR preview, then compile tiered JSON-LD for 18 Feb 2027.</p><div class="actions"><a class="btn" href="#workbench">Try a live sample ↓</a><a class="secondary" href="/eu-battery-passport-qr-checker">Check a QR link ↗</a></div></div><img src="/battery.svg" alt="Exploded view of a battery pack and its QR carrier"></section>
<div class="deadline"><strong>18 FEB 2027</strong> <span>Passport deadline for EV, all LMT and industrial batteries over 2 kWh</span><a href="/docs">Article 77 ↗</a></div>${bench(index, checkout, carbon) + anchor}`,
    );
  return shell(path, title, `<h1 class="sub">${esc(title)}</h1>${body}`);
}
export function badge(r: Row) {
  const passed = verify(r).checks.filter((c) => c.status === "pass").length;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="356" height="32" role="img" aria-label="EU Battery Passport | ${passed}/26 Verified | Class ${esc(r.carbonFootprintClass)}"><rect width="356" height="32" rx="5" fill="#20221e"/><path fill="#ffce00" d="M154 0h124v32H154z"/><g font-family="Arial,sans-serif" font-size="13" fill="white" font-weight="bold" y="21"><text x="12" y="21">EU Battery Passport</text><text x="168" y="21" fill="#222">${passed}/26 Verified</text><text x="289" y="21">Class ${esc(r.carbonFootprintClass || "–")}</text></g></svg>`;
}
export function passport(r: Row, demo: boolean) {
  const c = compile(r);
  return shell(
    link(r).slice(base.length),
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
      )}<h3>Safety & recycling</h3><p>${esc(r.extinguishingAgent)}. ${esc(r.recyclingInstructions)}</p><a href="/">Compiled & Verified by ClearDPP</a></article>`,
  );
}
