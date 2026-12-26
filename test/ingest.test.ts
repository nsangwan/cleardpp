import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { SELF } from "cloudflare:test";
import { ingestDocument } from "../src/ingest";
import {
  diagnoseGtin,
  inspectZipBounds,
  normalizeDate,
  parseGs1ElementString,
  parseLocalizedNumberAndUnit,
} from "../src/ingestPrimitives";
import { samples } from "../src/samples";
import { scope, verify } from "../src/verifier";
import template from "../public/template.csv?raw";
import { batchVerify } from "../src/batch";
import { extract } from "../src/extract";

it("round-trips the downloadable CSV with a new serial through upload, paste and batch", async () => {
  const text = template.replace("EBIKE-2027-001", "CUSTOM-008");
  const imported = await ingestDocument({ filename: "own.csv", text });
  if ("error" in imported) throw Error(imported.error);
  for (const row of [imported.rows[0], extract(text)[0]]) {
    expect(row).toMatchObject({ serial: "CUSTOM-008", gtin: "04260731420010", ceMarked: true, carbonFootprintKgCo2ePerKwh: 62 });
    expect(verify(row).valid).toBe(true);
  }
  expect(() => extract("ceAndSeparateCollectionMarked,ceAndSeparateCollectionMarked\nfalse,true")).toThrow("Conflicting marking columns");
  expect(batchVerify(text, true, () => {})).toMatchObject({ summary: { passed: 1 } });
});

