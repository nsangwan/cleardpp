import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import registry from "../server.json";
import { qr } from "../src/qr";
import worker from "../src/index";
import { exports, env } from "cloudflare:workers";
import { samples, supplierFields, type Row } from "../src/samples";
import {
  link,
  compile,
  hash,
  pick,
  restricted,
  confidential,
} from "../src/compiler";
import { verify, mod10, scope, validateGs1DigitalLink } from "../src/verifier";
import { page, routes } from "../src/pages";
import { tools, versions } from "../src/mcp";
import { extract } from "../src/extract";
// Worker requests use exports.default.fetch. Block outbound network calls even
// if a future test forgets to use a .test hostname or a telemetry spy.
beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const r = samples[0],
  path = new URL(link(r)).pathname;
const get = (p: string, headers: Record<string, string> = {}) =>
  exports.default.fetch("https://unit.test" + p, { headers });
const post = (p: string, data: any, ip = "192.0.2.1") =>
  exports.default.fetch("https://unit.test" + p, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(data),
  });

const origin = "https://cleardpp.pistacks.com";
const legacy = "https://dpp.preps.in";

it.each(["GET", "HEAD"])(
  "redirects legacy %s requests permanently",
  async (method) => {
    for (const suffix of [
      path + "?format=jsonld&x=a%2Fb&x=2",
      "/mcp",
      "/app.js",
    ]) {
      const response = await exports.default.fetch(legacy + suffix, {
        method,
        redirect: "manual",
      });
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(origin + suffix);
    }
  },
);

it.each([legacy, origin])("accepts API and MCP POSTs on %s", async (host) => {
  const send = (route: string, data: Row) =>
    exports.default.fetch(host + route, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  const api = await send("/api/check-url", { uri: link(r) });
  expect(await api.json()).toMatchObject({ valid: true });
  const mcp = await send("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" });
  expect(await mcp.json()).toMatchObject({ id: 1, result: {} });
});

it("publishes matching MCP registry and discovery metadata", async () => {
  expect(registry.version).toBe("1.0.2");
  expect(registry.icons).toEqual([
    { src: origin + "/logo.png", mimeType: "image/png", sizes: ["512x512"] },
  ]);
  expect(registry.description.length).toBeLessThanOrEqual(100);
  expect(registry.websiteUrl).toBe(origin);
  expect(registry.remotes[0].url).toBe(origin + "/mcp");
  expect(await (await get("/.well-known/mcp.json")).json()).toMatchObject({
    version: registry.version,
    icons: registry.icons,
    url: registry.remotes[0].url,
  });
});

it("encodes the canonical GS1 resolver in the sample QR", () => {
  const uri = "https://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001";
  const result = compile(r);
  expect(result.gs1DigitalLink).toBe(uri);
  expect(result.qrSvg).toBe(qr(uri));
});

it("serves canonical pages and assets on the new host", async () => {
  const html = await (await exports.default.fetch(origin + "/")).text();
  expect(html).toContain(
    'rel="canonical" href="https://cleardpp.pistacks.com/"',
  );
  expect(html).toContain('href="https://hub.pistacks.com"');
  expect(html).toContain('src="https://ops.pistacks.com/beacon.js"');
  expect((await exports.default.fetch(origin + "/app.js")).status).toBe(200);
});

async function captureFriction(
  route: string,
  data: Row,
  includeFunnel = false,
) {
  const events: Row[] = [];
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      if (
        url === "https://ops.pistacks.com/v1/ingest" &&
        init?.method === "POST"
      )
        events.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    });
  try {
    const ctx = createExecutionContext();
    const request = new Request("https://unit.test" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ops-capture": "1" },
      body: JSON.stringify(data),
    });
    await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return events.find(
      (event) =>
        event.kind === "friction" || (includeFunnel && event.kind === "funnel"),
    );
  } finally {
    mock.mockRestore();
  }
}

it("counts invalid MCP links only as tool attempts", async () => {
  const uri = "http://g.org/01/96385074/21/!";
  const event = await captureFriction(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "validate_gs1_digital_link", arguments: { uri } },
    },
    true,
  );
  expect(event).toMatchObject({ stage: "mcp_call", toolName: tools[1].name });
});

it("friction telemetry preserves the first failed passport check", async () => {
  const row = { ...r, gtin: "04260731420015" };
  const failed = verify(row).checks.find((check) => check.status === "fail")!;
  expect(await captureFriction("/api/verify", row)).toMatchObject({
    rule: "DPP-02",
    message: failed.message,
  });
});

it("friction telemetry uses the supplier check or missing-fields error", async () => {
  const { token } = await (await post("/api/invite", { row: r })).json<Row>();
  const route = "/api/v1/supplier/" + token;
  const row = { ...r, recycledLithiumPct: 101 };
  const failed = verify(row).checks.find((check) => check.status === "fail")!;
  expect(await captureFriction(route, row)).toMatchObject({
    rule: "supplier",
    message: failed.message,
  });
  expect(await captureFriction(route, {})).toMatchObject({
    rule: "supplier",
    message: "Complete all supplier fields and resolve failed checks.",
  });
});

const mutations: Row[] = [
  { gtin: "１２３４５６７８" },
  { gtin: "04260731420015" },
  { serial: "a/b" },
  { batch: "x".repeat(21) },
  { gs1DigitalLink: link(r).replace("dpp", "bad") },
  { economicOperatorEori: "" },
  { manufacturingDate: "2027-02-29" },
  { taricCode: "85075000" },
  { batteryCategory: "BIKE" },
  { massKg: 0 },
  { ratedEnergyKwh: 720 },
  { minVoltageV: 49 },
  { cycleLifeCount: 99 },
  { cellFormFactor: "pack" },
  { carbonFootprintKgCo2ePerKwh: 0 },
  { cfDistributionPct: 7 },
  { carbonFootprintClass: "F" },
  { recycledNickelPct: -1 },
  { recycledLithiumPct: 5 },
  { cadmiumPpm: 21 },
  { disassemblyManualUrl: "http://example.org" },
  { docReference: "" },
  { ceMarked: false },
  { tiers: { public: { testReportRef: "secret" } } },
  { registry: { payloadSha256: "bad" } },
  { gs1DigitalLink: "x".repeat(257) },
];
mutations.forEach((mutation, i) =>
  it(
    "DPP-" +
      String(i + 1).padStart(2, "0") +
      " rejects " +
      Object.keys(mutation),
    () => {
      const result = verify({ ...r, ...mutation });
      expect(result.checks[i]).toMatchObject({
        id: "DPP-" + String(i + 1).padStart(2, "0"),
        status: i === 18 ? "warning" : "fail",
        severity: i === 18 ? "warning" : "error",
      });
      expect(result.valid).toBe(i === 18);
    },
  ),
);
for (const s of samples.slice(0, 2))
  it("passes " + s.model, () => {
    const report = verify(s);
    expect(report.checks).toHaveLength(26);
    expect(report.checks.filter((x) => x.status !== "pass")).toEqual([]);
  });
it("reports independent draft errors", () =>
  expect(
    verify(samples[2])
      .checks.filter((c) => c.status === "fail")
      .map((c) => c.id),
  ).toEqual(expect.arrayContaining(["DPP-02", "DPP-06", "DPP-11", "DPP-17"])));
it.each(["96385074", "036000291452", "4006381333931", "04260731420010"])(
  "GTIN %s",
  (g) => {
    expect(mod10(g)).toBe(true);
    expect(
      validateGs1DigitalLink("https://g.org/01/" + g + "/21/A/10/B"),
    ).toMatchObject({ valid: true, gtin: g.padStart(14, "0"), batch: "B" });
  },
);
it("compressed digital link", () =>
  expect(
    validateGs1DigitalLink("https://dlnkd.tn.gg/DBHKVAdpQgqrCg"),
  ).toMatchObject({ valid: true, gtin: "09780345418913", serial: "43786" }));
