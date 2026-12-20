import { expect, it } from "vitest";
import {
  normalizeGtin,
  normalizeMcpArguments,
  normalizeResolverUri,
} from "../src/normalize";

const gs1 = "validate_gs1_digital_link";
const scope = "check_battery_passport_scope";
const compile = "verify_and_compile_battery_passport";

it.each([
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
])("trims %s", (key) => {
  expect(
    normalizeMcpArguments(gs1, { [key]: " https://example.org " }),
  ).toEqual({ uri: "https://example.org" });
});

it.each([
  ["id.gs1.org", "https://id.gs1.org"],
  [
    "  dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001  ",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "HTTPS://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
])("normalizes safe bare resolver or uppercase scheme %s", (input, expected) => {
  expect(normalizeResolverUri(input)).toBe(expected);
});

it.each([
  "http://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "javascript:alert(1)",
  "data:text/plain,hello",
  "https://user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "localhost/01/04260731420010/21/EBIKE-2027-001",
  "127.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  "10.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  "192.168.1.1/01/04260731420010/21/EBIKE-2027-001",
  "[::1]/01/04260731420010/21/EBIKE-2027-001",
  "/01/04260731420010/21/EBIKE-2027-001",
  "",
])("does not upgrade unsafe or non-public resolver %j", (input) => {
  expect(normalizeResolverUri(input)).toBe(input.trim());
});

it("composes resolver domain with gtin/serial/batch when provided separately", () => {
  expect(
    normalizeMcpArguments(gs1, {
      resolverDomain: "dpp.pistacks.com",
      product_gtin: "0426-0731-4200-10",
      serial_number: " EBIKE-2027-001 ",
      lot: "LOT-1",
    }),
  ).toEqual({
    uri: "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001/10/LOT-1",
  });
  // Does not compose if scheme is http:// or if userinfo/@ authority is present
  expect(
    normalizeMcpArguments(gs1, {
      resolverUrl: "http://dpp.pistacks.com",
      gtin: "04260731420010",
      serial: "EBIKE-2027-001",
    }),
  ).toEqual({ uri: "http://dpp.pistacks.com" });
  expect(
    normalizeMcpArguments(gs1, {
      resolverUrl: "https://user:pass@dpp.pistacks.com",
      gtin: "04260731420010",
      serial: "EBIKE-2027-001",
    }),
  ).toEqual({ uri: "https://user:pass@dpp.pistacks.com" });
  expect(
    normalizeMcpArguments(gs1, {
      resolverUrl: "https://@dpp.pistacks.com",
      gtin: "04260731420010",
      serial: "EBIKE-2027-001",
    }),
  ).toEqual({ uri: "https://@dpp.pistacks.com" });
});

it("normalizes GTIN whitespace/hyphens and product_gtin aliases without weakening validation", () => {
  expect(normalizeGtin(" 0426-0731 4200-10 ")).toBe("04260731420010");
  expect(normalizeGtin("0426-ABCD-0010")).toBe("0426-ABCD-0010");
  expect(
    normalizeMcpArguments(compile, {
      product_gtin: "0426 0731 4200 10",
      serial_number: " EBIKE-2027-001 ",
    }),
  ).toMatchObject({
    row: { gtin: "04260731420010", serial: "EBIKE-2027-001" },
  });
});

it("strips prototype-pollution keys across all MCP tools", () => {
  const payload =
    '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"prototype":{"x":1},"gtin":"04260731420010"}';
  const compiled = normalizeMcpArguments(compile, payload) as {
    row: Record<string, unknown>;
  };
  expect(compiled.row.gtin).toBe("04260731420010");
  expect(Object.hasOwn(compiled.row, "__proto__")).toBe(false);
  expect(Object.hasOwn(compiled.row, "constructor")).toBe(false);
  expect(Object.hasOwn(compiled.row, "prototype")).toBe(false);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();

  const scoped = normalizeMcpArguments(
    scope,
    '{"__proto__":{"polluted":"yes"},"battery_category":"ev","kwh":"3"}',
  ) as Record<string, unknown>;
  expect(Object.hasOwn(scoped, "__proto__")).toBe(false);
  expect(scoped.batteryCategory).toBe("EV");
  expect(scoped.ratedEnergyKwh).toBe(3);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

it("rejects conflicting URI strings and accepts equivalent links", () => {
  expect(
    normalizeMcpArguments(gs1, { link: "third", url: "second", uri: "first" }),
  ).toEqual({});
  expect(
    normalizeMcpArguments(gs1, {
      uri: "id.gs1.org",
      url: "https://id.gs1.org",
    }),
  ).toEqual({ uri: "https://id.gs1.org" });
  expect(
    normalizeMcpArguments(gs1, { uri: " ", url: 3, link: "third" }),
  ).toEqual({ uri: "third" });
  expect(normalizeMcpArguments(gs1, { uri: "", link: null })).toEqual({});
});

it.each(["ratedEnergyKwh", "rated_energy_kwh", "energy_kwh", "kwh"])(
  "normalizes scope energy from %s",
  (key) => {
    expect(
      normalizeMcpArguments(
        scope,
        JSON.stringify({ category: " ev ", [key]: " 2.1 " }),
      ),
    ).toMatchObject({ batteryCategory: "EV", ratedEnergyKwh: 2.1 });
  },
);

it("prefers canonical scope fields", () => {
  expect(
    normalizeMcpArguments(scope, {
      batteryCategory: "lmt",
      battery_category: "EV",
      ratedEnergyKwh: 1,
      kwh: 3,
    }),
  ).toMatchObject({ batteryCategory: "LMT", ratedEnergyKwh: 1 });
});

const passport = {
  manufacturer_name: "A",
  nested_fields: [
    { mass_kg: 2, massKg: 3 },
    { massKg: 4, mass_kg: 5 },
  ],
};
const expected = {
  manufacturerName: "A",
  nestedFields: [{ massKg: 3 }, { massKg: 4 }],
};

it.each(["row", "passport", "record", "battery"])(
  "unwraps %s and preserves explicit camelCase recursively",
  (key) => {
    expect(
      normalizeMcpArguments(compile, { [key]: JSON.stringify(passport) }),
    ).toEqual({ row: expected });
  },
);
it.each(["rows", "passports", "records"])("unwraps %s arrays", (key) => {
  expect(
    normalizeMcpArguments(compile, { [key]: JSON.stringify([passport]) }),
  ).toEqual({ rows: [expected] });
});
it("accepts flat passports and serialized batches", () => {
  expect(normalizeMcpArguments(compile, passport)).toEqual({ row: expected });
  expect(normalizeMcpArguments(compile, JSON.stringify([passport]))).toEqual({
    rows: [expected],
  });
});
it("leaves malformed wrappers invalid", () => {
  expect(normalizeMcpArguments(compile, "{")).toBeUndefined();
  expect(normalizeMcpArguments(compile, { rows: "[" })).toEqual({ rows: "[" });
});

it("prefers canonical passport wrappers over conflicting aliases", () => {
  const row = { serial: "canonical" };
  const alias = { serial: "alias" };
  expect(normalizeMcpArguments(compile, { row, records: [alias] })).toEqual({
    row,
  });
  expect(
    normalizeMcpArguments(compile, { rows: [row], record: alias }),
  ).toEqual({ rows: [row] });
});

it.each([
  [
    "[Battery QR](https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001)",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "[Link](dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001 \"QR\")",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "`https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001`",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "<dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001>",
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    '"https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001"',
    "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
])("unwraps markdown/quoted safe URL %s", (input, expected) => {
  expect(normalizeResolverUri(input)).toBe(expected);
});

it.each([
  [
    "[insecure](http://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001)",
    "http://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "[creds](https://user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001)",
    "https://user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "`127.0.0.1/01/04260731420010/21/EBIKE-2027-001`",
    "127.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  ],
  [
    "<localhost/01/04260731420010/21/EBIKE-2027-001>",
    "localhost/01/04260731420010/21/EBIKE-2027-001",
  ],
])("unwraps markdown/quoted unsafe URL without upgrading %s", (input, expected) => {
  expect(normalizeResolverUri(input)).toBe(expected);
});

it.each(["arguments", "input", "payload", "data", "params"])(
  "unwraps %s envelope across MCP tools",
  (wrapper) => {
    const target = "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001";
    expect(
      normalizeMcpArguments(gs1, { [wrapper]: { uri: target } }),
    ).toEqual({ uri: target });
    expect(
      normalizeMcpArguments(gs1, { [wrapper]: JSON.stringify({ url: target }) }),
    ).toEqual({ uri: target });
    expect(
      normalizeMcpArguments(scope, {
        [wrapper]: { battery_category: "lmt", kwh: "0.72" },
      }),
    ).toMatchObject({ batteryCategory: "LMT", ratedEnergyKwh: 0.72 });
    expect(
      normalizeMcpArguments(compile, {
        [wrapper]: { passport: { manufacturer_name: "A" } },
      }),
    ).toEqual({ row: { manufacturerName: "A" } });
  },
);

it("accepts bare string and passport-wrapped URI for validate_gs1_digital_link", () => {
  const target = "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001";
  expect(normalizeMcpArguments(gs1, target)).toEqual({ uri: target });
  expect(
    normalizeMcpArguments(gs1, { passport: { gs1DigitalLink: target } }),
  ).toEqual({ uri: target });
  expect(
    normalizeMcpArguments(gs1, {
      passport: JSON.stringify({ gs1_digital_link: target }),
    }),
  ).toEqual({ uri: target });
});

it("bounds deep nesting without stack overflow or prototype pollution", () => {
  let deep: Record<string, unknown> = { manufacturer_name: "Deep" };
  for (let i = 0; i < 40; i++) deep = { nested: deep };
  const result = normalizeMcpArguments(compile, deep);
  expect(result).toBeDefined();
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

it("bounds GS1 unpacking and ignores inherited links", () => {
  const uri = "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001";
  let nested: unknown = { uri };
  for (let i = 0; i < 20; i++) nested = { payload: nested };
  expect(normalizeMcpArguments(gs1, nested)).toEqual({});
  expect(normalizeMcpArguments(gs1, Object.create({ uri }))).toEqual({});
  expect(
    normalizeMcpArguments(gs1, JSON.stringify(JSON.stringify({ uri }))),
  ).toEqual({ uri });
});

it("keeps unsafe passport aliases visible to the verifier", () => {
  const bad = "http://invalid.test";
  expect(
    normalizeMcpArguments(compile, { gs1_digital_link_url: bad }),
  ).toMatchObject({ row: { gs1DigitalLink: bad } });
  expect(
    normalizeMcpArguments(compile, {
      gs1DigitalLink: bad,
      gs1Url: "https://example.org",
    }),
  ).toMatchObject({ row: { gs1DigitalLink: bad } });
});
