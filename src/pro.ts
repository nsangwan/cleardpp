import { base } from "./compiler";

export function proUpgrade(checkout?: string) {
  const mcpEndpoint = base + "/mcp";
  return {
    plan: "ClearDPP Pro ($99/mo)",
    deliverables: [
      "Unlimited published EU Battery Passports with hosted GS1 Digital Link resolution at /01/:gtin/21/:serial",
      "Bulk CSV/JSON compilation for up to 50 packs per request and 100 Workers AI datasheet extractions per month",
      "Unlimited Bearer-authenticated compilations via hosted Streamable HTTP MCP at " +
        mcpEndpoint,
    ],
    mcpEndpoint,
    checkoutUrl: checkout?.trim() || base + "/pricing",
  };
}
