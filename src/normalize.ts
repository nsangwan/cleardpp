import type { Row } from "./samples";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PRESERVED_SNAKE_KEYS = new Set(["legitimate_interest"]);
const MAX_UNPACK_BYTES = 262_144;
const MAX_UNWRAP_DEPTH = 4;
const MAX_WALK_DEPTH = 12;
const MAX_WALK_NODES = 2000;

const ENVELOPE_KEYS = [
  "arguments",
  "input",
  "payload",
  "data",
  "params",
] as const;

const uriKeys = [
  "uri",
  "url",
  "link",
  "digital_link",
  "digitalLink",
  "gs1_uri",
  "gs1Uri",
  "gs1_digital_link",
  "gs1DigitalLink",
  "digital_link_uri",
  "digitalLinkUri",
  "gs1DigitalLinkUri",
  "gs1_digital_link_uri",
  "gs1DigitalLinkUrl",
  "gs1_digital_link_url",
  "digitalLinkUrl",
  "digital_link_url",
  "gs1Url",
  "gs1_url",
  "resolverUrl",
  "resolver_url",
  "resolver",
  "resolverDomain",
  "resolver_domain",
  "domain",
];

const DIRECT_TOOL_KEYS = new Set([
  ...uriKeys,
  "gtin",
  "product_gtin",
  "productGtin",
  "serial",
  "serial_number",
  "serialNumber",
  "batteryCategory",
  "battery_category",
  "category",
  "ratedEnergyKwh",
  "rated_energy_kwh",
  "energy_kwh",
  "kwh",
  "rows",
  "row",
  "passport",
  "passports",
  "record",
  "records",
  "battery",
]);

function unpack(value: unknown): unknown {
  if (
    typeof value === "string" &&
    value.length <= MAX_UNPACK_BYTES &&
    /^\s*[\[{"']/.test(value)
  ) {
    const trimmed = value.trim();
    if (
      trimmed.startsWith("{") ||
      trimmed.startsWith("[") ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // Leave malformed input for the usual shape checks.
      }
    }
  }
  return value;
}

function isObject(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function own(obj: Row, key: string): unknown {
  return !DANGEROUS_KEYS.has(key) && Object.hasOwn(obj, key)
    ? obj[key]
    : undefined;
}

function unwrapEnvelope(value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const unpacked = unpack(current);
    if (unpacked !== current) {
      current = unpacked;
      continue;
    }
    if (!isObject(current)) break;
    const hasDirectKey = Object.keys(current).some((k) =>
      DIRECT_TOOL_KEYS.has(k),
    );
    if (hasDirectKey) break;
    let unwrapped: unknown = undefined;
    for (const key of ENVELOPE_KEYS) {
      const candidate = own(current, key);
      if (
        isObject(candidate) ||
        Array.isArray(candidate) ||
        (typeof candidate === "string" && candidate.trim())
      ) {
        unwrapped = candidate;
        break;
      }
    }
    if (unwrapped === undefined) break;
    current = unwrapped;
  }
  return current;
}

function stripDangerous(
  value: unknown,
  depth = 0,
  budget = { remaining: MAX_WALK_NODES },
): unknown {
  if (depth > MAX_WALK_DEPTH || budget.remaining <= 0) return undefined;
  budget.remaining--;
  if (Array.isArray(value))
    return value.map((item) => stripDangerous(item, depth + 1, budget));
  if (!isObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (budget.remaining <= 0) break;
    entries.push([key, stripDangerous(field, depth + 1, budget)]);
  }
  return Object.fromEntries(entries);
}

function camelize(
  value: unknown,
  depth = 0,
  budget = { remaining: MAX_WALK_NODES },
): unknown {
  if (depth > MAX_WALK_DEPTH || budget.remaining <= 0) return undefined;
  budget.remaining--;
  if (Array.isArray(value))
    return value.map((item) => camelize(item, depth + 1, budget));
  if (!isObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const camel = PRESERVED_SNAKE_KEYS.has(key)
      ? key
      : key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
    if (DANGEROUS_KEYS.has(camel)) continue;
    if (camel !== key && Object.hasOwn(value, camel)) continue;
    if (budget.remaining <= 0) break;
    entries.push([camel, camelize(field, depth + 1, budget)]);
  }
  return Object.fromEntries(entries);
}

function isPublicBareHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    !h ||
    h.includes(":") ||
    h.startsWith("[") ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa")
  )
    return false;
  const labels = h.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return false;
  return labels.every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  );
}

function unwrapUrlFormatting(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 3 && s; i++) {
    const md =
      /^\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/.exec(s);
    if (md) {
      s = md[1].trim();
      continue;
    }
    if (
      (s.startsWith("`") && s.endsWith("`") && s.length >= 2) ||
      (s.startsWith("<") && s.endsWith(">") && s.length >= 2) ||
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
    ) {
      s = s.slice(1, -1).trim();
      continue;
    }
    break;
  }
  return s;
}

