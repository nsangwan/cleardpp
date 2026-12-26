import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { SELF } from "cloudflare:test";
import { canonicalLink, documents } from "../src/compiler";
import {
  buildAuditCertificateHtml,
  buildHousingLabelSvg,
  buildReadinessWorkbook,
  buildSupplierChasePack,
} from "../src/deliverables";
import { samples } from "../src/samples";

describe("Pillar 3 — Auditor-Ready Deliverables & Dual-Order GS1", () => {
  it("builds a formula-live 4-sheet Readiness Workbook with programmatic coordinates and formula-injection safety", () => {
    const evilRow = { ...samples[0], model: "=HYPERLINK(\"http://evil.test\",\"Click\")" };
    const xlsxBytes = buildReadinessWorkbook([evilRow, samples[2]]);
    const wb = XLSX.read(xlsxBytes, { type: "array", cellFormula: true });

    expect(wb.SheetNames).toEqual([
      "Executive Summary",
      "Annex XIII Matrix",
      "26-Rule Audit (Snapshot)",
      "Supplier Gap Tracker (Snapshot)",
    ]);

    const summary = wb.Sheets["Executive Summary"];
    expect(summary["C3"].f).toContain("COUNTA('Annex XIII Matrix'!");
    expect(summary["C4"].f).toContain("COUNTIF('Annex XIII Matrix'!");
    expect(summary["C5"].f).toContain("IFERROR(AVERAGE('Annex XIII Matrix'!");
    expect(summary["C9"].f).toContain("SUM('Annex XIII Matrix'!");

    const matrix = wb.Sheets["Annex XIII Matrix"];
    // User-originated cell MUST be a string cell with NO formula property!
    expect(matrix["B3"].t).toBe("s");
    expect(matrix["B3"].f).toBeUndefined();
    expect(matrix["B3"].v).toContain("HYPERLINK");

    // Audit sheet must have 2 header rows + 26 * 2 = 54 rows
    const auditRange = XLSX.utils.decode_range(wb.Sheets["26-Rule Audit (Snapshot)"]["!ref"]!);
    expect(auditRange.e.r + 1).toBe(2 + 26 * 2);
  });

  it("supports 25-row and 50-row workbooks cleanly", () => {
    const rows25 = Array.from({ length: 25 }, (_, i) => ({ ...samples[0], serial: `SKU-25-${i}` }));
    const wb25 = XLSX.read(buildReadinessWorkbook(rows25), { type: "array", cellFormula: true });
    expect(wb25.Sheets["Executive Summary"]["C3"].f).toContain("A3:A27");

    const rows50 = Array.from({ length: 50 }, (_, i) => ({ ...samples[1], serial: `SKU-50-${i}` }));
    const wb50 = XLSX.read(buildReadinessWorkbook(rows50), { type: "array", cellFormula: true });
    expect(wb50.Sheets["Executive Summary"]["C3"].f).toContain("A3:A52");
  });

  it("generates physical 70mm x 40mm Housing Label SVG with DRAFT stamp, XML escaping, and conditional CE", () => {
    const draftSvg = buildHousingLabelSvg({ ...samples[2], model: "<script>alert(1)</script>", ceMarked: false }, false);
    expect(draftSvg).toContain('width="70mm" height="40mm"');
    expect(draftSvg).toContain("DRAFT PROOF — NOT PUBLISHED");
    expect(draftSvg).toContain("CE &amp; Separate Collection Markings Unconfirmed");
    expect(draftSvg).not.toContain("<script>");

    const pubSvg = buildHousingLabelSvg({ ...samples[0], batch: "LOT-27" }, true);
    expect(pubSvg).toContain("EU DIGITAL BATTERY PASSPORT");
    expect(pubSvg).not.toContain("DRAFT PROOF");
    expect(pubSvg).toContain("CE · Separate Collection Confirmed");
    expect(pubSvg).toContain("/01/04260731420010/10/LOT-27/21/EBIKE-2027-001");
  });

  it("generates Public vs Internal Audit Certificates with exact payloadSha256 parity and escaping", () => {
    const row = { ...samples[0], model: "Pack <b>Alpha</b>" };
    const expectedSha = documents(row).registry.payloadSha256;

    const pubHtml = buildAuditCertificateHtml(row, { tier: "public", published: false });
    expect(pubHtml).toContain(expectedSha);
    expect(pubHtml).toContain("PUBLIC TIER CERTIFICATE");
    expect(pubHtml).toContain("UNPUBLISHED DRAFT");
    expect(pubHtml).not.toContain(samples[0].economicOperatorEori);
    expect(pubHtml).not.toContain("<b>Alpha</b>");

    const internalHtml = buildAuditCertificateHtml(row, { tier: "internal", published: true });
    expect(internalHtml).toContain("CONFIDENTIAL — INTERNAL &amp; AUTHORITY DOSSIER");
    expect(internalHtml).toContain("PUBLISHED RECORD");
    expect(internalHtml).toContain(samples[0].economicOperatorEori);
  });

  it("separates Cell Supplier, Pack Assembler, and EU Importer tasks in Supplier Evidence Chase Pack", () => {
    const md = buildSupplierChasePack([samples[2]]);
    expect(md).toContain("Action Required — Cell Supplier");
    expect(md).toContain("Internal Action — EU Importer / Economic Operator");
    expect(md).toContain("economicOperatorEori");
    expect(md).toContain("carbonFootprintClass");
  });

  it("enforces server-side published status and multi-SKU entitlements over HTTP", async () => {
    // Client-supplied published: true MUST be ignored for an edited / unpublished row!
    const fakePub = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/label-svg", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ row: { ...samples[0], serial: "UNPUBLISHED-999" }, published: true }),
    });
    expect(fakePub.status).toBe(200);
    expect(await fakePub.text()).toContain("DRAFT PROOF — NOT PUBLISHED");

    // Exact persisted demo record matches SHA-256 -> published header
    const exactDemo = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/label-svg", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ row: samples[0] }),
    });
    expect(exactDemo.status).toBe(200);
    expect(await exactDemo.text()).not.toContain("DRAFT PROOF");

    // Single-SKU workbook is free (200), multi-SKU workbook without license is 402
    const singleWb = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/workbook", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ rows: [samples[0]] }),
    });
    expect(singleWb.status).toBe(200);

    const multiWb = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/workbook", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ rows: [samples[0], samples[1]] }),
    });
    expect(multiWb.status).toBe(402);
  });

  it("resolves both legacy and canonical GS1 Digital Link batch paths", async () => {
    const withBatch = { ...samples[0], serial: "BATCH-TEST-01", batch: "LOT27A" };
    expect(canonicalLink(withBatch)).toBe("https://dpp.pistacks.com/01/04260731420010/10/LOT27A/21/BATCH-TEST-01");

    // Publish a batched record and verify both URL orders resolve
    const pub = await SELF.fetch("https://cleardpp.pistacks.com/api/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ row: withBatch }),
    });
    expect(pub.status).toBe(200);

    const legacyRes = await SELF.fetch("https://cleardpp.pistacks.com/01/04260731420010/21/BATCH-TEST-01/10/LOT27A?format=jsonld");
    const canonRes = await SELF.fetch("https://cleardpp.pistacks.com/01/04260731420010/10/LOT27A/21/BATCH-TEST-01?format=jsonld");
    expect(legacyRes.status).toBe(200);
    expect(canonRes.status).toBe(200);
    expect(await legacyRes.text()).toBe(await canonRes.text());
  });

  it("prevents edited confidential fields on published internal certs, preserves strict workbook booleans, reports warnings in chase pack, and returns full pre-flight JSON-LD draft bundle", async () => {
    // 1. Edited testReportRef on demo internal certificate MUST be treated as UNPUBLISHED DRAFT (P0-4)
    const editedDemo = { ...samples[0], testReportRef: "EDITED-FAKE-LAB" };
    const certResp = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/certificate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ row: editedDemo, tier: "internal" }),
    });
    expect(certResp.status).toBe(200);
    const certHtml = await certResp.text();
    expect(certHtml).toContain("UNPUBLISHED DRAFT");
    expect(certHtml).not.toContain("PUBLISHED RECORD");

    // 2. Workbook with ceMarked: "false" string must NOT become Excel Boolean TRUE, and incomplete row cached scope = REVIEW
    const wbBytes = buildReadinessWorkbook([{ ...samples[0], ceMarked: "false", batteryCategory: "", ratedEnergyKwh: "" }]);
    const wb = XLSX.read(wbBytes, { type: "array", cellFormula: true });
    const matrix = wb.Sheets["Annex XIII Matrix"];
    // ceMarked is col AQ (index 42 -> AQ), Art 77 Scope is col AR (index 43 -> AR)
    expect(matrix["AQ3"].t).toBe("s");
    expect(matrix["AQ3"].v).toBe("false");
    expect(matrix["AR3"].v).toBe("REVIEW");

    // 3. Chase pack with warning and 0 failures must NOT say "All 26 technical checks passed"
    const warnRow = { ...samples[0], carbonFootprintKgCo2ePerKwh: 500 }; // triggers DPP-15 warning
    const mdWarn = buildSupplierChasePack([warnRow]);
    expect(mdWarn).toContain("advisory warning");
    expect(mdWarn).not.toContain("All 26 technical checks passed");

    // Missing testReportRef expands to Cell Supplier (not misassigned to Importer)
    const missingTest = { ...samples[0], testReportRef: "" };
    const mdTest = buildSupplierChasePack([missingTest]);
    expect(mdTest).toContain("Action Required — Cell Supplier");
    expect(mdTest).toContain("testReportRef");

    // 4. Pre-flight draft JSON-LD bundle endpoint returns tiers + registry + verification
    const draftResp = await SELF.fetch("https://cleardpp.pistacks.com/api/v1/export/draft-bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://cleardpp.pistacks.com" },
      body: JSON.stringify({ row: samples[0] }),
    });
    expect(draftResp.status).toBe(200);
    const bundle = (await draftResp.json()) as Record<string, unknown>;
    expect(bundle.status).toBe("unpublished_draft");
    expect(bundle.tiers).toBeTruthy();
    expect(bundle.registry).toBeTruthy();
    expect(bundle.verification).toBeTruthy();

    // 5. Lowercase "ev" cached scope matches Excel case-insensitive MANDATORY; numeric testReportRef expands to Cell Supplier
    const wbLower = XLSX.read(buildReadinessWorkbook([{ ...samples[0], batteryCategory: "ev", ratedEnergyKwh: 5 }]), { type: "array" });
    expect(wbLower.Sheets["Annex XIII Matrix"]["AR3"].v).toBe("MANDATORY");
    const mdNumTest = buildSupplierChasePack([{ ...samples[0], testReportRef: 123 as unknown as string }], {
      evidence: [{ rowIndex: 0, field: "mercuryPpm", rawValue: "ND", warning: "Non-detect preserved", reviewRequired: true }],
    });
    expect(mdNumTest).toContain("Action Required — Cell Supplier");
    expect(mdNumTest).toContain("testReportRef");
    expect(mdNumTest).toContain("Captured Source Qualifications & Review Evidence");
    expect(mdNumTest).toContain("ND");

    // 6. Incomplete pack certificate shows Undetermined (Review Required) and Pending GTIN/Serial
    const incompleteCert = buildAuditCertificateHtml({ model: "Cell Only" }, { tier: "public", published: false });
    expect(incompleteCert).toContain("Undetermined (Review Required)");
    expect(incompleteCert).toContain("Pending valid GTIN &amp; Serial");
    expect(incompleteCert).not.toContain("00000000000000");
  });
});