it("rejects insecure and invalid serial", () =>
  expect(
    validateGs1DigitalLink("http://g.org/01/96385074/21/!").errors.length,
  ).toBeGreaterThan(1));
it("warns for long URL", () =>
  expect(
    validateGs1DigitalLink(
      "https://" +
        "a".repeat(52) +
        "." +
        "b".repeat(52) +
        ".de/01/96385074/21/A",
    ).warnings,
  ).toHaveLength(1));
it.each([
  ["EV", 0.1, true],
  ["LMT", 0.01, true],
  ["INDUSTRIAL", 2, false],
  ["INDUSTRIAL", 2.001, true],
  ["SLI", 5, false],
  ["PORTABLE", 4, false],
] as const)("scope %s %s", (batteryCategory, ratedEnergyKwh, expected) =>
  expect(scope({ batteryCategory, ratedEnergyKwh }).mandatory).toBe(expected),
);
it("5% electrical boundary", () => {
  for (const [v, ok] of [
    [95, true],
    [105, true],
    [94.9, false],
    [105.01, false],
  ] as const)
    expect(
      verify({
        ...r,
        ratedEnergyKwh: 1,
        nominalVoltageV: v,
        ratedCapacityAh: 10,
      }).checks[10].status === "pass",
    ).toBe(ok);
});
it.each([1, 14.9, 251, 1000])("carbon advisory %s", (value) =>
  expect(
    verify({ ...r, carbonFootprintKgCo2ePerKwh: value }).checks[14].status,
  ).toBe("warning"),
);
it("country code", () =>
  expect(verify({ ...r, manufacturingCountry: "ZZ" }).valid).toBe(false));
it("calendar order", () =>
  expect(verify({ ...r, placingOnMarketDate: "2026-01-01" }).valid).toBe(
    false,
  ));
it("separates tiers", () => {
  const { tiers } = compile(r);
  for (const k of restricted) {
    expect(tiers.public).not.toHaveProperty(k);
    expect(tiers.legitimate_interest).toHaveProperty(k);
  }
  for (const k of confidential) {
    expect(tiers.public).not.toHaveProperty(k);
    expect(tiers.legitimate_interest).not.toHaveProperty(k);
    expect(tiers.authority).toHaveProperty(k);
  }
});
it("registry matches exact bytes", async () => {
  const c = compile(r);
  expect(c.registry).toMatchObject({
    uniqueProductIdentifier: link(r),
    economicOperatorEori: r.economicOperatorEori,
    schemaVersion: "eu-dpp-registry-2026-1778-v1",
    payloadSha256: hash(await (await get(path + "?format=jsonld")).text()),
  });
});
it("QR includes modules", () => {
  const svg = compile(r).qrSvg;
  expect(svg).toContain("<svg");
  expect(svg.length).toBeGreaterThan(1000);
});
it("resolver HTML redaction", async () => {
  const html = await (await get(path)).text();
  expect(html).toContain("Compiled &amp; Verified by ClearDPP");
  expect(html).not.toContain(r.economicOperatorEori);
});
it.each(["application/json", "application/ld+json"])(
  "negotiates %s",
  async (accept) => {
    const res = await get(path, { accept });
    expect(res.headers.get("content-type")).toContain("application/ld+json");
    expect(await res.json()).toMatchObject({
      "@type": "BatteryPassport",
      "@id": link(r),
    });
  },
);
it("demo authority", async () =>
  expect(
    await (await get(path + "?format=jsonld&tier=authority")).json(),
  ).toHaveProperty("testReportRef"));
it("new batched passport enforces token levels", async () => {
  const row = { ...r, serial: "NEW", batch: "A" };
  const data = await (await post("/api/compile", row)).json<Row>();
  const p = new URL(link(row)).pathname + "?format=jsonld&tier=authority";
  expect((await get(p)).status).toBe(403);
  expect(
    (
      await get(p, {
        Authorization: "Bearer " + data.accessTokens.legitimate_interest,
      })
    ).status,
  ).toBe(403);
  expect(
    (await get(p, { Authorization: "Bearer " + data.accessTokens.authority }))
      .status,
  ).toBe(200);
  expect((await get(p.replace("/10/A", ""))).status).toBe(404);
  expect((await post("/api/compile", row)).status).toBe(409);
});
it("free quota across API", async () => {
  for (let i = 0; i < 3; i++)
    expect(
      (await post("/api/compile", { ...r, serial: "quota" + i }, "192.0.2.2"))
        .status,
    ).toBe(i === 2 ? 429 : 200);
});
it("pro and free AI budgets", async () => {
  const db = env.DPP_DO.getByName("budget");
  for (const n of [2, 100]) {
    expect(await db.reserve(String(n), true, n === 100, n)).toBe(true);
    expect(await db.reserve(String(n), true, n === 100)).toBe(false);
  }
  expect(await db.reserve("pro", false, true, 10000)).toBe(true);
});
it.each([
  "/api/compile",
  "/api/v1/export/workbook",
  "/api/v1/export/supplier-chase",
])(
  "returns actionable Polar and Wise links for unpaid bulk at %s",
  async (path) => {
    const response = await post(path, {
      rows: samples.slice(0, 2).map((s) => ({ ...s, serial: "bulk" })),
    });
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      _meta: {
        upgrade: {
          checkoutUrl: origin + "/checkout/pack49",
          checkoutRoute: origin + "/checkout/pack49",
          wiseInvoiceUrl: origin + "/pricing#pricing-wise-panel",
        },
      },
    });
  },
);
it("supplier validation, receipt and replay", async () => {
  const { token, receipt } = await (
    await post("/api/invite", { row: r })
  ).json<Row>();
  const p = "/api/v1/supplier/" + token;
  expect((await get("/supplier/" + token)).status).toBe(200);
  expect((await get(p + "a")).status).toBe(404);
  expect((await post(p, { ...r, recycledLithiumPct: 101 })).status).toBe(422);
  expect((await post(p, pick(r, supplierFields))).status).toBe(200);
  expect((await post(p, r)).status).toBe(410);
  expect(
    await (await get(p, { Authorization: "Bearer " + receipt })).json(),
  ).toMatchObject({ row: r });
});
it.each(["/badge/demo.svg", "/badge/" + r.gtin + "/" + r.serial + ".svg"])(
  "badge %s",
  async (p) => {
    const res = await get(p);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res.text()).toContain("26/26 Verified");
  },
);
it("parses CSV and key values", () => {
  expect(extract("gtin,massKg\n01234567,12")[0]).toEqual({
    gtin: "01234567",
    massKg: 12,
  });
  expect(extract("massKg: 2")[0].massKg).toBe(2);
});
it("local JSON-LD extraction", async () =>
  expect(
    await (
      await post("/api/extract", {
        text: JSON.stringify(compile(r).tiers.public),
      })
    ).json(),
  ).toMatchObject({ rows: [{ gtin: r.gtin }] }));
it("URL API", async () =>
  expect(
    await (await post("/api/check-url", { uri: link(r) })).json(),
  ).toMatchObject({ valid: true }));
const rpc = async (method: string, params: Row = {}) =>
  (await post("/mcp", { jsonrpc: "2.0", id: 1, method, params })).json<Row>();
