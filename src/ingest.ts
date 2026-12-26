import { normalizeEori } from "./normalize";
import * as XLSX from "xlsx";
import { parse } from "csv-parse/sync";
import { extractText } from "unpdf";
import { parameterSheet } from "./parameters";
import { codes } from "./verifier";
import { samples, type Row } from "./samples";
import {
  diagnoseGtin,
  inspectZipBounds,
  isExplicitAffirmative,
  isExplicitNegative,
  mapSupplierHeader,
  normalizeCategory,
  normalizeCellFormFactor,
  normalizeChemistry,
  normalizeCountry,
  normalizeDate,
  parseGs1ElementString,
  parseLocalizedNumberAndUnit,
  type EvidenceEntry,
  type EvidenceSource,
} from "./ingestPrimitives";

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB raw file
export const MAX_JSON_INGEST_BYTES = 6 * 1024 * 1024; // 6 MiB JSON wrapper for base64
export const MAX_SHEETS = 10;
export const MAX_SCAN_ROWS = 505;
export const MAX_COLUMNS = 60;
export const MAX_OUTPUT_ROWS = 50;
export const MAX_PDF_PAGES = 25;
export const MAX_PDF_CHARS = 100_000;

export type IngestResult = {
  rows: Row[];
  evidence: EvidenceEntry[];
  mappings: { sourceHeader: string; canonicalField: string; headerUnit?: string }[];
  unmappedHeaders: string[];
  warnings: string[];
  meta: {
    filename: string;
    format: "xlsx" | "csv" | "tsv" | "pdf" | "json" | "pybamm" | "text";
    sheet?: string;
    candidateSheets?: string[];
    rowCount: number;
    reviewRequiredCount: number;
  };
};

export type IngestError = { error: string; status: number };

const PERCENT_FIELDS = new Set([
  "capacityFadeThresholdPct",
  "cfRawMaterialsPct",
  "cfManufacturingPct",
  "cfDistributionPct",
  "cfEndOfLifePct",
  "recycledCobaltPct",
  "recycledLithiumPct",
  "recycledNickelPct",
  "recycledLeadPct",
]);

const POSITIVE_FIELDS = new Set([
  "ratedCapacityAh",
  "nominalVoltageV",
  "ratedEnergyKwh",
  "massKg",
  "minVoltageV",
  "maxVoltageV",
  "cycleLifeCount",
  "calendarLifeYears",
  "carbonFootprintKgCo2ePerKwh",
]);

const PPM_FIELDS = new Set(["mercuryPpm", "cadmiumPpm", "leadPpm"]);

