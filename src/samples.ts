import { parse } from "csv-parse/sync";
export type Row = Record<string, any>;
const pack: Row = {
  model: "Berlin E-Bike LMT Pack",
  gtin: "04260731420010",
  serial: "EBIKE-2027-001",
  batch: "",
  economicOperatorEori: "DE123456789012345",
  manufacturerName: "Spree Mobility GmbH",
  manufacturingCountry: "DE",
  manufacturingDate: "2027-01-10",
  placingOnMarketDate: "2027-02-18",
  batteryCategory: "LMT",
  taricCode: "85076000",
  ratedCapacityAh: 15,
  nominalVoltageV: 48,
  ratedEnergyKwh: 0.72,
  massKg: 5.6,
  minVoltageV: 37.5,
  maxVoltageV: 54.75,
  cycleLifeCount: 1800,
  calendarLifeYears: 8,
  capacityFadeThresholdPct: 80,
  chemistry: "LFP",
  cellFormFactor: "cylindrical",
  carbonFootprintKgCo2ePerKwh: 62,
  cfRawMaterialsPct: 55,
  cfManufacturingPct: 35,
  cfDistributionPct: 6,
  cfEndOfLifePct: 4,
  carbonFootprintClass: "B",
  recycledCobaltPct: 0,
  recycledLithiumPct: 8,
  recycledNickelPct: 0,
  recycledLeadPct: 0,
  mercuryPpm: 0,
  cadmiumPpm: 0,
  leadPpm: 0,
  extinguishingAgent: "Consult site fire response plan and safety data sheet",
  recyclingInstructions:
    "Return to an authorised battery collection point. Never discard with household waste.",
  disassemblyManualUrl: "https://example.org/repair/spree",
  bmsGuidance:
    "Authorised service only. Follow model-specific isolation procedures.",
  docReference: "DE-EB-2027-01",
  testReportRef: "LAB-EB-26009",
  ceMarked: true,
};
export const samples = [
  pack,
  {
    ...pack,
    model: "Munich Industrial ESS Rack",
    manufacturerName: "Isar Storage GmbH",
    gtin: "04260731420027",
    serial: "ESS-5K-2027-042",
    batteryCategory: "INDUSTRIAL",
    ratedCapacityAh: 100,
    nominalVoltageV: 51.2,
    ratedEnergyKwh: 5.12,
    massKg: 49,
    minVoltageV: 40,
    maxVoltageV: 58.4,
    cellFormFactor: "prismatic",
    cycleLifeCount: 6000,
    docReference: "DE-ESS-27",
    testReportRef: "LAB-ESS-26",
  },
  {
    ...pack,
    model: "Non-Compliant Draft Pack",
    gtin: "04260731420015",
    economicOperatorEori: "",
    ratedEnergyKwh: 720,
    carbonFootprintClass: "X",
  },
  {
    ...pack,
    model: "Stuttgart EV Traction Pack",
    gtin: "04260731420034",
    serial: "EV-2027-001",
    batteryCategory: "EV",
    ratedCapacityAh: 150,
    nominalVoltageV: 400,
    ratedEnergyKwh: 60,
    massKg: 425,
    minVoltageV: 320,
    maxVoltageV: 450,
    cellFormFactor: "prismatic",
    docReference: "DE-EV-27",
    testReportRef: "LAB-EV-26",
  },
];
export function isSampleRecord(row: Row) {
  return [lgm50, ...samples].some(
    (s) =>
      s.gtin === String(row.gtin).padStart(14, "0") && s.serial === row.serial,
  );
}

export const demos = samples.filter((sample) => sample !== samples[2]);
export const supplierFields = [
  "chemistry",
  "carbonFootprintKgCo2ePerKwh",
  "carbonFootprintClass",
  "recycledCobaltPct",
  "recycledLithiumPct",
  "recycledNickelPct",
  "recycledLeadPct",
  "testReportRef",
];

// Illustrative 39-cell assembly with missing operator and footprint data.
export const lgmCsv = `model,gtin,serial,batch,economicOperatorEori,manufacturerName,manufacturingCountry,manufacturingDate,placingOnMarketDate,batteryCategory,taricCode,ratedCapacityAh,nominalVoltageV,ratedEnergyKwh,massKg,minVoltageV,maxVoltageV,cycleLifeCount,calendarLifeYears,capacityFadeThresholdPct,chemistry,cellFormFactor,carbonFootprintKgCo2ePerKwh,cfRawMaterialsPct,cfManufacturingPct,cfDistributionPct,cfEndOfLifePct,carbonFootprintClass,recycledCobaltPct,recycledLithiumPct,recycledNickelPct,recycledLeadPct,mercuryPpm,cadmiumPpm,leadPpm,extinguishingAgent,recyclingInstructions,disassemblyManualUrl,bmsGuidance,docReference,testReportRef,ceMarked
LGM50 Cell · 13S3P e-bike pack,04260731420041,LGM50-DEMO-01,,,Spree Mobility GmbH,DE,2027-01-10,2027-02-18,LMT,85076000,15,47.19,0.70785,3.4,32.5,54.6,800,8,80,NMC,cylindrical,62,55,35,6,4,,0,8,0,0,0,0,0,Consult site fire response plan and safety data sheet,Return to an authorised battery collection point. Never discard with household waste.,https://example.org/repair/spree,Authorised service only. Follow model-specific isolation procedures.,DE-EB-2027-01,LAB-EB-26009,true`;
const [record] = parse(lgmCsv, { columns: true }) as Row[];
export const lgm50: Row = {
  ...Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key, typeof pack[key] === "number" ? Number(value) : key === "ceMarked" ? value === "true" : value,
  ])),
  isSample: true,
};