it.each(versions)("MCP %s", async (protocolVersion) =>
  expect((await rpc("initialize", { protocolVersion })).result).toMatchObject({
    protocolVersion,
    serverInfo: { version: registry.version },
  }),
);
it("lists pack-first pricing and license recovery on every MCP tool", async () => {
  const { tools: listed, _meta } = (await rpc("tools/list")).result;
  const upgrade = _meta.upgrade;
  expect(upgrade).toEqual((await rpc("initialize")).result._meta.upgrade);
  expect(upgrade.plan).toBe("EU Battery Passport Readiness Pack ($49 one-time)");
  expect(upgrade.checkoutUrl).toBe(origin + "/checkout/pack49");
  expect(upgrade.wiseInvoiceUrl).toBe(origin + "/pricing#pricing-wise-panel");
  expect(listed).toHaveLength(3);
  for (const { name, description } of listed) {
    const lines = description.split("\n");
    expect(lines.slice(1, 6), name).toEqual([
      `${upgrade.plan}, 25 SKUs, no renewal ${origin}/checkout/pack49`,
      `Starter ($29/mo), 25 passports/month ${origin}/checkout/starter29`,
      `ClearDPP Pro ($99/mo), unlimited passports ${origin}/checkout/pro`,
      `Wise B2B invoice ${upgrade.wiseInvoiceUrl}`,
      `License recovery with an existing key: check access via POST ${origin}/api/v1/entitlement with Authorization: Bearer <license-key> (empty body).`,
    ]);
  }
});
it("MCP tools and ping", async () => {
  const { tools: listed } = (await rpc("tools/list")).result;
  expect(listed).toHaveLength(3);
  for (const tool of listed) {
    const readOnly = tool.name !== "verify_and_compile_battery_passport";
    expect(tool.title).toMatch(/\S/);
    expect(tool.annotations).toEqual({
      title: tool.title,
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: readOnly,
      openWorldHint: !readOnly,
    });
    const properties = tool.inputSchema.properties;
    expect(Object.keys(properties).length).toBeGreaterThan(0);
    for (const [key, prop] of Object.entries<Row>(properties)) {
      expect(prop.description, `${tool.name}.${key}`).toMatch(/\S/);
    }
  }
  expect((await rpc("ping")).result).toEqual({});
});
tools.forEach((t, i) =>
  it(t.name, async () => {
    const response = await rpc("tools/call", {
      name: t.name,
      arguments: i === 1 ? { uri: link(r) } : r,
    });
    expect(response.result.isError).toBe(false);
    expect(response.result._meta.upgrade).toEqual(
      (await rpc("tools/list")).result._meta.upgrade,
    );
    expect(response.result.structuredContent).toHaveProperty(
      ["qrSvg", "valid", "mandatory"][i],
    );
  }),
);
const callTool = async (name: string, args: unknown) =>
  (await rpc("tools/call", { name, arguments: args })).result;

async function invalidParams(name: string, args: unknown) {
  const { result, error } = await rpc("tools/call", { name, arguments: args });
  expect(result).toBeUndefined();
  expect(error.code).toBe(-32602);
  expect(error.data._meta.upgrade.checkoutUrl).toBe(origin + "/checkout/pack49");
  expect(error.data.repairHint).toBeTruthy();
  return error.data;
}

it.each([
  "url",
  "digital_link",
  "gs1Uri",
  "gs1DigitalLink",
  "resolverUrl",
  "resolver_url",
  "resolver",
  "resolverDomain",
  "domain",
])("MCP validates a trimmed %s", async (key) => {
  const result = await callTool(
    "validate_gs1_digital_link",
    JSON.stringify({ uri: " ", [key]: " " + link(r) + " " }),
  );
  expect(result).toMatchObject({
    isError: false,
    structuredContent: { valid: true },
  });
});

it("MCP normalizes bare public resolver domain/path for validate_gs1_digital_link", async () => {
  const bare = link(r).replace(/^https:\/\//, "");
  const result = await callTool("validate_gs1_digital_link", {
    resolver_url: bare,
  });
  expect(result).toMatchObject({
    isError: false,
    structuredContent: { valid: true, gtin: r.gtin, serial: r.serial },
  });
});

it.each([
  "http://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "https://user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "https://@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
  "javascript:alert(1)",
  "data:text/plain,hi",
  "https://localhost/01/04260731420010/21/EBIKE-2027-001",
  "https://localhost./01/04260731420010/21/EBIKE-2027-001",
  "https://app.localhost./01/04260731420010/21/EBIKE-2027-001",
  "https://svc.local./01/04260731420010/21/EBIKE-2027-001",
  "https://svc.internal./01/04260731420010/21/EBIKE-2027-001",
  "https://router.home.arpa./01/04260731420010/21/EBIKE-2027-001",
  "localhost/01/04260731420010/21/EBIKE-2027-001",
  "https://127.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  "127.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  "https://192.168.1.10/01/04260731420010/21/EBIKE-2027-001",
  "https://10.0.0.5/01/04260731420010/21/EBIKE-2027-001",
  "https://224.0.0.1/01/04260731420010/21/EBIKE-2027-001",
  "https://255.255.255.255/01/04260731420010/21/EBIKE-2027-001",
  "https://[::1]/01/04260731420010/21/EBIKE-2027-001",
  "https://[fe90::1]/01/04260731420010/21/EBIKE-2027-001",
  "https://[fc12::1]/01/04260731420010/21/EBIKE-2027-001",
  "https://[ff02::1]/01/04260731420010/21/EBIKE-2027-001",
])("MCP strictly rejects unsafe resolver %s with DPP-05", async (badUri) => {
  const result = await invalidParams("validate_gs1_digital_link", {
    uri: badUri,
  });
  expect(result.valid).toBe(false);
  expect(result.errors).toContain("Use an HTTPS resolver without credentials.");
});

it("MCP does not strip userinfo when composing resolverUrl + gtin + serial", async () => {
  for (const resolverUrl of [
    "https://user:pass@dpp.pistacks.com",
    "https://@dpp.pistacks.com",
  ]) {
    const result = await invalidParams("validate_gs1_digital_link", {
      resolverUrl,
      gtin: r.gtin,
      serial: r.serial,
    });
    expect(result.errors).toContain(
      "Use an HTTPS resolver without credentials.",
    );
  }
});

it("allows @ in HTTPS disassemblyManualUrl path while rejecting @ in authority", () => {
  expect(
    verify({
      ...r,
      disassemblyManualUrl: "https://example.org/@manuals/battery",
    }).valid,
  ).toBe(true);
  expect(
    verify({
      ...r,
      disassemblyManualUrl: "https://@example.org/manuals/battery",
    }).valid,
  ).toBe(false);
});

it.each([
  [{ gtin: "12345" }, "DPP-01 (gtin)"],
  [{ serial: "bad/serial" }, "DPP-03 (serial)"],
])("MCP prioritizes the identifier failure for %j", async (fields, hint) => {
  const args = { ...r, ...fields };
  const data =
    "gtin" in fields
      ? await invalidParams(tools[0].name, args)
      : (await callTool(tools[0].name, args)).structuredContent;
  expect(data.repairHint).toContain(hint);
});

it("directs unknown tools to discovery and invalid scope to a scope example", async () => {
  const { error } = await rpc("tools/call", { name: "unknown", arguments: {} });
  expect(error.data.repairHint).toContain("tools/list");
  const result = await callTool(tools[2].name, {
    batteryCategory: "LMT",
    ratedEnergyKwh: -1,
  });
  expect(result.structuredContent.repairHint).toContain("positive energy");
});

it("MCP normalizes GTIN hyphens/spaces and product_gtin alias while preserving DPP-01/DPP-02", async () => {
  const { gtin, ...rest } = r;
  const formatted = `${gtin.slice(0, 4)}-${gtin.slice(4, 8)} ${gtin.slice(8)}`;
  const ok = await callTool("verify_and_compile_battery_passport", {
    ...rest,
    product_gtin: formatted,
  });
  expect(ok.isError).toBe(false);
  expect(ok.structuredContent.qrSvg).toEqual(compile(r).qrSvg);

  const badLen = await invalidParams("verify_and_compile_battery_passport", {
    ...rest,
    product_gtin: "123-456-789",
  });
  expect(badLen.checks[0]).toMatchObject({
    id: "DPP-01",
    status: "fail",
  });

  const badCheck = await callTool("verify_and_compile_battery_passport", {
    ...rest,
    product_gtin: "0426-0731-4200-15",
  });
  expect(badCheck.isError).toBe(true);
  expect(badCheck.structuredContent.checks[1]).toMatchObject({
    id: "DPP-02",
    status: "fail",
  });
});

it("/api/check-url normalizes resolver_url alias and bare domain while rejecting http://", async () => {
  const bare = link(r).replace(/^https:\/\//, "");
  const ok = await (
    await post("/api/check-url", { resolver_url: bare })
  ).json<Row>();
  expect(ok.valid).toBe(true);

  const bad = await (
    await post("/api/check-url", { uri: "http://" + bare })
  ).json<Row>();
  expect(bad.valid).toBe(false);
  expect(bad.errors).toContain("Use an HTTPS resolver without credentials.");

  const empty = await (await post("/api/check-url", { uri: "" })).json<Row>();
  expect(empty.valid).toBe(false);
  expect(empty.errors).toContain("Use an HTTPS resolver without credentials.");
});

it.each([
  undefined,
  {},
  { uri: "" },
  { url: "  ", uri: 123 },
  "probe",
  { uri: "test" },
  { uri: "https://id.gs1.org/" },
  { resolver_url: "https://id.gs1.org", gtin: r.gtin },
  { payload: { url: link(r) }, input: { uri: "http://bad.test" } },
  { gs1Url: link(r), resolver_url: "http://bad.test" },
  { payload: "{broken" },
])(
  "MCP rejects absent, ambiguous or probe links %j before metering",
  async (args) => {
    const params = { name: tools[1].name, arguments: args };
    const { error } = await rpc("tools/call", params);
    expect(error.code).toBe(-32602);
    expect(error.data._meta.upgrade.checkoutUrl).toBe(origin + "/checkout/pack49");
    expect(error.data.repairHint).toContain(link(r));
    expect(error.data.repairHint).toContain(origin + "/checkout/pack49");
    expect(error.data.repairHint).toContain(
      origin + "/pricing#pricing-wise-panel",
    );
    expect(
      await captureFriction(
        "/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params },
        true,
      ),
    ).toMatchObject({ stage: "mcp_call", toolName: tools[1].name });
  },
);

it.each([
  { model: "Sample" },
  { gtin: "test", serial: "test" },
  { serial: "A" },
  { gtin: r.gtin },
  { rows: [r, { gtin: "  ", serial: "A" }] },
])(
  "rejects incomplete passport identifiers before metering %j",
  async (args) => {
    const params = { name: tools[0].name, arguments: args };
    const { error } = await rpc("tools/call", params);
    expect(error.code).toBe(-32602);
    expect(error.data.repairHint).toContain("gtin and serial");
    expect(error.data._meta.upgrade.checkoutUrl).toBe(origin + "/checkout/pack49");
    expect(
      await captureFriction(
        "/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params },
        true,
      ),
    ).toMatchObject({ stage: "mcp_call", toolName: tools[0].name });
  },
);

it.each([0, 2])("rejects empty arguments for tool %i", async (i) => {
  expect(
    await rpc("tools/call", {
      name: tools[i].name,
      arguments: { probe: true },
    }),
  ).toMatchObject({
    error: { code: -32602, data: { repairHint: expect.any(String) } },
  });
});

it.each(["@id", "gs1DigitalLink"])(
  "fails DPP-05 for an unsafe gs1_url when %s is null",
  async (field) => {
    const result = await invalidParams(tools[0].name, {
      ...r,
      [field]: null,
      gs1_url: "http://bad.test",
    });
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: "DPP-05", status: "fail" }),
    );
  },
);

