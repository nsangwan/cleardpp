import { samples } from "../src/samples";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  createExecutionContext,
  runInDurableObject,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker from "../src/index";

const url = "https://cleardpp.pistacks.com/api/webhooks/polar";
const key = randomBytes(24).toString("hex");
const bindings = { ...env, POLAR_WEBHOOK_SECRET: key };
const send = (
  body: string,
  headers: Record<string, string> = {},
  config: Env = bindings,
) =>
  worker.fetch(
    new Request(url, { method: "POST", headers, body }),
    config,
    createExecutionContext(),
  );
function signed(body: string, delta = 0, signingKey = key) {
  const time = Math.floor(Date.now() / 1000) + delta;
  const signature = createHmac("sha256", signingKey)
    .update("msg." + time + ".")
    .update(body)
    .digest("base64");
  return {
    "webhook-id": "msg",
    "webhook-timestamp": String(time),
    "webhook-signature": "v1,invalid v1," + signature,
  };
}
it.each(["GET", "HEAD"])("returns 405 on %s", async (method) => {
  const response = await worker.fetch(
    new Request(url, { method }),
    env,
    createExecutionContext(),
  );
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("POST");
});
it("rejects unsigned, unconfigured, altered, stale and future deliveries", async () => {
  const body = '{"type":"order.paid"}';
  expect((await send(body)).status).toBe(401);
  expect((await send(body, signed(body), env)).status).toBe(401);
  expect((await send(body + " ", signed(body))).status).toBe(401);
  for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"])
    expect((await send(body, { ...signed(body), [name]: "" })).status).toBe(
      401,
    );
  for (const delta of [-301, 302])
    expect((await send(body, signed(body, delta))).status).toBe(401);
});
it("limits actual bytes even without content length", async () => {
  const request = new Request(url, {
    method: "POST",
    body: new Response("é".repeat(131073)).body,
  });
  expect(request.headers.has("content-length")).toBe(false);
  expect(
    (await worker.fetch(request, env, createExecutionContext())).status,
  ).toBe(413);
  expect((await send(" ".repeat(262145))).status).toBe(413);
  expect((await send(" ".repeat(262144))).status).toBe(401);
});
it("accepts raw Polar and whsec_ keys on byte-exact UTF-8 payloads", async () => {
  const body = ' { "type": "order.paid", "note": "€" }\n';
  for (const [secret, signingKey] of [
    [key + "€", key + "€"],
    ["whsec_" + btoa(key), key],
    ["whsec_" + btoa(key), "whsec_" + btoa(key)],
  ]) {
    const config = { ...env, POLAR_WEBHOOK_SECRET: secret };
    expect((await send(body, signed(body, 0, signingKey), config)).status).toBe(
      200,
    );
  }
});
async function deliverGrant(
  license: string,
  second: number | string,
  revoked: boolean,
  org: string = env.POLAR_ORGANIZATION_ID,
) {
  const body = JSON.stringify({
    type: revoked ? "benefit_grant.revoked" : "benefit_grant.created",
    timestamp:
      typeof second === "string"
        ? second
        : new Date(second * 1000).toISOString(),
    data: {
      benefit_id: env.POLAR_BENEFIT_ID,
      benefit: { organization_id: org },
      properties: { license_key_id: license },
      is_granted: !revoked,
      is_revoked: revoked,
    },
  });
  expect((await send(body, signed(body))).status).toBe(200);
}

it.each([true, false])(
  "orders sub-millisecond grants and exact ties (revocation first %s)",
  async (revocationFirst) => {
    const licenses = env.DPP_DO.getByName("polar-licenses");
    for (const [early, late, tied] of [
      ["00:00:00.000100Z", "00:00:00.000900Z", false],
      ["00:00:00.123456788Z", "00:00:00.123456789Z", false],
      ["00:00:00.000100Z", "01:00:00.000100000+01:00", true],
    ] as const) {
      const id = String(revocationFirst) + late;
      for (const revoked of [revocationFirst, !revocationFirst]) {
        await deliverGrant(
          id,
          "2026-01-01T" + (revoked ? early : late),
          revoked,
        );
        expect(await licenses.revoked(id)).toBe(
          revoked === revocationFirst ? revoked : tied,
        );
      }
    }
  },
);

