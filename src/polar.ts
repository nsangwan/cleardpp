import { checkoutHosts } from "./pro";
import { shouldSkipOpsFetch } from "./opsTelemetry";
import { Webhook } from "standardwebhooks";
import type { Row } from "./samples";

const limit = 256 * 1024;
const grants = new Set([
  "benefit_grant.created",
  "benefit_grant.updated",
  "benefit_grant.cycled",
  "benefit_grant.revoked",
]);

async function readBody(req: Request) {
  if (Number(req.headers.get("content-length")) > limit) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const buffer = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return buffer.subarray(0, length);
    if (length + value.length > limit) {
      await reader.cancel();
      return null;
    }
    buffer.set(value, length);
    length += value.length;
  }
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function nonProduction(fields?: Row) {
  if (!fields) return false;
  for (const [key, value] of Object.entries(fields)) {
    const name = key.replace(/[-_]/g, "").toLowerCase();
    if (
      /^(?:is)?(?:sandbox|test|synthetic|internal|preview|testmode|sandboxmode|pistackinternal)$/.test(
        name,
      ) &&
      ![false, 0, "false", "0"].includes(value)
    )
      return true;
    if (
      /^(?:islive|live|livemode|paid)$/.test(name) &&
      ![true, 1, "true", "1"].includes(value)
    )
      return true;
    if (
      ["environment", "env", "mode"].includes(name) &&
      !/^(production|prod|live)$/i.test(String(value))
    )
      return true;
    if (
      name === "source" &&
      /(?:^|[^a-z0-9])(sandbox|test|testing|qa|synthetic|internal|preview|smoke|mock|staging|local|dev)(?:$|[^a-z0-9])/i.test(
        String(value),
      )
    )
      return true;
  }
  return false;
}

export async function polarWebhook(
  req: Request,
  env: Env & { POLAR_WEBHOOK_SECRET?: string },
) {
  const status = (status: number) => new Response(null, { status });
  if (req.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const bytes = await readBody(req);
  if (!bytes) return status(413);
  const secret = env.POLAR_WEBHOOK_SECRET;
  const timestamp = req.headers.get("webhook-timestamp") ?? "";
  if (!secret || !/^[1-9]\d{9}$/.test(timestamp)) return status(401);
  const headers = {
    "webhook-id": req.headers.get("webhook-id") ?? "",
    "webhook-timestamp": timestamp,
    "webhook-signature": req.headers.get("webhook-signature") ?? "",
  };
  // Before 2026-09-08 Polar signed with the full UTF-8 string, even
  // for whsec_ secrets. New whsec_ secrets encode the HMAC key in base64.
  const valid = (raw: boolean) => {
    try {
      const verifier = raw
        ? new Webhook(new TextEncoder().encode(secret), { format: "raw" })
        : new Webhook(secret);
      verifier.verify(bytes, headers, { jsonParse: false });
      return true;
    } catch {
      return false;
    }
  };
  if (!(secret.startsWith("whsec_") && valid(false)) && !valid(true))
    return status(401);

  let event: Row;
  try {
    event = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
  } catch {
    return status(400);
  }
  if (typeof event?.type !== "string") return status(400);
  if (event.type === "order.paid" || event.type === "order.refunded") {
    const order = event.data;
    const products = {
      pack49: env.POLAR_PACK49_PRODUCT_ID,
      starter29: env.POLAR_STARTER29_PRODUCT_ID,
      pro: env.POLAR_PRODUCT_ID,
    };
    const matches = (Object.keys(products) as (keyof typeof products)[]).filter(
      (key) => products[key] && products[key] === order?.product_id,
    );
    const tier = matches[0];
    if (
      matches.length !== 1 ||
      !env.POLAR_ORGANIZATION_ID ||
      order.product?.organization_id !== env.POLAR_ORGANIZATION_ID
    )
      return status(200);
    const refunded = event.type === "order.refunded";
    if (refunded && order.status === "partially_refunded") return status(200);
    if (
      refunded
        ? order.status !== "refunded"
        : order.status !== "paid" || order.paid !== true
    )
      return status(400);
    const created = Date.parse(order.created_at);
    if (
      !identifier(order.id) ||
      !Number.isFinite(created) ||
      (order.subscription_id != null && !identifier(order.subscription_id))
    )
      return status(400);
    const ledger = env.DPP_DO.getByName("polar-licenses");
    const endpoint = new URL(req.url);
    const purchase =
      !refunded &&
      ["purchase", "subscription_create"].includes(order.billing_reason) &&
      order.id.trim() === order.id &&
      Number.isSafeInteger(order.total_amount) &&
      order.total_amount > 0 &&
      checkoutHosts.has(endpoint.host) &&
      endpoint.protocol === "https:" &&
      !nonProduction(Object.fromEntries(endpoint.searchParams)) &&
      ![event, event.metadata, order, order.metadata].some(nonProduction) &&
      !shouldSkipOpsFetch(req);
    await ledger.recordOrder(
      order.id,
      order.subscription_id ?? undefined,
      created,
      refunded,
      purchase ? order.total_amount : undefined,
      tier,
    );
    // Replays can drain pending events without reapplying the entitlement.
    if (purchase && !(await ledger.deliverPaid(order.id))) return status(503);
    return status(200);
  }
  if (!grants.has(event.type)) return status(200);
  const grant = event.data;
  if (!grant?.benefit_id) return status(400);
  if (
    !env.POLAR_ORGANIZATION_ID ||
    grant.benefit_id !== env.POLAR_BENEFIT_ID ||
    grant.benefit?.organization_id !== env.POLAR_ORGANIZATION_ID
  )
    return status(200);
  const id = grant.properties?.license_key_id;
  const timestampMatch =
    typeof event.timestamp === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      event.timestamp,
    );
  if (!timestampMatch) return status(400);
  const time = Date.parse(event.timestamp);
  // Date.parse retains only milliseconds. Keep the remaining six digits.
  const subMsNanos = Number((timestampMatch[1] ?? "").padEnd(9, "0").slice(3));
  if (
    !identifier(id) ||
    (grant.order_id != null && !identifier(grant.order_id)) ||
    (grant.subscription_id != null && !identifier(grant.subscription_id)) ||
    !Number.isFinite(time) ||
    typeof grant.is_granted !== "boolean" ||
    typeof grant.is_revoked !== "boolean"
  )
    return status(400);
  await env.DPP_DO.getByName("polar-licenses").recordLicense(
    id,
    time,
    event.type === "benefit_grant.revoked" ||
      grant.is_revoked ||
      !grant.is_granted,
    subMsNanos,
    grant.order_id ?? undefined,
    grant.subscription_id ?? undefined,
  );
  return status(200);
}
