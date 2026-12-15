import { proUpgrade } from "./pro";
import { samples, type Row } from "./samples";
import { categories } from "./verifier";
const schema = (properties: Row, required: string[]) => ({
  type: "object",
  properties,
  required,
});
export const tools = [
  {
    name: "verify_and_compile_battery_passport",
    description:
      "Verify 26 checks and publish a public passport. Returns private tier tokens, JSON-LD, registry draft and SVG. Obtain consent first.",
    inputSchema: schema(
      Object.fromEntries(
        Object.entries(samples[0]).map(([k, v]) => [
          k,
          { type: typeof v, examples: [v] },
        ]),
      ),
      ["gtin", "serial"],
    ),
  },
  {
    name: "validate_gs1_digital_link",
    description:
      "Validate GS1 AI syntax, GTIN check digit and etched QR length.",
    inputSchema: schema({ uri: { type: "string" } }, ["uri"]),
  },
  {
    name: "check_battery_passport_scope",
    description:
      "Check Article 77 scope from 18 February 2027 and map chemistry to CN.",
    inputSchema: schema(
      {
        batteryCategory: { type: "string", enum: categories },
        ratedEnergyKwh: { type: "number" },
        chemistry: { type: "string" },
      },
      ["batteryCategory", "ratedEnergyKwh"],
    ),
  },
].map((t, i) => ({
  ...t,
  annotations: {
    readOnlyHint: i !== 0,
    idempotentHint: i !== 0,
    openWorldHint: i === 0,
    destructiveHint: false,
  },
}));
export const versions = ["2025-03-26", "2025-06-18", "2025-11-25"];
export const serverInfo = { name: "cleardpp", version: "1.0.1" };
export async function mcp(
  body: Row,
  call: (i: number, args: Row) => Promise<Response>,
  checkout?: string,
) {
  const { id, method, params } = body;
  const respond = (data: Row) =>
    Response.json(
      { jsonrpc: "2.0", id: id ?? null, ...data },
      { headers: { "Cache-Control": "no-store" } },
    );
  const error = (code: number, message: string) =>
    respond({ error: { code, message } });
  if (body.jsonrpc !== "2.0" || typeof method !== "string")
    return error(-32600, "Invalid Request");
  if (id === undefined) return new Response(null, { status: 202 });
  if (method === "initialize")
    return respond({
      result: {
        serverInfo,
        capabilities: { tools: {} },
        protocolVersion: versions.includes(params?.protocolVersion)
          ? params.protocolVersion
          : versions.at(-1),
      },
    });
  if (method === "ping") return respond({ result: {} });
  if (method === "tools/list") return respond({ result: { tools } });
  if (method !== "tools/call") return error(-32601, "Method not found");
  const i = tools.findIndex((t) => t.name === params?.name);
  if (i < 0 || !params.arguments || typeof params.arguments !== "object")
    return error(-32602, "Unknown tool or missing arguments");
  const response = await call(i, params.arguments);
  const result = await response.json<Row>();
  result.proUpgrade = proUpgrade(checkout);
  return respond({
    result: {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      isError: !response.ok || result.valid === false,
    },
  });
}
