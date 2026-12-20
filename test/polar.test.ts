import { createHmac, randomBytes } from "node:crypto";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker from "../src/index";

const url = "https://unit.test/api/webhooks/polar";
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
function signed(body: string, delta = 0) {
  const time = Math.floor(Date.now() / 1000) + delta;
  const signature = createHmac("sha256", key)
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
  for (const delta of [-360, 360])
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
  for (const secret of [key, "whsec_" + btoa(key)]) {
    const config = { ...env, POLAR_WEBHOOK_SECRET: secret };
    expect((await send(body, signed(body), config)).status).toBe(200);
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
