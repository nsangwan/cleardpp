import { base } from "./compiler";

export const checkoutUrl = base + "/checkout/pro";
export const BILLING_CURRENCIES = ["EUR", "GBP", "USD", "CAD"] as const;
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

export function validatePolarCheckoutUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "buy.polar.sh" ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname.length <= 1
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function getPublicConfig(env: { POLAR_CHECKOUT_URL?: unknown }) {
  const proCheckoutUrl = validatePolarCheckoutUrl(env.POLAR_CHECKOUT_URL);
  return {
    ok: true as const,
    checkout: {
      pro: proCheckoutUrl ? checkoutUrl : null,
    },
    currencies: [...BILLING_CURRENCIES],
    billing: {
      monthlyUsd: 99,
      currencies: [...BILLING_CURRENCIES],
      wiseInvoiceAvailable: true,
    },
  };
}

export function proUpgrade() {
  const mcpEndpoint = base + "/mcp";
  return {
    plan: "ClearDPP Pro ($99/mo)",
    pricing: { monthlyUsd: 99 },
    limits: {
      free: { passportsPerMonth: 2, aiExtractionsPerMonth: 2 },
      pro: {
        passportsPerMonth: "unlimited",
        packsPerRequest: 50,
        aiExtractionsPerMonth: 100,
      },
    },
    checkoutRoute: checkoutUrl,
    wiseInvoiceUrl: base + "/pricing#pricing-wise-panel",
    wiseIntakeUrl: base + "/api/v1/lead",
    deliverables: [
      "Unlimited published EU Battery Passports with hosted GS1 Digital Link resolution at /01/:gtin/21/:serial",
      "Bulk CSV/JSON compilation for up to 50 packs per request and 100 Workers AI datasheet extractions per month",
      "Unlimited Bearer-authenticated compilations via hosted Streamable HTTP MCP at " +
        mcpEndpoint,
    ],
    mcpEndpoint,
    checkoutUrl,
  };
}
