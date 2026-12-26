import { repairHint } from "./repair";
import { Utils } from "digital-link.js";
import countries from "i18n-iso-countries";
import { documents, restricted, confidential, resolver } from "./compiler";
import { samples, type Row } from "./samples";
const digits = (g: string) =>
  typeof g === "string" && /^(?:\d{8}|\d{12,14})$/.test(g);
export function mod10(g: string) {
  return (
    digits(g) &&
    [...g].reverse().reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0) %
      10 ===
      0
  );
}
const safe = (s: string) =>
  typeof s === "string" && /^[\w.-]{1,20}$/.test(s) && s !== "." && s !== "..";
const isPrivateOrLocalHost = (hostname: string) => {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa")
  )
    return true;
  if (h.includes(":")) {
    return (
      h === "::" ||
      h === "::1" ||
      /^fe[89ab][0-9a-f]:/.test(h) ||
      /^f[cd][0-9a-f]{2}:/.test(h) ||
      h.startsWith("ff") ||
      h.startsWith("::ffff:")
    );
  }
  if (!h.includes(".")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  return false;
};
const https = (s: string) => {
  if (typeof s !== "string") return false;
  try {
    const u = new URL(s);
    return (
      /^https:\/\//.test(s) &&
      !u.username &&
      !u.password &&
      !/^https:\/\/[^/]*@/.test(s) &&
      !/[\s\\]/.test(s) &&
      !isPrivateOrLocalHost(u.hostname)
    );
  } catch {
    return false;
  }
};
export function isBareResolver(uri: string) {
  return /^https:\/\/[^/?#]+\/?$/.test(uri) && https(uri);
}
export function validateGs1DigitalLink(uri: string) {
  const errors: string[] = [],
    warnings: string[] = [];
  let gtin = "",
    serial = "",
    batch = "";
  if (!https(uri)) errors.push("Use an HTTPS resolver without credentials.");
  if (uri.length > 256)
    errors.push("Shorten the QR URL to 256 characters or fewer.");
  else if (uri.length > 120)
    warnings.push("Prefer 120 characters or fewer for etching.");
  try {
    let u = new URL(uri);
    if (/^\/(?:01\/\d{14}\/)?[\w-]+$/.test(u.pathname) && uri.length <= 256)
      u = new URL(Utils.decompressWebUri(uri));
    const m =
      /^\/01\/(\d+)\/(?:10\/([^/]+)\/)?21\/([^/]+)(?:\/10\/([^/]+))?$/.exec(
        u.pathname,
      );
    if (
      !m ||
      (m[2] && m[4]) ||
      u.hash ||
      u.search ||
      uri.includes("/../") ||
      uri.includes("/./")
    )
      throw Error();
    gtin = m[1];
    serial = m[3];
    batch = m[2] || m[4] || "";
    if (!mod10(gtin))
      errors.push("Correct GTIN length or GS1 Mod-10 check digit.");
    if (!safe(serial) || (batch && !safe(batch))) throw Error();
  } catch {
    errors.push(
      "Use AI 01 GTIN, AI 21 serial and optional AI 10 batch with 1–20 safe characters.",
    );
  }
  return {
    valid: !errors.length,
    gtin: mod10(gtin) ? gtin.padStart(14, "0") : "",
    serial,
    batch,
    errors,
    warnings,
    length: uri.length,
  };
}
export const codes: Record<string, string> = {
  LFP: "85076000",
  NMC: "85076000",
  NCA: "85076000",
  LCO: "85076000",
  LMO: "85076000",
  LTO: "85076000",
  "Na-ion": "85078000",
  "Pb-Acid": "85072080",
  NiMH: "85075000",
  "Ni-Cd": "85073020",
};
export const categories = ["EV", "LMT", "INDUSTRIAL", "SLI", "PORTABLE"];
export function scope(r: Row) {
  const c = r.batteryCategory;
  const mandatory =
    c === "EV" || c === "LMT" || (c === "INDUSTRIAL" && r.ratedEnergyKwh > 2);
  return {
    mandatory,
    deadline: "2027-02-18",
    tiers: mandatory ? ["public", "legitimate_interest", "authority"] : [],
    taricCode: Object.hasOwn(codes, r.chemistry) ? codes[r.chemistry] : codes,
  };
}
const filled = (v: unknown) => typeof v === "string" && !!v.trim();
const date = (v: string) =>
  typeof v === "string" &&
  /^\d{4}-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString().startsWith(v);
const range = (x: number, a = 0, b = 100) =>
  Number.isFinite(x) && x >= a && x <= b;
export function verify(r: Row) {
  const checks: {
    id: string;
    field: string;
    severity: "warning" | "error";
    status: "pass" | "warning" | "fail";
    message: string;
  }[] = [];
  function rule(ok: boolean, field: string, message: string, warning = false) {
    checks.push({
      id: "DPP-" + String(checks.length + 1).padStart(2, "0"),
      field,
      severity: warning ? "warning" : "error",
      status: ok ? "pass" : warning ? "warning" : "fail",
      message,
    });
  }
  const { tiers, registry, gs1DigitalLink } = documents(r),
    s = scope(r),
    uri = r.gs1DigitalLink ?? r["@id"] ?? gs1DigitalLink;
  const eori =
    typeof r.economicOperatorEori === "string" &&
    /^[A-Z]{2}[A-Z0-9]{1,15}$/.test(r.economicOperatorEori);
  const cn =
    Object.hasOwn(codes, r.chemistry) && codes[r.chemistry] === r.taricCode;
  rule(
    digits(r.gtin),
    "gtin",
    "Enter 8, 12, 13 or 14 digits including leading zeros.",
  );
  rule(mod10(r.gtin), "gtin", "Recalculate the GS1 Mod-10 check digit.");
  rule(
    safe(r.serial),
    "serial",
    "Use 1–20 letters, digits, dots, hyphens or underscores.",
  );
  rule(
    r.batch == null || r.batch === "" || safe(r.batch),
    "batch",
    "Use 1–20 URL-safe characters or omit the lot.",
  );
  rule(
    uri === gs1DigitalLink &&
      uri.startsWith(resolver + "/01/") &&
      mod10(r.gtin) &&
      safe(r.serial) &&
      (!r.batch || safe(r.batch)),
    "gs1DigitalLink",
    "Match the dpp.pistacks.com resolver, GTIN-14, serial and lot.",
  );
  rule(
    eori &&
      filled(r.manufacturerName) &&
      typeof r.manufacturingCountry === "string" &&
      /^[A-Z]{2}$/.test(r.manufacturingCountry) &&
      countries.isValid(r.manufacturingCountry),
    "economicOperatorEori",
    "Enter the EORI (2 letters followed by 1–15 letters or digits), manufacturer name and two-letter ISO manufacturing country code.",
  );
  rule(
    date(r.manufacturingDate) &&
      date(r.placingOnMarketDate) &&
      r.placingOnMarketDate >= r.manufacturingDate,
    "placingOnMarketDate",
    "Use YYYY-MM-DD dates with market placement on or after manufacture.",
  );
  rule(
    categories.includes(r.batteryCategory) && cn,
    "taricCode",
    "Match the eight-digit CN code to chemistry and choose a battery category.",
  );
  rule(
    categories.includes(r.batteryCategory) &&
      Number.isFinite(r.ratedEnergyKwh) &&
      r.ratedEnergyKwh > 0,
    "batteryCategory",
    "Set category and positive kWh to determine Article 77 scope.",
  );
  const energy = r.ratedEnergyKwh,
    v = r.nominalVoltageV;
  rule(
    [energy, v, r.ratedCapacityAh, r.massKg].every(
      (x) => Number.isFinite(x) && x > 0,
    ),
    "ratedCapacityAh",
    "Enter positive Ah, V, kWh and mass in kg.",
  );
  rule(
    energy > 0 &&
      Math.abs((r.ratedCapacityAh * v) / 1000 - energy) / energy <=
        0.05 + Number.EPSILON,
    "ratedEnergyKwh",
    "Match Ah × V ÷ 1,000 within 5% of declared kWh.",
  );
  rule(
    range(r.minVoltageV, Number.MIN_VALUE, v) &&
      range(r.maxVoltageV, v, Infinity),
    "minVoltageV",
    "Bracket nominal voltage with positive minimum and maximum voltages.",
  );
  rule(
    range(r.cycleLifeCount, 100, Infinity) &&
      range(r.calendarLifeYears, 1, Infinity) &&
      range(r.capacityFadeThresholdPct, 50, 95),
    "cycleLifeCount",
    "Specify ≥100 cycles, ≥1 year and 50–95% capacity threshold.",
  );
  rule(
    Object.hasOwn(codes, r.chemistry) &&
      r.chemistry !== "Ni-Cd" &&
      ["cylindrical", "prismatic", "pouch"].includes(r.cellFormFactor),
    "chemistry",
    "Select a supported chemistry and cylindrical, prismatic or pouch cells.",
  );
  const cf = r.carbonFootprintKgCo2ePerKwh;
  rule(
    range(cf, 15, 250),
    "carbonFootprintKgCo2ePerKwh",
    range(cf, Number.MIN_VALUE, 1000)
      ? "Check the supplier value in kg CO₂e/kWh. Values outside 15–250 are advisory."
      : "Enter more than 0 and at most 1,000 kg CO₂e/kWh. Use intensity per kWh of lifetime energy delivered.",
    range(cf, Number.MIN_VALUE, 1000),
  );
  const parts = [
    r.cfRawMaterialsPct,
    r.cfManufacturingPct,
    r.cfDistributionPct,
    r.cfEndOfLifePct,
  ];
  rule(
    parts.every((x) => x == null || x === "") ||
      (parts.every((x) => range(x)) &&
        Math.abs(parts.reduce((a, b) => a + b, 0) - 100) <= 0.5),
    "cfRawMaterialsPct",
    "Supply all four lifecycle shares totalling 100 ± 0.5%.",
  );
  rule(
    !s.mandatory || ["A", "B", "C", "D", "E"].includes(r.carbonFootprintClass),
    "carbonFootprintClass",
    "Select an A–E carbon class for in-scope batteries.",
  );
  rule(
    [
      r.recycledCobaltPct,
      r.recycledLithiumPct,
      r.recycledNickelPct,
      r.recycledLeadPct,
    ].every((x) => range(x)),
    "recycledLithiumPct",
    "Set each recycled share between 0 and 100%.",
  );
  const chem = r.chemistry;
  rule(
    (!["NMC", "NCA", "LCO"].includes(chem) || r.recycledCobaltPct >= 16) &&
      (!["NMC", "NCA", "NiMH"].includes(chem) || r.recycledNickelPct >= 6) &&
      (codes[chem] !== "85076000" || r.recycledLithiumPct >= 6) &&
      (chem !== "Pb-Acid" || r.recycledLeadPct >= 85),
    "recycledContent",
    "Review 2031 targets for relevant materials (Co 16%, Li 6%, Ni 6%, Pb 85%).",
    true,
  );
  rule(
    range(r.mercuryPpm, 0, 5) &&
      range(
        r.cadmiumPpm,
        0,
        ["LMT", "PORTABLE"].includes(r.batteryCategory) ? 20 : Infinity,
      ) &&
      range(r.leadPpm, 0, Infinity) &&
      filled(r.extinguishingAgent),
    "mercuryPpm",
    "Check nonnegative ppm, Hg ≤5, LMT/portable Cd ≤20 and extinguishing agent.",
  );
  rule(
    https(r.disassemblyManualUrl),
    "disassemblyManualUrl",
    "Link the repair manual over HTTPS.",
  );
  rule(
    filled(r.docReference) && filled(r.testReportRef),
    "docReference",
    "Add both conformity and test report references.",
  );
  rule(
    r.ceMarked === true,
    "ceMarked",
    "Confirm CE and separate collection markings.",
  );
  const t = r.tiers ?? tiers;
  rule(
    [...restricted, ...confidential].every(
      (k) => !Object.hasOwn(t.public ?? {}, k),
    ) &&
      confidential.every(
        (k) => !Object.hasOwn(t.legitimate_interest ?? {}, k),
      ) &&
      Object.keys(tiers).every(
        (k) => JSON.stringify(t[k]) === JSON.stringify((tiers as Row)[k]),
      ) &&
      Object.keys(samples[0]).every(
        (k) => r[k] == null || typeof r[k] === typeof samples[0][k],
      ),
    "tiers",
    "Use flat typed fields and keep repair and authority data in their assigned tiers.",
  );
  rule(
    eori &&
      cn &&
      mod10(r.gtin) &&
      safe(r.serial) &&
      (!r.batch || safe(r.batch)) &&
      uri === gs1DigitalLink &&
      https(registry.passportEndpointUrl) &&
      Object.entries(registry).every(
        ([k, v]) => (r.registry ?? registry)[k] === v,
      ),
    "registry",
    "Rebuild the registry envelope with matching identifier, EORI, CN, endpoint and SHA-256.",
  );
  rule(
    uri.length <= 120,
    "gs1DigitalLink",
    "Prefer ≤120 characters. Maximum 256.",
    uri.length <= 256,
  );
  const failure = checks.find((x) => x.status === "fail");
  return {
    valid: !failure,
    ...(failure && (["DPP-06", "DPP-15"].includes(failure.id) ||
      checks.some((c) => c.id === "DPP-05" && c.status === "fail"))
      ? { repairHint: repairHint(0, failure) }
      : {}),
    checks,
    scope: s,
    gs1DigitalLink: mod10(r.gtin) ? gs1DigitalLink : "",
  };
}