function convertCellValue(
  canonicalField: string,
  rawVal: unknown,
  headerUnit: string | undefined,
  source: EvidenceSource,
  rowIndex: number,
  excelFormat?: string,
  date1904 = false,
): { value?: unknown; evidence: EvidenceEntry } {
  const rawStr = rawVal == null ? "" : String(rawVal).trim();
  const baseEv: EvidenceEntry = {
    rowIndex,
    field: canonicalField,
    rawValue: rawStr,
    rawUnit: headerUnit,
    source,
    method: "exact",
    reviewRequired: false,
  };

  if (rawStr === "") return { evidence: baseEv };

  // Text identifiers & GS1
  if (canonicalField === "gtin") {
    const diag = diagnoseGtin(rawStr);
    if (diag.scientificTruncated) {
      return {
        evidence: { ...baseEv, reviewRequired: true, warning: diag.message },
      };
    }
    if (!diag.validMod10 && diag.expectedGtin) {
      return {
        value: diag.cleaned,
        evidence: {
          ...baseEv,
          normalizedValue: diag.cleaned,
          method: diag.cleaned !== rawStr ? "converted" : "exact",
          reviewRequired: true,
          warning: diag.message,
        },
      };
    }
    return {
      value: diag.cleaned,
      evidence: {
        ...baseEv,
        normalizedValue: diag.cleaned,
        method: diag.cleaned !== rawStr ? "converted" : "exact",
        reviewRequired: !diag.validLength,
        warning: diag.validLength ? undefined : diag.message,
      },
    };
  }

  if (canonicalField === "taricCode") {
    const digitsOnly = rawStr.replace(/[\s.-]+/g, "");
    if (/^\d{8}$/.test(digitsOnly)) {
      return {
        value: digitsOnly,
        evidence: { ...baseEv, normalizedValue: digitsOnly, method: digitsOnly !== rawStr ? "converted" : "exact" },
      };
    }
    if (/^\d{6}$/.test(digitsOnly) || /^\d{10}$/.test(digitsOnly)) {
      return {
        evidence: {
          ...baseEv,
          reviewRequired: true,
          warning: `Found ${digitsOnly.length}-digit ${digitsOnly.length === 6 ? "HS" : "TARIC"} code ("${rawStr}"); EU Battery Passport requires an 8-digit CN code.`,
        },
      };
    }
    return {
      evidence: { ...baseEv, reviewRequired: true, warning: `Invalid CN/TARIC code "${rawStr}" (expected 8-digit CN code).` },
    };
  }

  if (canonicalField === "economicOperatorEori") {
    const value = normalizeEori(rawStr);
    return {
      value,
      evidence: { ...baseEv, normalizedValue: value, method: value === rawStr ? "exact" : "converted" },
    };
  }

  if (canonicalField === "manufacturingCountry") {
    const c = normalizeCountry(rawStr);
    return {
      value: c.value,
      evidence: {
        ...baseEv,
        normalizedValue: c.value,
        method: c.converted ? "converted" : "exact",
        reviewRequired: !c.value,
        warning: c.warning,
      },
    };
  }

  if (canonicalField === "batteryCategory") {
    const c = normalizeCategory(rawStr);
    return {
      value: c.value,
      evidence: {
        ...baseEv,
        normalizedValue: c.value,
        method: c.converted ? "converted" : "exact",
        reviewRequired: !c.value,
        warning: c.warning,
      },
    };
  }

  if (canonicalField === "chemistry") {
    const c = normalizeChemistry(rawStr);
    return {
      value: c.value,
      evidence: {
        ...baseEv,
        normalizedValue: c.value,
        method: c.converted ? "converted" : "exact",
        reviewRequired: !c.value,
        warning: c.warning,
      },
    };
  }

  if (canonicalField === "cellFormFactor") {
    const c = normalizeCellFormFactor(rawStr);
    return {
      value: c.value,
      evidence: {
        ...baseEv,
        normalizedValue: c.value,
        method: c.converted ? "converted" : "exact",
        reviewRequired: !c.value,
        warning: c.warning,
      },
    };
  }

  if (canonicalField === "manufacturingDate" || canonicalField === "placingOnMarketDate") {
    const d = normalizeDate(rawVal, date1904);
    return {
      value: d.value,
      evidence: {
        ...baseEv,
        normalizedValue: d.value,
        method: d.value && d.value !== rawStr ? "converted" : "exact",
        reviewRequired: d.reviewRequired,
        warning: d.warning,
      },
    };
  }

  if (canonicalField === "carbonFootprintClass") {
    const upper = rawStr.toUpperCase().replace(/^CLASS\s+/, "");
    return {
      value: upper,
      evidence: {
        ...baseEv,
        normalizedValue: upper,
        method: upper !== rawStr ? "converted" : "exact",
        reviewRequired: !["A", "B", "C", "D", "E"].includes(upper),
        warning: ["A", "B", "C", "D", "E"].includes(upper) ? undefined : `Invalid carbon footprint class "${rawStr}" (expected A–E).`,
      },
    };
  }

  if (canonicalField === "ceMarked") {
    if (isExplicitAffirmative(rawVal)) {
      return { value: true, evidence: { ...baseEv, normalizedValue: true } };
    }
    if (isExplicitNegative(rawVal)) {
      return { value: false, evidence: { ...baseEv, normalizedValue: false } };
    }
    return {
      evidence: {
        ...baseEv,
        reviewRequired: true,
        warning: `Ambiguous CE & separate-collection value "${rawStr}" — confirm both markings explicitly.`,
      },
    };
  }

  if (canonicalField === "ceOnly" || canonicalField === "separateCollectionMarked") {
    const ok = isExplicitAffirmative(rawVal);
    return {
      evidence: {
        ...baseEv,
        normalizedValue: ok ? true : isExplicitNegative(rawVal) ? false : undefined,
        reviewRequired: true,
        warning:
          canonicalField === "ceOnly"
            ? "CE marking alone does not confirm separate-collection (crossed-out wheelie bin) marking."
            : undefined,
      },
    };
  }

  // Carbon footprint basis guard (P0-1)
  if (canonicalField === "totalCarbonFootprintKgCo2e" || canonicalField === "carbonFootprintAmbiguous") {
    const parsed = parseLocalizedNumberAndUnit(rawVal);
    if (canonicalField === "carbonFootprintAmbiguous" && parsed.unit === "kg_co2e_per_kwh" && parsed.value != null) {
      return {
        value: parsed.value,
        evidence: {
          ...baseEv,
          field: "carbonFootprintKgCo2ePerKwh",
          rawUnit: parsed.unit,
          normalizedValue: parsed.value,
          method: "exact",
          reviewRequired: parsed.reviewRequired,
          warning: parsed.warning,
        },
      };
    }
    return {
      evidence: {
        ...baseEv,
        rawUnit: parsed.unit ?? headerUnit ?? "kg_co2e",
        normalizedValue: parsed.value,
        qualifier: parsed.qualifier,
        reviewRequired: true,
        warning:
          "Article 7(1)(d) carbon footprint intensity requires kg CO2e per kWh of total energy delivered over expected service life — total embodied kg CO2e is retained as evidence and NOT divided by single-charge rated kWh.",
      },
    };
  }

  if (canonicalField === "declaredLifetimeEnergyKwh") {
    const parsed = parseLocalizedNumberAndUnit(rawVal);
    const effectiveUnit = parsed.unit ?? headerUnit ?? "kWh";
    if (effectiveUnit !== "kWh" && effectiveUnit !== "Wh") {
      return {
        evidence: {
          ...baseEv,
          rawUnit: effectiveUnit,
          reviewRequired: true,
          warning: `Invalid lifetime energy dimension "${effectiveUnit}" (expected kWh or Wh).`,
        },
      };
    }
    if (parsed.value == null || parsed.value <= 0) {
      return { evidence: { ...baseEv, reviewRequired: true, warning: parsed.warning ?? "Invalid lifetime energy." } };
    }
    const kwh = effectiveUnit === "Wh" ? parsed.value / 1000 : parsed.value;
    return {
      evidence: {
        ...baseEv,
        rawUnit: effectiveUnit,
        normalizedValue: kwh,
        method: effectiveUnit === "Wh" ? "converted" : "exact",
        reviewRequired: false,
      },
    };
  }

  // Numeric fields
  if (typeof samples[0][canonicalField] === "number") {
    // Handle Excel percentage formatting:
    // - Percent fields: raw 0.16 with "%" format -> 16 percentage points
    // - PPM fields: raw 0.00001 (0.001%) with "%" format -> 10 ppm (fraction * 1,000,000)
    if (typeof rawVal === "number" && excelFormat && excelFormat.includes("%")) {
      if (PERCENT_FIELDS.has(canonicalField)) {
        const pct = Number((rawVal * 100).toPrecision(12));
        return {
          value: pct,
          evidence: {
            ...baseEv,
            rawUnit: "%",
            normalizedValue: pct,
            method: "converted",
            reviewRequired: false,
          },
        };
      }
      if (PPM_FIELDS.has(canonicalField)) {
        const ppm = Number((rawVal * 1_000_000).toPrecision(12));
        return {
          value: ppm,
          evidence: {
            ...baseEv,
            rawUnit: "%",
            normalizedValue: ppm,
            method: "converted",
            reviewRequired: false,
          },
        };
      }
    }

    const parsed = parseLocalizedNumberAndUnit(rawVal);
    if (parsed.qualifier || parsed.value === undefined) {
      return {
        evidence: {
          ...baseEv,
          rawUnit: parsed.unit ?? headerUnit,
          qualifier: parsed.qualifier,
          reviewRequired: true,
          warning: parsed.warning,
        },
      };
    }

    let val = parsed.value;
    let method: "exact" | "converted" = "exact";
    let warning = parsed.warning;
    let reviewRequired = parsed.reviewRequired;
    const cellUnit = parsed.unit;

    // Detect header vs cell unit conflicts (e.g., Energy (Wh) containing "0.72 kWh")
    if (cellUnit && headerUnit && cellUnit !== headerUnit) {
      warning = `Unit conflict: column header specifies ${headerUnit} but cell specifies ${cellUnit}; using explicit cell unit ${cellUnit}.`;
      reviewRequired = true;
    }
    const effectiveUnit = cellUnit ?? headerUnit;

    // Article 7 carbon intensity dimension guard (P0-1): reject total kg CO2e inside intensity column
    if (canonicalField === "carbonFootprintKgCo2ePerKwh" && effectiveUnit === "kg_co2e") {
      return {
        evidence: {
          ...baseEv,
          rawUnit: "kg_co2e",
          reviewRequired: true,
          warning: `Total footprint ("${rawStr}") cannot populate kg CO2e/kWh intensity without lifetime delivered energy.`,
        },
      };
    }

    // Wrong dimension guard (e.g. kW for energy)
    if (canonicalField === "ratedEnergyKwh" && effectiveUnit === "kW") {
      return {
        evidence: {
          ...baseEv,
          rawUnit: "kW",
          reviewRequired: true,
          warning: `Wrong unit dimension: "${rawStr}" is power (kW), not energy (kWh/Wh).`,
        },
      };
    }

    // Unit conversions
    if (canonicalField === "ratedEnergyKwh" && effectiveUnit === "Wh") {
      val = val / 1000;
      method = "converted";
    } else if (canonicalField === "ratedCapacityAh" && effectiveUnit === "mAh") {
      val = val / 1000;
      method = "converted";
    } else if (canonicalField === "massKg" && effectiveUnit === "g") {
      val = val / 1000;
      method = "converted";
    } else if (
      (canonicalField === "nominalVoltageV" || canonicalField === "minVoltageV" || canonicalField === "maxVoltageV") &&
      effectiveUnit === "mV"
    ) {
      val = val / 1000;
      method = "converted";
    } else if (PPM_FIELDS.has(canonicalField) && effectiveUnit === "%") {
      val = val * 10000;
      method = "converted";
    } else if (PPM_FIELDS.has(canonicalField) && effectiveUnit === "mg/kg") {
      method = "converted"; // 1 mg/kg = 1 ppm
    }

    // Negative value guard
    if (POSITIVE_FIELDS.has(canonicalField) && val <= 0) {
      return {
        evidence: {
          ...baseEv,
          rawUnit: effectiveUnit,
          reviewRequired: true,
          warning: `Invalid non-positive value "${rawStr}" for ${canonicalField}.`,
        },
      };
    }
    if ((PPM_FIELDS.has(canonicalField) || PERCENT_FIELDS.has(canonicalField)) && val < 0) {
      return {
        evidence: {
          ...baseEv,
          rawUnit: effectiveUnit,
          reviewRequired: true,
          warning: `Invalid negative value "${rawStr}" for ${canonicalField}.`,
        },
      };
    }

    return {
      value: val,
      evidence: {
        ...baseEv,
        rawUnit: effectiveUnit,
        normalizedValue: val,
        method,
        reviewRequired,
        warning,
      },
    };
  }

  // Plain string fields
  return {
    value: rawStr,
    evidence: { ...baseEv, normalizedValue: rawStr },
  };
}