export function normalizeResolverUri(raw: string): string {
  const trimmed = unwrapUrlFormatting(raw);
  if (!trimmed) return "";
  if (/[\s\\@]/.test(trimmed)) return trimmed;
  if (/^https:\/\//i.test(trimmed))
    return trimmed.replace(/^https:\/\//i, "https://");
  // Leave any explicit non-HTTPS scheme (http:, javascript:, data:, ftp:, etc.)
  // or path-only/protocol-relative values untouched so DPP-05 rejects them.
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed) || trimmed.startsWith("/"))
    return trimmed;
  try {
    const candidate = "https://" + trimmed;
    const u = new URL(candidate);
    if (u.username || u.password) return trimmed;
    if (!isPublicBareHostname(u.hostname)) return trimmed;
    return candidate;
  } catch {
    return trimmed;
  }
}

export function normalizeGtin(raw: string): string {
  const value = raw.trim();
  // Only unwrap a standalone AI 01. Never consume a serial or infer missing digits.
  const ai = /^\(01\)\s*(\d{14})$/.exec(value);
  if (ai) return ai[1];
  const decimal = /^(\d{8}|\d{12,14})\.0+$/.exec(value);
  if (decimal) return decimal[1];
  return /^\d[\d\s-]*\d$/.test(value) ? value.replace(/[\s-]+/g, "") : value;
}

function gtinField(row: Row): unknown {
  const primary = own(row, "gtin");
  if (primary != null && (typeof primary !== "string" || primary.trim())) return primary;
  const aliases = Object.keys(row).filter((key) =>
    key !== "gtin" && typeof row[key] === "string" && row[key].trim() &&
    /^(?:gtin(?:8|12|13|14)?|productgtin|ean(?:8|13)?|upc(?:a)?)$/i.test(
      key.replace(/[ _-]/g, ""),
    ),
  );
  return aliases.length === 1 ? row[aliases[0]] : primary;
}

