import { normalizeGtin } from "./normalize";
import countries from "i18n-iso-countries";
import enLocale from "i18n-iso-countries/langs/en.json";
import { codes, mod10 } from "./verifier";

countries.registerLocale(enLocale);

export type EvidenceQualifier = "lt" | "lte" | "nd" | "below_loq" | "ambiguous";
export type EvidenceMethod = "exact" | "converted" | "inferred" | "ai";

export type EvidenceSource = {
  filename: string;
  sheet?: string;
  row?: number;
  cell?: string;
  page?: number;
};

export type EvidenceEntry = {
  rowIndex: number;
  field: string;
  rawValue: string;
  rawUnit?: string;
  normalizedValue?: string | number | boolean;
  qualifier?: EvidenceQualifier;
  source: EvidenceSource;
  method: EvidenceMethod;
  reviewRequired: boolean;
  warning?: string;
};

export const MAX_ZIP_ENTRIES = 100;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 12 * 1024 * 1024; // 12 MiB

/**
 * Pure-JS ZIP Central Directory header scan to bound XLSX archive expansion
 * before invoking SheetJS decompression.
 */
export function inspectZipBounds(bytes: Uint8Array): {
  ok: boolean;
  entries: number;
  uncompressedBytes: number;
  error?: string;
} {
  if (bytes.length < 22) {
    return { ok: false, entries: 0, uncompressedBytes: 0, error: "File is too small to be a valid XLSX archive." };
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end (max comment 65535)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const searchStart = Math.max(0, bytes.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, entries: 0, uncompressedBytes: 0, error: "Invalid or encrypted XLSX archive (missing ZIP directory)." };
  }
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    return {
      ok: false,
      entries: totalEntries,
      uncompressedBytes: 0,
      error: `Workbook archive has ${totalEntries} entries (maximum ${MAX_ZIP_ENTRIES}).`,
    };
  }
  if (cdOffset + cdSize > bytes.length) {
    return { ok: false, entries: totalEntries, uncompressedBytes: 0, error: "Corrupted XLSX central directory bounds." };
  }
  let pos = cdOffset;
  let uncompressedBytes = 0;
  let count = 0;
  while (pos + 46 <= cdOffset + cdSize && count < totalEntries) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const generalFlag = view.getUint16(pos + 8, true);
    if ((generalFlag & 0x01) !== 0) {
      return { ok: false, entries: totalEntries, uncompressedBytes, error: "Password-protected or encrypted XLSX workbooks are not supported." };
    }
    const uncomp = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (uncomp === 0xffffffff) {
      return { ok: false, entries: totalEntries, uncompressedBytes, error: "ZIP64 oversized XLSX archives are not supported." };
    }
    uncompressedBytes += uncomp;
    if (uncompressedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      return {
        ok: false,
        entries: totalEntries,
        uncompressedBytes,
        error: `Workbook expands beyond the 12 MiB safety limit (${Math.round(uncompressedBytes / (1024 * 1024))} MiB).`,
      };
    }
    pos += 46 + nameLen + extraLen + commentLen;
    count++;
  }
  return { ok: true, entries: count, uncompressedBytes };
}