it("preserves strict checks and gives repair hints on both DPP-05 paths", async () => {
  const bad = link(r).replace("https:", "http:");
  for (const [name, args] of [
    [tools[1].name, { gs1_digital_link_url: bad }],
    [tools[0].name, { ...r, gs1DigitalLink: bad }],
  ] as const) {
    const result = await invalidParams(name, args);
    expect(result.repairHint).toContain(link(r));
  }
});

it("accepts nested stringified GS1 fields and ignores prototype properties", async () => {
  const args = {
    args: JSON.stringify({
      row: { gs1_digital_link_uri: link(r), constructor: { uri: "unsafe" } },
    }),
  };
  expect((await callTool(tools[1].name, args)).structuredContent.valid).toBe(
    true,
  );
});

it("MCP skips DPP-05 telemetry for absent links", async () => {
  expect(
    await captureFriction("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "validate_gs1_digital_link", arguments: {} },
    }),
  ).toBeUndefined();
});

it.each([
  [2, false],
  ["2.1", true],
] as const)(
  "MCP checks industrial scope for %s kWh",
  async (energy, mandatory) => {
    const result = await callTool("check_battery_passport_scope", {
      battery_category: "industrial",
      rated_energy_kwh: energy,
    });
    expect(result).toMatchObject({
      isError: false,
      structuredContent: { mandatory },
    });
  },
);

it("MCP rejects nonnumeric energy", async () => {
  expect(
    (
      await callTool("check_battery_passport_scope", {
        category: "ev",
        kwh: "3 kWh",
      })
    ).isError,
  ).toBe(true);
});

it.each(["record", "records"])("MCP compiles snake_case %s", async (key) => {
  const snake = Object.fromEntries(
    Object.entries(r).map(([field, value]) => [
      field.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()),
      value,
    ]),
  );
  const result = await callTool("verify_and_compile_battery_passport", {
    [key]: JSON.stringify(key === "records" ? [snake] : snake),
  });
  expect(result.isError).toBe(false);
  expect(result.structuredContent.qrSvg).toEqual(compile(r).qrSvg);
});

it("GET MCP", async () => expect((await get("/mcp")).status).toBe(405));
it("notification", async () =>
  expect(
    (
      await post("/mcp", {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      })
    ).status,
  ).toBe(202));
for (const p of [
  ...Object.keys(routes),
  "/robots.txt",
  "/llms.txt",
  "/sitemap.xml",
  "/.well-known/mcp.json",
  "/5c6092d468ae1af94bb8fb58d7d04f63.txt",
])
  it("discovery " + p, async () => expect((await get(p)).status).toBe(200));

it.each([
  ["/ev-battery-passport-validator", 3, "Annex XIII"],
  ["/battery-carbon-footprint-dpp-checker", 1, "kg CO₂e/kWh"],
] as const)("discovers and preloads %s", async (route, index, focus) => {
  const html = await (await get(route)).text();
  expect(html).toContain(focus);
  expect(html).toContain(`value="${index}" selected`);
  expect(html).toContain(link(samples[index]));
  expect(verify(samples[index]).checks.every((c) => c.status === "pass")).toBe(
    true,
  );
  expect((await get(new URL(link(samples[index])).pathname)).status).toBe(200);
  for (const file of ["/llms.txt", "/sitemap.xml"])
    expect(await (await get(file)).text()).toContain(
      "https://cleardpp.pistacks.com" + route,
    );
});

it("offers first-party checkout in the verification card", () => {
  const home = page("/", false);
  expect(home).toContain("Load Sample Battery CSV");
  expect(home.indexOf('href="/checkout/pack49"')).toBeLessThan(home.indexOf('id="checker"'));
  for (const route of ["/", "/pricing", "/eu-battery-passport-qr-checker"]) {
    const markup = page(route, true);
    expect(markup.match(/Need a lower price/g)).toHaveLength(1);
    expect(markup).toContain('/checkout/pack49">Get the $49 one-time EU Battery Passport Readiness Pack →</a><details class="price-feedback">');
  }
  const html = page("/industrial-battery-passport-2kwh", false);
  expect(html.match(/data-preset=/g)).toHaveLength(4);
  const card = html.split('id="verification"')[1].split("</article>")[0];
  expect(card).toContain('hidden id="pro-result"');
  expect(card).toContain("25 SKUs · zero auto-renewal");
  expect(card).toContain("Annex XIII report");
  expect(card.indexOf('href="/checkout/pack49"')).toBeLessThan(card.indexOf('href="/checkout/starter29"'));
  expect(card).toContain('href="/checkout/starter29"');
  expect(card).toContain('href="/checkout/pack49"');
  expect(card).toContain(
    'data-upgrade-cta="post_run_pro" href="/checkout/pro"',
  );
  expect(page("/", true)).toContain(
    'data-upgrade-cta="post_run_pro" href="/checkout/pro"',
  );
});

