import { parse } from "csv-parse/sync";
import type { Row } from "./samples";

// PyBaMM parameter sheets describe one cell or experiment across many lines.
// Keep nominal cell capacity distinct from a declared battery ratedCapacityAh.
export function parameterSheet(raw: string): Row[] | undefined {
  if (!/^\uFEFF?Name \[units\],Value,Reference,Notes(?:\r?\n|$)/.test(raw))
    return;

  const lines: string[][] = parse(raw, {
    bom: true,
    comment: "#",
    comment_no_infix: true,
    skip_empty_lines: true,
    trim: true,
    to: 1002,
  });
  lines.shift(); // Parse the header to enforce its width on every data row.
  if (lines.length > 1000) throw Error("Too many parameters");

  const row: Row = {};
  function set(field: string, value: string | number) {
    if (Object.hasOwn(row, field) && row[field] !== value)
      throw Error("Conflicting parameters");
    row[field] = value;
  }
  for (const [name, value, , note] of lines) {
    if (name === "Name [units]") throw Error("Multiple parameter sheets");
    if (
      name === "Cell volume [m3]" ||
      name === "Cell cooling surface area [m2]"
    ) {
      if (["pouch", "prismatic", "cylindrical"].includes(note))
        set("cellFormFactor", note);
      continue;
    }
    const field = fields.get(name);
    if (!field) continue;
    const number = Number(value);
    if (
      !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) ||
      !Number.isFinite(number) ||
      number <= 0
    )
      throw Error("Invalid parameter");
    set(field, number);
  }
  if (!Object.keys(row).length) throw Error("No supported parameters");
  return [row];
}

const fields = new Map([
  ["Nominal cell capacity [A.h]", "nominalCellCapacityAh"],
  ["Lower voltage cut-off [V]", "minVoltageV"],
  ["Upper voltage cut-off [V]", "maxVoltageV"],
]);
