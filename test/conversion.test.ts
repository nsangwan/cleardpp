import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { resetFallbackRateLimitsForTests } from "../src/conversion";
import {
  BILLING_CURRENCIES,
  getPublicConfig,
  validatePolarCheckoutUrl,
} from "../src/pro";
import { page } from "../src/pages";

const BASE = "https://dpp.pistacks.com";

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return Object.assign(Object.create(Object.getPrototypeOf(env)), env, {
    INTAKE_LIMIT: undefined,
    INTENT_LIMIT: undefined,
    INTAKE_EMAIL: {
      send: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
  });
}

async function runWithOpsCapture(
  request: Request,
  testEnv: Env,
): Promise<{ response: Response; opsEvents: Array<Record<string, unknown>> }> {
  const opsEvents: Array<Record<string, unknown>> = [];
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://ops.pistacks.com/v1/ingest" && init?.method === "POST") {
        opsEvents.push(JSON.parse(String(init.body)));
      }
      return new Response(null, { status: 204 });
    });
  try {
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);
    return { response, opsEvents };
  } finally {
    fetchSpy.mockRestore();
  }
}

beforeEach(() => {
  resetFallbackRateLimitsForTests();
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/v1/config", () => {
  it("returns validated live Polar checkout URL and Wise B2B currencies", async () => {
    const testEnv = makeEnv();
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${BASE}/api/v1/config`, { method: "GET" }),
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      checkout: {
        pack49: null,
        starter29: null,
        pro: "https://cleardpp.pistacks.com/checkout/pro",
      },
      currencies: ["EUR", "GBP", "USD", "CAD"],
      billing: {
        offers: expect.objectContaining({
          pack49: expect.objectContaining({oneTimeUsd:49, skus:25, autoRenew:false}),
          starter29: expect.objectContaining({monthlyUsd:29}),
          pro: expect.objectContaining({monthlyUsd:99}),
        }),
        monthlyUsd: 99,
        currencies: ["EUR", "GBP", "USD", "CAD"],
        wiseInvoiceAvailable: true,
      },
    });
  });

  it("returns null checkout URL when POLAR_CHECKOUT_URL is invalid", () => {
    for (const bad of [
      "",
      "http://buy.polar.sh/polar_cl_test",
      "https://evil.example/polar_cl_test",
      "https://buy.polar.sh/",
      "https://user:pass@buy.polar.sh/polar_cl_test",
      "https://buy.polar.sh:8443/polar_cl_test",
      "not-a-url",
      null,
      undefined,
    ]) {
      expect(validatePolarCheckoutUrl(bad)).toBeNull();
      expect(getPublicConfig({ POLAR_CHECKOUT_URL: bad }).checkout.pro).toBeNull();
    }
    expect(BILLING_CURRENCIES).toEqual(["EUR", "GBP", "USD", "CAD"]);
  });

  it("rejects POST /api/v1/config with 405", async () => {
    const testEnv = makeEnv();
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${BASE}/api/v1/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(405);
  });
});

describe("POST /api/v1/intent", () => {
  it("accepts legacy intent without counting a checkout redirect", async () => {
    const testEnv = makeEnv();
    const req = new Request(`${BASE}/api/v1/intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.10",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({
        action: "upgrade_click",
        tier: "pro",
        source: "post_export_pro",
        currency: "EUR",
      }),
    });
    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      action: "upgrade_click",
      recorded: false,
    });
    expect(opsEvents).toHaveLength(0);
  });

  it("skips telemetry when X-PiStack-Internal: 1 is present", async () => {
    const testEnv = makeEnv();
    const req = new Request(`${BASE}/api/v1/intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.11",
        "X-PiStack-Internal": "1",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({ action: "upgrade_click", tier: "pro" }),
    });
    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      action: "upgrade_click",
      recorded: false,
    });
    expect(opsEvents).toHaveLength(0);
  });

  it("rejects invalid payloads, wrong method, and cross-origin requests", async () => {
    const testEnv = makeEnv();
    const ctx = createExecutionContext();

    const getRes = await worker.fetch(
      new Request(`${BASE}/api/v1/intent`, { method: "GET" }),
      testEnv,
      ctx,
    );
    expect(getRes.status).toBe(405);

    const originRes = await worker.fetch(
      new Request(`${BASE}/api/v1/intent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ action: "upgrade_click" }),
      }),
      testEnv,
      ctx,
    );
    expect(originRes.status).toBe(403);

    const badAction = await worker.fetch(
      new Request(`${BASE}/api/v1/intent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.12",
        },
        body: JSON.stringify({ action: "other" }),
      }),
      testEnv,
      ctx,
    );
    expect(badAction.status).toBe(422);

    const badCurrency = await worker.fetch(
      new Request(`${BASE}/api/v1/intent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.12",
        },
        body: JSON.stringify({ action: "upgrade_click", currency: "JPY" }),
      }),
      testEnv,
      ctx,
    );
    expect(badCurrency.status).toBe(422);

    await waitOnExecutionContext(ctx);
  });
});

