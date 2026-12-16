import type { Row } from "./samples";

function unpack(value: unknown): unknown {
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      // Leave malformed input for the usual shape checks.
    }
  }
  return value;
}

function isObject(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function camelize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelize);
  if (!isObject(value)) return value;
  const entries: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    const camel = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    if (camel !== key && Object.hasOwn(value, camel)) continue;
    entries.push([camel, camelize(field)]);
  }
  return Object.fromEntries(entries);
}

const uriKeys = [
  "uri",
  "url",
  "link",
  "digital_link",
  "digitalLink",
  "gs1_uri",
  "gs1Uri",
  "gs1_digital_link",
  "digital_link_uri",
];

export function normalizeMcpArguments(
  name: string,
  input: unknown,
): Row | undefined {
  const args = unpack(input);
  if (name === "verify_and_compile_battery_passport" && Array.isArray(args))
    return { rows: camelize(args) };
  if (!isObject(args))
    return name === "validate_gs1_digital_link" ? {} : undefined;

  switch (name) {
    case "validate_gs1_digital_link":
      for (const key of uriKeys) {
        const value = args[key];
        if (typeof value === "string" && value.trim())
          return { uri: value.trim() };
      }
      return {};
    case "check_battery_passport_scope": {
      const category =
        args.batteryCategory ?? args.battery_category ?? args.category;
      const energy =
        args.ratedEnergyKwh ??
        args.rated_energy_kwh ??
        args.energy_kwh ??
        args.kwh;
      return {
        ...args,
        batteryCategory:
          typeof category === "string"
            ? category.trim().toUpperCase()
            : category,
        ratedEnergyKwh: typeof energy === "string" ? Number(energy) : energy,
      };
    }
    case "verify_and_compile_battery_passport": {
      const rows =
        args.rows ??
        (args.row == null ? (args.records ?? args.passports) : undefined);
      if (rows != null) return { rows: camelize(unpack(rows)) };
      const row =
        args.row ?? args.passport ?? args.record ?? args.battery ?? args;
      return { row: camelize(unpack(row)) };
    }
  }
}
