import { afterEach, expect, it, vi } from "vitest";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { lgm50, lgmCsv, samples } from "../src/samples";
import { link } from "../src/compiler";

const base = "https://cleardpp.pistacks.com";
const ops = "https://ops.pistacks.com/v1/evals/";
const row = { ...samples[0], serial: "REAL-123" };
const token = crypto.randomUUID();
afterEach(() => {
  vi.unstubAllGlobals();
});

async function post(
  path: string,
  body: unknown,
  headers = {},
  secret = token,
  status = 202,
) {
  const calls: { url: string; init: RequestInit; data: any }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init, data: JSON.parse(String(init.body)) });
    if (!status) throw Error("offline");
    return new Response(null, { status });
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ops-capture": "1",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { ...env, OPS_EVAL_INGEST_TOKEN: secret },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, calls, runs: calls.filter((c) => c.url === ops + "real-runs") };
}

it("proxies bounded Pro feedback without checkout attribution or client credentials", async () => {
  const { res, calls } = await post(
    "/api/price-feedback",
    {
      email: " a@example.org ",
      note: "I'd pay $39/month",
      plan: "other",
      app: "other",
    },
    { authorization: "Bearer private" },
  );
  expect(res.status).toBe(202);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(ops + "price-feedback");
  expect(calls[0].init.redirect).toBe("manual");
  expect(calls[0].init.signal).toBeDefined();
  expect(new Headers(calls[0].init.headers).has("Authorization")).toBe(false);
  expect(calls[0].data).toEqual({
    app: "cleardpp",
    plan: "pro",
    email: "a@example.org",
    note: "I'd pay $39/month",
    targetPrice: "$39",
    timestamp: expect.any(String),
  });
});
it("rejects invalid, oversized or cross-site feedback before forwarding", async () => {
  for (const [body, status] of [
    [{}, 422],
    [{ email: "bad@host" }, 422],
    [{ email: "a@b.co", note: "😀".repeat(3000) }, 413],
  ] as const) {
    const result = await post("/api/price-feedback", body);
    expect(result.res.status).toBe(status);
    expect(result.calls).toHaveLength(0);
  }
  expect(
    (
      await post(
        "/api/price-feedback",
        { email: "a@b.co" },
        { Origin: "https://other.example" },
      )
    ).res.status,
  ).toBe(403);
});
it.each([302, 500, 0])(
  "returns clean feedback failure for upstream %i",
  async (status) => {
    const { res } = await post(
      "/api/price-feedback",
      { email: "a@b.co" },
      {},
      token,
      status,
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false });
  },
);

const tool = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
it.each([
  ["/api/verify", { row }],
  ["/api/compile", row],
  ["/api/check-url", { uri: link(row) }],
  ["/api/v1/batch-verify", [samples[0], row]],
  ["/api/extract", { text: JSON.stringify(row) }],
  ["/mcp", tool("validate_gs1_digital_link", { uri: link(row) })],
  [
    "/mcp",
    tool("check_battery_passport_scope", {
      batteryCategory: "EV",
      ratedEnergyKwh: 50,
      chemistry: "LFP",
    }),
  ],
  [
    "/mcp",
    tool("verify_and_compile_battery_passport", { ...row, serial: "REAL-456" }),
  ],
] as const)(
  "captures only authenticated real executions on %s (%#)",
  async (path, body) => {
    const { runs, res } = await post(path, body);
    expect(res.ok).toBe(true);
    expect(runs).toHaveLength(1);
    const { init, data } = runs[0];
    expect(init.redirect).toBe("manual");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer " + token);
    expect(headers.has("X-PiStack-Internal")).toBe(false);
    expect(data).toMatchObject({
      app: "cleardpp",
      route: path,
      runId: expect.any(String),
      inputPayload: expect.any(Object),
      outputPayload: expect.any(Object),
      warnings: expect.any(Array),
      errors: expect.any(Array),
      durationMs: expect.any(Number),
      ts: expect.any(String),
    });
    expect(String(init.body)).not.toMatch(/accessTokens|qrSvg|EBIKE-2027/);
  },
);
it("strips raw credentials, PANs and untrusted values from large batches, including failed checks", async () => {
  const item = {
    ...row,
    model: "Bearer hidden-value",
    apiKey: "hidden-value",
    serial: "4111 1111 1111 1111",
    ratedEnergyKwh: 4111111111111111,
    notes: "🔑".repeat(3000),
  };
  const { runs } = await post(
    "/api/v1/batch-verify",
    Array(25).fill(item),
    {},
    token,
    0,
  );
  const body = String(runs[0].init.body);
  expect(new TextEncoder().encode(body).length).toBeLessThan(65536);
  expect(body).not.toMatch(/hidden-value|4111|🔑/);
  expect(runs[0].data.errors.length).toBeGreaterThan(0);
});
it("skips samples, internal traffic, previews, probes and missing credentials", async () => {
  for (const result of [
    await post("/api/verify", samples[0]),
    await post("/api/verify", { ...row, stage: "sample_run" }),
    await post("/api/verify?internal=1", row),
    await post("/api/verify", row, { "X-PiStack-Internal": "1" }),
    await post("/api/verify", row, { "X-ClearDPP-Preview": "1" }),
    await post("/api/verify", row, {}, ""),
    await post("/api/check-url", { uri: link(samples[0]) }),
    await post("/api/v1/batch-verify", samples),
    await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
  ])
    expect(result.runs).toHaveLength(0);
});

