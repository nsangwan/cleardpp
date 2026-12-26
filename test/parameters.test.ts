/// <reference types="vite/client" />
import { expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import type { Row } from "../src/samples";
import chen from "./fixtures/pybamm/LGM50_Chen2020.csv?raw";
import ai from "./fixtures/pybamm/Enertech_Ai2020.csv?raw";
import chenTest from "./fixtures/pybamm/1C_discharge_from_full_Chen2020.csv?raw";
import aiTest from "./fixtures/pybamm/1C_discharge_from_full_Ai2020.csv?raw";

it.each([
  ["LG M50", chen, { cellFormFactor: "cylindrical", nominalCellCapacityAh: 5 }],
  ["Enertech", ai, { cellFormFactor: "pouch", nominalCellCapacityAh: 2.28 }],
  ["Chen discharge", chenTest, { minVoltageV: 2.5, maxVoltageV: 4.2 }],
  ["Ai discharge", aiTest, { minVoltageV: 3, maxVoltageV: 4.2 }],
] as const)(
  "imports %s as one incomplete record",
  async (_, text, expected) => {
    const post = (route: string, body: string, type = "application/json") =>
      exports.default.fetch("https://unit.test/api/" + route, {
        method: "POST",
        body,
        headers: { "Content-Type": type, "X-PiStack-Internal": "1" },
      });

    const imported = await post("extract", JSON.stringify({ text }));
    expect(imported.status).toBe(200);
    const { rows } = await imported.json<Row>();
    expect(rows).toEqual([expected]);
    const single = await post("verify", JSON.stringify(rows[0]));
    expect(single.status).toBe(200);
    const report = await single.json<Row>();
    expect(report.valid).toBe(false);
    expect(report.repairHint).toContain("DPP-01");
    expect(report.checks).toHaveLength(26);
    const batch = await post("v1/batch-verify", text, "text/csv");
    expect(batch.status).toBe(200);
    const result = await batch.json<Row>();
    expect(result.summary).toEqual({ total: 1, passed: 0, failed: 1 });
    expect(result.results[0].checks).toEqual(report.checks);
  },
);