it.each([r, samples[2]])(
  "preserves MCP tool results with Pro metadata",
  async (row) => {
    const { result } = await rpc("tools/call", {
      name: tools[0].name,
      arguments: row,
    });
    expect(result.isError).toBe(row === samples[2]);
    if (result.isError)
      expect(result.structuredContent.checks).toContainEqual(
        expect.objectContaining({ id: "DPP-05", status: "fail" }),
      );
    expect(JSON.parse(result.content[0].text)).toEqual(
      result.structuredContent,
    );
    expect(result.structuredContent.proUpgrade).toMatchObject({
      plan: "EU Battery Passport Readiness Pack ($49 one-time)",
      mcpEndpoint: "https://cleardpp.pistacks.com/mcp",
      checkoutUrl: origin + "/checkout/pack49",
      deliverables: expect.arrayContaining([
        expect.stringContaining("zero auto-renewal"),
      ]),
    });
  },
);

const batchPath = "/api/v1/batch-verify";
const postCsv = (body: string) =>
  exports.default.fetch("https://unit.test" + batchPath, {
    method: "POST",
    headers: { "Content-Type": "text/csv; charset=utf-8" },
    body,
  });
it("reports all 26 checks in order even after failures", async () => {
  const rows = [samples[2], r, {}, samples[1]];
  const report = await (await post(batchPath, rows)).json<Row>();
  expect(report.summary).toEqual({ total: 4, passed: 2, failed: 2 });
  expect(report.upgrade.plan).toBe("EU Battery Passport Readiness Pack ($49 one-time)");
  rows.forEach((row, i) => {
    expect(report.results[i]).toMatchObject({
      rowNumber: i + 1,
      ...verify(row),
    });
    expect(report.results[i].checks).toHaveLength(26);
  });
});
it("offers batch upgrades on errors or over three rows", async () => {
  for (const n of [1, 3, 4, 25]) {
    const report = await (await post(batchPath, Array(n).fill(r))).json<Row>();
    expect(report.summary).toEqual({ total: n, passed: n, failed: 0 });
    expect(Boolean(report.upgrade)).toBe(n > 3);
  }
  const invalid = await (
    await post(batchPath, [{ ...r, registry: {} }])
  ).json<Row>();
  expect(invalid.summary.failed).toBe(1);
  expect(invalid.upgrade.checkoutUrl).toBeTruthy();
});
it("preserves CSV GTIN zeros, quoted commas, booleans and row numbers", async () => {
  const row = { ...r, manufacturerName: "OEM, GmbH" };
  const data = Object.values(row)
    .map((v) => '"' + v + '"')
    .join(",");
  const report = await (
    await postCsv(
      "\uFEFF" +
        Object.keys(row).join(",") +
        "\r\n" +
        data +
        "\r\n" +
        data.replace(r.gtin, "123"),
    )
  ).json<Row>();
  expect(report.summary).toEqual({ total: 2, passed: 1, failed: 1 });
  expect(report.results[0].gs1DigitalLink).toBe(link(r));
  expect(report.results[1].checks).toHaveLength(26);
  expect(report.results[1].rowNumber).toBe(2);
});
it("rejects malformed, empty and oversized batches without truncation", async () => {
  for (const data of [[], [null], r, Array(26).fill(r)])
    expect((await post(batchPath, data)).status).toBe(400);
  for (const csv of [
    "gtin,serial",
    "gtin,gtin\n1,2",
    "gtin,serial\n1",
    "gtin,serial\n" + "1,2\n".repeat(26),
  ])
    expect((await postCsv(csv)).status).toBe(400);
});
it.each([
  ["/industrial-battery-passport-2kwh", 1],
  ["/gs1-digital-link-battery-qr-generator", 0],
  ["/eu-battery-regulation-2023-1542-checker", 3],
  ["/b2b-oem-api", -1],
] as const)("discovers and serves %s", async (route, index) => {
  expect(
    (
      await exports.default.fetch("https://unit.test" + route, {
        method: "HEAD",
      })
    ).status,
  ).toBe(200);
  for (const file of ["/llms.txt", "/sitemap.xml"])
    expect(await (await get(file)).text()).toContain(
      "https://cleardpp.pistacks.com" + route,
    );
  const html = page(route, true);
  expect(html).toContain("ClearDPP Pro ($99/mo)");
  if (index === -1) {
    expect(html).toContain(
      'data-ops-upgrade="b2b-oem-api" href="/checkout/pro"',
    );
    expect(html).toContain("mailto:hello@pistacks.com");
  } else {
    expect(html.match(/data-preset="(\d)"/)?.[1]).toBe(String(index));
    expect(html).toContain('value="' + index + '" selected');
    expect(html).toContain("Batch CSV");
  }
});

it.each([
  ["/", ["batch-offer", "pro-result"]],
  ["/eu-battery-passport-qr-checker", ["check-offer"]],
  [
    "/eu-battery-regulation-2023-1542-checker",
    ["check-offer", "batch-offer", "pro-result"],
  ],
] as const)("offers checkout after each result on %s", (route, ids) => {
  const html = page(route, true);
  expect(html).toMatch(
    /defer src="\/app.js".*defer src="https:\/\/ops.pistacks.com\/beacon.js"/,
  );
  for (const id of ids) {
    const offer = html.split(`id="${id}"`)[1]?.split("</aside>")[0];
    expect(offer).toContain(
      'data-upgrade-cta="post_run_pro" href="/checkout/pro"',
    );
    expect(offer).toContain("$99/mo");
  }
});

it("serves GET, HEAD and OPTIONS /.well-known/mcp/server-card.json with CORS and validated Polar checkout", async () => {
  const res = await get("/.well-known/mcp/server-card.json");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  const card = await res.json<Row>();
  expect(card).toMatchObject({
    serverInfo: {
      name: registry.name,
      title: registry.title,
      version: registry.version,
      websiteUrl: origin,
    },
    mcpEndpoint: origin + "/mcp",
    transport: {
      type: "streamable-http",
      endpoint: origin + "/mcp",
    },
    discovery: {
      mcpManifest: origin + "/.well-known/mcp.json",
      serverCard: origin + "/.well-known/mcp/server-card.json",
      llmsTxt: origin + "/llms.txt",
    },
    pricing: {
      proPlan: "ClearDPP Pro ($99/mo)",
      checkoutUrl: origin + "/checkout/pack49",
      pricingUrl: origin + "/pricing",
      wiseInvoiceUrl: origin + "/pricing#pricing-wise-panel",
    },
  });
  expect(card.tools).toHaveLength(3);

  const head = await exports.default.fetch(
    "https://unit.test/.well-known/mcp/server-card.json",
    { method: "HEAD" },
  );
  expect(head.status).toBe(200);
  expect(head.headers.get("content-type")).toContain("application/json");
  expect(head.headers.get("access-control-allow-origin")).toBe("*");
  expect(await head.text()).toBe("");

  const options = await exports.default.fetch(
    "https://unit.test/.well-known/mcp/server-card.json",
    { method: "OPTIONS" },
  );
  expect(options.status).toBe(204);
  expect(options.headers.get("access-control-allow-origin")).toBe("*");
});