describe("Pillar 1 — Messy Real-World Battery Data Ingestion", () => {
  it("parses EU/US numbers, narrow NBSP, units, and preserves detection-limit qualifiers without numeric coercion", () => {
    expect(parseLocalizedNumberAndUnit("0,72 kWh")).toMatchObject({ value: 0.72, unit: "kWh", reviewRequired: false });
    expect(parseLocalizedNumberAndUnit("1.250,50 Wh")).toMatchObject({ value: 1250.5, unit: "Wh", reviewRequired: false });
    expect(parseLocalizedNumberAndUnit("1,250.50 Wh")).toMatchObject({ value: 1250.5, unit: "Wh", reviewRequired: false });
    expect(parseLocalizedNumberAndUnit("15 000 mAh")).toMatchObject({ value: 15000, unit: "mAh", reviewRequired: false });
    expect(parseLocalizedNumberAndUnit("5\u202f600 g")).toMatchObject({ value: 5600, unit: "g", reviewRequired: false });

    // Ambiguous 1,250 flagged
    const amb = parseLocalizedNumberAndUnit("1,250");
    expect(amb.value).toBeUndefined();
    expect(amb).toMatchObject({ qualifier: "ambiguous", reviewRequired: true });

    // Detection limits NEVER coerced to 0 or upper bound (P0-2)
    const nd = parseLocalizedNumberAndUnit("ND");
    expect(nd.value).toBeUndefined();
    expect(nd).toMatchObject({ qualifier: "nd", reviewRequired: true });
    const bloq = parseLocalizedNumberAndUnit("Below LOQ");
    expect(bloq.value).toBeUndefined();
    expect(bloq).toMatchObject({ qualifier: "below_loq", reviewRequired: true });
    const lt5 = parseLocalizedNumberAndUnit("< 5 ppm");
    expect(lt5.value).toBeUndefined();
    expect(lt5).toMatchObject({ qualifier: "lt", reviewRequired: true });
  });

  it("handles Excel 1900/1904 dates, rejects invalid serial 60, and normalizes EU DD.MM.YYYY in UTC", () => {
    expect(normalizeDate("10.01.2027")).toMatchObject({ value: "2027-01-10", reviewRequired: false });
    expect(normalizeDate("2027/02/18")).toMatchObject({ value: "2027-02-18", reviewRequired: false });
    const badSerial = normalizeDate(60, false);
    expect(badSerial.value).toBeUndefined();
    expect(badSerial.reviewRequired).toBe(true);
    expect(normalizeDate(46397, false)).toMatchObject({ value: "2027-01-10", reviewRequired: false });
  });

  it("diagnoses GTIN Mod-10 check digits, scientific notation truncation, and GS1 element strings", () => {
    expect(diagnoseGtin("04260731420015")).toMatchObject({
      validLength: true,
      validMod10: false,
      expectedGtin: "04260731420010",
    });
    expect(diagnoseGtin("4.26073E+12")).toMatchObject({
      scientificTruncated: true,
      validMod10: false,
    });
    expect(parseGs1ElementString("(01)04260731420010(21)EBIKE-2027-001(10)LOT27")).toEqual({
      gtin: "04260731420010",
      serial: "EBIKE-2027-001",
      batch: "LOT27",
    });
  });

  it("ingests semicolon EU CSV with BOM, preamble rows, units, country names, and enforces evidence integrity", async () => {
    const messyCsv = [
      "\uFEFFSupplier Export — Q4 2026",
      "",
      "Product Name;GTIN-14;Serial No.;Country of Origin;Battery Type;Cell Chemistry;Capacity (mAh);Nominal Voltage (V);Energy (Wh);Weight (g);Total Carbon Footprint (kg CO2e);Mercury (ppm);CE Marked;Production Date",
      "Nordic E-Bike Pack;04260731420015;NB-2027-01;Germany;E-bike;LiFePO4;15 000;48,0;720;5\u202f600;72;ND;Yes;10.01.2027",
    ].join("\n");

    const res = await ingestDocument({ filename: "eu-supplier.csv", text: messyCsv });
    expect("error" in res).toBe(false);
    if ("error" in res) return;

    const row = res.rows[0];
    expect(row.model).toBe("Nordic E-Bike Pack");
    expect(row.manufacturingCountry).toBe("DE");
    expect(row.batteryCategory).toBe("LMT");
    expect(row.chemistry).toBe("LFP");
    expect(row.ratedCapacityAh).toBe(15);
    expect(row.nominalVoltageV).toBe(48);
    expect(row.ratedEnergyKwh).toBe(0.72);
    expect(row.massKg).toBe(5.6);
    expect(row.manufacturingDate).toBe("2027-01-10");

    // P0-1: Total kg CO2e MUST NOT be divided by single-charge ratedEnergyKwh!
    expect(row.carbonFootprintKgCo2ePerKwh).toBeUndefined();
    expect(res.evidence.some((e) => e.field === "totalCarbonFootprintKgCo2e" && e.reviewRequired)).toBe(true);

    // P0-2: ND MUST NOT be coerced to 0 ppm!
    expect(row.mercuryPpm).toBeUndefined();
    expect(res.evidence.some((e) => e.field === "mercuryPpm" && e.qualifier === "nd" && e.reviewRequired)).toBe(true);

    // P0-2: CE Marked alone (without separate-collection confirmation) MUST NOT set ceMarked: true!
    expect(row.ceMarked).toBeUndefined();
    expect(res.evidence.some((e) => e.field === "ceOnly" && e.reviewRequired)).toBe(true);

    // P0-2: Missing CN code suggested as inferred evidence, NOT silently populated
    expect(row.taricCode).toBeUndefined();
    expect(res.evidence.some((e) => e.field === "taricCode" && e.method === "inferred" && e.normalizedValue === "85076000")).toBe(true);
  });

  it("preserves exact 2.00 kWh vs 2.0001 kWh industrial threshold and rejects kW dimension", async () => {
    const csv = [
      "Model,Category,Energy (Wh),Weight (g)",
      "Exempt Rack,INDUSTRIAL,2000,25000",
      "Mandatory Rack,INDUSTRIAL,2000.1,25000",
      "Bad Unit,INDUSTRIAL,0.72 kW,-5600",
    ].join("\n");
    const res = await ingestDocument({ filename: "threshold.csv", text: csv });
    expect("error" in res).toBe(false);
    if ("error" in res) return;

    expect(res.rows[0].ratedEnergyKwh).toBe(2);
    expect(scope(res.rows[0]).mandatory).toBe(false);
    expect(res.rows[1].ratedEnergyKwh).toBeCloseTo(2.0001, 6);
    expect(scope(res.rows[1]).mandatory).toBe(true);

    // Wrong dimension (kW) & negative weight rejected into evidence
    expect(res.rows[2].ratedEnergyKwh).toBeUndefined();
    expect(res.rows[2].massKg).toBeUndefined();
    expect(res.evidence.some((e) => e.rowIndex === 2 && e.field === "ratedEnergyKwh" && e.reviewRequired)).toBe(true);
    expect(res.evidence.some((e) => e.rowIndex === 2 && e.field === "massKg" && e.reviewRequired)).toBe(true);
  });

  it("ingests multi-sheet .xlsx with preamble rows and Excel 16% percentage formatting", async () => {
    const wb = XLSX.utils.book_new();
    const coverWs = XLSX.utils.aoa_to_sheet([["Cover Sheet"], ["Confidential Supplier Pack"]]);
    const dataWs: XLSX.WorkSheet = XLSX.utils.aoa_to_sheet([
      ["Supplier Spec Export"],
      ["Model", "GTIN-14", "Serial", "Category", "Chemistry", "Recycled Cobalt (%)", "CE Marked", "Separate Collection Marked"],
      ["EV Module 1", "04260731420034", "EV-XLSX-01", "EV", "NMC811", 0.16, "Yes", "Yes"],
    ]);
    // Format cell F3 as Excel percentage "0%"
    dataWs["F3"].z = "0%";
    XLSX.utils.book_append_sheet(wb, coverWs, "Cover");
    XLSX.utils.book_append_sheet(wb, dataWs, "Battery BOM");
    const bytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);

    const res = await ingestDocument({ filename: "supplier-bom.xlsx", bytes });
    expect("error" in res).toBe(false);
    if ("error" in res) return;

    expect(res.meta.sheet).toBe("Battery BOM");
    expect(res.rows[0].gtin).toBe("04260731420034");
    expect(res.rows[0].chemistry).toBe("NMC");
    expect(res.rows[0].recycledCobaltPct).toBe(16);
    // Both CE and separate-collection confirmed -> ceMarked: true
    expect(res.rows[0].ceMarked).toBe(true);
  });

  it("rejects corrupted/oversized ZIP archives before SheetJS decompression", () => {
    expect(inspectZipBounds(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toMatchObject({ ok: false });
  });

  it("handles POST /api/v1/ingest multipart upload in workerd", async () => {
    const form = new FormData();
    const csv = "model,gtin,serial,batteryCategory,chemistry\n" + `${samples[0].model},${samples[0].gtin},${samples[0].serial},LMT,LFP\n`;
    form.append("file", new File([csv], "pack.csv", { type: "text/csv" }));
    const resp = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/ingest", {
      method: "POST",
      headers: { Origin: "https://cleardpp.pistacks.com" },
      body: form,
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { rows: Record<string, unknown>[]; meta: { format: string } };
    expect(body.meta.format).toBe("csv");
    expect(body.rows[0].gtin).toBe(samples[0].gtin);
  });

  it("blocks CE-only ceMarked=Yes, kW energy headers, total CO2e in intensity col, malformed CSV width, and handles 1904 dates, 0.001% Hg, leading-zero serials, and legacy .xls", async () => {
    // 1. Bare ceMarked=Yes, Energy (kW)=3, Carbon Intensity=72 kg CO2e, Lifetime Energy=5 kW
    const badCsv = [
      "ceMarked,Energy (kW),Carbon Intensity,Total Carbon Footprint (kg CO2e),Lifetime Delivered Energy (kW)",
      "Yes,3,72 kg CO2e,300,5 kW",
    ].join("\n");
    const r1 = await ingestDocument({ filename: "bad-dims.csv", text: badCsv });
    expect("error" in r1).toBe(false);
    if (!("error" in r1)) {
      expect(r1.rows[0].ceMarked).toBeUndefined();
      expect(r1.rows[0].ratedEnergyKwh).toBeUndefined();
      expect(r1.rows[0].carbonFootprintKgCo2ePerKwh).toBeUndefined();
      expect(r1.evidence.filter((e) => e.reviewRequired).length).toBeGreaterThanOrEqual(4);
    }

    // 2. Malformed CSV width (A,2,000,ND under 3 headers) -> 422
    const ragged = "Model,Energy (Wh),Mercury (ppm)\nA,2,000,ND\n";
    const r2 = await ingestDocument({ filename: "ragged.csv", text: ragged });
    expect("error" in r2).toBe(true);

    // 3. Excel 1904 serial date
    expect(normalizeDate(1, true)).toMatchObject({ value: "1904-01-02", reviewRequired: false });

    // 4. Excel mercury 0.001% (raw 0.00001 with % format -> 10 ppm) + leading-zero serial 000123 + legacy .xls
    const wb = XLSX.utils.book_new();
    const ws: XLSX.WorkSheet = XLSX.utils.aoa_to_sheet([
      ["Model", "Serial", "Mercury (ppm)"],
      ["Lab Cell", 123, 0.00001],
    ]);
    ws["B2"].z = "000000";
    ws["B2"].w = "000123";
    ws["C2"].z = "0.000%";
    XLSX.utils.book_append_sheet(wb, ws, "Spec");
    const xlsxBytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    const r3 = await ingestDocument({ filename: "lab.xlsx", bytes: xlsxBytes });
    expect("error" in r3).toBe(false);
    if (!("error" in r3)) {
      expect(r3.rows[0].serial).toBe("000123");
      expect(r3.rows[0].mercuryPpm).toBe(10);
    }

    // Legacy binary .xls (OLE2/BIFF8)
    const xlsBytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "biff8" }) as ArrayBuffer);
    const r4 = await ingestDocument({ filename: "legacy.xls", bytes: xlsBytes });
    expect("error" in r4).toBe(false);
    if (!("error" in r4)) {
      expect(r4.rows[0].model).toBe("Lab Cell");
    }

    // 5. Unsupported MWh lifetime energy rejected, triple-duplicate conflict stays deleted, contradictory CE blocked, blank-line CSV sourceRow exact
    const mwhCsv = "Model,Total Carbon Footprint (kg CO2e),Lifetime Delivered Energy (MWh)\nX,100,5\n";
    const r5 = await ingestDocument({ filename: "mwh.csv", text: mwhCsv });
    expect("error" in r5).toBe(false);
    if (!("error" in r5)) {
      expect(r5.rows[0].carbonFootprintKgCo2ePerKwh).toBeUndefined();
      expect(r5.evidence.some((e) => e.field === "declaredLifetimeEnergyKwh" && e.reviewRequired)).toBe(true);
    }

    const dupCsv = "Voltage,Voltage,Voltage,ceMarked,CE Marking,Separate Collection\n3,48,3,No,Yes,Yes\n";
    const r6 = await ingestDocument({ filename: "dup.csv", text: dupCsv });
    expect("error" in r6).toBe(false);
    if (!("error" in r6)) {
      expect(r6.rows[0].nominalVoltageV).toBeUndefined();
      expect(r6.rows[0].ceMarked).toBeUndefined();
    }

    const blankCsv = "Model,Serial\r\n\"Line1\r\nLine2\",A\r\nY,B\r\n";
    const r7 = await ingestDocument({ filename: "blanks.csv", text: blankCsv });
    expect("error" in r7).toBe(false);
    if (!("error" in r7)) {
      expect(r7.evidence.find((e) => e.rowIndex === 0 && e.field === "model")?.source.row).toBe(2);
      expect(r7.evidence.find((e) => e.rowIndex === 1 && e.field === "model")?.source.row).toBe(4);
    }

    // 6. Blind QA regression: lifecycle share headers & EU DoC Ref / UN 38.3 Test Report preserved
    const lifecycleCsv = "Raw Materials (%),Manufacturing (%),Distribution (%),End of Life (%),EU DoC Ref,UN 38.3 Test Report\n55,35,6,4,DOC-ALP-2027,UN383-ALP-26\n";
    const r8 = await ingestDocument({ filename: "lifecycle.csv", text: lifecycleCsv });
    expect("error" in r8).toBe(false);
    if (!("error" in r8)) {
      expect(r8.rows[0].cfRawMaterialsPct).toBe(55);
      expect(r8.rows[0].cfManufacturingPct).toBe(35);
      expect(r8.rows[0].cfDistributionPct).toBe(6);
      expect(r8.rows[0].cfEndOfLifePct).toBe(4);
      expect(r8.rows[0].docReference).toBe("DOC-ALP-2027");
      expect(r8.rows[0].testReportRef).toBe("UN383-ALP-26");
    }
  });
});