export function operatorColumn(header: string) {
  const key = header.toLowerCase().replace(/[\s_./#-]+/g, "");
  if (/^(?:(?:economic)?operator|importer)?eori(?:no|number|id)?$/.test(key))
    return "economicOperatorEori";
  if (/^(?:manufacturer(?:legal)?name|manufacturer|mfrname|mfgname|oemname)$/.test(key))
    return "manufacturerName";
  if (/^(?:(?:manufacturing|mfg|production|origin)country|countryof(?:manufacture|manufacturing|origin)|country)(?:code|iso2)?$/.test(key))
    return "manufacturingCountry";
}

export function normalizeEori(raw: string) {
  const value = raw.trim();
  // Only remove separators between groups. Check ASCII before case conversion.
  return /^[a-zA-Z]{2}(?:[ \t]*(?:-[ \t]*)?[a-zA-Z0-9])+$/.test(value)
    ? value.replace(/[ \t-]/g, "").toUpperCase()
    : value;
}

export function normalizeOperator(row: Row): Row {
  const result = { ...row };
  if (typeof row.economicOperatorEori === "string")
    result.economicOperatorEori = normalizeEori(row.economicOperatorEori);
  if (typeof row.manufacturerName === "string")
    result.manufacturerName = row.manufacturerName.trim();
  const country = row.manufacturingCountry;
  if (typeof country === "string" && /^[a-zA-Z]{2}$/.test(country.trim()))
    result.manufacturingCountry = country.trim().toUpperCase();
  return result;
}

export function normalizeRowGtin(row: Row): Row {
  const gtin = gtinField(row);
  return typeof gtin === "string" ? { ...row, gtin: normalizeGtin(gtin) } : row;
}

const serialAliasKeys = ["serialNumber"];
const batchAliasKeys = ["batchNumber", "lotNumber", "lot"];

function firstNonBlankString(obj: Row, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = own(obj, key);
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function normalizePassportRow(value: unknown): unknown {
  const camelized = camelize(value);
  if (!isObject(camelized)) return camelized;
  const row = normalizeOperator(normalizeRowGtin(camelized));

  if (typeof row.serial !== "string" || !row.serial.trim()) {
    const alias = firstNonBlankString(row, serialAliasKeys);
    if (alias !== undefined) row.serial = alias;
  }
  if (typeof row.serial === "string") row.serial = row.serial.trim();

  if (row.batch === undefined) {
    const alias = firstNonBlankString(row, batchAliasKeys);
    if (alias !== undefined) row.batch = alias;
  }
  if (typeof row.batch === "string") row.batch = row.batch.trim();

  if (row.gs1DigitalLink == null && row["@id"] == null) {
    const links = [
      "gs1DigitalLinkUri",
      "gs1DigitalLinkUrl",
      "gs1Uri",
      "gs1Url",
      "digitalLink",
      "digitalLinkUrl",
      "digitalLinkUri",
    ].filter((key) => Object.hasOwn(row, key));
    if (links.length)
      row.gs1DigitalLink =
        links.length === 1 && typeof row[links[0]] === "string"
          ? row[links[0]]
          : "";
  }
  for (const key of ["gs1DigitalLink", "@id"])
    if (typeof row[key] === "string") row[key] = normalizeResolverUri(row[key]);
  if (typeof row.disassemblyManualUrl === "string")
    row.disassemblyManualUrl = normalizeResolverUri(row.disassemblyManualUrl);

  return row;
}

function maybeComposeDigitalLink(uri: string, args: Row): string {
  if (!/^https:\/\//.test(uri)) return uri;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return uri;
  }
  if (u.username || u.password || /^https?:\/\/[^/]*@/.test(uri)) return uri;
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return uri;
  const gtinRaw = gtinField(args);
  const serialRaw =
    own(args, "serial") ??
    own(args, "serial_number") ??
    own(args, "serialNumber");
  if (typeof gtinRaw !== "string" || typeof serialRaw !== "string") return uri;
  const gtin = normalizeGtin(gtinRaw);
  const serial = serialRaw.trim();
  if (typeof gtin !== "string" || !gtin || !serial) return uri;
  const batchRaw =
    own(args, "batch") ??
    own(args, "batch_number") ??
    own(args, "batchNumber") ??
    own(args, "lot");
  const batch = typeof batchRaw === "string" ? batchRaw.trim() : "";
  return `${u.origin}/01/${gtin}/21/${serial}${batch ? `/10/${batch}` : ""}`;
}

const wrappers = [
  ...ENVELOPE_KEYS,
  "row",
  "record",
  "passport",
  "battery",
  "args",
  "toolArguments",
  "tool_arguments",
];

// Inspect wrappers before normalization discards metadata. Arrays are checked
// per row so a sample in a mixed batch does not suppress real records.
export function someArgumentMatches(
  input: unknown,
  matches: (row: Row) => boolean,
  depth = 0,
): boolean {
  if (depth > MAX_WALK_DEPTH) return false;
  const value = unpack(input);
  if (value !== input) return someArgumentMatches(value, matches, depth + 1);
  if (!isObject(value)) return false;
  return (
    matches(value) ||
    wrappers.some(
      (key) =>
        Object.hasOwn(value, key) &&
        someArgumentMatches(value[key], matches, depth + 1),
    )
  );
}

function digitalLinkArguments(input: unknown): Row {
  let current = input;
  for (let depth = 0; depth <= MAX_UNWRAP_DEPTH; depth++) {
    const unpacked = unpack(current);
    if (typeof unpacked === "string" && unpacked !== current) {
      current = unpacked;
      continue;
    }
    current = unpacked;
    if (typeof current === "string") {
      if (/^\s*[{"\[]/.test(current) && !/^\s*\[.*?\]\(/.test(current))
        return {};
      const uri = normalizeResolverUri(current);
      return uri ? { uri } : {};
    }
    if (!isObject(current)) return {};
    const target = current;
    let uri: string | undefined;
    for (const key of uriKeys) {
      const raw = own(target, key);
      if (typeof raw !== "string" || !raw.trim()) continue;
      const candidate = normalizeResolverUri(raw);
      if (!candidate || (uri !== undefined && candidate !== uri)) return {};
      uri = candidate;
    }
    if (uri) return { uri: maybeComposeDigitalLink(uri, target) };
    const nested = wrappers.filter((key) => Object.hasOwn(target, key));
    if (nested.length !== 1) return {};
    current = own(target, nested[0]);
  }
  return {};
}

export function normalizeMcpArguments(
  name: string,
  input: unknown,
): Row | undefined {
  if (name === "validate_gs1_digital_link") return digitalLinkArguments(input);
  const args = unwrapEnvelope(input);
  if (name === "verify_and_compile_battery_passport" && Array.isArray(args))
    return { rows: args.map(normalizePassportRow) };
  if (!isObject(args)) return undefined;

  switch (name) {
    case "check_battery_passport_scope": {
      const clean = stripDangerous(args) as Row;
      const category =
        own(clean, "batteryCategory") ??
        own(clean, "battery_category") ??
        own(clean, "category");
      const energy =
        own(clean, "ratedEnergyKwh") ??
        own(clean, "rated_energy_kwh") ??
        own(clean, "energy_kwh") ??
        own(clean, "kwh");
      return {
        ...clean,
        batteryCategory:
          typeof category === "string"
            ? category.trim().toUpperCase()
            : category,
        ratedEnergyKwh: typeof energy === "string" ? Number(energy) : energy,
      };
    }
    case "verify_and_compile_battery_passport": {
      const rows =
        own(args, "rows") ??
        (own(args, "row") == null
          ? (own(args, "records") ?? own(args, "passports"))
          : undefined);
      if (rows != null) {
        const unpacked = unpack(rows);
        return {
          rows: Array.isArray(unpacked)
            ? unpacked.map(normalizePassportRow)
            : camelize(unpacked),
        };
      }
      const row =
        own(args, "row") ??
        own(args, "passport") ??
        own(args, "record") ??
        own(args, "battery") ??
        args;
      return { row: normalizePassportRow(unwrapEnvelope(row)) };
    }
  }
}