function finalizeRow(
  rawRow: Row,
  aux: {
    ceOnly?: boolean;
    ceOnlyConflict?: boolean;
    separateCollectionMarked?: boolean;
    sepColConflict?: boolean;
    totalCarbon?: number;
    lifetimeEnergyKwh?: number;
    gs1Raw?: string;
  },
  evidence: EvidenceEntry[],
  rowIndex: number,
  source: EvidenceSource,
) {
  // GS1 element string unpack if present
  if (aux.gs1Raw) {
    const parsedGs1 = parseGs1ElementString(aux.gs1Raw);
    if (parsedGs1) {
      if (parsedGs1.gtin && !rawRow.gtin) rawRow.gtin = parsedGs1.gtin;
      if (parsedGs1.serial && !rawRow.serial) rawRow.serial = parsedGs1.serial;
      if (parsedGs1.batch && !rawRow.batch) rawRow.batch = parsedGs1.batch;
    }
  }

  // Dual-marking confirmation & contradiction guard for combined ceMarked (P0-2 & P0-3)
  if (
    aux.ceOnly === false ||
    aux.ceOnlyConflict ||
    aux.separateCollectionMarked === false ||
    aux.sepColConflict
  ) {
    if (rawRow.ceMarked === true) {
      delete rawRow.ceMarked;
      evidence.push({
        rowIndex,
        field: "ceMarked",
        rawValue: "Contradictory CE / separate-collection columns",
        source,
        method: "exact",
        reviewRequired: true,
        warning: "Combined CE & separate-collection column contradicted by negative/conflicting marking column; confirm manually.",
      });
    }
  } else if (
    rawRow.ceMarked === undefined &&
    aux.ceOnly === true &&
    aux.separateCollectionMarked === true
  ) {
    rawRow.ceMarked = true;
    evidence.push({
      rowIndex,
      field: "ceMarked",
      rawValue: "CE + Separate Collection confirmed",
      normalizedValue: true,
      source,
      method: "converted",
      reviewRequired: false,
    });
  }

  // Article 7 carbon footprint derivation ONLY when BOTH total CO2e and explicit lifetime delivered energy exist (P0-1)
  if (
    rawRow.carbonFootprintKgCo2ePerKwh === undefined &&
    aux.totalCarbon != null &&
    aux.totalCarbon > 0 &&
    aux.lifetimeEnergyKwh != null &&
    aux.lifetimeEnergyKwh > 0
  ) {
    const derived = Number((aux.totalCarbon / aux.lifetimeEnergyKwh).toPrecision(6));
    rawRow.carbonFootprintKgCo2ePerKwh = derived;
    evidence.push({
      rowIndex,
      field: "carbonFootprintKgCo2ePerKwh",
      rawValue: `${aux.totalCarbon} kg CO2e / ${aux.lifetimeEnergyKwh} kWh lifetime`,
      rawUnit: "kg_co2e_per_kwh",
      normalizedValue: derived,
      source,
      method: "converted",
      reviewRequired: true,
      warning: "Derived from total carbon footprint divided by declared lifetime delivered energy — verify against Article 7 LCA study.",
    });
  }

  // Suggest CN code when chemistry is known but taricCode is blank (P0-2: NEVER auto-populate silently)
  if (!rawRow.taricCode && typeof rawRow.chemistry === "string" && Object.hasOwn(codes, rawRow.chemistry)) {
    evidence.push({
      rowIndex,
      field: "taricCode",
      rawValue: "",
      normalizedValue: codes[rawRow.chemistry],
      source,
      method: "inferred",
      reviewRequired: true,
      warning: `Suggested 8-digit CN code ${codes[rawRow.chemistry]} for ${rawRow.chemistry} — confirm before applying.`,
    });
  }
}

