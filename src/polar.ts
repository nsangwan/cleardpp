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
  try {
    const verifier = secret.startsWith("whsec_")
      ? new Webhook(secret)
      : new Webhook(new TextEncoder().encode(secret), { format: "raw" });
    verifier.verify(
      bytes,
      {
        "webhook-id": req.headers.get("webhook-id") ?? "",
        "webhook-timestamp": timestamp,
        "webhook-signature": req.headers.get("webhook-signature") ?? "",
      },
      { jsonParse: false },
    );
  } catch {
    return status(401);
  }

  let event: Row;
  try {
    event = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
  } catch {
    return status(400);
  }
  if (typeof event?.type !== "string") return status(400);
  if (!grants.has(event.type)) return status(200);
  const grant = event.data;
  if (!grant?.benefit_id) return status(400);
  if (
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
    typeof id !== "string" ||
    !id ||
    id.length > 128 ||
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
  );
  return status(200);
}