export function computeMod10CheckDigit(bodyDigits: string): string | null {
  if (!/^\d{7}$|^\d{11,13}$/.test(bodyDigits)) return null;
  const sum = [...bodyDigits]
    .reverse()
    .reduce((acc, d, idx) => acc + Number(d) * (idx % 2 === 0 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
}

export function diagnoseGtin(raw: string): {
  cleaned: string;
  validLength: boolean;
  validMod10: boolean;
  gtin14?: string;
  expectedGtin?: string;
  scientificTruncated?: boolean;
  message: string;
} {
  const trimmed = String(raw ?? "").trim();
  if (/^\d+(?:[.,]\d+)?e\+\d+$/i.test(trimmed)) {
    return {
      cleaned: trimmed,
      validLength: false,
      validMod10: false,
      scientificTruncated: true,
      message: "GTIN appears truncated by spreadsheet scientific notation; re-export GTIN as text.",
    };
  }
  const cleaned = normalizeGtin(trimmed);
  const validLength = /^(?:\d{8}|\d{12,14})$/.test(cleaned);
  if (!validLength) {
    return {
      cleaned,
      validLength: false,
      validMod10: false,
      message: "GTIN must be 8, 12, 13, or 14 digits including leading zeros.",
    };
  }
  if (mod10(cleaned)) {
    return {
      cleaned,
      validLength: true,
      validMod10: true,
      gtin14: cleaned.padStart(14, "0"),
      message: "Valid GS1 GTIN check digit.",
    };
  }
  const body = cleaned.slice(0, -1);
  const expectedDigit = computeMod10CheckDigit(body);
  const expectedGtin = expectedDigit != null ? (body + expectedDigit).padStart(14, "0") : undefined;
  return {
    cleaned,
    validLength: true,
    validMod10: false,
    expectedGtin,
    message: expectedGtin
      ? `GS1 Mod-10 check digit failed (expected trailing digit ${expectedDigit} -> ${expectedGtin}).`
      : "GS1 Mod-10 check digit failed.",
  };
}

export function parseGs1ElementString(raw: string): {
  gtin?: string;
  serial?: string;
  batch?: string;
} | null {
  const s = String(raw ?? "").trim();
  if (!/\(01\)/.test(s)) return null;
  const gtin = /\(01\)\s*(\d{14})(?=\s*(?:\(|$))/.exec(s)?.[1];
  const serial = /\(21\)\s*([^\s(]+)/.exec(s)?.[1];
  const batch = /\(10\)\s*([^\s(]+)/.exec(s)?.[1];
  if (!gtin && !serial && !batch) return null;
  return { gtin, serial, batch };
}

export type ParsedNumberResult = {
  value?: number;
  unit?: string;
  qualifier?: EvidenceQualifier;
  reviewRequired: boolean;
  warning?: string;
};

/**
 * Deterministic localized number & unit parser.
 * Handles EU ("1.250,50", "0,72"), US ("1,250.50"), space-grouped ("15 000", "5\u202f600"),
 * flags ambiguous "1,250" without locale context, and preserves detection-limit qualifiers
 * ("ND", "Below LOQ", "< 5 ppm") without coercing to numeric values.
 */
export function parseLocalizedNumberAndUnit(rawInput: unknown): ParsedNumberResult {
  if (typeof rawInput === "number") {
    if (!Number.isFinite(rawInput)) return { reviewRequired: true, warning: "Non-finite numeric value." };
    return { value: rawInput, reviewRequired: false };
  }
  const raw = String(rawInput ?? "").trim();
  if (!raw) return { reviewRequired: false };

  // Detection-limit & non-detect qualifiers — NEVER coerce to 0 or upper bound
  if (/^(?:n\/?d|not\s+detected|non[-\s]?detect|undetected)$/i.test(raw)) {
    return {
      qualifier: "nd",
      reviewRequired: true,
      warning: `Non-detect ("${raw}") preserved as evidence — confirm laboratory detection limit before verification.`,
    };
  }
  if (/^(?:<\s*loq|below\s+loq|b\.?l\.?o\.?q\.?|<\s*lod|below\s+lod)$/i.test(raw)) {
    return {
      qualifier: "below_loq",
      reviewRequired: true,
      warning: `Below limit of quantification ("${raw}") preserved as evidence — confirm numeric limit before verification.`,
    };
  }
  const boundMatch = /^(<=|<|≤)\s*(.+)$/.exec(raw);
  if (boundMatch) {
    const op = boundMatch[1];
    return {
      qualifier: op === "<" ? "lt" : "lte",
      reviewRequired: true,
      warning: `Bounded measurement ("${raw}") preserved as evidence — do not silently coerce upper bound to exact measurement.`,
    };
  }

  // Extract explicit unit suffix with word boundaries (longer units matched first)
  let working = raw.replace(/[\u00a0\u202f\u2009]/g, " ").trim();
  let unit: string | undefined;
  const unitPatterns: [RegExp, string][] = [
    [/\bkg\s*co2e\s*\/\s*kwh\b/i, "kg_co2e_per_kwh"],
    [/\bkg\s*co₂e\s*\/\s*kwh\b/i, "kg_co2e_per_kwh"],
    [/\bkg\s*co2e\b/i, "kg_co2e"],
    [/\bkg\s*co₂e\b/i, "kg_co2e"],
    [/\bmg\s*\/\s*kg\b/i, "mg/kg"],
    [/\bppm\b/i, "ppm"],
    [/\bkwh\b/i, "kWh"],
    [/\bwh\b/i, "Wh"],
    [/\bkw\b/i, "kW"],
    [/\bmah\b/i, "mAh"],
    [/\bah\b/i, "Ah"],
    [/\bkg\b/i, "kg"],
    [/\bg\b/i, "g"],
    [/\bmv\b/i, "mV"],
    [/\bv\b/i, "V"],
    [/\bcycles?\b/i, "cycles"],
    [/\byears?\b|\byrs?\b/i, "years"],
    [/%/, "%"],
  ];
  for (const [re, canonicalUnit] of unitPatterns) {
    if (re.test(working)) {
      unit = canonicalUnit;
      working = working.replace(re, "").trim();
      break;
    }
  }

  // Remove space thousands separators (e.g. "15 000" or "5 600")
  const spaceGrouped = working.replace(/(?<=\d)\s+(?=\d{3}(?:\b|[.,]))/g, "");

  // Reject non-numeric garbage
  if (!/^[+-]?[\d.,]+(?:e[+-]?\d+)?$/i.test(spaceGrouped)) {
    return {
      unit,
      reviewRequired: true,
      warning: `Could not parse numeric value from "${raw}".`,
    };
  }

  const hasComma = spaceGrouped.includes(",");
  const hasDot = spaceGrouped.includes(".");

  let normalizedStr = spaceGrouped;
  if (hasComma && hasDot) {
    const lastComma = spaceGrouped.lastIndexOf(",");
    const lastDot = spaceGrouped.lastIndexOf(".");
    if (lastComma > lastDot) {
      // EU: 1.250,50 -> 1250.50
      normalizedStr = spaceGrouped.replace(/\./g, "").replace(",", ".");
    } else {
      // US: 1,250.50 -> 1250.50
      normalizedStr = spaceGrouped.replace(/,/g, "");
    }
  } else if (hasComma) {
    const parts = spaceGrouped.split(",");
    if (parts.length > 2) {
      // Multiple commas: US thousands e.g. 1,250,000
      if (parts.slice(1).every((p) => p.length === 3)) {
        normalizedStr = spaceGrouped.replace(/,/g, "");
      } else {
        return { unit, qualifier: "ambiguous", reviewRequired: true, warning: `Ambiguous comma-formatted number "${raw}".` };
      }
    } else {
      const frac = parts[1];
      // Single comma + exactly 3 digits + non-zero integer part (e.g. "1,250") is ambiguous between EU 1.25 and US 1250!
      if (frac.length === 3 && !/^[+-]?0$/.test(parts[0])) {
        return {
          unit,
          qualifier: "ambiguous",
          reviewRequired: true,
          warning: `Ambiguous number "${raw}" (could be EU decimal or US thousands). Confirm exact value.`,
        };
      }
      // Unambiguous EU decimal comma (e.g. "0,72", "51,2", "0,70785", "48,0")
      normalizedStr = spaceGrouped.replace(",", ".");
    }
  }

  const value = Number(normalizedStr);
  if (!Number.isFinite(value)) {
    return { unit, reviewRequired: true, warning: `Invalid numeric value "${raw}".` };
  }
  return { value, unit, reviewRequired: false };
}

/**
 * Normalize ISO, EU (DD.MM.YYYY), slash (YYYY/MM/DD or DD/MM/YYYY),
 * and Excel 1900 / 1904 serial dates strictly in UTC without timezone drift.
 */
export function normalizeDate(
  rawInput: unknown,
  date1904 = false,
): { value?: string; reviewRequired: boolean; warning?: string } {
  if (typeof rawInput === "number" && Number.isFinite(rawInput)) {
    // Reject Excel 1900 leap-year bug serial 60
    if (!date1904 && Math.floor(rawInput) === 60) {
      return { reviewRequired: true, warning: "Invalid Excel 1900 leap-year serial date (60)." };
    }
    const baseMs = date1904
      ? Date.UTC(1904, 0, 1)
      : Date.UTC(1899, 11, 30); // Excel 1900 epoch accounting for 1900 leap bug for serial > 60
    const days = !date1904 && rawInput < 60 ? Math.floor(rawInput) + 1 : Math.floor(rawInput);
    if (days < 1 || days > 2958465) {
      return { reviewRequired: true, warning: `Out-of-range Excel serial date: ${rawInput}.` };
    }
    const d = new Date(baseMs + days * 86400_000);
    const iso = d.toISOString().slice(0, 10);
    return { value: iso, reviewRequired: false };
  }
  const s = String(rawInput ?? "").trim();
  if (!s) return { reviewRequired: false };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(s + "T00:00:00Z");
    if (Number.isFinite(d.getTime()) && d.toISOString().startsWith(s)) {
      return { value: s, reviewRequired: false };
    }
    return { reviewRequired: true, warning: `Invalid calendar date "${s}".` };
  }
  const ymdSlash = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/.exec(s);
  if (ymdSlash) {
    const iso = `${ymdSlash[1]}-${ymdSlash[2].padStart(2, "0")}-${ymdSlash[3].padStart(2, "0")}`;
    const d = new Date(iso + "T00:00:00Z");
    if (Number.isFinite(d.getTime()) && d.toISOString().startsWith(iso)) {
      return { value: iso, reviewRequired: false };
    }
  }
  const dmyDot = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (dmyDot) {
    const iso = `${dmyDot[3]}-${dmyDot[2].padStart(2, "0")}-${dmyDot[1].padStart(2, "0")}`;
    const d = new Date(iso + "T00:00:00Z");
    if (Number.isFinite(d.getTime()) && d.toISOString().startsWith(iso)) {
      return { value: iso, reviewRequired: false };
    }
  }
  const dmySlash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (dmySlash) {
    const a = Number(dmySlash[1]);
    const b = Number(dmySlash[2]);
    if (a > 12 && b <= 12) {
      const iso = `${dmySlash[3]}-${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}`;
      const d = new Date(iso + "T00:00:00Z");
      if (Number.isFinite(d.getTime()) && d.toISOString().startsWith(iso)) {
        return { value: iso, reviewRequired: false };
      }
    }
    return { reviewRequired: true, warning: `Ambiguous slash date "${s}" (use YYYY-MM-DD or DD.MM.YYYY).` };
  }
  return { reviewRequired: true, warning: `Unrecognized date format "${s}".` };
}

export function normalizeCountry(raw: unknown): { value?: string; converted: boolean; warning?: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { converted: false };
  const upper = s.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && countries.isValid(upper)) {
    return { value: upper, converted: false };
  }
  const byName = countries.getAlpha2Code(s, "en");
  if (byName) return { value: byName, converted: true };
  const aliases: Record<string, string> = {
    UK: "GB",
    USA: "US",
    "SOUTH KOREA": "KR",
    KOREA: "KR",
    "PRC": "CN",
    "CHINA (MAINLAND)": "CN",
    DEUTSCHLAND: "DE",
  };
  if (aliases[upper]) return { value: aliases[upper], converted: true };
  return { converted: false, warning: `Could not map country "${s}" to an ISO 3166-1 alpha-2 code.` };
}

export function normalizeCategory(raw: unknown): { value?: string; converted: boolean; warning?: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { converted: false };
  const u = s.toUpperCase();
  if (["EV", "LMT", "INDUSTRIAL", "SLI", "PORTABLE"].includes(u)) {
    return { value: u, converted: false };
  }
  if (/\b(?:E-?BIKE|PEDELEC|E-?SCOOTER|LIGHT\s+MEANS|LMT)\b/i.test(s)) {
    return { value: "LMT", converted: true };
  }
  if (/\b(?:ELECTRIC\s+VEHICLE|TRACTION|BEV|PHEV|EV\s+PACK)\b/i.test(s)) {
    return { value: "EV", converted: true };
  }
  if (/\b(?:BESS|ESS|STORAGE|FORKLIFT|STATIONARY|INDUSTRIAL|RACK)\b/i.test(s)) {
    return { value: "INDUSTRIAL", converted: true };
  }
  if (/\b(?:STARTER|SLI|AUTOMOTIVE\s+12V)\b/i.test(s)) {
    return { value: "SLI", converted: true };
  }
  if (/\b(?:PORTABLE|CONSUMER|HANDHELD)\b/i.test(s)) {
    return { value: "PORTABLE", converted: true };
  }
  return { converted: false, warning: `Unrecognized battery category "${s}".` };
}

export function normalizeChemistry(raw: unknown): { value?: string; converted: boolean; warning?: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { converted: false };
  if (Object.hasOwn(codes, s)) return { value: s, converted: false };
  const upper = s.toUpperCase();
  if (/\b(?:LIFEPO4|LFP|LITHIUM\s+IRON\s+PHOSPHATE)\b/i.test(s)) return { value: "LFP", converted: true };
  if (/\b(?:NMC|NCM|NICKEL\s+MANGANESE\s+COBALT)\d*\b/i.test(s)) return { value: "NMC", converted: true };
  if (/\b(?:NCA|NICKEL\s+COBALT\s+ALUMIN)/i.test(s)) return { value: "NCA", converted: true };
  if (/\b(?:LCO|LITHIUM\s+COBALT\s+OXIDE)\b/i.test(s)) return { value: "LCO", converted: true };
  if (/\b(?:LMO|LITHIUM\s+MANGANESE\s+OXIDE)\b/i.test(s)) return { value: "LMO", converted: true };
  if (/\b(?:LTO|LITHIUM\s+TITANATE)\b/i.test(s)) return { value: "LTO", converted: true };
  if (/\b(?:NA-?ION|SODIUM[-\s]?ION)\b/i.test(s)) return { value: "Na-ion", converted: true };
  if (/\b(?:PB-?ACID|LEAD[-\s]?ACID|AGM|VRLA)\b/i.test(s)) return { value: "Pb-Acid", converted: true };
  if (/\b(?:NIMH|NICKEL[-\s]?METAL\s+HYDRIDE)\b/i.test(s)) return { value: "NiMH", converted: true };
  if (/\b(?:NI-?CD|NICAD|NICKEL[-\s]?CADMIUM)\b/i.test(s)) return { value: "Ni-Cd", converted: true };
  if (upper === "LI-ION" || upper === "LITHIUM-ION") {
    return { converted: false, warning: `Generic chemistry "${s}" requires specific cathode chemistry (e.g., LFP, NMC, NCA).` };
  }
  return { converted: false, warning: `Unrecognized battery chemistry "${s}".` };
}

export function normalizeCellFormFactor(raw: unknown): { value?: string; converted: boolean; warning?: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { converted: false };
  const lower = s.toLowerCase();
  if (["cylindrical", "prismatic", "pouch"].includes(lower)) {
    return { value: lower, converted: lower !== s };
  }
  if (/\b(?:cylindrical|cylinder|18650|21700|26650|4680)\b/i.test(s)) {
    return { value: "cylindrical", converted: true };
  }
  if (/\b(?:prismatic|prism)\b/i.test(s)) {
    return { value: "prismatic", converted: true };
  }
  if (/\b(?:pouch|polymer|laminate)\b/i.test(s)) {
    return { value: "pouch", converted: true };
  }
  return { converted: false, warning: `Unrecognized cell form factor "${s}".` };
}

export type MappedHeader = {
  canonical: string;
  headerUnit?: string;
};

const HEADER_SYNONYMS: [RegExp, string][] = [
  [/^(?:model|battery\s*model|product\s*name|sku\s*name|designation|pack\s*name|model\s*name)$/, "model"],
  [/^(?:gtin(?:\s*(?:8|12|13|14))?|ean(?:\s*(?:8|13))?|upc(?:\s*a)?|product\s*gtin|barcode|ai\s*01)$/, "gtin"],
  [/^(?:serial|serial\s*no|serial\s*number|s\s*n|unit\s*id|pack\s*serial|ai\s*21)$/, "serial"],
  [/^(?:batch|batch\s*no|batch\s*number|lot|lot\s*no|lot\s*number|ai\s*10)$/, "batch"],
  [/^(?:economic\s*operator\s*eori|eori|importer\s*eori|operator\s*eori|eori\s*number)$/, "economicOperatorEori"],
  [/^(?:manufacturer\s*name|manufacturer|oem|producer|company\s*name)$/, "manufacturerName"],
  [/^(?:manufacturing\s*country|country\s*of\s*origin|origin\s*country|origin|country)$/, "manufacturingCountry"],
  [/^(?:manufacturing\s*date|production\s*date|mfg\s*date|manufacture\s*date|date\s*of\s*manufacture)$/, "manufacturingDate"],
  [/^(?:placing\s*on\s*market\s*date|market\s*date|eu\s*market\s*date|release\s*date|import\s*date)$/, "placingOnMarketDate"],
  [/^(?:battery\s*category|category|battery\s*type|application)$/, "batteryCategory"],
  [/^(?:taric\s*code|cn\s*code|hs\s*code|customs\s*code|taric|cn|hs)$/, "taricCode"],
  [/^(?:rated\s*capacity(?:\s*ah|\s*mah)?|nominal\s*capacity(?:\s*ah|\s*mah)?|capacity(?:\s*ah|\s*mah)?)$/, "ratedCapacityAh"],
  [/^(?:nominal\s*voltage(?:\s*v)?|rated\s*voltage(?:\s*v)?|voltage(?:\s*v)?)$/, "nominalVoltageV"],
  [/^(?:rated\s*energy(?:\s*kwh|\s*wh)?|nominal\s*energy(?:\s*kwh|\s*wh)?|energy(?:\s*kwh|\s*wh)?|battery\s*energy(?:\s*kwh|\s*wh)?)$/, "ratedEnergyKwh"],
  [/^(?:mass(?:\s*kg|\s*g)?|weight(?:\s*kg|\s*g)?|net\s*weight(?:\s*kg|\s*g)?|battery\s*mass(?:\s*kg|\s*g)?)$/, "massKg"],
  [/^(?:min(?:imum)?\s*voltage(?:\s*v)?|lower\s*voltage(?:\s*cut\s*off)?(?:\s*v)?|discharge\s*cut\s*off(?:\s*v)?)$/, "minVoltageV"],
  [/^(?:max(?:imum)?\s*voltage(?:\s*v)?|upper\s*voltage(?:\s*cut\s*off)?(?:\s*v)?|charge\s*voltage(?:\s*v)?)$/, "maxVoltageV"],
  [/^(?:cycle\s*life(?:\s*count)?|expected\s*cycles?|cycles?)$/, "cycleLifeCount"],
  [/^(?:calendar\s*life(?:\s*years)?|service\s*life(?:\s*years)?|expected\s*life(?:\s*years)?)$/, "calendarLifeYears"],
  [/^(?:capacity\s*fade\s*threshold(?:\s*pct)?|soh\s*threshold|eol\s*threshold|fade\s*threshold)$/, "capacityFadeThresholdPct"],
  [/^(?:chemistry|cell\s*chemistry|cathode|battery\s*chemistry)$/, "chemistry"],
  [/^(?:cell\s*form\s*factor|form\s*factor|cell\s*format|cell\s*type)$/, "cellFormFactor"],
  [/^(?:carbon\s*footprint\s*kg\s*co2e\s*per\s*kwh|carbon\s*footprint\s*intensity|carbon\s*intensity|kg\s*co2e\s*per\s*kwh|cf\s*intensity)$/, "carbonFootprintKgCo2ePerKwh"],
  [/^(?:total\s*carbon\s*footprint|total\s*co2e|embodied\s*carbon|total\s*footprint)$/, "totalCarbonFootprintKgCo2e"],
  [/^(?:declared\s*lifetime\s*energy|lifetime\s*delivered\s*energy|total\s*lifetime\s*energy|service\s*life\s*energy)$/, "declaredLifetimeEnergyKwh"],
  [/^(?:carbon\s*footprint)$/, "carbonFootprintAmbiguous"],
  [/^(?:cf\s*raw\s*materials(?:\s*pct)?|raw\s*materials?(?:\s*share)?)$/, "cfRawMaterialsPct"],
  [/^(?:cf\s*manufacturing(?:\s*pct)?|manufacturing(?:\s*share)?|production\s*share)$/, "cfManufacturingPct"],
  [/^(?:cf\s*distribution(?:\s*pct)?|distribution(?:\s*share)?|transport\s*share)$/, "cfDistributionPct"],
  [/^(?:cf\s*end\s*of\s*life(?:\s*pct)?|end\s*of\s*life(?:\s*share)?|eol\s*share|recycling\s*share)$/, "cfEndOfLifePct"],
  [/^(?:carbon\s*footprint\s*class|carbon\s*class|cf\s*class|performance\s*class)$/, "carbonFootprintClass"],
  [/^(?:recycled\s*cobalt(?:\s*pct)?|recycled\s*co(?:\s*pct)?|co\s*recycled)$/, "recycledCobaltPct"],
  [/^(?:recycled\s*lithium(?:\s*pct)?|recycled\s*li(?:\s*pct)?|li\s*recycled)$/, "recycledLithiumPct"],
  [/^(?:recycled\s*nickel(?:\s*pct)?|recycled\s*ni(?:\s*pct)?|ni\s*recycled)$/, "recycledNickelPct"],
  [/^(?:recycled\s*lead(?:\s*pct)?|recycled\s*pb(?:\s*pct)?|pb\s*recycled)$/, "recycledLeadPct"],
  [/^(?:mercury(?:\s*ppm)?|hg(?:\s*ppm)?)$/, "mercuryPpm"],
  [/^(?:cadmium(?:\s*ppm)?|cd(?:\s*ppm)?)$/, "cadmiumPpm"],
  [/^(?:lead(?:\s*ppm)?|pb(?:\s*ppm)?)$/, "leadPpm"],
  [/^(?:extinguishing\s*agent|fire\s*extinguishing|fire\s*response)$/, "extinguishingAgent"],
  [/^(?:recycling\s*instructions|collection\s*instructions|disposal\s*instructions)$/, "recyclingInstructions"],
  [/^(?:disassembly\s*manual\s*url|repair\s*manual\s*url|disassembly\s*url|repair\s*url)$/, "disassemblyManualUrl"],
  [/^(?:bms\s*guidance|bms\s*instructions|bms\s*service)$/, "bmsGuidance"],
  [/^(?:doc\s*ref(?:erence)?|eu\s*doc(?:\s*ref(?:erence)?)?|declaration\s*of\s*conformity(?:\s*ref(?:erence)?)?)$/, "docReference"],
  [/^(?:test\s*report(?:\s*ref(?:erence)?)?|un\s*38\s*3(?:\s*test)?(?:\s*report)?(?:\s*ref)?|lab\s*report(?:\s*ref)?)$/, "testReportRef"],
  [/^(?:ce\s*marked|ce\s*and\s*separate\s*collection(?:\s*marked)?|ce\s*collection\s*marked)$/, "ceMarkedCombined"],
  [/^(?:ce\s*mark(?:ing)?|ce\s*affixed|ce\s*compliance)$/, "ceOnly"],
  [/^(?:separate\s*collection(?:\s*mark(?:ed|ing)?)?|wheelie\s*bin|weee\s*symbol|crossed\s*out\s*bin)$/, "separateCollectionMarked"],
  [/^(?:gs1\s*digital\s*link|digital\s*link|gs1\s*uri|gs1\s*string)$/, "gs1DigitalLink"],
];

export function extractHeaderUnit(rawHeader: string): string | undefined {
  const h = rawHeader.toLowerCase();
  if (/kg\s*co[2₂]e\s*(?:\/|per)\s*kwh/.test(h)) return "kg_co2e_per_kwh";
  if (/kg\s*co[2₂]e/.test(h)) return "kg_co2e";
  if (/mg\s*\/\s*kg/.test(h)) return "mg/kg";
  // If header has an explicit parenthesized unit, match it as a whole unit so "(kWh/kg)" never matches "kWh"
  const paren = /\(\s*([^()]{1,24})\s*\)/.exec(rawHeader);
  if (paren) {
    const u = paren[1].trim();
    const ul = u.toLowerCase();
    if (ul === "mwh") return "MWh";
    if (ul === "kwh") return "kWh";
    if (ul === "wh") return "Wh";
    if (ul === "kw") return "kW";
    if (ul === "mah") return "mAh";
    if (ul === "ah") return "Ah";
    if (ul === "kg") return "kg";
    if (ul === "g") return "g";
    if (ul === "ppm") return "ppm";
    if (ul === "%") return "%";
    return u;
  }
  if (/\bmwh\b(?![\s/]*[a-z])/.test(h)) return "MWh";
  if (/\bkwh\b(?![\s/]*[a-z])/.test(h)) return "kWh";
  if (/\bwh\b(?![\s/]*[a-z])/.test(h)) return "Wh";
  if (/\bkw\b(?![\s/]*[a-z])/.test(h)) return "kW";
  if (/\bmah\b(?![\s/]*[a-z])/.test(h)) return "mAh";
  if (/\bah\b(?![\s/]*[a-z])/.test(h)) return "Ah";
  if (/\bkg\b(?![\s/]*[a-z])/.test(h)) return "kg";
  if (/\bg\b(?![\s/]*[a-z])/.test(h)) return "g";
  if (/\bppm\b/.test(h)) return "ppm";
  if (/%/.test(h)) return "%";
  return undefined;
}

export function mapSupplierHeader(rawHeader: string): MappedHeader | null {
  const headerUnit = extractHeaderUnit(rawHeader);
  const cleaned = rawHeader
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/([a-z])([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-/.:%]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  for (const [re, canonical] of HEADER_SYNONYMS) {
    if (re.test(cleaned)) {
      if (canonical === "carbonFootprintAmbiguous") {
        if (headerUnit === "kg_co2e_per_kwh") return { canonical: "carbonFootprintKgCo2ePerKwh", headerUnit };
        if (headerUnit === "kg_co2e") return { canonical: "totalCarbonFootprintKgCo2e", headerUnit };
        return { canonical: "carbonFootprintAmbiguous", headerUnit };
      }
      if (canonical === "ceMarkedCombined") {
        // P0-2: Only headers explicitly naming BOTH CE and separate-collection/wheelie/WEEE
        // confirm the combined marking; bare "ceMarked" or "CE Marked" is CE-only.
        const rawTrim = rawHeader.trim();
        if (/collection|wheelie|weee/i.test(rawTrim)) {
          return { canonical: "ceMarked", headerUnit };
        }
        return { canonical: "ceOnly", headerUnit };
      }
      return { canonical, headerUnit };
    }
  }
  return null;
}

export function isExplicitAffirmative(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw !== "string") return false;
  return /^(?:true|yes|ja|oui|affixed|confirmed|ce\s*affixed|ce\s*marked)$/i.test(raw.trim());
}

export function isExplicitNegative(raw: unknown): boolean {
  if (raw === false) return true;
  if (typeof raw !== "string") return false;
  return /^(?:false|no|nein|non|none|missing)$/i.test(raw.trim());
}