it("/llms.txt surfaces MCP endpoint, server-card, Polar checkout and Wise B2B invoice URLs", async () => {
  const text = await (await get("/llms.txt")).text();
  expect(text).toContain(origin + "/mcp");
  expect(text).toContain(origin + "/.well-known/mcp/server-card.json");
  expect(text).toContain(origin + "/checkout/pack49");
  expect(text).toContain(origin + "/pricing#pricing-wise-panel");
});

it.each([
  { input: { uri: link(r) } },
  { payload: JSON.stringify({ url: `[QR](${link(r)})` }) },
  {
    arguments: { digital_link: "`" + link(r).replace(/^https:\/\//, "") + "`" },
  },
  { passport: { gs1DigitalLink: `<${link(r)}>` } },
  link(r),
])(
  "MCP validate_gs1_digital_link recovers wrapped/markdown valid caller %j",
  async (args) => {
    const result = await callTool("validate_gs1_digital_link", args);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      valid: true,
      gtin: r.gtin,
      serial: r.serial,
      proUpgrade: {
        checkoutUrl: origin + "/checkout/pack49",
      },
    });
  },
);

it.each([
  {
    input: {
      uri: "[bad](http://dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001)",
    },
  },
  {
    payload: {
      url: "[creds](https://user:pass@dpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001)",
    },
  },
  { arguments: { uri: "`127.0.0.1/01/04260731420010/21/EBIKE-2027-001`" } },
  { uri: "<https://10.0.0.1/01/04260731420010/21/EBIKE-2027-001>" },
  { uri: "[local](https://[::1]/01/04260731420010/21/EBIKE-2027-001)" },
])(
  "MCP validate_gs1_digital_link still rejects unsafe wrapped/markdown URI %j with DPP-05",
  async (args) => {
    const result = await invalidParams("validate_gs1_digital_link", args);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Use an HTTPS resolver without credentials.",
    );
    expect(result._meta.upgrade.checkoutUrl).toBe(origin + "/checkout/pack49");
  },
);

it("tools/list descriptions include copy-pasteable valid examples that pass on first try", async () => {
  const { tools: listed } = (await rpc("tools/list")).result;
  for (const tool of listed) {
    const match = /(?:input|example):\s*(\{.*\})\.?$/i.exec(tool.description);
    expect(match, tool.name).toBeTruthy();
    const exampleArgs = JSON.parse(match![1]);
    const result = await callTool(tool.name, exampleArgs);
    expect(result.isError, tool.name).toBe(false);
  }
});

it("allows an empty entitlement stream without a media type, but requires JSON for content", async () => {
  const lookup = (body: string) =>
    worker.fetch(
      new Request(origin + "/api/v1/entitlement", {
        method: "POST",
        headers: { Authorization: "Bearer test" },
        body: new Response(body).body,
      }),
      { ...env, PRO_KEY: "test" },
      createExecutionContext(),
    );
  expect(await (await lookup("")).json()).toEqual({ pro: true });
  expect((await lookup("{}")).status).toBe(415);
});

it("accepts only bearer-scoped entitlement checks with a bounded empty payload", async () => {
  const url = "https://unit.test/api/v1/entitlement";
  const lookup = (body?: string) =>
    worker.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: body ? new Response(body).body : undefined,
      }),
      { ...env, PRO_KEY: "test" },
      createExecutionContext(),
    );
  expect((await post("/api/v1/entitlement", {})).status).toBe(401);
  expect((await lookup('{"email":"other@example.com"}')).status).toBe(400);
  expect((await lookup("é".repeat(2049))).status).toBe(413);
  const response = await lookup();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ pro: true });
});

function checkoutReference(response: Response, destination: string) {
  expect(response.status).toBe(307);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const url = new URL(response.headers.get("Location")!);
  const refs = url.searchParams.getAll("reference_id");
  expect(refs).toEqual([expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)]);
  url.searchParams.delete("reference_id");
  expect(url.href).toBe(destination);
  return refs[0];
}

it.each([
  "/checkout",
  "/api/checkout",
  "/checkout/pro",
  "/api/checkout/pro",
  "/checkout/polar",
  "/api/checkout/polar",
])("redirects %s safely and counts only one real GET", async (path) => {
  const events: unknown[] = [];
  vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
    events.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  });
  const navigation = {
    "CF-Connecting-IP": "192.0.2.42",
    "User-Agent": "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-User": "?1",
  };
  const run = async (
    method = "GET",
    headers: Record<string, string> = {},
    config = env,
    route = path,
  ) => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(origin + route + "?next=https://example.com", {
        method,
        headers: { "x-ops-capture": "1", ...headers },
      }),
      config,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  };
  expect((await run("HEAD", navigation)).status).toBe(307);
  expect((await run("OPTIONS", navigation)).status).toBe(405);
  expect((await run("POST")).status).toBe(405);
  expect(
    (await run("GET", {}, Object.assign({}, env, { POLAR_CHECKOUT_URL: "" })))
      .status,
  ).toBe(503);
  for (const headers of [
    {},
    { ...navigation, "X-PiStack-Internal": "1" },
    { ...navigation, Referer: origin + "/pricing" },
    { ...navigation, Referer: "https://dpp.pistacks.com/" },
    { ...navigation, Referer: "https://dpp.preps.in/" },
    { ...navigation, "User-Agent": "curl/8" },
    { ...navigation, "User-Agent": "Mozilla/5.0 Googlebot" },
    { ...navigation, "User-Agent": "Mozilla/5.0 HeadlessChrome/144" },
    ...["", "none", "same-site", "cross-site"].map(site => ({ ...navigation, "Sec-Fetch-Site": site })),
    { ...navigation, "Sec-Fetch-User": "" },
    { ...navigation, "Sec-Fetch-Mode": "cors" },
    { ...navigation, "Sec-Fetch-Dest": "iframe" },
    { ...navigation, "Sec-Purpose": "prerender" },
    { ...navigation, "Sec-Purpose": "navigate", Purpose: "prefetch" },
    { ...navigation, "X-Moz": "prefetch" },
  ]) {
    const probe = await run("GET", headers);
    expect(probe.status).toBe(307);
    expect(probe.headers.has("Set-Cookie")).toBe(false);
  }
  const disabled = Object.assign({}, env, { POLAR_CHECKOUT_URL: "" });
  const fallback = await run("GET", { Accept: "text/html" }, disabled);
  expect(fallback.status).toBe(200);
  const markup = await fallback.text();
  expect(markup).toContain("Wise B2B invoice");
  expect(markup).toContain("data-wise-form");
  expect(markup).toContain('href="/pricing">← Back');
  const api = await run("GET", { Accept: "application/json" }, disabled);
  expect(api.status).toBe(503);
  expect(await api.json()).toHaveProperty("error");
  expect(events).toEqual([]);
  const response = await run("GET", path === "/checkout/pro"
    ? navigation
    : { ...navigation, Referer: "https://example.org/" });
  expect(response.status).toBe(307);
  const cookie = response.headers.get("Set-Cookie");
  expect(cookie).toBe(
    "__Host-cleardpp_checkout=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax",
  );
  const repeat = await run(
    "GET",
    { ...navigation, Cookie: "other=1; " + cookie?.split(";")[0] },
    env,
    path.startsWith("/api") ? "/checkout/pro/" : "/api/checkout/polar/",
  );
  expect(repeat.status).toBe(307);
  expect(repeat.headers.has("Set-Cookie")).toBe(false);
  expect(checkoutReference(response, env.POLAR_CHECKOUT_URL)).not.toBe(
    checkoutReference(repeat, env.POLAR_CHECKOUT_URL),
  );
  expect(events).toEqual([
    expect.objectContaining({ stage: "upgrade_click", route: path, ipHash: expect.stringMatching(/^[a-f0-9]{16}$/) }),
  ]);
});

