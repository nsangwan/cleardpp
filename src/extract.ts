import { normalizeOperator, operatorColumn } from "./normalize";
import { parameterSheet } from "./parameters";
import { parse } from "csv-parse/sync";
import { samples, type Row } from "./samples";
// The downloadable template explicitly asks for both markings.
export function templateColumn(header: string) {
  return header === "ceAndSeparateCollectionMarked" ? "ceMarked" : operatorColumn(header) ?? header;
}

export function extract(raw: string, onRecord?: (record: Row) => void): Row[] {
  const text = raw.trim();
  const sheet = parameterSheet(text);
  if (sheet) {
    onRecord?.(sheet[0]);
    return sheet;
  }
  let data: unknown;
  if (/^[\[{]/.test(text)) data = JSON.parse(text);
  else if (text.split("\n")[0].includes(","))
    data = parse(text, {
      columns(headers: string[]) {
        const columns = headers.map(templateColumn);
        if (columns.filter((key) => key === "ceMarked").length > 1)
          throw Error("Conflicting marking columns");
        if (columns.some((key, i) => operatorColumn(key) && columns.indexOf(key) !== i))
          throw Error("Conflicting operator columns");
        return columns;
      },
      trim: true,
      skip_empty_lines: true,
      bom: true,
    });
  else
    data = Object.fromEntries(
      text
        .split("\n")
        .map((l) => l.match(/^([\w]+)\s*:\s*(.+)$/)?.slice(1))
        .filter(Boolean) as string[][],
    );
  return (Array.isArray(data) ? data : [data])
    .map((o) => {
      if (o && typeof o === "object") onRecord?.(o);
      const row: Row = {};
      for (const [k, v] of Object.entries(o ?? {})) {
        if (!Object.hasOwn(samples[0], k)) continue;
        row[k] = fieldValue(k, v);
      }
      return normalizeOperator(row);
    })
    .filter((r) => Object.keys(r).length);
}

export function fieldValue(k: string, v: unknown) {
  return typeof v === "string" && typeof samples[0][k] === "number" && v.trim()
    ? Number(v)
    : k === "ceMarked" && typeof v === "string"
      ? v === "true"
      : v;
}