it("returns verification while eval ingest is pending", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let started = false;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === ops + "real-runs") {
      started = true;
      return pending;
    }
    return new Response(null, { status: 204 });
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(base + "/api/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ops-capture": "1" },
      body: JSON.stringify(row),
    }),
    { ...env, OPS_EVAL_INGEST_TOKEN: token },
    ctx,
  );
  expect(await response.json()).toMatchObject({ valid: true });
  release(new Response(null, { status: 503 }));
  await waitOnExecutionContext(ctx);
  expect(started).toBe(true);
});

it("captures CSV checks without forwarding raw columns", async () => {
  const { runs } = await post(
    "/api/v1/batch-verify",
    "serial,apiKey\nA123,private-value",
    { "content-type": "text/csv" },
  );
  expect(runs).toHaveLength(1);
  expect(String(runs[0].init.body)).not.toContain("private-value");
});

it("redacts phone-like numbers and implausible measurements in serialized runs", async () => {
  const item = {
    ...row,
    ratedEnergyKwh: 9876543210,
    massKg: 7654321,
    cycleLifeCount: 123456789012345,
    recycledLeadPct: 101,
    calendarLifeYears: 999,
  };
  for (const [path, body] of [
    ["/api/verify", { row: item }],
    ["/api/extract", { text: JSON.stringify(item) }],
    ["/mcp", tool("check_battery_passport_scope", item)],
  ] as const) {
    const { runs } = await post(path, body);
    expect(runs).toHaveLength(1);
    const serialized = String(runs[0].init.body);
    expect(serialized).not.toMatch(/9876543210|7654321|123456789012345/);
    const { inputPayload, outputPayload, errors } = JSON.parse(serialized);
    if (path === "/api/verify") expect(errors.length).toBeGreaterThan(0);
    expect(
      inputPayload.rows?.[0] ?? outputPayload.rows?.[0] ?? inputPayload,
    ).toMatchObject({
      ratedEnergyKwh: "[redacted]",
      massKg: "[redacted]",
      cycleLifeCount: "[redacted]",
      recycledLeadPct: "[redacted]",
      calendarLifeYears: "[redacted]",
      nominalVoltageV: 48,
      recycledCobaltPct: 0,
    });
  }
});

it.each([
  { sample_run: true },
  { sampleRun: true },
  { stage: "preview" },
  { isPreview: true },
  { preview: true },
])("suppresses nested API and MCP runs marked %j", async (marker) => {
  const args = { row: { ...row, massKg: -1, ...marker } };
  const api = await post("/api/verify", args);
  expect(api.res.status).toBe(200);
  expect(api.runs).toHaveLength(0);
  const mcp = await post(
    "/mcp",
    tool("verify_and_compile_battery_passport", args),
  );
  expect(await mcp.res.text()).toContain("DPP-");
  expect(mcp.runs).toHaveLength(0);
});

it.each(["qa", "internal", "sample", "sample_run", "sampleRun", "preview"])(
  "suppresses extraction before projecting away %s",
  async (key) => {
    const { res, runs } = await post("/api/extract", {
      text: JSON.stringify({ massKg: 12, [key]: true }),
    });
    expect(await res.json()).toEqual({ rows: [{ massKg: 12 }] });
    expect(runs).toHaveLength(0);
  },
);

it("retains exclusions from extraction records with no projected fields", async () => {
  const { runs } = await post("/api/extract", {
    text: JSON.stringify([{ internal: true }, { massKg: 12 }]),
  });
  expect(runs).toHaveLength(0);
});

it("checks intermediate argument wrappers before row selection", async () => {
  const args = { input: { sample_run: true, row: { ...row, massKg: -1 } } };
  const api = await post("/api/verify", args);
  const mcp = await post(
    "/mcp",
    tool("verify_and_compile_battery_passport", args),
  );
  expect(api.res.status).toBe(200);
  expect(await mcp.res.text()).toContain("DPP-");
  expect(api.runs).toHaveLength(0);
  expect(mcp.runs).toHaveLength(0);
});

it("keeps the LGM50 diagnostic and its raw CSV out of real runs", async () => {
  const {res,runs} = await post("/api/verify", {row:lgm50});
  expect(lgm50.isSample).toBe(true);
  expect(runs).toEqual([]);
  const report = await res.json<{checks:{id:string}[]}>();
  expect(report.checks.map(c=>c.id)).toEqual(Array.from({length:26}, (_,i)=>"DPP-"+String(i+1).padStart(2,"0")));
  const batch = await post("/api/v1/batch-verify",lgmCsv,{"content-type":"text/csv"});
  expect(batch.res.status).toBe(200);
  expect(batch.runs).toEqual([]);
});