describe("POST /api/v1/lead", () => {
  it("delivers Wise B2B invoice email and emits lead_intent telemetry on success", async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const testEnv = makeEnv({ INTAKE_EMAIL: { send: sendSpy } });
    const req = new Request(`${BASE}/api/v1/lead`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.20",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({
        email: "compliance@nordicmobility.de",
        company: "Nordic Mobility GmbH",
        plan: "pro",
        currency: "EUR",
        notes: "250 e-bike packs/month, DE VAT ID",
      }),
    });

    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      delivered: true,
      plan: "pro",
      currency: "EUR",
    });
    expect(String(body.referenceId)).toMatch(/^ref_[a-f0-9]{24}$/);
    expect(String(body.mailtoHref)).toContain("mailto:nitin@pistacks.com");
    expect(sendSpy).toHaveBeenCalledOnce();
    expect(sendSpy.mock.calls[0][0]).toMatchObject({
      from: "intake@pistacks.com",
      to: "nitin.sngwn@gmail.com",
      replyTo: "compliance@nordicmobility.de",
    });

    const leadEvents = opsEvents.filter(
      (e) => e.kind === "funnel" && e.stage === "lead_intent",
    );
    expect(leadEvents).toHaveLength(1);
    expect(leadEvents[0]).toMatchObject({
      app: "cleardpp",
      kind: "funnel",
      stage: "lead_intent",
      route: "/api/v1/lead",
    });
  });

  it("silently returns 200 with zero email or telemetry when honeypot is tripped", async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const testEnv = makeEnv({ INTAKE_EMAIL: { send: sendSpy } });
    const req = new Request(`${BASE}/api/v1/lead`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.21",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({
        email: "bot@spam.example",
        company: "Spam Co",
        currency: "USD",
        website: "https://spam.example",
      }),
    });

    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, delivered: false });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(opsEvents).toHaveLength(0);
  });

  it("enforces rate limiting and returns 429 after 5 requests per minute", async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const testEnv = makeEnv({ INTAKE_EMAIL: { send: sendSpy } });
    const ip = "198.51.100.22";

    for (let i = 0; i < 5; i++) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${BASE}/api/v1/lead`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify({
            email: `buyer${i}@importer.eu`,
            company: "Importer GmbH",
            currency: "GBP",
          }),
        }),
        testEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
    }

    const ctx = createExecutionContext();
    const blocked = await worker.fetch(
      new Request(`${BASE}/api/v1/lead`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({
          email: "buyer6@importer.eu",
          company: "Importer GmbH",
          currency: "GBP",
        }),
      }),
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(blocked.status).toBe(429);
    expect(sendSpy).toHaveBeenCalledTimes(5);
  });

  it("returns 503 and does NOT emit lead_intent when email delivery fails", async () => {
    const sendSpy = vi.fn().mockRejectedValue(new Error("SMTP unreachable"));
    const testEnv = makeEnv({ INTAKE_EMAIL: { send: sendSpy } });
    const req = new Request(`${BASE}/api/v1/lead`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.23",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({
        email: "ops@bess-uk.co.uk",
        company: "BESS UK Ltd",
        plan: "enterprise",
        currency: "GBP",
      }),
    });

    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: false,
      delivered: false,
      plan: "enterprise",
      currency: "GBP",
    });
    expect(String(body.mailtoHref)).toContain("mailto:nitin@pistacks.com");
    expect(
      opsEvents.filter((e) => e.kind === "funnel" && e.stage === "lead_intent"),
    ).toHaveLength(0);
    expect(
      opsEvents.filter(
        (e) => e.kind === "error" && e.errorName === "LeadEmailDeliveryError",
      ),
    ).toHaveLength(1);
  });

  it("returns 503 and does NOT emit lead_intent when INTAKE_EMAIL binding is missing", async () => {
    const testEnv = makeEnv({ INTAKE_EMAIL: undefined });
    const req = new Request(`${BASE}/api/v1/lead`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.24",
        "x-ops-capture": "1",
      },
      body: JSON.stringify({
        email: "finance@evpack.ca",
        company: "EV Pack Canada Inc",
        currency: "CAD",
      }),
    });

    const { response, opsEvents } = await runWithOpsCapture(req, testEnv);
    expect(response.status).toBe(503);
    expect(
      opsEvents.filter((e) => e.kind === "funnel" && e.stage === "lead_intent"),
    ).toHaveLength(0);
  });

  it("rejects non-JSON, invalid fields, and oversized payloads", async () => {
    const testEnv = makeEnv();
    const ctx = createExecutionContext();

    const wrongType = await worker.fetch(
      new Request(`${BASE}/api/v1/lead`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "CF-Connecting-IP": "198.51.100.25",
        },
        body: "hello",
      }),
      testEnv,
      ctx,
    );
    expect(wrongType.status).toBe(415);

    const badEmail = await worker.fetch(
      new Request(`${BASE}/api/v1/lead`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.25",
        },
        body: JSON.stringify({
          email: "not-an-email",
          company: "Importer GmbH",
          currency: "EUR",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(badEmail.status).toBe(422);

    const oversized = await worker.fetch(
      new Request(`${BASE}/api/v1/lead`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.26",
        },
        body: JSON.stringify({
          email: "ops@importer.eu",
          company: "Importer GmbH",
          notes: "x".repeat(17_000),
        }),
      }),
      testEnv,
      ctx,
    );
    expect(oversized.status).toBe(413);

    await waitOnExecutionContext(ctx);
  });
});

describe("Frontend conversion UI markers", () => {
  it("renders ?checkout=success banner and Wise B2B invoice intake on workbench and pricing pages", () => {
    for (const route of ["/", "/pricing", "/eu-battery-passport-qr-checker"]) {
      const html = page(route, true);
      expect(html).toContain('id="checkout-success-banner"');
      expect(html).toContain("Activate ClearDPP");
      expect(html).toContain('id="checkout-success-dismiss"');
      expect(html).toContain('data-wise-form="1"');
      expect(html).toContain('name="website"');
      for (const ccy of BILLING_CURRENCIES) {
        expect(html).toContain(`<option value="${ccy}">${ccy}</option>`);
      }
      expect(html).toContain('href="/checkout/pro"');
    }
  });
});

describe("optional check summary", () => {
  const payload = { mode: "single", email: "test@example.com", passed: 23, total: 26 };
  function request(data: unknown, origin = BASE) {
    return new Request(BASE + "/api/v1/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(data),
    });
  }

  it("sends only score and reply address to intake and handles delivery failure", async () => {
    const send = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error());
    const bindings = makeEnv({ INTAKE_EMAIL: { send } });
    const { response } = await runWithOpsCapture(request({ ...payload, serial: "private-id" }), bindings);
    expect(response.status).toBe(202);
    expect(send.mock.calls[0][0]).toMatchObject({
      replyTo: payload.email,
      text: expect.stringContaining("23 of 26 rules passed"),
    });
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-id");
    expect((await runWithOpsCapture(request(payload), bindings)).response.status).toBe(503);
  });

  it("rejects invalid, cross-origin and rate-limited submissions before delivery", async () => {
    const bindings = makeEnv();
    for (const data of [{ email: "a@b.co\nBcc: e@e.co" }, { passed: 27 }, { mode: "unknown" }]) {
      expect((await runWithOpsCapture(request({ ...payload, ...data }), bindings)).response.status).toBe(422);
    }
    expect((await runWithOpsCapture(request(payload, "https://other.example"), bindings)).response.status).toBe(403);
    const denied = { limit: async () => ({ success: false }) };
    expect((await runWithOpsCapture(request(payload), makeEnv({ INTAKE_LIMIT: denied, INTAKE_EMAIL: bindings.INTAKE_EMAIL }))).response.status).toBe(429);
    expect(bindings.INTAKE_EMAIL.send).not.toHaveBeenCalled();
  });

  it("keeps proof after the workbench and the pack directly after the diagnostic", () => {
    const home = page("/", true);
    expect(home.indexOf('class="proof"')).toBeGreaterThan(home.indexOf('id="workbench"'));
    expect(home).toMatch(/id="diagnosis"[\s\S]*id="pro-result"[\s\S]*id="capture-single"/);
    expect(home.match(/href="\/01\//g)).toHaveLength(2);
    expect(page("/security", true)).toContain("W-8BEN-E");
  });
});