it("attributes discovery and tool attempts once, excluding malformed JSON and notifications", async () => {
  const remote = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", remote);
  const send = async (
    method: string,
    params: unknown = {},
    internal = false,
  ) => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(origin + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-ops-capture": "1",
          "CF-Connecting-IP": "192.0.2.7",
          "User-Agent": "private@example.org",
          Referer: "https://private.example.org/path",
          "X-PiStack-Internal": internal ? "1" : "0",
        },
        body: method
          ? JSON.stringify({ jsonrpc: "2.0", id: method.startsWith("notifications/") ? undefined : 7, method, params })
          : "{",
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response.status === 202 ? { accepted: true } as Row : response.json<Row>();
  };
  const verifyUpgrade = (response: Row) => {
    expect(Object.keys(response).sort()).toEqual(["id", "jsonrpc", "result"]);
    expect(response.result._meta.upgrade).toMatchObject({
      pricing: { oneTimeUsd: 49, autoRenew: false },
      limits: { free: { passportsPerMonth: 2 }, pro: { packsPerRequest: 50 } },
      checkoutUrl: origin + "/checkout/pack49",
      wiseIntakeUrl: origin + "/api/v1/lead",
    });
  };
  expect((await send("")).error.code).toBe(-32700);
  expect(await send("notifications/initialized")).toEqual({ accepted: true });
  expect(remote).not.toHaveBeenCalled();
  const expectPrivateTelemetry = (agent: string) => {
    for (const [, init] of remote.mock.calls) {
      expect(init.headers).toEqual({
        "Content-Type": "application/json",
        "User-Agent": agent,
      });
    }
    expect(JSON.stringify(remote.mock.calls)).not.toMatch(/private|192\.0\.2\.7/);
  };
  await send("tools/list", { clientInfo: { name: "cline" } });
  expect(remote).toHaveBeenCalledOnce();
  expectPrivateTelemetry("cline-mcp-client");
  remote.mockClear();
  const clientInfo = { name: "codex-mcp-client" };
  const methods = ["initialize", "tools/list", "resources/list", "prompts/list", "ping"];
  for (const method of methods) {
    const reply = await send(method, { clientInfo });
    if (method === "initialize" || method === "tools/list") verifyUpgrade(reply);
    else expect(reply.result).toEqual(method === "ping" ? {} : { [method.split("/")[0]]: [] });
  }
  await send("tools/call", { name: tools[2].name, _meta: { clientInfo }, arguments: { category: "EV", kwh: 2 } });
  expect(remote.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual(
    [...methods, tools[2].name].map(toolName => ({
      app: "cleardpp", route: "/mcp", kind: "funnel", stage: "mcp_call",
      toolName, clientInfo, client: clientInfo.name,
    })),
  );
  expectPrivateTelemetry(clientInfo.name);
  remote.mockClear();
  expect(
    (await send("tools/call", { name: tools[1].name, arguments: {} })).error
      .code,
  ).toBe(-32602);
  await send(
    "tools/call",
    { name: tools[1].name, arguments: { uri: "http://bad.test" } },
    true,
  );
  for (const [name, args] of [
    [tools[0].name, { ...r, gtin: "12345" }],
    [tools[0].name, { ...r, gs1DigitalLink: "http://bad.test" }],
    [tools[1].name, { uri: "http://bad.test/01/invalid" }],
  ]) {
    expect(await send("tools/call", { name, arguments: args })).toMatchObject({
      error: {
        code: -32602,
        data: {
          repairHint: expect.any(String),
          _meta: { upgrade: { checkoutUrl: origin + "/checkout/pack49" } },
        },
      },
    });
  }
  expect(remote.mock.calls.map(([, init]) => JSON.parse(String(init.body)).toolName))
    .toEqual([tools[1].name, tools[0].name, tools[0].name, tools[1].name]);
  remote.mockClear();
  for (const params of [null, [], "private", { name: "private@example.org" }])
    expect((await send("tools/call", params)).error.code).toBe(-32602);
  expect(remote.mock.calls.map(([, init]) => JSON.parse(String(init.body)).toolName))
    .toEqual(Array(4).fill("unknown"));
  remote.mockClear();
  verifyUpgrade(
    await send("tools/call", {
      name: tools[1].name,
      _meta: { clientInfo: { name: "private@example.org" } },
      arguments: { uri: link(r) },
    }),
  );
  expect(remote).toHaveBeenCalledOnce();
  const payload = String(remote.mock.calls[0][1].body);
  expect(JSON.parse(payload)).toMatchObject({
    stage: "mcp_call", toolName: tools[1].name, client: "unknown",
    clientInfo: { name: "unknown" },
  });
  expectPrivateTelemetry("unknown-mcp-client");
  expect(remote).toHaveBeenCalledWith(
    "https://ops.pistacks.com/v1/ingest",
    expect.objectContaining({ body: payload }),
  );
});

