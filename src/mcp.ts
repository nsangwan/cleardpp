import registry from "../server.json";
import { base, link } from "./compiler";
import { normalizeMcpArguments } from "./normalize";
import { checkoutUrl, upgrade } from "./pro";
import { samples, type Row } from "./samples";
import { categories, isBareResolver } from "./verifier";
const schema = (properties: Row, required: string[]) => ({
  type: "object",
  properties,
  required,
});
const passportFieldDescriptions: Record<string, string> = {
  model: "Battery model name or commercial designation (non-empty text).",
  gtin: "8, 12, 13, or 14-digit GS1 GTIN string including leading zeros (digits only; spaces/hyphens are normalized), passing the GS1 Mod-10 check digit.",
  serial:
    'Unique battery serial identifier (1–20 URL-safe characters matching ^[\\w.-]{1,20}$, excluding "." and ".."; demo serials are reserved).',
  batch:
    'Optional manufacturing batch or lot identifier (empty string to omit, or 1–20 URL-safe characters matching ^[\\w.-]{1,20}$ excluding "." and "..").',
  economicOperatorEori:
    "EU Economic Operator Registration and Identification (EORI) number: 2-letter uppercase country prefix plus 1–15 uppercase alphanumeric characters (authority tier).",
  manufacturerName:
    "Legal name of the battery manufacturer or economic operator (non-empty text).",
  manufacturingCountry:
    "Manufacturing facility country as an uppercase ISO 3166-1 alpha-2 country code.",
  manufacturingDate:
    "Battery manufacturing date in ISO 8601 YYYY-MM-DD format.",
  placingOnMarketDate:
    "Date placed on the EU market in YYYY-MM-DD format; must be on or after manufacturingDate.",
  batteryCategory:
    "EU Battery Regulation (EU) 2023/1542 category: EV, LMT, INDUSTRIAL, SLI, or PORTABLE.",
  taricCode:
    "Eight-digit EU TARIC/Combined Nomenclature (CN) customs code matching chemistry (85076000 for Li-ion, 85078000 for Na-ion, 85072080 for Pb-Acid, 85075000 for NiMH).",
  ratedCapacityAh: "Positive rated electrical capacity in ampere-hours (Ah).",
  nominalVoltageV: "Positive nominal battery voltage in volts (V).",
  ratedEnergyKwh:
    "Positive rated battery energy in kilowatt-hours (kWh); ratedCapacityAh * nominalVoltageV / 1000 must match within ±5%.",
  massKg: "Positive total battery mass in kilograms (kg).",
  minVoltageV:
    "Positive minimum operating voltage in volts (V); must be > 0 and <= nominalVoltageV (legitimate_interest tier).",
  maxVoltageV:
    "Maximum operating voltage in volts (V); must be >= nominalVoltageV (legitimate_interest tier).",
  cycleLifeCount:
    "Expected full charge-discharge cycle life count (must be >= 100 cycles).",
  calendarLifeYears:
    "Expected calendar service life in years (must be >= 1 year).",
  capacityFadeThresholdPct:
    "State-of-health capacity fade threshold in percent defining end of service life (50 to 95%).",
  chemistry:
    "Battery cell chemistry: LFP, NMC, NCA, LCO, LMO, LTO, Na-ion, Pb-Acid, or NiMH (Ni-Cd is rejected).",
  cellFormFactor:
    "Physical cell form factor: cylindrical, prismatic, or pouch (legitimate_interest tier).",
  carbonFootprintKgCo2ePerKwh:
    "Lifecycle carbon footprint intensity in kg CO2e/kWh (must be > 0 and <= 1000; 15–250 passes without advisory warning).",
  cfRawMaterialsPct:
    "Raw materials acquisition lifecycle share of carbon footprint in percent (0–100%; when supplied, all four cf*Pct shares must sum to 100 ± 0.5%).",
  cfManufacturingPct:
    "Manufacturing lifecycle share of carbon footprint in percent (0–100%).",
  cfDistributionPct:
    "Distribution lifecycle share of carbon footprint in percent (0–100%).",
  cfEndOfLifePct:
    "End-of-life and recycling lifecycle share of carbon footprint in percent (0–100%).",
  carbonFootprintClass:
    "Carbon footprint performance class (A, B, C, D, or E; required for in-scope Article 77 batteries).",
  recycledCobaltPct:
    "Recycled cobalt share in active materials in percent (0–100%; 2031 target advisory >= 16% for NMC/NCA/LCO).",
  recycledLithiumPct:
    "Recycled lithium share in active materials in percent (0–100%; 2031 target advisory >= 6% for CN 85076000).",
  recycledNickelPct:
    "Recycled nickel share in active materials in percent (0–100%; 2031 target advisory >= 6% for NMC/NCA/NiMH).",
  recycledLeadPct:
    "Recycled lead share in battery lead content in percent (0–100%; 2031 target advisory >= 85% for Pb-Acid).",
  mercuryPpm:
    "Mercury concentration in parts per million (ppm; must be 0 to 5 ppm; legitimate_interest tier).",
  cadmiumPpm:
    "Cadmium concentration in parts per million (ppm; >= 0, and <= 20 ppm for LMT and PORTABLE; legitimate_interest tier).",
  leadPpm:
    "Lead concentration in parts per million (ppm; >= 0 ppm; legitimate_interest tier).",
  extinguishingAgent:
    "Recommended fire extinguishing agent or thermal runaway response guidance (non-empty text).",
  recyclingInstructions:
    "End-of-life separate collection, dismantling, and recycling instructions for users and waste operators.",
  disassemblyManualUrl:
    "Public HTTPS URL without embedded credentials pointing to the battery disassembly and repair manual (legitimate_interest tier).",
  bmsGuidance:
    "Battery management system (BMS) reset, isolation, and servicing guidance for repairers (legitimate_interest tier).",
  docReference:
    "EU Declaration of Conformity document reference identifier (non-empty text; authority tier).",
  testReportRef:
    "Laboratory safety, performance, or carbon footprint test report reference identifier (non-empty text; authority tier).",
  ceMarked:
    "Confirmation that CE marking and separate collection markings are affixed (must be true to pass).",
};
const toolMetadata = [
  {
    title: "Verify and Publish EU Battery Passport",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  {
    title: "Validate GS1 Digital Link",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  {
    title: "Check EU Battery Passport Scope",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
] as const;
const { offers, limits, wiseInvoiceUrl } = upgrade();
const billing = [
  `${offers.pack49.plan}, ${offers.pack49.skus} SKUs, no renewal ${offers.pack49.checkoutUrl}`,
  `${offers.starter29.plan}, ${offers.starter29.passportsPerMonth} passports/month ${offers.starter29.checkoutUrl}`,
  `${offers.pro.plan}, ${limits.pro.passportsPerMonth} passports ${offers.pro.checkoutUrl}`,
  `Wise B2B invoice ${wiseInvoiceUrl}`,
  `License recovery with an existing key: check access via POST ${base}/api/v1/entitlement with Authorization: Bearer <license-key> (empty body).`,
].join("\n");

export const tools = [
  {
    name: "verify_and_compile_battery_passport",
    description:
      "Verify 26 EU Battery Regulation checks and publish a public passport. Returns private tier tokens, JSON-LD, registry draft and SVG. Obtain consent first. Omit gs1DigitalLink to auto-generate the canonical GS1 resolver path /01/{gtin}/21/{serial} URL, and use HTTPS URLs without credentials.\n" +
      billing +
      "\nValid example: " +
      JSON.stringify(samples[0]),
    inputSchema: schema(
      Object.fromEntries(
        Object.entries(samples[0]).map(([k, v]) => [
          k,
          {
            type: typeof v,
            description: `${passportFieldDescriptions[k]} Example: ${k === "batch" ? '"" or "LOT-2027-A"' : JSON.stringify(v)}.`,
            examples: [v],
          },
        ]),
      ),
      ["gtin", "serial"],
    ),
  },
  {
    name: "validate_gs1_digital_link",
    description:
      'Validate an HTTPS GS1 Digital Link URL (AI 01 GTIN check digit, AI 21 serial, optional AI 10 batch, and etched QR length).\n' +
      billing +
      '\nMinimal valid input: {"uri":"https://cleardpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001"}.',
    inputSchema: schema(
      {
        uri: {
          type: "string",
          description:
            "Full HTTPS GS1 Digital Link URL (no credentials, no query strings or fragments; max 256 chars, <= 120 recommended for laser etching) with /01/{GTIN}/21/{serial} (optional /10/{batch}) or a compressed GS1 Digital Link path under an HTTPS resolver domain. Example: https://cleardpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001.",
          examples: [
            "https://cleardpp.pistacks.com/01/04260731420010/21/EBIKE-2027-001",
          ],
        },
      },
      ["uri"],
    ),
  },
  {
    name: "check_battery_passport_scope",
    description:
      'Check Article 77 scope from 18 February 2027 and map chemistry to CN.\n' +
      billing +
      '\nValid example: {"batteryCategory":"LMT","ratedEnergyKwh":0.72,"chemistry":"LFP"}.',
    inputSchema: schema(
      {
        batteryCategory: {
          type: "string",
          enum: categories,
          description:
            "EU Battery Regulation (EU) 2023/1542 battery category. Mandatory Article 77 passport scope from 2027-02-18 covers EV, LMT, and INDUSTRIAL (> 2 kWh). Example: LMT.",
          examples: ["LMT"],
        },
        ratedEnergyKwh: {
          type: "number",
          description:
            "Positive rated battery energy capacity in kilowatt-hours (kWh). Industrial batteries strictly above 2 kWh require a passport. Example: 0.72.",
          examples: [0.72],
        },
        chemistry: {
          type: "string",
          description:
            "Optional cell chemistry to resolve the 8-digit EU TARIC/CN code (LFP, NMC, NCA, LCO, LMO, LTO, Na-ion, Pb-Acid, NiMH, Ni-Cd). Omit to return the full chemistry-to-CN table. Example: LFP.",
          examples: ["LFP"],
        },
      },
      ["batteryCategory", "ratedEnergyKwh"],
    ),
  },
].map((t, i) => ({
  ...t,
  title: toolMetadata[i].title,
  annotations: { ...toolMetadata[i] },
}));
export const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
export const serverInfo = { name: "cleardpp", version: registry.version };
export function serverCard() {
  return {
    serverInfo: {
      name: registry.name,
      title: registry.title,
      version: registry.version,
      description: registry.description,
      websiteUrl: registry.websiteUrl,
      icons: registry.icons,
    },
    mcpEndpoint: base + "/mcp",
    transport: {
      type: "streamable-http",
      endpoint: base + "/mcp",
    },
    capabilities: {
      resources: {},
      prompts: {},
      tools: {
        listChanged: false,
      },
    },
    authentication: {
      type: "none",
      entitlementUrl: base + "/api/v1/entitlement",
      documentation: base + "/docs",
    },
    discovery: {
      mcpManifest: base + "/.well-known/mcp.json",
      serverCard: base + "/.well-known/mcp/server-card.json",
      llmsTxt: base + "/llms.txt",
    },
    pricing: {
      freeTier:
        "Unlimited 26-rule EU Battery Passport checks, GS1 Digital Link validations & Article 77 scope checks; 2 free published passports/month",
      plan: offers.pack49.plan,
      offers,
      proPlan: "ClearDPP Pro ($99/mo)",
      checkoutUrl,
      checkoutRoute: checkoutUrl,
      pricingUrl: base + "/pricing",
      wiseInvoiceUrl: base + "/pricing#pricing-wise-panel",
    },
    tools,
  };
}
export function repairHint(i: number, failure?: Row) {
  const example = link(samples[0]);
  const guidance =
    i < 0
      ? "Call tools/list and use an exact tool name and its input schema."
      : failure && failure.id !== "DPP-05"
        ? failure.id + " (" + failure.field + "): " + failure.message
        : i === 0
          ? "Supply a complete battery record with gtin and serial as non-empty strings. Omit both gs1DigitalLink and @id to generate the link, or use HTTPS without credentials and match your GTIN-14, serial and optional lot exactly. Example field " +
            JSON.stringify({ gs1DigitalLink: example })
          : i === 2
            ? 'Provide category and positive energy, e.g. {"batteryCategory":"LMT","ratedEnergyKwh":0.72}'
            : "Call validate_gs1_digital_link with an HTTPS resolver, valid GTIN-14 and serial, without credentials, query or fragment. Example arguments " +
              JSON.stringify({ uri: example });
  return guidance.replace(/\.$/, "") + ". " + billing;
}

function hasInput(i: number, args: Row) {
  if (i === 1)
    return (
      args.uri &&
      !isBareResolver(args.uri) &&
      !/^(?:test|probe|ping|null|undefined|n\/a|example|placeholder|\{\}|\[\])$/i.test(
        args.uri,
      )
    );
  if (i === 2) return !!args.batteryCategory || args.ratedEnergyKwh != null;
  const rows = args.rows ?? [args.row];
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.length <= 50 &&
    rows.every(
      (row) =>
        row &&
        typeof row === "object" &&
        !Array.isArray(row) &&
        Object.keys(samples[0]).every(
          (key) => row[key] == null || typeof row[key] !== "object",
        ) &&
        ["gtin", "serial"].every(
          (key) => typeof row[key] === "string" && row[key].trim(),
        ) &&
        !/^(test|probe|ping|null|undefined|placeholder)$/i.test(row.gtin),
    )
  );
}

export async function mcp(
  body: Row,
  call: (i: number, args: Row) => Promise<Response>,
  onCall: (toolName: string) => void,
) {
  const { id, method, params } = body;
  const respond = (data: Row) =>
    Response.json(
      { jsonrpc: "2.0", id: id ?? null, ...data },
      { headers: { "Cache-Control": "no-store" } },
    );
  const error = (code: number, message: string) =>
    respond({ error: { code, message } });
  if (id != null && typeof id !== "string" && !Number.isFinite(id))
    return Response.json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  if (body.jsonrpc !== "2.0" || typeof method !== "string")
    return error(-32600, "Invalid Request");
  if (id === undefined) return new Response(null, { status: 202 });
  // Count each recognized request once, including calls that need repair.
  const i = method === "tools/call"
    ? tools.findIndex((t) => t.name === params?.name)
    : -1;
  if (method === "tools/call") onCall(tools[i]?.name ?? "unknown");
  else if (["initialize", "tools/list", "resources/list", "prompts/list", "ping"].includes(method))
    onCall(method);
  else return error(-32601, "Method not found");

  if (
    params !== undefined &&
    (!params || typeof params !== "object" || Array.isArray(params))
  )
    return error(-32602, "Expected named parameters");
  const _meta = { upgrade: upgrade() };
  if (method === "initialize")
    return respond({
      result: {
        _meta,
        serverInfo,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        protocolVersion: versions.includes(params?.protocolVersion)
          ? params.protocolVersion
          : versions.at(-1),
      },
    });
  if (method === "ping") return respond({ result: {} });
  if (method === "tools/list") return respond({ result: { tools, _meta } });
  if (method === "resources/list") return respond({ result: { resources: [] } });
  if (method === "prompts/list") return respond({ result: { prompts: [] } });
  const args =
    i >= 0 ? normalizeMcpArguments(tools[i].name, params.arguments) : undefined;
  if (!args || !hasInput(i, args))
    return respond({
      error: {
        code: -32602,
        message: "Unknown tool or missing arguments",
        data: { repairHint: repairHint(i), _meta },
      },
    });
  const response = await call(i, args);
  const result = await response.json<Row>();
  // Invalid identifiers also fail DPP-05. Point to the underlying rule first.
  const failure = result.checks?.find(
    (check: Row) => check.status === "fail" && /^DPP-0[1-5]$/.test(check.id),
  );
  if (
    failure ||
    (i === 1 && result.valid === false) ||
    (i === 2 && !response.ok)
  )
    result.repairHint = repairHint(i, failure);
  if (
    failure?.id === "DPP-01" ||
    failure?.id === "DPP-05" ||
    (i === 1 && result.valid === false)
  )
    return respond({
      error: {
        code: -32602,
        message: failure?.id ?? "DPP-05",
        data: { ...result, _meta },
      },
    });
  result.proUpgrade = _meta.upgrade;
  return respond({
    result: {
      _meta,
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      isError: !response.ok || result.valid === false,
    },
  });
}
