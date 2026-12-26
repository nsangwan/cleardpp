import * as XLSX from "xlsx";
import { canonicalLink, confidential, documents, restricted } from "./compiler";
import { qr } from "./qr";
import { samples, supplierFields, type Row } from "./samples";
import { verify } from "./verifier";

const CANONICAL_KEYS = Object.keys(samples[0]);
const TEXT_ID_FIELDS = new Set([
  "gtin",
  "serial",
  "batch",
  "economicOperatorEori",
  "taricCode",
  "manufacturingCountry",
  "manufacturingDate",
  "placingOnMarketDate",
  "docReference",
  "testReportRef",
]);

function colLetter(indexZeroBased: number): string {
  let n = indexZeroBased;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function tierForField(field: string): "Public" | "Legitimate Interest" | "Authority" {
  if (confidential.includes(field)) return "Authority";
  if (restricted.includes(field)) return "Legitimate Interest";
  return "Public";
}

function safeXml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function truncate(value: unknown, max: number): string {
  const s = String(value ?? "").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function csvSafeText(value: unknown): string {
  const s = String(value ?? "");
  return /^[\s\x00-\x1f]*[=+\-@]/.test(s) ? "'" + s : s;
}

/**
 * Generates a formula-live 4-sheet EU Battery Passport Readiness & Supplier Gap Workbook (.xlsx).
 * Every formula coordinate is derived programmatically from the column schema array.
 * All user-originated values are written as explicit string/number cells (never formula cells).
 */
export function buildReadinessWorkbook(rows: Row[], generatedAt = new Date().toISOString()): Uint8Array {
  const wb = XLSX.utils.book_new();
  const matrixSheetName = "Annex XIII Matrix";
  const matrixRef = `'${matrixSheetName}'`;

  // Define exact column schema for Annex XIII Matrix
  const schemaCols = [
    { key: "__rowId", header: "Row ID", tier: "Metadata" },
    ...CANONICAL_KEYS.map((k) => ({ key: k, header: k, tier: tierForField(k) })),
    { key: "__art77Scope", header: "Art. 77 Scope (Live)", tier: "Calculated (Live)" },
    { key: "__elecDrift", header: "Electrical Drift (Live)", tier: "Calculated (Live)" },
    { key: "__elecCheck", header: "Electrical Check (Live)", tier: "Calculated (Live)" },
    { key: "__lifecycleSum", header: "Lifecycle Sum % (Live)", tier: "Calculated (Live)" },
    { key: "__snapPassed", header: "Snapshot Passed Checks", tier: "Snapshot (As Generated)" },
    { key: "__snapWarnings", header: "Snapshot Warnings", tier: "Snapshot (As Generated)" },
    { key: "__snapFailed", header: "Snapshot Failed Checks", tier: "Snapshot (As Generated)" },
    { key: "__snapStatus", header: "Snapshot Verifier Status", tier: "Snapshot (As Generated)" },
  ];

  const colIndex = new Map<string, number>();
  schemaCols.forEach((c, i) => colIndex.set(c.key, i));
  const C = (key: string) => colLetter(colIndex.get(key)!);

  const matrixWs: XLSX.WorkSheet = {};
  const setCell = (ws: XLSX.WorkSheet, r0: number, c0: number, cell: XLSX.CellObject) => {
    ws[XLSX.utils.encode_cell({ r: r0, c: c0 })] = cell;
  };

  // Row 0 (Excel Row 1): Access Tier / Section Banner
  schemaCols.forEach((col, c0) => {
    setCell(matrixWs, 0, c0, { t: "s", v: col.tier });
  });
  // Row 1 (Excel Row 2): Column Headers
  schemaCols.forEach((col, c0) => {
    setCell(matrixWs, 1, c0, { t: "s", v: col.header });
  });

  const auditRows: (string | number)[][] = [
    ["Snapshot Timestamp (UTC)", generatedAt, "Note: Snapshot of 26-rule verifier at export time. Re-verify in ClearDPP after editing Matrix."],
    ["Row ID", "Serial", "Rule ID", "Field", "Severity", "Status", "Remediation / Message"],
  ];

  const gapRows: (string | number)[][] = [
    ["Snapshot Timestamp (UTC)", generatedAt, "Note: Actionable supplier & operator gaps as of export time."],
    ["Row ID", "Model", "Serial", "Missing / Failing Field", "Owner", "Portal-Eligible", "Regulation Ref", "Required Action"],
  ];

  const reports = rows.map((row) => verify(row));

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const report = reports[i];
    const r0 = i + 2; // 0-based row index
    const xlRow = r0 + 1; // 1-based Excel row number (starts at 3)
    const rowId = `SKU-${String(i + 1).padStart(3, "0")}`;

    setCell(matrixWs, r0, colIndex.get("__rowId")!, { t: "s", v: rowId });

    for (const k of CANONICAL_KEYS) {
      const c0 = colIndex.get(k)!;
      const val = row[k];
      if (val === undefined || val === null || val === "") {
        setCell(matrixWs, r0, c0, { t: "s", v: "" });
      } else if (TEXT_ID_FIELDS.has(k) || typeof samples[0][k] === "string") {
        // Explicit string cell prevents Excel from stripping leading zeros or executing formulas
        setCell(matrixWs, r0, c0, { t: "s", v: String(val) });
      } else if (typeof samples[0][k] === "boolean") {
        // Strict Boolean serialization — NEVER convert string "false" to TRUE (P1-16)
        if (typeof val === "boolean") {
          setCell(matrixWs, r0, c0, { t: "b", v: val });
        } else {
          setCell(matrixWs, r0, c0, { t: "s", v: String(val) });
        }
      } else if (typeof val === "number" && Number.isFinite(val)) {
        setCell(matrixWs, r0, c0, { t: "n", v: val });
      } else {
        setCell(matrixWs, r0, c0, { t: "s", v: String(val) });
      }
    }

    // Programmatically addressed live Excel formulas (no leading '=')
    const cat = `${C("batteryCategory")}${xlRow}`;
    const ah = `${C("ratedCapacityAh")}${xlRow}`;
    const v = `${C("nominalVoltageV")}${xlRow}`;
    const kwh = `${C("ratedEnergyKwh")}${xlRow}`;
    const driftCell = `${C("__elecDrift")}${xlRow}`;
    const cfStart = `${C("cfRawMaterialsPct")}${xlRow}`;
    const cfEnd = `${C("cfEndOfLifePct")}${xlRow}`;
    const snapFailCell = `${C("__snapFailed")}${xlRow}`;
    const snapWarnCell = `${C("__snapWarnings")}${xlRow}`;

    const catStr = String(row.batteryCategory ?? "").trim().toUpperCase();
    const kwhNum = typeof row.ratedEnergyKwh === "number" && Number.isFinite(row.ratedEnergyKwh) ? row.ratedEnergyKwh : NaN;
    const cachedScope =
      !catStr || !Number.isFinite(kwhNum) || kwhNum <= 0
        ? "REVIEW"
        : catStr === "EV" || catStr === "LMT" || (catStr === "INDUSTRIAL" && kwhNum > 2)
          ? "MANDATORY"
          : ["INDUSTRIAL", "SLI", "PORTABLE"].includes(catStr)
            ? "OUT OF SCOPE"
            : "REVIEW";

    setCell(matrixWs, r0, colIndex.get("__art77Scope")!, {
      t: "s",
      v: cachedScope,
      f: `IF(OR(${cat}="",NOT(ISNUMBER(${kwh})),${kwh}<=0),"REVIEW",IF(OR(${cat}="EV",${cat}="LMT",AND(${cat}="INDUSTRIAL",${kwh}>2)),"MANDATORY",IF(OR(${cat}="INDUSTRIAL",${cat}="SLI",${cat}="PORTABLE"),"OUT OF SCOPE","REVIEW")))`,
    });

    const hasElec =
      typeof row.ratedCapacityAh === "number" &&
      typeof row.nominalVoltageV === "number" &&
      typeof row.ratedEnergyKwh === "number" &&
      row.ratedCapacityAh > 0 &&
      row.nominalVoltageV > 0 &&
      row.ratedEnergyKwh > 0;
    const driftVal = hasElec
      ? Math.abs((row.ratedCapacityAh * row.nominalVoltageV) / 1000 - row.ratedEnergyKwh) / row.ratedEnergyKwh
      : undefined;

    setCell(matrixWs, r0, colIndex.get("__elecDrift")!, {
      t: driftVal !== undefined ? "n" : "s",
      v: driftVal !== undefined ? driftVal : "",
      z: "0.00%",
      f: `IF(OR(COUNT(${ah},${v},${kwh})<>3,MIN(${ah},${v},${kwh})<=0),"",ABS(${ah}*${v}/1000-${kwh})/${kwh})`,
    });

    setCell(matrixWs, r0, colIndex.get("__elecCheck")!, {
      t: "s",
      v: driftVal === undefined ? "REVIEW" : driftVal <= 0.05 + Number.EPSILON ? "PASS" : "FAIL",
      f: `IF(NOT(ISNUMBER(${driftCell})),"REVIEW",IF(${driftCell}<=0.05+2.22044604925031E-16,"PASS","FAIL"))`,
    });

    const cfParts = [row.cfRawMaterialsPct, row.cfManufacturingPct, row.cfDistributionPct, row.cfEndOfLifePct];
    const cfNums = cfParts.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    const cfSumVal = cfNums.length === 4 ? cfNums.reduce((a, b) => a + b, 0) : cfNums.length === 0 ? "" : "INCOMPLETE";

    setCell(matrixWs, r0, colIndex.get("__lifecycleSum")!, {
      t: typeof cfSumVal === "number" ? "n" : "s",
      v: cfSumVal,
      f: `IF(COUNTA(${cfStart}:${cfEnd})=0,"",IF(COUNT(${cfStart}:${cfEnd})<>4,"INCOMPLETE",SUM(${cfStart}:${cfEnd})))`,
    });

    const passedCount = report.checks.filter((c) => c.status === "pass").length;
    const warnCount = report.checks.filter((c) => c.status === "warning").length;
    const failCount = report.checks.filter((c) => c.status === "fail").length;

    setCell(matrixWs, r0, colIndex.get("__snapPassed")!, { t: "n", v: passedCount });
    setCell(matrixWs, r0, colIndex.get("__snapWarnings")!, { t: "n", v: warnCount });
    setCell(matrixWs, r0, colIndex.get("__snapFailed")!, { t: "n", v: failCount });
    setCell(matrixWs, r0, colIndex.get("__snapStatus")!, {
      t: "s",
      v: failCount === 0 ? (warnCount === 0 ? "PERFECT" : "VALID_WITH_WARNINGS") : "FAIL",
      f: `IF(${snapFailCell}=0,IF(${snapWarnCell}=0,"PERFECT","VALID_WITH_WARNINGS"),"FAIL")`,
    });

    // Populate 26-Rule Audit (Snapshot)
    for (const check of report.checks) {
      auditRows.push([
        rowId,
        String(row.serial ?? ""),
        check.id,
        check.field,
        check.severity.toUpperCase(),
        check.status.toUpperCase(),
        check.status === "pass" ? "Passed" : check.message,
      ]);
      if (check.status === "fail" || (check.status === "warning" && check.field === "recycledContent")) {
        const owner = classifyFieldOwner(check.field);
        gapRows.push([
          rowId,
          String(row.model ?? ""),
          String(row.serial ?? ""),
          check.field,
          owner.owner,
          owner.portalEligible ? "Yes" : "No",
          owner.regulationRef,
          check.message,
        ]);
      }
    }
  }

  const lastDataXlRow = Math.max(3, rows.length + 2);
  matrixWs["!ref"] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(2, rows.length + 1), c: schemaCols.length - 1 },
  });

  // Build Executive Summary sheet with separated Live Matrix vs Verification Snapshot sections
  const summaryWs: XLSX.WorkSheet = {};
  const rowIdRange = `${matrixRef}!${C("__rowId")}3:${C("__rowId")}${lastDataXlRow}`;
  const scopeRange = `${matrixRef}!${C("__art77Scope")}3:${C("__art77Scope")}${lastDataXlRow}`;
  const cfRange = `${matrixRef}!${C("carbonFootprintKgCo2ePerKwh")}3:${C("carbonFootprintKgCo2ePerKwh")}${lastDataXlRow}`;
  const failRange = `${matrixRef}!${C("__snapFailed")}3:${C("__snapFailed")}${lastDataXlRow}`;
  const statusRange = `${matrixRef}!${C("__snapStatus")}3:${C("__snapStatus")}${lastDataXlRow}`;

  const mandatoryCount = reports.filter((r) => r.scope.mandatory).length;
  const cfVals = rows.map((r) => r.carbonFootprintKgCo2ePerKwh).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  const avgCf = cfVals.length ? cfVals.reduce((a, b) => a + b, 0) / cfVals.length : "N/A";
  const validCount = reports.filter((r) => r.valid).length;
  const perfectCount = reports.filter((r) => r.checks.every((c) => c.status === "pass")).length;
  const failingSkuCount = reports.length - validCount;
  const totalFailChecks = reports.reduce((acc, r) => acc + r.checks.filter((c) => c.status === "fail").length, 0);

  const summaryData: [string, string, XLSX.CellObject | null, string][] = [
    ["ClearDPP EU Battery Passport Readiness Workbook", "", null, `Generated ${generatedAt}`],
    ["Section", "Metric", { t: "s", v: "Value" }, "Basis / Formula Scope"],
    ["Live Matrix Metrics", "Total SKUs in Matrix", { t: "n", v: rows.length, f: `COUNTA(${rowIdRange})` }, "Recalculates live from Row ID column"],
    ["Live Matrix Metrics", "Article 77 Mandatory SKUs", { t: "n", v: mandatoryCount, f: `COUNTIF(${scopeRange},"MANDATORY")` }, "EV, LMT, or Industrial > 2 kWh (live)"],
    ["Live Matrix Metrics", "Average Carbon Footprint (kg CO2e/kWh)", { t: typeof avgCf === "number" ? "n" : "s", v: avgCf, z: "0.0", f: `IFERROR(AVERAGE(${cfRange}),"N/A")` }, "Recalculates live from Carbon Footprint column"],
    ["Verification Snapshot (As Generated)", "Verifier-Valid SKUs (0 Failures)", { t: "n", v: validCount, f: `COUNTIF(${failRange},0)` }, "Distinct SKUs with 0 snapshot failures"],
    ["Verification Snapshot (As Generated)", "Perfect-Score SKUs (26/26, 0 Warnings)", { t: "n", v: perfectCount, f: `COUNTIF(${statusRange},"PERFECT")` }, "Distinct SKUs with 0 failures and 0 warnings"],
    ["Verification Snapshot (As Generated)", "Failing SKUs (>= 1 Failure)", { t: "n", v: failingSkuCount, f: `COUNTIF(${failRange},">0")` }, "Distinct SKUs requiring remediation"],
    ["Verification Snapshot (As Generated)", "Total Failing Checks (Across All SKUs)", { t: "n", v: totalFailChecks, f: `SUM(${failRange})` }, "Sum of per-SKU snapshot failure counts"],
  ];

  summaryData.forEach((line, r0) => {
    setCell(summaryWs, r0, 0, { t: "s", v: line[0] });
    setCell(summaryWs, r0, 1, { t: "s", v: line[1] });
    if (line[2]) setCell(summaryWs, r0, 2, line[2]);
    setCell(summaryWs, r0, 3, { t: "s", v: line[3] });
  });
  summaryWs["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: summaryData.length - 1, c: 3 } });

  // Build Audit & Gap Snapshot sheets using explicit string/number cells (never user formulas)
  const buildStaticSheet = (data: (string | number)[][]) => {
    const ws: XLSX.WorkSheet = {};
    data.forEach((r, r0) => {
      r.forEach((val, c0) => {
        setCell(ws, r0, c0, typeof val === "number" ? { t: "n", v: val } : { t: "s", v: String(val) });
      });
    });
    ws["!ref"] = XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(0, data.length - 1), c: Math.max(0, (data[1]?.length ?? 1) - 1) },
    });
    return ws;
  };

  XLSX.utils.book_append_sheet(wb, summaryWs, "Executive Summary");
  XLSX.utils.book_append_sheet(wb, matrixWs, matrixSheetName);
  XLSX.utils.book_append_sheet(wb, buildStaticSheet(auditRows), "26-Rule Audit (Snapshot)");
  XLSX.utils.book_append_sheet(wb, buildStaticSheet(gapRows), "Supplier Gap Tracker (Snapshot)");

  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer | Uint8Array;
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}

