import type { Row } from "./samples";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PRESERVED_SNAKE_KEYS = new Set(["legitimate_interest"]);

function unpack(value: unknown): unknown {
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      // Leave malformed input for the usual shape checks.
    }
  }
  return value;
}

function isObject(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function own(obj: Row, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function stripDangerous(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDangerous);
  if (!isObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    entries.push([key, stripDangerous(field)]);
  }
  return Object.fromEntries(entries);
}

function camelize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelize);
  if (!isObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const camel = PRESERVED_SNAKE_KEYS.has(key)
      ? key
      : key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
    if (DANGEROUS_KEYS.has(camel)) continue;
    if (camel !== key && Object.hasOwn(value, camel)) continue;
    entries.push([camel, camelize(field)]);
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

export function normalizeResolverUri(raw: string): string {
  const trimmed = raw.trim();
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

export function normalizeGtin(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  if (/^[\d\s-]+$/.test(raw)) return raw.replace(/[\s-]+/g, "");
  return raw;
}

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
  "resolverUrl",
  "resolver_url",
  "resolver",
  "resolverDomain",
  "resolver_domain",
  "domain",
];

const gtinAliasKeys = ["productGtin", "gtin14", "gtin13", "ean13", "ean"];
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
  const row: Row = { ...camelized };

  if (typeof row.gtin !== "string" || !row.gtin.trim()) {
    const alias = firstNonBlankString(row, gtinAliasKeys);
    if (alias !== undefined) row.gtin = alias;
  }
  if (typeof row.gtin === "string") row.gtin = normalizeGtin(row.gtin);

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

  if (typeof row.gs1DigitalLink === "string")
    row.gs1DigitalLink = normalizeResolverUri(row.gs1DigitalLink);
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
  const gtinRaw =
    own(args, "gtin") ?? own(args, "product_gtin") ?? own(args, "productGtin");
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

export function normalizeMcpArguments(
  name: string,
  input: unknown,
): Row | undefined {
  const args = unpack(input);
  if (name === "verify_and_compile_battery_passport" && Array.isArray(args))
    return { rows: args.map(normalizePassportRow) };
  if (!isObject(args))
    return name === "validate_gs1_digital_link" ? {} : undefined;

  switch (name) {
    case "validate_gs1_digital_link":
      for (const key of uriKeys) {
        const value = own(args, key);
        if (typeof value === "string" && value.trim()) {
          const normalized = normalizeResolverUri(value);
          return { uri: maybeComposeDigitalLink(normalized, args) };
        }
      }
      return {};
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
      return { row: normalizePassportRow(unpack(row)) };
    }
  }
}
