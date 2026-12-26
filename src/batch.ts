import { normalizeOperator, normalizeRowGtin } from "./normalize";
import { parameterSheet } from "./parameters";
import { parse } from "csv-parse/sync";
import { fieldValue, templateColumn } from "./extract";
import { upgrade as buildUpgrade } from "./pro";
import { isSampleRecord, type Row } from "./samples";
import { verify } from "./verifier";

export function batchVerify(
  raw: string,
  csv: boolean,
  onVerified: (
    sample: boolean,
    valid: boolean,
    rows: Row[],
    reports: ReturnType<typeof verify>[],
  ) => void,
) {
  const upgrade = buildUpgrade();
  let rows: Row[];
  try {
    rows = csv
      ? (parameterSheet(raw) ??
        parse(raw, {
          bom: true,
          trim: true,
          skip_empty_lines: true,
          to: 26,
          columns(rawHeaders: string[]) {
            const headers = rawHeaders.map(templateColumn);
            if (
              headers.includes("") ||
              new Set(headers).size !== headers.length
            )
              throw Error();
            return headers;
          },
          cast(value, context) {
            return context.header
              ? value
              : fieldValue(String(context.column), value);
          },
        }))
      : JSON.parse(raw);
  } catch {
    return {
      error: csv
        ? "Check CSV headers, quotes and column counts."
        : "Invalid JSON array.",
      upgrade,
    };
  }
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 25 ||
    rows.some(
      (row) =>
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Object.entries(row).some(
          ([key, value]) =>
            value !== null &&
            typeof value === "object" &&
            !["tiers", "registry", "@context"].includes(key),
        ),
    )
  )
    return {
      error: "Supply 1–25 flat battery records as CSV or a JSON array.",
      upgrade,
    };

  rows = rows.map((row) => normalizeOperator(normalizeRowGtin(row)));
  const results = rows.map((row, i) => ({
    rowNumber: i + 1,
    serial: row.serial ?? "",
    ...verify(row),
  }));
  const passed = results.filter((result) => result.valid).length;
  const failed = results.length - passed;
  if (rows.some((row) => row.gtin || row.serial))
    onVerified(rows.every(isSampleRecord), failed === 0, rows, results);
  return {
    summary: { total: results.length, passed, failed },
    results,
    ...(failed || rows.length > 3 ? { upgrade } : {}),
  };
}