function detectDelimiter(lines: string[]): string {
  const sampleLines = lines.slice(0, 15).filter((l) => l.trim().length > 0);
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestScore = -1;
  for (const delim of candidates) {
    let score = 0;
    for (const line of sampleLines) {
      const cells = line.split(delim);
      if (cells.length >= 2) {
        const mapped = cells.filter((c) => mapSupplierHeader(c.replace(/^"|"$/g, "")) !== null).length;
        score += mapped * 10 + Math.min(cells.length, 20);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

function findHeaderRowIndex(matrix: unknown[][]): { index: number; mappedCount: number } {
  let bestIndex = 0;
  let bestCount = -1;
  const limit = Math.min(matrix.length, 15);
  for (let i = 0; i < limit; i++) {
    const row = matrix[i];
    if (!Array.isArray(row)) continue;
    let mapped = 0;
    for (const cell of row) {
      if (typeof cell === "string" && mapSupplierHeader(cell)) mapped++;
    }
    if (mapped > bestCount) {
      bestCount = mapped;
      bestIndex = i;
    }
  }
  return { index: bestIndex, mappedCount: bestCount };
}

function ingestMatrix(
  matrix: { sourceRow: number; cells: { raw: unknown; fmt?: string; addr?: string }[] }[],
  filename: string,
  format: IngestResult["meta"]["format"],
  sheetName?: string,
  candidateSheets?: string[],
  date1904 = false,
): IngestResult | IngestError {
  if (!matrix.length) return { error: "No rows found in uploaded file.", status: 422 };
  const rawValuesMatrix = matrix.map((r) => r.cells.map((c) => c.raw));
  const { index: headerIdx, mappedCount } = findHeaderRowIndex(rawValuesMatrix);
  if (mappedCount < 1) {
    return {
      error: "No recognizable EU Battery Passport columns found. Include headers such as Model, GTIN, Serial, Category, Voltage, Capacity, Energy, or Chemistry.",
      status: 422,
    };
  }
  const headerRow = matrix[headerIdx].cells;
  if (headerRow.length > MAX_COLUMNS) {
    return { error: `Too many columns (${headerRow.length}; maximum ${MAX_COLUMNS}).`, status: 422 };
  }

  const mappings: IngestResult["mappings"] = [];
  const unmappedHeaders: string[] = [];
  const colMap: (ReturnType<typeof mapSupplierHeader> & { sourceHeader: string })[] = [];
  const seenCanonicals = new Map<string, string>();
  const warnings: string[] = [];

  for (let c = 0; c < headerRow.length; c++) {
    const h = String(headerRow[c]?.raw ?? "").trim();
    if (!h) {
      colMap.push(null as never);
      continue;
    }
    const mapped = mapSupplierHeader(h);
    if (!mapped) {
      unmappedHeaders.push(h);
      colMap.push(null as never);
      continue;
    }
    if (seenCanonicals.has(mapped.canonical)) {
      warnings.push(`Duplicate column mapped to ${mapped.canonical}: "${seenCanonicals.get(mapped.canonical)}" and "${h}".`);
    } else {
      seenCanonicals.set(mapped.canonical, h);
    }
    mappings.push({ sourceHeader: h, canonicalField: mapped.canonical, headerUnit: mapped.headerUnit });
    colMap.push({ ...mapped, sourceHeader: h });
  }

  const numberedDataRows = matrix
    .slice(headerIdx + 1)
    .filter(({ cells }) => cells.some((c) => c?.raw != null && String(c.raw).trim() !== ""));

  // Reject ragged overflow rows that would shift values into wrong columns (P0-3)
  if (format === "csv" || format === "tsv") {
    for (const { cells, sourceRow } of numberedDataRows) {
      if (cells.length > headerRow.length) {
        return {
          error: `Row ${sourceRow} has ${cells.length} columns but header has ${headerRow.length}. Check for unquoted commas or wrong delimiter.`,
          status: 422,
        };
      }
    }
  }

  if (numberedDataRows.length > MAX_OUTPUT_ROWS) {
    return {
      error: `Uploaded file contains ${numberedDataRows.length} battery rows (maximum ${MAX_OUTPUT_ROWS} per import). Split the file into batches of up to ${MAX_OUTPUT_ROWS} SKUs.`,
      status: 422,
    };
  }

  const rows: Row[] = [];
  const evidence: EvidenceEntry[] = [];

  for (let rIdx = 0; rIdx < numberedDataRows.length; rIdx++) {
    const { cells, sourceRow } = numberedDataRows[rIdx];
    const row: Row = {};
    const assignedFields = new Map<string, unknown>();
    const conflictedFields = new Set<string>();
    const aux: {
      ceOnly?: boolean;
      ceOnlyConflict?: boolean;
      separateCollectionMarked?: boolean;
      sepColConflict?: boolean;
      totalCarbon?: number;
      lifetimeEnergyKwh?: number;
      gs1Raw?: string;
    } = {};

    for (let c = 0; c < colMap.length; c++) {
      const mapping = colMap[c];
      if (!mapping) continue;
      const cell = cells[c];
      if (!cell || cell.raw == null || String(cell.raw).trim() === "") continue;
      const source: EvidenceSource = {
        filename,
        sheet: sheetName,
        row: sourceRow,
        cell: cell.addr,
      };
      const converted = convertCellValue(
        mapping.canonical,
        cell.raw,
        mapping.headerUnit,
        source,
        rIdx,
        cell.fmt,
        date1904,
      );
      evidence.push(converted.evidence);

      if (mapping.canonical === "ceOnly") {
        const v = converted.evidence.normalizedValue;
        if (typeof v === "boolean") {
          if (aux.ceOnly !== undefined && aux.ceOnly !== v) {
            aux.ceOnlyConflict = true;
            evidence.push({
              rowIndex: rIdx,
              field: "ceOnly",
              rawValue: `${aux.ceOnly} vs ${v}`,
              source,
              method: "exact",
              reviewRequired: true,
              warning: "Conflicting CE marking columns; confirm manually.",
            });
          } else {
            aux.ceOnly = v;
          }
        }
      } else if (mapping.canonical === "separateCollectionMarked") {
        const v = converted.evidence.normalizedValue;
        if (typeof v === "boolean") {
          if (aux.separateCollectionMarked !== undefined && aux.separateCollectionMarked !== v) {
            aux.sepColConflict = true;
            evidence.push({
              rowIndex: rIdx,
              field: "separateCollectionMarked",
              rawValue: `${aux.separateCollectionMarked} vs ${v}`,
              source,
              method: "exact",
              reviewRequired: true,
              warning: "Conflicting separate-collection marking columns; confirm manually.",
            });
          } else {
            aux.separateCollectionMarked = v;
          }
        }
      } else if (mapping.canonical === "totalCarbonFootprintKgCo2e") {
        if (typeof converted.evidence.normalizedValue === "number") aux.totalCarbon = converted.evidence.normalizedValue;
      } else if (mapping.canonical === "declaredLifetimeEnergyKwh") {
        if (typeof converted.evidence.normalizedValue === "number") aux.lifetimeEnergyKwh = converted.evidence.normalizedValue;
      } else if (mapping.canonical === "gs1DigitalLink") {
        aux.gs1Raw = String(cell.raw);
        if (typeof converted.value === "string" && /^https:\/\//i.test(converted.value)) {
          row.gs1DigitalLink = converted.value;
        }
      } else if (converted.value !== undefined) {
        const targetField = converted.evidence.field;
        if (Object.hasOwn(samples[0], targetField)) {
          if (conflictedFields.has(targetField)) {
            delete row[targetField];
          } else if (assignedFields.has(targetField) && assignedFields.get(targetField) !== converted.value) {
            conflictedFields.add(targetField);
            delete row[targetField];
            evidence.push({
              rowIndex: rIdx,
              field: targetField,
              rawValue: `${String(assignedFields.get(targetField))} vs ${String(converted.value)}`,
              source,
              method: "exact",
              reviewRequired: true,
              warning: `Conflicting duplicate columns for ${targetField}; resolve manually.`,
            });
          } else {
            assignedFields.set(targetField, converted.value);
            row[targetField] = converted.value;
          }
        }
      }
    }

    finalizeRow(row, aux, evidence, rIdx, { filename, sheet: sheetName, row: sourceRow });
    if (Object.keys(row).length > 0 || evidence.some((e) => e.rowIndex === rIdx)) {
      rows.push(row);
    }
  }

  return {
    rows,
    evidence,
    mappings,
    unmappedHeaders,
    warnings,
    meta: {
      filename,
      format,
      sheet: sheetName,
      candidateSheets,
      rowCount: rows.length,
      reviewRequiredCount: evidence.filter((e) => e.reviewRequired).length,
    },
  };
}

function ingestXlsx(bytes: Uint8Array, filename: string): IngestResult | IngestError {
  const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  const isOle2 = bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  if (isZip) {
    const zipCheck = inspectZipBounds(bytes);
    if (!zipCheck.ok) return { error: zipCheck.error ?? "Invalid XLSX archive.", status: 422 };
  } else if (!isOle2) {
    return { error: "Unsupported or corrupted spreadsheet container (expected .xlsx or .xls).", status: 422 };
  }

  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(bytes, {
      type: "array",
      sheetRows: MAX_SCAN_ROWS,
      cellDates: false,
      cellFormula: true,
      cellNF: true,
    });
  } catch {
    return { error: "Could not parse spreadsheet. Ensure it is a valid, unencrypted .xlsx or .xls file.", status: 422 };
  }

  const visibleSheets = wb.SheetNames.filter((name, i) => {
    const meta = wb.Workbook?.Sheets?.[i];
    return !meta || !meta.Hidden;
  }).slice(0, MAX_SHEETS);

  if (!visibleSheets.length) return { error: "Workbook contains no visible sheets.", status: 422 };

  // Score sheets by mapped header count
  const scored: { name: string; score: number; matrix: { sourceRow: number; cells: { raw: unknown; fmt?: string; addr?: string }[] }[] }[] = [];
  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);

  for (const name of visibleSheets) {
    const ws = wb.Sheets[name];
    if (!ws || !ws["!ref"]) continue;
    const range = XLSX.utils.decode_range(ws["!ref"]);
    const maxR = Math.min(range.e.r, MAX_SCAN_ROWS - 1);
    const maxC = Math.min(range.e.c, MAX_COLUMNS);
    const matrix: { sourceRow: number; cells: { raw: unknown; fmt?: string; addr?: string }[] }[] = [];
    for (let r = range.s.r; r <= maxR; r++) {
      const rowCells: { raw: unknown; fmt?: string; addr?: string }[] = [];
      for (let c = range.s.c; c <= maxC; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (!cell) {
          rowCells.push({ raw: "", addr });
        } else {
          // Preserve leading-zero display formatting (e.g., "000123") when cell is numeric with leading-zero format (P1-5)
          const formatted = typeof cell.w === "string" ? cell.w.trim() : "";
          const preservesLeadingZero =
            cell.t === "n" && /^0\d+$/.test(formatted) && typeof cell.z === "string" && /^0+$/.test(cell.z);
          const raw =
            cell.t === "s"
              ? cell.v
              : preservesLeadingZero
                ? formatted
                : cell.t === "n"
                  ? cell.v
                  : cell.w ?? cell.v ?? "";
          rowCells.push({ raw, fmt: typeof cell.z === "string" ? cell.z : undefined, addr });
        }
      }
      matrix.push({ sourceRow: r + 1, cells: rowCells });
    }
    const { mappedCount } = findHeaderRowIndex(matrix.map((r) => r.cells.map((x) => x.raw)));
    scored.push({ name, score: mappedCount, matrix });
  }

  scored.sort((a, b) => b.score - a.score);
  if (!scored.length || scored[0].score < 1) {
    return { error: "No battery specification columns found in any worksheet.", status: 422 };
  }

  const top = scored[0];
  const result = ingestMatrix(
    top.matrix,
    filename,
    "xlsx",
    top.name,
    scored.length > 1 ? scored.map((s) => s.name) : undefined,
    date1904,
  );
  if ("error" in result) return result;
  if (scored.length > 1 && scored[1].score > 0 && scored[1].score >= top.score * 0.9) {
    result.warnings.push(
      `Multiple candidate sheets found (${scored.slice(0, 3).map((s) => s.name).join(", ")}); loaded "${top.name}".`,
    );
  }
  return result;
}

function ingestCsvOrTsv(text: string, filename: string): IngestResult | IngestError {
  const cleaned = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  // Always check PyBaMM parameter sheet first (P1-1)
  try {
    const pybamm = parameterSheet(cleaned);
    if (pybamm) {
      return {
        rows: pybamm,
        evidence: [],
        mappings: [],
        unmappedHeaders: [],
        warnings: ["Parsed as PyBaMM cell parameter sheet (nominalCellCapacityAh kept distinct from pack ratedCapacityAh)."],
        meta: { filename, format: "pybamm", rowCount: pybamm.length, reviewRequiredCount: 0 },
      };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Invalid PyBaMM parameter sheet.", status: 422 };
  }

  const lines = cleaned.split(/\r?\n/);
  const delimiter = detectDelimiter(lines);
  let records: { record: string[]; info: { lines: number } }[];
  try {
    // Use info: true with skip_empty_lines: false so physical start line numbers remain exact even after quoted multiline fields (P1-8)
    records = parse(cleaned, {
      delimiter,
      relax_column_count: true,
      skip_empty_lines: false,
      trim: true,
      info: true,
      to: MAX_SCAN_ROWS,
    }) as unknown as { record: string[]; info: { lines: number } }[];
  } catch {
    return { error: "Could not parse delimited text. Check quotes and formatting.", status: 422 };
  }

  let prevEndLine = 0;
  const matrix = records.map(({ record, info }) => {
    const startLine = prevEndLine + 1;
    prevEndLine = info.lines;
    return { sourceRow: startLine, cells: record.map((v) => ({ raw: v })) };
  });
  return ingestMatrix(matrix, filename, delimiter === "\t" ? "tsv" : "csv");
}

function extractPdfPatterns(pages: string[], filename: string): { row: Row; evidence: EvidenceEntry[]; warnings: string[] } {
  const row: Row = {};
  const evidence: EvidenceEntry[] = [];
  const warnings: string[] = [];
  const candidates = new Map<string, { value: unknown; rawValue: string; page: number; method: "exact" | "converted"; reviewRequired?: boolean; warning?: string }[]>();

  const addCandidate = (
    field: string,
    value: unknown,
    rawValue: string,
    page: number,
    method: "exact" | "converted" = "exact",
    reviewRequired = false,
    warning?: string,
  ) => {
    const list = candidates.get(field) ?? [];
    if (!list.some((c) => c.value === value && c.page === page)) {
      list.push({ value, rawValue, page, method, reviewRequired, warning });
      candidates.set(field, list);
    }
  };

  for (let p = 0; p < pages.length; p++) {
    const pageNum = p + 1;
    const text = pages[p];

    for (const gs1Match of text.matchAll(/\(01\)\s*\d{8,14}(?:\s*\((?:10|21)\)\s*[^\s(]+)*/g)) {
      const parsed = parseGs1ElementString(gs1Match[0]);
      if (parsed?.gtin) addCandidate("gtin", parsed.gtin, gs1Match[0], pageNum);
      if (parsed?.serial) addCandidate("serial", parsed.serial, gs1Match[0], pageNum);
      if (parsed?.batch) addCandidate("batch", parsed.batch, gs1Match[0], pageNum);
    }

    for (const gtinM of text.matchAll(/(?:GTIN(?:-14|-13)?|EAN(?:-13)?)\s*[:#]?\s*([\d\s-]{8,18})/gi)) {
      const diag = diagnoseGtin(gtinM[1]);
      addCandidate("gtin", diag.cleaned, gtinM[1].trim(), pageNum, "exact", !diag.validMod10, diag.validMod10 ? undefined : diag.message);
    }

    for (const eoriM of text.matchAll(/\bEORI(?:\s*(?:No\.?|Number|ID))?\s*[:#]?\s*([A-Z]{2}[A-Z0-9]{1,15})\b/gi)) {
      addCandidate("economicOperatorEori", eoriM[1].toUpperCase(), eoriM[0], pageNum);
    }

    for (const voltM of text.matchAll(/(?:Nominal|Rated)\s+Voltage\s*[:\-]?\s*([\d.,]+)\s*V\b/gi)) {
      const n = parseLocalizedNumberAndUnit(voltM[1]);
      if (n.value && n.value > 0) addCandidate("nominalVoltageV", n.value, voltM[0], pageNum);
    }

    for (const capM of text.matchAll(/(?:Nominal|Rated)\s+Capacity\s*[:\-]?\s*([\d.,\s\u202f]+)\s*(mAh|Ah)\b/gi)) {
      const n = parseLocalizedNumberAndUnit(`${capM[1]} ${capM[2]}`);
      if (n.value && n.value > 0) {
        const ah = capM[2].toLowerCase() === "mah" ? n.value / 1000 : n.value;
        addCandidate("ratedCapacityAh", ah, capM[0], pageNum, capM[2].toLowerCase() === "mah" ? "converted" : "exact");
      }
    }

    for (const enM of text.matchAll(/(?:Nominal|Rated)\s+Energy\s*[:\-]?\s*([\d.,\s\u202f]+)\s*(kWh|Wh)\b/gi)) {
      const n = parseLocalizedNumberAndUnit(`${enM[1]} ${enM[2]}`);
      if (n.value && n.value > 0) {
        const kwh = enM[2].toLowerCase() === "wh" ? n.value / 1000 : n.value;
        addCandidate("ratedEnergyKwh", kwh, enM[0], pageNum, enM[2].toLowerCase() === "wh" ? "converted" : "exact");
      }
    }

    for (const massM of text.matchAll(/(?:Net\s+)?(?:Weight|Mass)\s*[:\-]?\s*([\d.,\s\u202f]+)\s*(kg|g)\b/gi)) {
      const n = parseLocalizedNumberAndUnit(`${massM[1]} ${massM[2]}`);
      if (n.value && n.value > 0) {
        const kg = massM[2].toLowerCase() === "g" ? n.value / 1000 : n.value;
        addCandidate("massKg", kg, massM[0], pageNum, massM[2].toLowerCase() === "g" ? "converted" : "exact");
      }
    }

    for (const cfM of text.matchAll(/([\d.,]+)\s*kg\s*CO[2₂]e\s*\/\s*kWh\b/gi)) {
      const n = parseLocalizedNumberAndUnit(cfM[1]);
      if (n.value && n.value > 0) addCandidate("carbonFootprintKgCo2ePerKwh", n.value, cfM[0], pageNum);
    }

    for (const chemM of text.matchAll(/\b(LiFePO4|LFP|NMC\d*|NCA|LCO|LMO|LTO|Na-ion|Pb-Acid|NiMH)\b/gi)) {
      const c = normalizeChemistry(chemM[1]);
      if (c.value) addCandidate("chemistry", c.value, chemM[0], pageNum, c.converted ? "converted" : "exact");
    }

    for (const ffM of text.matchAll(/\b(cylindrical|prismatic|pouch|21700|18650)\b/gi)) {
      const f = normalizeCellFormFactor(ffM[1]);
      if (f.value) addCandidate("cellFormFactor", f.value, ffM[0], pageNum, f.converted ? "converted" : "exact");
    }

    for (const testM of text.matchAll(/(?:Test\s+Report(?:\s*No\.?)?|UN\s*38\.3(?:\s*Report)?)\s*[:#]\s*([A-Z0-9][A-Z0-9._/-]{3,40})/gi)) {
      addCandidate("testReportRef", testM[1], testM[0], pageNum);
    }

    for (const docM of text.matchAll(/(?:EU\s+DoC|Declaration\s+of\s+Conformity)\s*(?:Ref|No\.?)?\s*[:#]\s*([A-Z0-9][A-Z0-9._/-]{3,40})/gi)) {
      addCandidate("docReference", docM[1], docM[0], pageNum);
    }
  }

  // Competing values across PDF (e.g. cell vs pack ratings) MUST be flagged for review instead of silently picking first (P1-6)
  for (const [field, list] of candidates.entries()) {
    const distinctValues = new Set(list.map((c) => c.value));
    if (distinctValues.size > 1) {
      warnings.push(`Multiple competing ${field} values found in PDF (${[...distinctValues].join(", ")}); confirm the pack-level value.`);
      for (const item of list) {
        evidence.push({
          rowIndex: 0,
          field,
          rawValue: item.rawValue,
          normalizedValue: item.value as string | number | boolean | undefined,
          source: { filename, page: item.page },
          method: item.method,
          reviewRequired: true,
          warning: `Competing PDF value for ${field} (e.g., cell vs. pack rating) — confirm manually.`,
        });
      }
    } else {
      const item = list[0];
      row[field] = item.value;
      evidence.push({
        rowIndex: 0,
        field,
        rawValue: item.rawValue,
        normalizedValue: item.value as string | number | boolean | undefined,
        source: { filename, page: item.page },
        method: item.method,
        reviewRequired: Boolean(item.reviewRequired),
        warning: item.warning,
      });
    }
  }

  if (Object.keys(row).length > 0 || evidence.length > 0) {
    warnings.push("PDF datasheet values extracted with page-level provenance — verify cell vs. pack ratings before publishing.");
  }
  return { row, evidence, warnings };
}

async function ingestPdf(bytes: Uint8Array, filename: string): Promise<IngestResult | IngestError> {
  let extracted: { totalPages: number; text: string[] };
  try {
    const res = await extractText(bytes, { mergePages: false });
    extracted = {
      totalPages: res.totalPages,
      text: Array.isArray(res.text) ? res.text : [String(res.text ?? "")],
    };
  } catch {
    return { error: "Could not read PDF file. Ensure it is an unencrypted, standard PDF.", status: 422 };
  }

  if (extracted.totalPages > MAX_PDF_PAGES) {
    return {
      error: `PDF has ${extracted.totalPages} pages (maximum ${MAX_PDF_PAGES}). Extract the battery specification pages and re-upload.`,
      status: 422,
    };
  }

  const pages = extracted.text.slice(0, MAX_PDF_PAGES);
  const totalRawChars = pages.reduce((acc, p) => acc + p.length, 0);
  if (totalRawChars > MAX_PDF_CHARS) {
    return {
      error: `PDF text exceeds ${MAX_PDF_CHARS.toLocaleString()} characters. Extract only the specification pages and re-upload.`,
      status: 422,
    };
  }
  const printableChars = pages.reduce((acc, p) => acc + p.replace(/\s+/g, "").length, 0);
  if (printableChars < Math.max(30, pages.length * 30)) {
    return {
      error: "Scanned or image-only PDF detected (no selectable text). Export a text-based PDF or spreadsheet, or paste the specifications.",
      status: 422,
    };
  }

  const { row, evidence, warnings } = extractPdfPatterns(pages, filename);
  if (Object.keys(row).length === 0 && evidence.length === 0) {
    return {
      error: "No battery passport fields were recognized in this PDF. Try uploading a supplier CSV/XLSX or paste key specifications.",
      status: 422,
    };
  }

  return {
    rows: [row],
    evidence,
    mappings: [],
    unmappedHeaders: [],
    warnings,
    meta: {
      filename,
      format: "pdf",
      rowCount: 1,
      reviewRequiredCount: evidence.filter((e) => e.reviewRequired).length,
    },
  };
}

export async function ingestDocument(input: {
  filename: string;
  bytes?: Uint8Array;
  text?: string;
}): Promise<IngestResult | IngestError> {
  const filename = (input.filename || "upload.csv").slice(0, 180);
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";

  if (input.bytes) {
    if (input.bytes.byteLength > MAX_UPLOAD_BYTES) {
      return { error: "Uploaded file exceeds the 4 MiB limit.", status: 413 };
    }
    const isPdfMagic = input.bytes.length >= 4 && input.bytes[0] === 0x25 && input.bytes[1] === 0x50 && input.bytes[2] === 0x44 && input.bytes[3] === 0x46;
    const isZipMagic = input.bytes.length >= 2 && input.bytes[0] === 0x50 && input.bytes[1] === 0x4b;

    if (ext === "pdf" || isPdfMagic) {
      return ingestPdf(input.bytes, filename);
    }
    if (ext === "xlsx" || ext === "xls" || isZipMagic) {
      return ingestXlsx(input.bytes, filename);
    }
    const decoded = new TextDecoder("utf-8").decode(input.bytes);
    return ingestDocument({ filename, text: decoded });
  }

  const text = (input.text ?? "").trim();
  if (!text) return { error: "Uploaded content is empty.", status: 422 };
  if (text.length > MAX_UPLOAD_BYTES) return { error: "Input exceeds 4 MiB limit.", status: 413 };

  if (ext === "json" || ext === "jsonld" || /^[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (list.length > MAX_OUTPUT_ROWS) {
        return { error: `JSON contains ${list.length} records (maximum ${MAX_OUTPUT_ROWS}).`, status: 422 };
      }
      const headers = [...new Set(list.flatMap((o) => (o && typeof o === "object" ? Object.keys(o) : [])))];
      const matrix = [
        { sourceRow: 1, cells: headers.map((h) => ({ raw: h })) },
        ...list.map((o, idx) => ({
          sourceRow: idx + 2,
          cells: headers.map((h) => ({ raw: o && typeof o === "object" ? (o as Row)[h] : "" })),
        })),
      ];
      return ingestMatrix(matrix, filename, "json");
    } catch {
      return { error: "Invalid JSON syntax.", status: 422 };
    }
  }

  return ingestCsvOrTsv(text, filename);
}