it("scopes license grants, ignores retries and checks revocations after Polar validation", async () => {
  const license = "test-license";
  const deliver = deliverGrant.bind(null, license);
  const remote = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      id: license,
      organization_id: env.POLAR_ORGANIZATION_ID,
      benefit_id: env.POLAR_BENEFIT_ID,
      status: "granted",
    }),
  );
  async function pro() {
    const request = new Request("https://unit.test/api/license", {
      method: "POST",
      headers: {
        Authorization: "Bearer unit-test",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    return (
      await worker.fetch(request, bindings, createExecutionContext())
    ).json();
  }
  try {
    await deliver(1, false);
    await deliver(4, true, "other");
    remote.mockImplementationOnce(async (input, init) => {
      // Construct the request in workerd so the stub exercises runtime options.
      const request = new Request(input, init);
      expect(request.redirect).toBe("manual");
      return new Response(null, { status: 307 });
    });
    expect(await pro()).toEqual({ pro: false });
    expect(await pro()).toEqual({ pro: true });
    await deliver(2, true);
    await deliver(2, true);
    await deliver(1, false);
    expect(await pro()).toEqual({ pro: false });
    await deliver(3, false);
    expect(await pro()).toEqual({ pro: true });
    remote.mockImplementation(async () => new Response(null, { status: 403 }));
    expect(await pro()).toEqual({ pro: false });
  } finally {
    remote.mockRestore();
  }
});

it.each(["subscription_id", "order_id"])(
  "consumes signed %s refunds and deduplicates paid events",
  async (source) => {
    const license = "license-" + source;
    const events: unknown[] = [];
    const remote = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (target, init) => {
        if (String(target).startsWith("https://api.polar.sh/"))
          return Response.json({
            id: license,
            status: "granted",
            organization_id: env.POLAR_ORGANIZATION_ID,
            benefit_id: env.POLAR_BENEFIT_ID,
            customer: { email: "private@example.com" },
          });
        events.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      });
    const order = {
      id: "order-" + source,
      subscription_id: source === "subscription_id" ? "subscription" : null,
      created_at: "2026-10-01T00:00:00Z",
      product_id: env.POLAR_PRODUCT_ID,
      product: { organization_id: env.POLAR_ORGANIZATION_ID },
      paid: true,
      status: "paid",
      total_amount: 9900,
      billing_reason: "subscription_create",
    };
    async function deliver(type: string, data: unknown) {
      const body = JSON.stringify({
        type,
        data,
        timestamp: new Date().toISOString(),
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(url, {
          method: "POST",
          body,
          headers: {
            ...signed(body),
            "x-ops-capture": "1",
            "User-Agent": "PolarBot",
          },
        }),
        bindings,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
    }
    async function request(path: string, data: unknown = {}) {
      return worker.fetch(
        new Request("https://unit.test" + path, {
          method: "POST",
          body: JSON.stringify(data),
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer license",
          },
        }),
        bindings,
        createExecutionContext(),
      );
    }
    const rows = (prefix: string) =>
      [1, 2].map((n) => ({ ...samples[0], serial: prefix + source + n }));
    const call = (prefix: string) =>
      request("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "verify_and_compile_battery_passport",
          arguments: { rows: rows(prefix) },
        },
      }).then((r) => r.json());
    try {
      await deliver("order.paid", { ...order, product_id: "other" });
      expect(events).toEqual([]);
      await Promise.all([
        deliver("order.paid", order),
        deliver("order.paid", order),
      ]);
      await deliver("benefit_grant.created", {
        [source]: order.subscription_id ?? order.id,
        benefit_id: env.POLAR_BENEFIT_ID,
        benefit: { organization_id: env.POLAR_ORGANIZATION_ID },
        properties: { license_key_id: license },
        is_granted: true,
        is_revoked: false,
      });
      const lookup = () => request("/api/v1/entitlement").then((r) => r.json());
      expect(await lookup()).toEqual({ pro: true });
      expect((await request("/api/compile", { rows: rows("A") })).status).toBe(
        200,
      );
      expect(await call("B")).toMatchObject({ result: { isError: false } });
      await deliver("order.refunded", {
        ...order,
        status: "partially_refunded",
      });
      expect(await lookup()).toEqual({ pro: true });
      await deliver("order.refunded", { ...order, status: "refunded" });
      await deliver("order.paid", order);
      expect(await lookup()).toEqual({ pro: false });
      expect((await request("/api/compile", { rows: rows("C") })).status).toBe(
        402,
      );
      expect(await call("D")).toMatchObject({
        result: {
          isError: true,
          structuredContent: { error: expect.stringContaining("$49 one-time") },
        },
      });
      if (order.subscription_id) {
        await deliver("order.paid", {
          ...order,
          id: "renewal",
          created_at: "2026-11-01T00:00:00Z",
          billing_reason: "subscription_cycle",
        });
        await deliver("order.refunded", { ...order, status: "refunded" });
        expect(await lookup()).toEqual({ pro: true });
      }
      expect(events).toEqual([
        {
          app: "cleardpp",
          kind: "funnel",
          stage: "checkout_paid",
          order_id: createHash("sha256").update(order.id).digest("hex"),
          totalAmountCents: 9900,
          isBot: false,
          route: "/api/webhooks/polar",
          context: "pro",
        },
      ]);
    } finally {
      remote.mockRestore();
    }
  },
);

