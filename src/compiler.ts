import { createHash } from "node:crypto";
import { samples, supplierFields, type Row } from "./samples";
import { qr } from "./qr";
export const base = "https://cleardpp.pistacks.com";
// Existing JSON-LD IDs and integrity digests depend on this resolver.
export const resolver = "https://dpp.pistacks.com";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const pick = (r: Row, keys: string[]) =>
  Object.fromEntries(
    keys.filter((k) => Object.hasOwn(r, k)).map((k) => [k, r[k]]),
  );
export const link = (r: Row) =>
  resolver +
  "/01/" +
  String(r.gtin).padStart(14, "0") +
  "/21/" +
  r.serial +
  (r.batch ? "/10/" + r.batch : "");
// GS1 Digital Link URI Syntax 1.4 ABNF canonical qualifier order: /01/{gtin}[/10/{batch}]/21/{serial}
export const canonicalLink = (r: Row) =>
  resolver +
  "/01/" +
  String(r.gtin).padStart(14, "0") +
  (r.batch ? "/10/" + r.batch : "") +
  "/21/" +
  r.serial;
export const restricted = [
  "disassemblyManualUrl",
  "minVoltageV",
  "maxVoltageV",
  "cellFormFactor",
  "bmsGuidance",
  "mercuryPpm",
  "cadmiumPpm",
  "leadPpm",
];
export const confidential = [
  "economicOperatorEori",
  "testReportRef",
  "docReference",
  "supplierAttestationHash",
  "integrityDigest",
];
const visible = Object.keys(samples[0]).filter(
  (k) => ![...restricted, ...confidential].includes(k),
);
export function documents(r: Row) {
  const uri = link(r);
  const open: Row = {
    "@context": { "@vocab": resolver + "/vocab#" },
    "@type": "BatteryPassport",
    "@id": uri,
    ...pick(r, visible),
    gtin: String(r.gtin).padStart(14, "0"),
  };
  const payloadSha256 = hash(JSON.stringify(open));
  const repair = { ...open, ...pick(r, restricted) };
  const authority = {
    ...repair,
    ...pick(r, confidential.slice(0, 3)),
    supplierAttestationHash: hash(JSON.stringify(pick(r, supplierFields))),
    integrityDigest: payloadSha256,
  };
  const registry = {
    uniqueProductIdentifier: uri,
    gs1DigitalLink: uri,
    economicOperatorEori: r.economicOperatorEori,
    taricCode: r.taricCode,
    batteryCategory: r.batteryCategory,
    passportEndpointUrl: uri + "?format=jsonld",
    payloadSha256,
    schemaVersion: "eu-dpp-registry-2026-1778-v1",
  };
  return {
    gs1DigitalLink: uri,
    tiers: { public: open, legitimate_interest: repair, authority },
    registry,
  };
}
export function compile(r: Row) {
  const doc = documents(r);
  return {
    ...doc,
    qrSvg: qr(doc.gs1DigitalLink),
    badgeUrl:
      base + "/badge/" + doc.tiers.public.gtin + "/" + r.serial + ".svg",
  };
}
