import { someArgumentMatches } from "./normalize";
import { shouldSkipOpsFetch } from "./opsTelemetry";
import { samples, isSampleRecord, type Row } from "./samples";
import { categories, codes, type verify } from "./verifier";

const fields = Object.keys(samples[0]);

// Conservative telemetry limits, independent of passport validity. All ceilings
// stay below seven digits. Unknown numeric fields are redacted by default.
const limits: Record<string, [number, number]> = {
  ratedCapacityAh: [Number.MIN_VALUE, 100_000],
  ratedEnergyKwh: [Number.MIN_VALUE, 100_000],
  massKg: [Number.MIN_VALUE, 500_000],
  nominalVoltageV: [Number.MIN_VALUE, 10_000],
  minVoltageV: [Number.MIN_VALUE, 10_000],
  maxVoltageV: [Number.MIN_VALUE, 10_000],
  cycleLifeCount: [100, 500_000],
  calendarLifeYears: [1, 100],
  capacityFadeThresholdPct: [50, 95],
  carbonFootprintKgCo2ePerKwh: [Number.MIN_VALUE, 1000],
  cfRawMaterialsPct: [0, 100],
  cfManufacturingPct: [0, 100],
  cfDistributionPct: [0, 100],
  cfEndOfLifePct: [0, 100],
  recycledCobaltPct: [0, 100],
  recycledLithiumPct: [0, 100],
  recycledNickelPct: [0, 100],
  recycledLeadPct: [0, 100],
  mercuryPpm: [0, 5],
  cadmiumPpm: [0, 100_000],
  leadPpm: [0, 999_999],
};

// Only send measurements, known enums and field presence. Free text, identifiers,
// URLs, private documents and generated credentials never enter the envelope.
function measurements(row: Row) {
  const values: Row = {};
  for (const key of fields) {
    const value = row[key];
    if (value == null || value === "") continue;
    const bounds = limits[key];
    if (
      (bounds &&
        typeof value === "number" &&
        value >= bounds[0] &&
        value <= bounds[1]) ||
      (typeof samples[0][key] === "boolean" && typeof value === "boolean") ||
      (key === "batteryCategory" && categories.includes(value)) ||
      (key === "chemistry" &&
        typeof value === "string" &&
        Object.hasOwn(codes, value))
    )
      values[key] = value;
    else values[key] = "[redacted]";
  }
  return values;
}

function excluded(row: Row) {
  return isSampleRecord(row) || hasEvalExclusion(row);
}

export function hasEvalExclusion(row: Row) {
  return (
    [row.stage, row.event, row.mode, row.runType, row.kind, row.type].some(
      (value) =>
        typeof value === "string" &&
        /^(sample|qa|internal|replay|preview)([_-]?run)?$/i.test(value),
    ) ||
    [
      row.sample,
      row.sample_run,
      row.sampleRun,
      row.preview,
      row.isPreview,
      row.is_preview,
      row.isSample,
      row.internal,
      row.replay,
      row.qa,
    ].some(
      (value) =>
        value === true || value === 1 || value === "1" || value === "true",
    )
  );
}

type Run =
  | {
      kind: "verify" | "compile" | "batch";
      rows: Row[];
      reports: ReturnType<typeof verify>[];
    }
  | { kind: "extract"; rows: Row[]; length: number; ai: boolean }
  | { kind: "scope"; row: Row; mandatory: boolean }
  | {
      kind: "link";
      length: number;
      result: { valid: boolean; warnings: string[]; errors: string[] };
    };

function project(run: Run) {
  const warnings: string[] = [],
    errors: string[] = [];
  const issues = { warnings, errors };
  switch (run.kind) {
    case "link":
      return {
        inputPayload: { uriLength: run.length },
        outputPayload: { valid: run.result.valid },
        warnings: run.result.warnings,
        errors: run.result.errors,
      };
    case "scope":
      // The scope tool example has no GTIN or serial to identify it.
      const example = samples[0];
      if (
        excluded(run.row) ||
        (run.row.batteryCategory === example.batteryCategory &&
          run.row.ratedEnergyKwh === example.ratedEnergyKwh &&
          run.row.chemistry === example.chemistry)
      )
        return;
      return {
        ...issues,
        inputPayload: measurements(run.row),
        outputPayload: { mandatory: run.mandatory },
      };
    case "extract":
      if (run.rows.some(excluded)) return;
      return {
        warnings,
        errors: run.rows.length ? [] : ["No matching fields"],
        inputPayload: { textLength: run.length, ai: run.ai },
        outputPayload: {
          count: run.rows.length,
          rows: run.rows.slice(0, 10).map(measurements),
        },
      };
    default: {
      const rows: Row[] = [],
        results: Row[] = [];
      run.rows.forEach((row, i) => {
        if (excluded(row)) return;
        const { valid, checks } = run.reports[i];
        if (rows.length < 10) rows.push(measurements(row));
        results.push({ valid });
        for (const { status, id } of checks) {
          if (status === "pass") continue;
          (status === "fail" ? errors : warnings).push(
            `${results.length}:${id}`,
          );
        }
      });
      if (!rows.length) return;
      return {
        ...issues,
        inputPayload: { count: results.length, rows },
        outputPayload: { operation: run.kind, results },
      };
    }
  }
}

export function captureRun(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  start: number,
  body: Row,
  run: Run,
) {
  const token = env.OPS_EVAL_INGEST_TOKEN?.trim();
  if (
    !token ||
    shouldSkipOpsFetch(req) ||
    req.headers.has("X-ClearDPP-Preview")
  )
    return;
  const durationMs = Date.now() - start;
  ctx.waitUntil(
    (async () => {
      // Yield before projecting records so even large batches stay off the response path.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (someArgumentMatches(body, excluded)) return;
      const data = project(run);
      if (!data) return;
      const payload = JSON.stringify({
        app: "cleardpp",
        route: new URL(req.url).pathname,
        runId: crypto.randomUUID(),
        ...data,
        durationMs,
        ts: new Date().toISOString(),
      });
      if (new TextEncoder().encode(payload).length >= 65536) return;
      await fetch("https://ops.pistacks.com/v1/evals/real-runs", {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: payload,
      });
    })().catch(() => {}),
  );
}
