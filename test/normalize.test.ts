import { expect, it } from "vitest";
import { normalizeMcpArguments } from "../src/normalize";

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
  "digital_link_uri",
])("trims %s", (key) => {
  expect(
    normalizeMcpArguments(gs1, { [key]: " https://example.org " }),
  ).toEqual({ uri: "https://example.org" });
});

it("uses the first nonblank string in URI priority order", () => {
  expect(
    normalizeMcpArguments(gs1, { link: "third", url: "second", uri: "first" }),
  ).toEqual({ uri: "first" });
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