const own = { ...r, serial: "OWN-123" };
const ownCsv = [
  Object.keys(own).map(k => k === "economicOperatorEori" ? "EORI No." : k).join(","),
  Object.values(own).join(",").replace(r.economicOperatorEori, "de-123 456789012345"),
].join("\n");
it.each([
  ["/api/v1/batch-verify", ownCsv, ["real_run", "own_data_success"]],
  ["/api/v1/batch-verify", ownCsv.replace("de-123", "de-!"), ["real_run"]],
  ["/api/verify", { ...own, economicOperatorEori: "de-123 456", manufacturingCountry: "de" }, ["real_run", "own_data_success"]],
  ["/api/verify", own, ["real_run", "own_data_success"]],
  ["/api/verify", r, ["sample_run"]],
  ["/api/verify", {}, []],
  ["/api/verify", { ...own, gtin: "123" }, ["real_run"]],
  ["/api/check-url", { uri: link(own) }, ["real_run", "own_data_success"]],
  ["/api/v1/batch-verify", [own], ["real_run", "own_data_success"]],
  ["/api/v1/batch-verify", [own, samples[2]], ["real_run"]],
  ["/api/v1/batch-verify", [r], ["sample_run"]],
  ["/api/v1/batch-verify", [], []],
  ["/api/compile", { rows: [own, { ...own, serial: "OWN-456" }] }, []],
] as const)(
  "records completed %s validations without counting probes, paywalls or samples as successes (%#)",
  async (route, body, expected) => {
    const stages: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("ops.pistacks.com")) {
        const event = JSON.parse(String(init.body));
        if (event.kind === "funnel") stages.push(event.stage);
      }
      return new Response(null, { status: 204 });
    });
    const ctx = createExecutionContext();
    await worker.fetch(
      new Request(origin + route, {
        method: "POST",
        headers: { "Content-Type": typeof body === "string" ? "text/csv" : "application/json", "x-ops-capture": "1" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(stages).toEqual(expected);
  },
);

it.each(["http://localhost:5105", "http://[::1]", "http://127.0.0.1", origin])("suppresses QA clicks and own-data success on %s", async (host) => {
  const remote = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  try {
    const ctx = createExecutionContext();
    const headers = { "x-ops-capture": "1", "Content-Type": "application/json",
      "User-Agent": host === origin ? "Playwright" : "Browser" };
    await worker.fetch(new Request(host + "/checkout/pro", { headers }), env, ctx);
    await worker.fetch(new Request(host + "/api/verify", {
      method: "POST", headers, body: JSON.stringify({ row: own }),
    }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(remote).not.toHaveBeenCalled();
  } finally {
    remote.mockRestore();
  }
});

it.each(["/checkout/", "/api/checkout/"].flatMap(prefix =>
  ["pack49", "49", "starter29"].map(alias => prefix + alias),
))("keeps %s separate from configured Pro", async path => {
  const tier = path.endsWith("starter29") ? "starter29" : "pack49";
  const getCheckout = (accept:string, url?:string) => worker.fetch(
    new Request(origin + path, {headers:{Accept:accept}}),
    {...env, ["POLAR_"+tier.toUpperCase()+"_CHECKOUT_URL"]:url},
    createExecutionContext(),
  );
  expect((await getCheckout("application/json")).status).toBe(503);
  expect((await getCheckout("application/json",env.POLAR_CHECKOUT_URL)).status).toBe(503);
  expect(await (await getCheckout("text/html")).text()).toContain('value="'+tier+'" selected');
  const destination = "https://buy.polar.sh/" + tier;
  const target = destination + "?campaign=pack";
  const redirect = async () => checkoutReference(
    await getCheckout("application/json", target + "&reference_id=stale"), target,
  );
  expect(await redirect()).not.toBe(await redirect());
});

it("accepts first-party browser stages without trusting client attribution or resolver IDs", async () => {
  const events: Row[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    events.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 202 });
  });
  const ctx = createExecutionContext();
  const send = (stage: string, site = "same-origin", route = "/") =>
    worker.fetch(new Request(origin + "/api/funnel", {
      method: "POST",
      headers: {
        origin, "sec-fetch-site": site, "x-ops-capture": "1",
        "CF-Connecting-IP": "192.0.2.11",
      },
      body: JSON.stringify({ stage, route, ipHash: "spoof", referrer: "https://example.org/private" }),
    }), env, ctx);
  for (const stage of ["upgrade_click", "checkout_paid", "mcp_call"])
    expect((await send(stage)).status).toBe(400);
  expect((await send("real_run", "cross-site")).status).toBe(403);
  expect((await send("pageview", "same-origin", "/01/123/21/private")).status).toBe(204);
  expect((await send("sample_run")).status).toBe(204);
  await waitOnExecutionContext(ctx);
  expect(events).toMatchObject([
    { stage: "pageview", route: "/01", referrer: "https://example.org" },
    { stage: "sample_run", route: "/", ipHash: expect.stringMatching(/^[a-f0-9]{16}$/) },
  ]);
  expect(events[0].ipHash).toBe(events[1].ipHash);
  expect(JSON.stringify(events)).not.toContain("192.0.2.11");
});

it.each(["/api/check-url", "/api/verify", "/api/compile"])(
  "%s returns actionable DPP-05 failures and accepts normalized links",
  async (path) => {
    const submit = (uri: string) => post(path, path === "/api/check-url" ? { uri } : { ...r, gs1_url: uri });
    for (const prefix of ["http://", "https://user:pass@"]) {
      const response = await submit(link(r).replace("https://", prefix));
      expect(response.status).toBe(400);
      const report = await response.json<Row>();
      expect(report.error).toBe("DPP-05");
      expect(report.repairHint).toContain("HTTPS");
      expect(report.repairHint).toContain("Wise B2B intake");
      expect(report.repairHint).toContain(origin + "/api/v1/lead");
      expect(report.repairHint).toContain(origin + "/checkout/pack49");
      expect(report.repairHint).toContain(origin + "/pricing#pricing-wise-panel");
    }
    expect((await submit(link(r).replace("https://", ""))).status).toBe(200);
  },
);

it("keeps MCP caller headers out of Worker exception reports", async () => {
  const remote = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", remote);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(origin + "/mcp", {
      method: "POST",
      headers: { "x-ops-capture": "1", "User-Agent": "private@example.org", Referer: "https://private.example.org" },
      body: "{}",
    }),
    { ...env, DPP_DO: undefined } as unknown as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(500);
  expect(remote).toHaveBeenCalled();
  expect(JSON.stringify(remote.mock.calls)).not.toContain("private");
});

it("normalizes bare passport @id without upgrading explicit HTTP", async () => {
  const bare = link(r).slice(8);
  expect((await post("/api/verify", { ...r, "@id": bare })).status).toBe(200);
  expect((await post("/api/verify", { ...r, "@id": "http://" + bare })).status).toBe(400);
});

it.each(["/api/verify", "/api/compile"])(
  "%s rejects damaged identifiers with repair instructions",
  async (path) => {
    for (const gtin of [
      "12345678901",
      "4.26073E+12",
      "urn:epc:id:sgtin:123.456.7",
      "(01)" + r.gtin + "(21)A",
      r.gtin + ".1",
      "-" + r.gtin,
      "04260731420015",
    ]) {
      const response = await post(path, { ...r, gtin });
      expect(response.status).toBe(400);
      const report = await response.json<Row>();
      expect(report.error).toBe(
        gtin === "04260731420015" ? "DPP-02" : "DPP-01",
      );
      expect(report.gs1DigitalLink).toBe("");
      expect(report.repairHint).toContain(report.error);
      expect(report.repairHint).toContain(
        "$49 One-Time EU Battery Passport Readiness Pack " +
          origin +
          "/checkout/pack49",
      );
      expect(report.repairHint).toContain("Wise B2B intake");
      expect(report.repairHint).toContain(origin + "/api/v1/lead");
    }
  },
);

it("keeps GTIN digits intact across verification and batch imports", async () => {
  const { gtin, ...fields } = r;
  for (const input of [
    { GTIN: "(01)" + gtin },
    { Product_GTIN: gtin + ".0" },
    { "GtIn-14": "0426 0731-4200 10" },
  ]) {
    const response = await post("/api/verify", { ...fields, ...input });
    expect(await response.json()).toMatchObject({
      valid: true,
      gs1DigitalLink: link(r),
    });
  }
  const report = await (
    await post(batchPath, [
      { ...fields, GTIN: gtin + ".0" },
      { ...r, gtin: "123" },
    ])
  ).json<Row>();
  expect(report.results[0].valid).toBe(true);
  expect(report.results[1].repairHint).toContain("DPP-01");
});

it("does not turn a short identifier into a GTIN-14 in a resolver error", async () => {
  const response = await post("/api/check-url", { uri: link(r).replace(r.gtin, "12345") });
  expect(await response.json()).toMatchObject({ error: "DPP-05", gtin: "" });
});

it("accepts formatted operator details and keeps in-range intensity advisories", async () => {
  for (const value of [0.1, 15, 250, 1000]) {
    const response = await post("/api/verify", { row: {
      ...own, economicOperatorEori: " de-001 23a ", manufacturingCountry: " de ",
      carbonFootprintKgCo2ePerKwh: value,
    } });
    const report = await response.json<Row>();
    expect(report.valid).toBe(true);
    expect(report.checks.find((c: Row) => c.id === "DPP-15").status)
      .toBe(value < 15 || value > 250 ? "warning" : "pass");
    expect(report.repairHint).toBeUndefined();
  }
});

it.each([
  ...["", "DE", "DE-12!", "DE--123", "DE1234567890123456", "1D23", "DEß"].map(
    economicOperatorEori => ["DPP-06", { economicOperatorEori }] as const),
  ...["ZZ", "DEU", ["DE"], ""].map(
    manufacturingCountry => ["DPP-06", { manufacturingCountry }] as const),
  ["DPP-06", { manufacturerName: "  " }],
  ...[0, -1, 1000.01, null, "62 kg CO2e/kWh"].map(
    carbonFootprintKgCo2ePerKwh => ["DPP-15", { carbonFootprintKgCo2ePerKwh, confirmUnusualIntensity: true }] as const),
] as const)("returns actionable %s guidance for invalid input %#", async (id, fields) => {
  const response = await post("/api/verify", { ...own, ...fields });
  const report = await response.json<Row>();
  expect(report.valid).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({ id, status: "fail" }));
  const details = id === "DPP-06"
    ? ["economicOperatorEori", "manufacturerName", "manufacturingCountry", "1–15", "alpha-2"]
    : ["carbonFootprintKgCo2ePerKwh", "more than 0", "at most 1,000 kg CO₂e/kWh", "No confirmation flag"];
  for (const part of [id, ...details, "$49", origin + "/checkout/pack49", "Wise B2B intake",
    origin + "/pricing#pricing-wise-panel", origin + "/api/v1/lead"])
    expect(report.repairHint).toContain(part);
});