it("links pre-migration licenses on replay without undoing newer revocations", async () => {
  const db = env.DPP_DO.getByName("polar-licenses");
  await db.recordLicense("legacy", 10, false);
  await db.recordOrder("old-order", undefined, 1, true);
  await db.recordLicense("legacy", 10, false, 0, "old-order");
  expect(await db.revoked("legacy")).toBe(true);
  await db.recordLicense("disabled", 20, true);
  await db.recordLicense("disabled", 10, false, 0, "another-order");
  expect(await db.revoked("disabled")).toBe(true);
});

it("recovers a pending payment once after an interrupted delivery", async () => {
  const ledger = env.DPP_DO.getByName("retry-test");
  expect(await ledger.recordOrder("retry", undefined, 1, false, 9900)).toBe(
    true,
  );
  expect(await ledger.recordOrder("retry", undefined, 1, false, 9900)).toBe(
    false,
  );
  await runInDurableObject(ledger, (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE state SET v=json_set(v, '$.retryAfter', 0) WHERE k='paid:retry'",

    );
  });
  const remote = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  try {
    expect(await runDurableObjectAlarm(ledger)).toBe(true);
    expect(await runDurableObjectAlarm(ledger)).toBe(true);
    await runDurableObjectAlarm(ledger);
    expect(remote).toHaveBeenCalledTimes(2);
    for (const [, init] of remote.mock.calls) {
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(
        "cleardpp:checkout_paid:" + createHash("sha256").update("retry").digest("hex"),
      );
      expect(JSON.parse(String(init?.body))).toMatchObject({ isBot: false, totalAmountCents: 9900 });
    }
    expect(await ledger.recordOrder("retry", undefined, 1, false, 9900)).toBe(
      false,
    );
  } finally {
    remote.mockRestore();
  }
});

it("commits the order on Ops failure and serializes webhook and alarm retries", async () => {
  const ledger = env.DPP_DO.getByName("polar-licenses");
  const body = JSON.stringify({
    type: "order.paid",
    data: {
      id: "ops-retry",
      product_id: env.POLAR_PRODUCT_ID,
      product: { organization_id: env.POLAR_ORGANIZATION_ID },
      created_at: new Date().toISOString(),
      billing_reason: "purchase",
      total_amount: 9900,
      status: "paid",
      paid: true,
    },
  });
  const retry = () =>
    send(body, {
      ...signed(body),
      "webhook-api-version": "2026-10",
      "x-ops-capture": "1",
    });
  const remote = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  try {
    expect((await retry()).status).toBe(503);
    await runInDurableObject(ledger, (_, state) => {
      const sql = state.storage.sql;
      expect(
        sql.exec("SELECT v FROM state WHERE k='order:ops-retry'").one().v,
      ).toBe(JSON.stringify({ refunded: false, tier: "pro" }));
      sql.exec(
        "UPDATE state SET v=json_set(v, '$.retryAfter', 0) WHERE k='paid:ops-retry'",

      );
    });
    const [first, second] = await Promise.all([
      retry(),
      retry(),
      runDurableObjectAlarm(ledger),
    ]);
    expect([first.status, second.status, (await retry()).status]).toEqual([
      200, 200, 200,
    ]);
    expect(remote).toHaveBeenCalledTimes(2);
    for (const [, init] of remote.mock.calls) {
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(
        "cleardpp:checkout_paid:" + createHash("sha256").update("ops-retry").digest("hex"),
      );
      expect(JSON.parse(String(init?.body))).toMatchObject({ isBot: false, totalAmountCents: 9900 });
    }
  } finally {
    remote.mockRestore();
  }
});

it.each(["pack49", "starter29"] as const)("scopes signed %s grants and refunds to the matching order", async (tier) => {
  const config = {...bindings, POLAR_PACK49_PRODUCT_ID:"pack49", POLAR_STARTER29_PRODUCT_ID:"starter29"};
  const ledger = env.DPP_DO.getByName("polar-licenses");
  const subscription = tier === "starter29" ? "starter-sub" : undefined;
  const order = {
    id:tier, subscription_id:subscription, product_id:tier,
    product:{organization_id:env.POLAR_ORGANIZATION_ID},
    created_at:"2026-11-01T00:00:00Z", paid:true, status:"paid",
  };
  const deliver = async (type:string, data:unknown, settings = config) => {
    const body = JSON.stringify({type, data, timestamp:new Date().toISOString()});
    expect((await send(body,signed(body),settings)).status).toBe(200);
  };
  await deliver("benefit_grant.created", {
    order_id:tier, subscription_id:subscription,
    benefit_id:env.POLAR_BENEFIT_ID, benefit:{organization_id:env.POLAR_ORGANIZATION_ID},
    properties:{license_key_id:tier}, is_granted:true, is_revoked:false,
  });
  await deliver("order.paid", order, {...config,POLAR_PACK49_PRODUCT_ID:tier, POLAR_STARTER29_PRODUCT_ID:tier});
  expect(await ledger.entitlement(tier,true)).toBe(false);
  await deliver("order.paid", order);
  const access = await ledger.entitlement(tier,true);
  expect(access).toEqual({tier,scope:subscription ? "subscription:"+subscription : "order:"+tier});
  await ledger.recordLicense("replacement-"+tier, 1, false, 0, tier, subscription);
  expect(await ledger.entitlement("replacement-"+tier,true)).toEqual(access);
  expect(await ledger.reserve(tier,false,tier,25)).toBe(true);
  expect(await ledger.reserve(tier,false,tier)).toBe(false);
  await deliver("order.refunded",{...order,status:"refunded"});
  await deliver("order.paid", order);
  expect(await ledger.entitlement(tier,true)).toBe(false);
});

