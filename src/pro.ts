import { base } from "./compiler";

export const checkoutHosts = new Set(["cleardpp.pistacks.com", "dpp.pistacks.com", "dpp.preps.in"]);
export const checkoutUrl = base + "/checkout/pack49";
export const offers = {
  pack49: {
    plan: "EU Battery Passport Readiness Pack ($49 one-time)",
    checkoutUrl,
    oneTimeUsd: 49,
    skus: 25,
    autoRenew: false,
  },
  starter29: {
    plan: "Starter ($29/mo)",
    checkoutUrl: base + "/checkout/starter29",
    monthlyUsd: 29,
    passportsPerMonth: 25,
  },
  pro: {
    plan: "ClearDPP Pro ($99/mo)",
    checkoutUrl: base + "/checkout/pro",
    monthlyUsd: 99,
  },
};
export type Tier = keyof typeof offers;
type CheckoutEnv = {
  POLAR_CHECKOUT_URL?: unknown;
  POLAR_PACK49_CHECKOUT_URL?: unknown;
  POLAR_STARTER29_CHECKOUT_URL?: unknown;
};
export function checkoutLocation(env: CheckoutEnv, tier: Tier) {
  const urls = {
    pack49: validatePolarCheckoutUrl(env.POLAR_PACK49_CHECKOUT_URL),
    starter29: validatePolarCheckoutUrl(env.POLAR_STARTER29_CHECKOUT_URL),
    pro: validatePolarCheckoutUrl(env.POLAR_CHECKOUT_URL),
  };
  const target = urls[tier];
  if (
    !target ||
    (tier !== "pro" &&
      Object.values(urls).filter(
        (url) => url && new URL(url).pathname === new URL(target).pathname,
      ).length > 1)
  )
    return null;
  return target;
}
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

export function getPublicConfig(env: CheckoutEnv) {
  return {
    ok: true as const,
    checkout: Object.fromEntries(
      (Object.keys(offers) as Tier[]).map((tier) => [
        tier,
        checkoutLocation(env, tier) ? offers[tier].checkoutUrl : null,
      ]),
    ),
    currencies: [...BILLING_CURRENCIES],
    billing: {
      offers,
      monthlyUsd: 99,
      currencies: [...BILLING_CURRENCIES],
      wiseInvoiceAvailable: true,
    },
  };
}

export function upgrade() {
  return {
    plan: offers.pack49.plan,
    pricing: { oneTimeUsd: 49, autoRenew: false },
    offers,
    limits: {
      free: { passportsPerMonth: 2, aiExtractionsPerMonth: 2 },
      pack49: { skus: 25, autoRenew: false },
      starter29: { passportsPerMonth: 25 },
      pro: {
        passportsPerMonth: "unlimited",
        packsPerRequest: 50,
        aiExtractionsPerMonth: 100,
      },
    },
    checkoutRoute: checkoutUrl,
    checkoutUrl,
    wiseInvoiceUrl: base + "/pricing#pricing-wise-panel",
    wiseIntakeUrl: base + "/api/v1/lead",
    deliverables: [
      "25 SKUs with zero auto-renewal for 18 February 2027",
      "JSON-LD, GS1 Digital Link URI and Annex XIII check export",
    ],
    mcpEndpoint: base + "/mcp",
  };
}