export function classifyFieldOwner(field: string): {
  owner: "Cell Supplier" | "Pack Assembler" | "EU Importer / Economic Operator";
  portalEligible: boolean;
  regulationRef: string;
} {
  if (supplierFields.includes(field) || field === "recycledContent") {
    return {
      owner: "Cell Supplier",
      portalEligible: supplierFields.includes(field),
      regulationRef: field.startsWith("recycled") || field === "recycledContent"
        ? "Reg. (EU) 2023/1542 Art. 8 & Annex XIII"
        : field.startsWith("carbon")
          ? "Reg. (EU) 2023/1542 Art. 7 & Annex XIII"
          : "Reg. (EU) 2023/1542 Annex XIII",
    };
  }
  if (
    [
      "economicOperatorEori",
      "gtin",
      "gs1DigitalLink",
      "taricCode",
      "docReference",
      "ceMarked",
      "placingOnMarketDate",
      "registry",
      "tiers",
    ].includes(field)
  ) {
    return {
      owner: "EU Importer / Economic Operator",
      portalEligible: false,
      regulationRef: field === "economicOperatorEori" || field === "registry"
        ? "Reg. (EU) 2023/1542 Art. 77 & Reg. (EU) 2026/1778"
        : field === "ceMarked"
          ? "Reg. (EU) 2023/1542 Arts. 13, 19–20"
          : "Reg. (EU) 2023/1542 Art. 77 & Annex XIII",
    };
  }
  return {
    owner: "Pack Assembler",
    portalEligible: false,
    regulationRef: "Reg. (EU) 2023/1542 Annex XIII",
  };
}