it("preserves the original GTIN and rejects overlong AI 01 values", () => {
  expect(diagnoseGtin("04260731420010.0").cleaned).toBe("04260731420010");
  expect(parseGs1ElementString("(01)042607314200109(21)A")?.gtin).toBeUndefined();
});

it("normalizes operator columns consistently across upload, paste and batch", async () => {
  const text = template
    .replace("EBIKE-2027-001", "OWN-006")
    .replace("economicOperatorEori,manufacturerName,manufacturingCountry",
      "EORI No.,Manufacturer Legal Name,Country of Manufacture")
    .replace("DE123456789012345", "de-123 456789012345")
    .replace(",DE,", ",de,");
  const upload = await ingestDocument({ filename: "own.csv", text });
  if ("error" in upload) throw Error(upload.error);
  for (const row of [upload.rows[0], extract(text)[0]]) {
    expect(row).toMatchObject({
      economicOperatorEori: "DE123456789012345",
      manufacturerName: "Spree Mobility GmbH",
      manufacturingCountry: "DE",
    });
    expect(verify(row).valid).toBe(true);
  }
  expect(batchVerify(text, true, () => {})).toMatchObject({ summary: { passed: 1 } });
  expect(() => extract("EORI,economicOperatorEori\nDE123,DE456")).toThrow("Conflicting operator");
});