it("blocks conflicting order ownership and attributes paid retries to the product", async () => {
  const ledger = env.DPP_DO.getByName("scope-test");
  const remote = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, {status:204}));
  try {
    await ledger.recordOrder("shared",undefined,1,false,4900,"pack49");
    await ledger.deliverPaid("shared");
    expect(JSON.parse(String(remote.mock.calls[0][1]?.body))).toMatchObject({context:"pack49", stage:"checkout_paid"});
    await ledger.recordLicense("shared-key",1,false,0,"shared");
    await ledger.recordOrder("shared",undefined,1,false,undefined,"pro");
    expect(await ledger.entitlement("shared-key",true)).toBe(false);
  } finally { remote.mockRestore(); }
});

it("never queues unqualified signed orders, even with a positive net amount", async () => {
  const remote = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 202 }));
  const excludedOrders = [
    { total_amount: 0, discount_amount: 4900 },
    { total_amount: undefined },
    { total_amount: "4900" },
    { total_amount: 0.5 },
    { total_amount: Number.MAX_SAFE_INTEGER + 1 },
    { id: "   " },
    { metadata: { is_test: true } },
    { metadata: { internal: "1" } },
    { metadata: { source: "synthetic-check" } },
    { environment: "sandbox" },
    { livemode: false },
    { metadata: { environment: "preview" } },
  ];
  try {
    const cases = [
      ...excludedOrders.map((fields) => ({
        fields,
        test: false,
        internal: false,
        target: url,
      })),
      { fields: {}, test: true, internal: false, target: url },
      { fields: {}, test: false, internal: true, target: url },
      { fields: {}, test: false, internal: false, target: url + "?preview=1" },
      {
        fields: {},
        test: false,
        internal: false,
        target: "https://preview.workers.dev/api/webhooks/polar",
      },
    ];
    for (const [i, { fields, test, internal, target }] of cases.entries()) {
      const body = JSON.stringify({
        type: "order.paid",
        test,
        data: {
          id: "excluded-" + i,
          product_id: env.POLAR_PRODUCT_ID,
          product: { organization_id: env.POLAR_ORGANIZATION_ID },
          created_at: new Date().toISOString(),
          billing_reason: "purchase",
          total_amount: 4900,
          net_amount: 4500,
          status: "paid",
          paid: true,
          ...fields,
        },
      });
      const headers = new Headers({ ...signed(body), "x-ops-capture": "1" });
      if (internal) headers.set("X-PiStack-Internal", "1");
      const response = await worker.fetch(
        new Request(target, { method: "POST", headers, body }),
        bindings,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
    }
    expect(remote).not.toHaveBeenCalled();
    await runInDurableObject(
      env.DPP_DO.getByName("polar-licenses"),
      (_, state) => {
        expect(
          state.storage.sql
            .exec("SELECT k FROM state WHERE k GLOB 'paid:*'")
            .toArray(),
        ).toEqual([]);
      },
    );
  } finally {
    remote.mockRestore();
  }
});

it("retires legacy alarms without payment evidence", async () => {
  const ledger = env.DPP_DO.getByName("legacy-payment");
  await ledger.recordOrder("legacy", undefined, 1, false);
  await runInDurableObject(ledger, async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO state VALUES('paid:legacy', ?)",
      JSON.stringify({ retryAfter: 0 }),
    );
    await state.storage.setAlarm(Date.now() + 60000);
  });
  const remote = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 202 }));
  try {
    expect(await runDurableObjectAlarm(ledger)).toBe(true);
    expect(remote).not.toHaveBeenCalled();
    await runInDurableObject(ledger, (_, state) => {
      expect(
        state.storage.sql
          .exec("SELECT k FROM state WHERE k='paid:legacy'")
          .toArray(),
      ).toEqual([]);
    });
  } finally {
    remote.mockRestore();
  }
});