/**
 * Generates a physical-dimensioned (70mm x 40mm) GS1 Digital Link housing label SVG.
 * Uses public-safe fields only, canonical GS1 Digital Link qualifier order, ECC M QR with 4-module quiet zone,
 * explicit DRAFT PROOF stamp when unpublished, and conditional CE/collection cue only when ceMarked === true.
 */
export function buildHousingLabelSvg(row: Row, published: boolean): string {
  const rawGtin = String(row.gtin ?? "").replace(/[\s-]+/g, "");
  const hasIdentity = rawGtin.length >= 8 && String(row.serial ?? "").trim().length > 0;
  const gtin14 = rawGtin ? rawGtin.padStart(14, "0") : "PENDING";
  const serial = String(row.serial ?? "").trim() || "PENDING";
  const canonicalUri = hasIdentity ? canonicalLink({ ...row, gtin: gtin14, serial }) : "GS1 Digital Link pending valid GTIN & Serial";
  const rawQrSvg = qr(hasIdentity ? canonicalUri : "https://cleardpp.pistacks.com/");
  // Extract inner SVG viewBox and paths from uqr output to embed cleanly while preserving its 4-module border
  const vbMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(rawQrSvg);
  const qrSize = vbMatch ? Number(vbMatch[1]) : 45;
  const qrInner = rawQrSvg.replace(/^<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");

  const model = truncate(row.model || "EU Battery Pack", 36);
  const specs = [
    row.batteryCategory,
    row.chemistry,
    row.nominalVoltageV ? `${row.nominalVoltageV} V` : null,
    row.ratedCapacityAh ? `${row.ratedCapacityAh} Ah` : null,
    row.ratedEnergyKwh ? `${row.ratedEnergyKwh} kWh` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const cfText = row.carbonFootprintClass
    ? `Carbon Class ${String(row.carbonFootprintClass).toUpperCase()}${row.carbonFootprintKgCo2ePerKwh ? ` (${row.carbonFootprintKgCo2ePerKwh} kg CO₂e/kWh)` : ""}`
    : "Carbon Class Pending";

  const statusBanner = published
    ? `<rect x="20" y="18" width="660" height="34" rx="4" fill="#0f2942"/><text x="34" y="40" fill="#ffffff" font-size="15" font-weight="700" font-family="ui-monospace,Menlo,Consolas,monospace">EU DIGITAL BATTERY PASSPORT · REG. (EU) 2023/1542</text>`
    : `<rect x="20" y="18" width="660" height="34" rx="4" fill="#b42318"/><text x="34" y="40" fill="#ffffff" font-size="15" font-weight="700" font-family="ui-monospace,Menlo,Consolas,monospace">DRAFT PROOF — NOT PUBLISHED · DO NOT PRINT FOR PRODUCTION</text>`;

  const markingCue = row.ceMarked === true
    ? `<text x="275" y="314" fill="#0f2942" font-size="15" font-weight="700" font-family="-apple-system,Segoe UI,Arial,sans-serif">CE · Separate Collection Confirmed</text><text x="275" y="332" fill="#4b5563" font-size="10.5" font-family="-apple-system,Segoe UI,Arial,sans-serif">Verify minimum physical symbol sizing per Arts. 13 &amp; 19–20 on final artwork.</text>`
    : `<text x="275" y="314" fill="#b42318" font-size="13" font-weight="700" font-family="-apple-system,Segoe UI,Arial,sans-serif">CE &amp; Separate Collection Markings Unconfirmed</text>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="70mm" height="40mm" viewBox="0 0 700 400" role="img" aria-label="EU Battery Passport GS1 Label">
  <rect x="0" y="0" width="700" height="400" fill="#ffffff"/>
  <rect x="8" y="8" width="684" height="384" rx="10" fill="#ffffff" stroke="#0f2942" stroke-width="2"/>
  ${statusBanner}
  <rect x="26" y="68" width="228" height="228" rx="6" fill="#ffffff" stroke="#d5cfc2" stroke-width="1.5"/>
  <svg x="32" y="74" width="216" height="216" viewBox="0 0 ${qrSize} ${qrSize}">${qrInner}</svg>
  <text x="275" y="96" fill="#131a22" font-size="22" font-weight="700" font-family="-apple-system,Segoe UI,Arial,sans-serif">${safeXml(model)}</text>
  <text x="275" y="124" fill="#374151" font-size="14" font-family="-apple-system,Segoe UI,Arial,sans-serif">${safeXml(truncate(row.manufacturerName || "Manufacturer Pending", 42))}${row.manufacturingCountry ? ` · ${safeXml(row.manufacturingCountry)}` : ""}</text>
  <text x="275" y="156" fill="#0f2942" font-size="13.5" font-weight="600" font-family="ui-monospace,Menlo,Consolas,monospace">${safeXml(truncate(specs, 52))}</text>
  <text x="275" y="186" fill="#131a22" font-size="13.5" font-family="ui-monospace,Menlo,Consolas,monospace">GTIN (01): ${safeXml(gtin14)}</text>
  <text x="275" y="210" fill="#131a22" font-size="13.5" font-family="ui-monospace,Menlo,Consolas,monospace">Serial (21): ${safeXml(truncate(serial, 24))}</text>
  ${row.batch ? `<text x="275" y="234" fill="#131a22" font-size="13.5" font-family="ui-monospace,Menlo,Consolas,monospace">Lot (10): ${safeXml(truncate(row.batch, 24))}</text>` : ""}
  <rect x="275" y="250" width="390" height="34" rx="4" fill="#fbf6ea" stroke="#dec68e"/>
  <text x="287" y="272" fill="#6e4f10" font-size="13.5" font-weight="700" font-family="ui-monospace,Menlo,Consolas,monospace">${safeXml(truncate(cfText, 44))}</text>
  ${markingCue}
  <line x1="20" y1="350" x2="680" y2="350" stroke="#e6e1d5" stroke-width="1"/>
  <text x="26" y="372" fill="#4b5563" font-size="11.5" font-family="ui-monospace,Menlo,Consolas,monospace">${safeXml(truncate(canonicalUri, 78))}</text>
</svg>`;
}

/**
 * Generates a standalone printable A4/Letter Compliance Audit Certificate HTML.
 * Reuses documents(row) for exact payloadSha256 parity and strictly enforces Public vs Internal tier boundaries.
 */
export function buildAuditCertificateHtml(
  row: Row,
  opts: { tier: "public" | "internal"; published: boolean; generatedAt?: string },
): string {
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const report = verify(row);
  const doc = documents(row);
  const passed = report.checks.filter((c) => c.status === "pass").length;
  const warnings = report.checks.filter((c) => c.status === "warning").length;
  const failed = report.checks.filter((c) => c.status === "fail").length;
  const rawGtin = String(row.gtin ?? "").replace(/[\s-]+/g, "");
  const hasIdentity = rawGtin.length >= 8 && String(row.serial ?? "").trim().length > 0;
  const displayUri = hasIdentity ? canonicalLink(row) : "Pending valid GTIN & Serial";
  const qrSvg = qr(hasIdentity ? displayUri : "https://cleardpp.pistacks.com/");
  const catKnown = ["EV", "LMT", "INDUSTRIAL", "SLI", "PORTABLE"].includes(String(row.batteryCategory ?? "").toUpperCase());
  const kwhKnown = typeof row.ratedEnergyKwh === "number" && Number.isFinite(row.ratedEnergyKwh) && row.ratedEnergyKwh > 0;
  const scopeLabel = !catKnown || !kwhKnown
    ? "Undetermined (Review Required)"
    : report.scope.mandatory
      ? "Mandatory (18 Feb 2027)"
      : "Outside Scope";

  const renderKvTable = (obj: Row) =>
    `<table><thead><tr><th>Attribute</th><th>Value</th></tr></thead><tbody>${Object.entries(obj)
      .filter(([k]) => !k.startsWith("@"))
      .map(([k, v]) => `<tr><td><code>${safeXml(k)}</code></td><td>${safeXml(v)}</td></tr>`)
      .join("")}</tbody></table>`;

  const restrictedOnly = Object.fromEntries(
    restricted.filter((k) => Object.hasOwn(doc.tiers.legitimate_interest, k)).map((k) => [k, doc.tiers.legitimate_interest[k]]),
  );
  const authorityOnly = Object.fromEntries(
    confidential.filter((k) => Object.hasOwn(doc.tiers.authority, k)).map((k) => [k, (doc.tiers.authority as Row)[k]]),
  );

  const classificationBanner = opts.tier === "internal"
    ? `<div class="banner warn"><strong>CONFIDENTIAL — INTERNAL &amp; AUTHORITY DOSSIER</strong> · Contains Legitimate Interest &amp; Authority fields. Do not distribute publicly.</div>`
    : `<div class="banner info"><strong>PUBLIC TIER CERTIFICATE</strong> · Restricted repair and confidential authority fields are excluded.</div>`;

  const pubBadge = opts.published
    ? `<span class="pill pass">PUBLISHED RECORD (DIGEST MATCHED)</span>`
    : `<span class="pill fail">UNPUBLISHED DRAFT — NOT REGISTERED</span>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>ClearDPP EU Battery Passport Audit Certificate</title>
<style>
  @page { size: A4; margin: 16mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #131a22; margin: 0; padding: 24px; max-width: 860px; margin-inline: auto; font-size: 13px; line-height: 1.5; }
  h1, h2, h3 { font-family: Georgia, serif; color: #0f2942; margin: 0 0 8px; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #0f2942; padding-bottom: 14px; margin-bottom: 16px; gap: 16px; }
  .qr { width: 110px; flex-shrink: 0; border: 1px solid #d5cfc2; padding: 4px; background: #fff; }
  .qr svg { width: 100%; height: auto; display: block; }
  .banner { padding: 10px 14px; border-radius: 6px; margin-bottom: 14px; font-size: 12.5px; }
  .banner.warn { background: #fef3f2; border: 1px solid #f2b8b5; color: #912018; }
  .banner.info { background: #f0f6fc; border: 1px solid #bdd4eb; color: #0f2942; }
  .metrics { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 14px 0; }
  .card { border: 1px solid #d5cfc2; border-radius: 6px; padding: 10px; background: #faf9f5; }
  .card small { display: block; color: #4b5563; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; }
  .card strong { font-size: 16px; color: #0f2942; }
  .pill { display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; font-family: ui-monospace, Menlo, monospace; }
  .pill.pass { background: #ecfdf3; color: #155e3b; border: 1px solid #a6f4c5; }
  .pill.fail { background: #fef3f2; color: #b42318; border: 1px solid #f2b8b5; }
  .pill.warning { background: #fbf6ea; color: #7c580c; border: 1px solid #dec68e; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0 18px; page-break-inside: auto; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  th, td { border: 1px solid #d5cfc2; padding: 6px 8px; text-align: left; vertical-align: top; word-break: break-word; }
  th { background: #f1ede2; color: #0f2942; font-size: 11.5px; text-transform: uppercase; }
  code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11.5px; }
  .foot { margin-top: 20px; border-top: 1px solid #d5cfc2; padding-top: 10px; font-size: 11.5px; color: #4b5563; }
</style>
</head>
<body>
  <div class="head">
    <div>
      <small>REGULATION (EU) 2023/1542 · ARTICLE 77 &amp; ANNEX XIII TECHNICAL DOSSIER</small>
      <h1>${safeXml(row.model || row.serial || "Battery Passport Dossier")}</h1>
      <p>${pubBadge}</p>
      <p><strong>Canonical GS1 Link:</strong> <code>${safeXml(displayUri)}</code><br>
      <strong>Public Payload SHA-256:</strong> <code>${safeXml(doc.registry.payloadSha256)}</code><br>
      <strong>Generated (UTC):</strong> ${safeXml(generatedAt)}</p>
    </div>
    <div class="qr">${qrSvg}</div>
  </div>
  ${classificationBanner}
  <div class="metrics">
    <div class="card"><small>26-Rule Summary</small><strong>${passed} Pass · ${warnings} Warn · ${failed} Fail</strong></div>
    <div class="card"><small>Verifier Validity</small><strong>${report.valid ? "Valid (0 Failures)" : "Failing"}</strong></div>
    <div class="card"><small>Article 77 Scope</small><strong>${safeXml(scopeLabel)}</strong></div>
    <div class="card"><small>Registry Status</small><strong>${opts.published ? "Hosted Draft" : "Unpublished Draft"}</strong></div>
  </div>

  <h2>1. Annex XIII — Public Access Tier</h2>
  ${renderKvTable(doc.tiers.public)}

  ${opts.tier === "internal" ? `<h2>2. Annex XIII — Legitimate Interest / Repair Tier</h2>${renderKvTable(restrictedOnly)}<h2>3. Annex XIII — Authority / Notified Body Tier</h2>${renderKvTable(authorityOnly)}` : ""}

  <h2>${opts.tier === "internal" ? "4" : "2"}. Technical Verification Checklist (26 Rules)</h2>
  <table>
    <thead><tr><th>Rule</th><th>Field</th><th>Status</th><th>Detail</th></tr></thead>
    <tbody>
      ${report.checks.map((c) => `<tr><td><code>${safeXml(c.id)}</code></td><td><code>${safeXml(c.field)}</code></td><td><span class="pill ${safeXml(c.status)}">${safeXml(c.status.toUpperCase())}</span></td><td>${safeXml(c.status === "pass" ? "Passed" : c.message)}</td></tr>`).join("")}
    </tbody>
  </table>

  <div class="foot">
    <strong>Integrity &amp; Legal Notice:</strong> The SHA-256 digest verifies exact byte-level parity of the compact Public JSON-LD payload generated by ClearDPP. It does not constitute notified-body certification, legal advice, or official EU DPP Registry registration under Implementing Regulation (EU) 2026/1778.
  </div>
</body>
</html>`;
}

/**
 * Generates a SKU-specific Supplier Evidence Chase Pack (Markdown/plain text).
 * Explicitly separates Cell Supplier (8 portal-eligible fields), Pack Assembler, and EU Importer tasks.
 */
export function buildSupplierChasePack(
  rows: Row[],
  opts?: { supplierPortalUrl?: string; generatedAt?: string; evidence?: { rowIndex?: number; field: string; rawValue: string; warning?: string; reviewRequired?: boolean }[] },
): string {
  const generatedAt = opts?.generatedAt ?? new Date().toISOString().slice(0, 10);
  const sections: string[] = [
    `# EU Battery Passport Evidence Request Pack`,
    `Date: ${generatedAt}`,
    `Regulation: Regulation (EU) 2023/1542 (Article 77 & Annex XIII — mandatory 18 February 2027)`,
    `SKUs Reviewed: ${rows.length}`,
    ``,
  ];

  if (opts?.supplierPortalUrl) {
    sections.push(
      `## Direct Cell Supplier Submission Link (Single-Use, 7-Day Expiry)`,
      `Submit the 8 cell-level compliance fields directly at: ${opts.supplierPortalUrl}`,
      ``,
    );
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const report = verify(row);
    const label = csvSafeText(row.model || row.serial || `SKU-${i + 1}`);
    const failChecks = report.checks.filter((c) => c.status === "fail");
    const warnChecks = report.checks.filter((c) => c.status === "warning");
    const allIssues = [...failChecks, ...warnChecks];

    const cellTasks: string[] = [];
    const assemblerTasks: string[] = [];
    const importerTasks: string[] = [];

    const pushTask = (field: string, id: string, message: string, isWarning: boolean) => {
      const cls = classifyFieldOwner(field);
      const tag = isWarning ? "[Advisory] " : "";
      const line = `- ${tag}**${field}** (${id}, ${cls.regulationRef}): ${message}`;
      if (cls.owner === "Cell Supplier") cellTasks.push(line);
      else if (cls.owner === "Pack Assembler") assemblerTasks.push(line);
      else importerTasks.push(line);
    };

    for (const c of allIssues) {
      const isWarn = c.status === "warning";
      // Expand grouped verifier rules to their real field-level owners (P1-17)
      if (c.id === "DPP-22") {
        if (typeof row.docReference !== "string" || !row.docReference.trim()) {
          pushTask("docReference", c.id, "Provide EU Declaration of Conformity reference.", isWarn);
        }
        if (typeof row.testReportRef !== "string" || !row.testReportRef.trim()) {
          pushTask("testReportRef", c.id, "Provide laboratory safety/performance test report reference.", isWarn);
        }
        continue;
      }
      if (c.id === "DPP-18") {
        for (const rk of ["recycledCobaltPct", "recycledLithiumPct", "recycledNickelPct", "recycledLeadPct"]) {
          const v = row[rk];
          if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) {
            pushTask(rk, c.id, "Provide recycled active-material share between 0 and 100%.", isWarn);
          }
        }
        continue;
      }
      pushTask(c.field, c.id, c.message, isWarn);
    }

    const statusLine =
      failChecks.length === 0 && warnChecks.length === 0
        ? "Perfect (26/26 passed, 0 warnings)"
        : failChecks.length === 0
          ? `Verifier valid (0 failures) with ${warnChecks.length} advisory warning(s)`
          : `${failChecks.length} failing check(s), ${warnChecks.length} advisory warning(s)`;

    sections.push(
      `---`,
      `## SKU ${i + 1}: ${label}`,
      `- GTIN: ${csvSafeText(row.gtin || "Missing")} | Serial: ${csvSafeText(row.serial || "Missing")} | Category: ${csvSafeText(row.batteryCategory || "Missing")} | Chemistry: ${csvSafeText(row.chemistry || "Missing")}`,
      `- Verification Status: ${statusLine}`,
      ``,
    );

    if (cellTasks.length) {
      sections.push(`### Action Required — Cell Supplier (Portal-Eligible Fields)`, ...cellTasks, ``);
    }
    if (assemblerTasks.length) {
      sections.push(`### Action Required — Pack Assembler`, ...assemblerTasks, ``);
    }
    if (importerTasks.length) {
      sections.push(`### Internal Action — EU Importer / Economic Operator (Do Not Assign to Cell Maker)`, ...importerTasks, ``);
    }
    if (failChecks.length === 0 && warnChecks.length === 0) {
      sections.push(`All 26 technical checks passed (0 warnings) for this SKU. Retain supporting certificates below for EU market surveillance.`, ``);
    }

    const rowEv = (opts?.evidence ?? []).filter((e) => (e.rowIndex ?? 0) === i && e.reviewRequired);
    if (rowEv.length) {
      sections.push(
        `### Captured Source Qualifications & Review Evidence`,
        ...rowEv.map((e) => `- **${e.field}** (source value: \`${csvSafeText(e.rawValue)}\`): ${e.warning || "Confirm before publication."}`),
        ``,
      );
    }

    const docsNeeded = [
      "UN 38.3 Transport Safety Test Summary",
      row.batteryCategory === "INDUSTRIAL" ? "IEC 62619 Industrial Secondary Lithium Safety Report" : "IEC 62133-2 / EN 50604-1 (LMT) Safety Test Report",
      "Article 7 Carbon Footprint Declaration & LCA Study (kg CO2e per kWh total lifetime energy)",
      "Article 8 Recycled Content Documentation (Co, Li, Ni, Pb shares in active materials)",
      "EU Declaration of Conformity (DoC) & CE + Separate-Collection Marking Artwork Proof",
    ];
    sections.push(`### Required Supporting Documents`, ...docsNeeded.map((d) => `- [ ] ${d}`), ``);
  }

  return sections.join("\n");
}
