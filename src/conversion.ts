import { OPS_APP, emitOps, ipHash } from "./opsTelemetry";
import {
  BILLING_CURRENCIES,
  getPublicConfig,
  type BillingCurrency,
} from "./pro";

const INTENT_MAX_BYTES = 4 * 1024;
const LEAD_MAX_BYTES = 16 * 1024;
const ALLOWED_PLANS = ["pack49", "starter29", "pro", "team", "enterprise"] as const;
type LeadPlan = (typeof ALLOWED_PLANS)[number];

const PLAN_LABELS: Record<LeadPlan, string> = {
  pack49: "EU Battery Passport Readiness Pack ($49 one-time)",
  starter29: "Starter ($29/mo)",
  pro: "ClearDPP Pro ($99/mo)",
  team: "ClearDPP Team ($249/mo)",
  enterprise: "ClearDPP OEM / Enterprise (custom)",
};

const SINGLE_LINE_RE = /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NOTES_RE = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;
const SLUG_RE = /^[a-zA-Z0-9_-]+$/;

const fallbackBuckets = new Map<string, number[]>();
const MAX_FALLBACK_KEYS = 2000;

export function resetFallbackRateLimitsForTests(): void {
  fallbackBuckets.clear();
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "unknown";
}

async function enforcePerIpRateLimit(
  request: Request,
  binding: RateLimit | undefined,
  bucketName: string,
  maxRequests: number,
  windowMs: number,
): Promise<boolean> {
  const ip = ipHash(getClientIp(request));
  if (binding && typeof binding.limit === "function") {
    const res = await binding.limit({ key: ip });
    return Boolean(res?.success);
  }
  const now = Date.now();
  const key = `${bucketName}:${ip}`;
  if (fallbackBuckets.size > MAX_FALLBACK_KEYS) {
    fallbackBuckets.clear();
  }
  const existing = (fallbackBuckets.get(key) ?? []).filter(
    (ts) => now - ts < windowMs,
  );
  if (existing.length >= maxRequests) {
    fallbackBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  fallbackBuckets.set(key, existing);
  return true;
}

export async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    const text = await request.text();
    const encoded = new TextEncoder().encode(text);
    return encoded.byteLength > maxBytes ? null : text;
  }
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    bytes.subarray(0, size),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCurrency(value: unknown): BillingCurrency | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (BILLING_CURRENCIES as readonly string[]).includes(upper)
    ? (upper as BillingCurrency)
    : null;
}

function parsePlan(value: unknown): LeadPlan | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return (ALLOWED_PLANS as readonly string[]).includes(lower)
    ? (lower as LeadPlan)
    : null;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function conversionJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function handleConfigRequest(request: Request, env: Env): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return conversionJson(
      { ok: false, error: "Use GET for /api/v1/config." },
      405,
    );
  }
  const body = getPublicConfig(env);
  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  return conversionJson(body, 200);
}

export async function handleIntentRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return conversionJson(
      { ok: false, error: "Use POST for /api/v1/intent." },
      405,
    );
  }

  const allowed = await enforcePerIpRateLimit(
    request,
    Reflect.get(env, "INTENT_LIMIT") as RateLimit | undefined,
    "intent",
    30,
    60_000,
  );
  if (!allowed) {
    return conversionJson(
      { ok: false, error: "Too many requests. Wait a moment and try again." },
      429,
    );
  }

  let parsed: unknown;
  try {
    const raw = await readBoundedUtf8Body(request, INTENT_MAX_BYTES);
    if (raw === null) {
      return conversionJson(
        { ok: false, error: "Request body exceeds 4 KB limit." },
        413,
      );
    }
    parsed = JSON.parse(raw);
  } catch {
    return conversionJson({ ok: false, error: "Send valid JSON." }, 400);
  }

  if (!isPlainObject(parsed)) {
    return conversionJson(
      { ok: false, error: "Send a JSON object payload." },
      422,
    );
  }

  const allowedKeys = new Set(["action", "tier", "source", "currency"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return conversionJson(
        { ok: false, error: `Unsupported field: ${key}.` },
        422,
      );
    }
  }

  if (parsed.action !== "upgrade_click") {
    return conversionJson(
      { ok: false, error: 'Field "action" must be "upgrade_click".' },
      422,
    );
  }

  if (parsed.tier !== undefined) {
    if (typeof parsed.tier !== "string") {
      return conversionJson({ ok: false, error: "Invalid tier." }, 422);
    }
    const trimmed = parsed.tier.trim();
    if (!trimmed || trimmed.length > 40 || !SLUG_RE.test(trimmed)) {
      return conversionJson({ ok: false, error: "Invalid tier." }, 422);
    }
  }

  if (parsed.source !== undefined) {
    if (typeof parsed.source !== "string") {
      return conversionJson({ ok: false, error: "Invalid source." }, 422);
    }
    const trimmed = parsed.source.trim();
    if (!trimmed || trimmed.length > 80 || !SINGLE_LINE_RE.test(trimmed)) {
      return conversionJson({ ok: false, error: "Invalid source." }, 422);
    }
  }

  if (parsed.currency !== undefined) {
    const parsedCurrency = parseCurrency(parsed.currency);
    if (!parsedCurrency) {
      return conversionJson(
        {
          ok: false,
          error: `Currency must be one of: ${BILLING_CURRENCIES.join(", ")}.`,
        },
        422,
      );
    }
  }

  // Keep accepting legacy clients, but only checkout redirects count as clicks.
  return conversionJson(
    {
      ok: true,
      action: "upgrade_click",
      recorded: false,
    },
    200,
  );
}

export async function handleLeadRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return conversionJson(
      { ok: false, error: "Use POST to request an invoice." },
      405,
    );
  }

  const contentType = request.headers
    .get("Content-Type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return conversionJson({ ok: false, error: "Send a JSON request." }, 415);
  }

  const allowed = await enforcePerIpRateLimit(
    request,
    Reflect.get(env, "INTAKE_LIMIT") as RateLimit | undefined,
    "lead",
    5,
    60_000,
  );
  if (!allowed) {
    return conversionJson(
      {
        ok: false,
        error:
          "Too many requests. Wait one minute or email nitin@pistacks.com.",
      },
      429,
    );
  }

  let parsed: unknown;
  try {
    const raw = await readBoundedUtf8Body(request, LEAD_MAX_BYTES);
    if (raw === null) {
      return conversionJson(
        { ok: false, error: "Shorten your request to 16 KB or less." },
        413,
      );
    }
    parsed = JSON.parse(raw);
  } catch {
    return conversionJson({ ok: false, error: "Send valid JSON." }, 400);
  }

  if (!isPlainObject(parsed)) {
    return conversionJson(
      { ok: false, error: "Send a JSON object payload." },
      422,
    );
  }

  // Silent honeypot sink: bots filling hidden website/honeypot fields get 200 with zero side effects.
  const honeypotValue =
    typeof parsed.website === "string" && parsed.website.trim().length > 0
      ? parsed.website.trim()
      : typeof parsed.honeypot === "string" && parsed.honeypot.trim().length > 0
        ? parsed.honeypot.trim()
        : "";
  if (honeypotValue) {
    const fakeRef =
      "ref_" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    return conversionJson(
      {
        ok: true,
        referenceId: fakeRef,
        delivered: false,
        nextSteps: `Invoice request received (${fakeRef}). Expect a reply from ClearDPP within 1 business day.`,
      },
      200,
    );
  }

  const allowedKeys = new Set([
    "email",
    "company",
    "plan",
    "tier",
    "currency",
    "notes",
    "website",
    "honeypot",
  ]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return conversionJson(
        { ok: false, error: `Unsupported field: ${key}.` },
        422,
      );
    }
  }

  const rawEmail = typeof parsed.email === "string" ? parsed.email.trim() : "";
  if (
    !rawEmail ||
    rawEmail.length > 254 ||
    !SINGLE_LINE_RE.test(rawEmail) ||
    !EMAIL_RE.test(rawEmail)
  ) {
    return conversionJson(
      { ok: false, error: "Enter a valid work email address." },
      422,
    );
  }

  const rawCompany =
    typeof parsed.company === "string" ? parsed.company.trim() : "";
  if (
    !rawCompany ||
    rawCompany.length > 120 ||
    !SINGLE_LINE_RE.test(rawCompany)
  ) {
    return conversionJson(
      {
        ok: false,
        error: "Enter a company or organization name (up to 120 characters).",
      },
      422,
    );
  }

  let plan: LeadPlan = "pro";
  const hasPlan = parsed.plan !== undefined && parsed.plan !== "";
  const hasTier = parsed.tier !== undefined && parsed.tier !== "";
  if (hasPlan || hasTier) {
    const parsedPlan = hasPlan ? parsePlan(parsed.plan) : null;
    const parsedTier = hasTier ? parsePlan(parsed.tier) : null;
    if ((hasPlan && !parsedPlan) || (hasTier && !parsedTier)) {
      return conversionJson(
        {
          ok: false,
          error: `Plan must be one of: ${ALLOWED_PLANS.join(", ")}.`,
        },
        422,
      );
    }
    if (parsedPlan && parsedTier && parsedPlan !== parsedTier) {
      return conversionJson(
        {
          ok: false,
          error: "Plan and tier must match when both are provided.",
        },
        422,
      );
    }
    plan = (parsedPlan ?? parsedTier)!;
  }

  let currency: BillingCurrency = "EUR";
  if (parsed.currency !== undefined && parsed.currency !== "") {
    const parsedCurrency = parseCurrency(parsed.currency);
    if (!parsedCurrency) {
      return conversionJson(
        {
          ok: false,
          error: `Currency must be one of: ${BILLING_CURRENCIES.join(", ")}.`,
        },
        422,
      );
    }
    currency = parsedCurrency;
  }

  let notes = "";
  if (parsed.notes !== undefined) {
    if (
      typeof parsed.notes !== "string" ||
      parsed.notes.length > 1000 ||
      !NOTES_RE.test(parsed.notes)
    ) {
      return conversionJson(
        { ok: false, error: "Keep notes to 1,000 characters or fewer." },
        422,
      );
    }
    notes = parsed.notes.trim();
  }

  const digest = await sha256Hex(
    JSON.stringify([rawEmail.toLowerCase(), rawCompany, plan, currency, notes]),
  );
  const referenceId = `ref_${digest.slice(0, 24)}`;
  const planLabel = PLAN_LABELS[plan];
  const subject = `ClearDPP ${planLabel} · Wise B2B invoice (${currency}) · ${referenceId}`;
  const text = [
    subject,
    `Company: ${rawCompany}`,
    `Reply to: ${rawEmail}`,
    `Plan: ${planLabel}`,
    `Preferred billing currency: ${currency}`,
    ...(notes ? ["", `Notes: ${notes}`] : []),
  ]
    .join("\r\n")
    .trimEnd();

  const query = new URLSearchParams({ subject, body: text })
    .toString()
    .replaceAll("+", "%20");
  const mailtoHref = `mailto:nitin@pistacks.com?${query}`;

  const internal = request.headers.get("X-PiStack-Internal") === "1";
  if (internal) {
    return conversionJson(
      {
        ok: true,
        referenceId,
        plan,
        currency,
        delivered: false,
        mailtoHref,
        nextSteps: `Dry run only (${referenceId}). No email was sent.`,
      },
      200,
    );
  }

  let delivered = false;
  const emailBinding = Reflect.get(env, "INTAKE_EMAIL") as
    | SendEmail
    | undefined;
  if (emailBinding && typeof emailBinding.send === "function") {
    try {
      await emailBinding.send({
        from: "intake@pistacks.com",
        to: "nitin.sngwn@gmail.com",
        replyTo: rawEmail,
        subject,
        text,
      });
      delivered = true;
    } catch {
      delivered = false;
    }
  }

  if (delivered) {
    emitOps(ctx, request, {
      app: OPS_APP,
      kind: "funnel",
      stage: "lead_intent",
      route: "/api/v1/lead",
      context: `${plan}:${currency}:${referenceId}`,
    });
    return conversionJson(
      {
        ok: true,
        referenceId,
        plan,
        currency,
        delivered: true,
        mailtoHref,
        nextSteps: `Invoice request sent (${referenceId}). Expect a ${currency} Wise B2B invoice from ClearDPP within 1 business day.`,
      },
      200,
    );
  }

  emitOps(ctx, request, {
    app: OPS_APP,
    kind: "error",
    route: "/api/v1/lead",
    errorName: "LeadEmailDeliveryError",
    message: `Wise invoice lead email delivery failed (${referenceId})`,
  });

  return conversionJson(
    {
      ok: false,
      error: `Could not confirm email delivery (${referenceId}). Send the prepared email to nitin@pistacks.com to finish your ${currency} invoice request.`,
      referenceId,
      plan,
      currency,
      delivered: false,
      mailtoHref,
      nextSteps: `Delivery wasn’t confirmed (${referenceId}). Send the prepared email to nitin@pistacks.com to finish your ${currency} invoice request.`,
    },
    503,
  );
}

export async function handleSummaryRequest(request: Request, env: Env) {
  const error = (status: number, error: string) =>
    conversionJson({ ok: false, error }, status);
  if (request.method !== "POST") return error(405, "POST required");
  if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
    return error(415, "Send JSON.");
  if (!(await enforcePerIpRateLimit(request, env.INTAKE_LIMIT, "summary", 5, 60000)))
    return error(429, "Please try again in a minute.");

  let data: unknown;
  try {
    const body = await readBoundedUtf8Body(request, 1024);
    if (body === null) return error(413, "Request too large.");
    data = JSON.parse(body);
  } catch {
    return error(400, "Invalid JSON.");
  }
  if (!isPlainObject(data)) return error(422, "Invalid request.");
  const { email, mode, passed, total } = data;
  if (typeof email !== "string" || email.length > 254 ||
      !SINGLE_LINE_RE.test(email) || !EMAIL_RE.test(email) || /[,;<>]/.test(email))
    return error(422, "Enter a valid email address.");
  const unit = mode === "single" ? "rules" : mode === "batch" ? "packs" :
    mode === "check" ? "QR / passport checks" : null;
  if (!unit || typeof passed !== "number" || typeof total !== "number" ||
      !Number.isInteger(passed) || !Number.isInteger(total) ||
      passed < 0 || passed > total || total < 1 ||
      (mode === "batch" ? total > 25 : total !== (mode === "single" ? 26 : 1)))
    return error(422, "Run the check again.");

  if (request.headers.get("X-PiStack-Internal") === "1")
    return conversionJson({ ok: true, dryRun: true }, 200);
  try {
    await env.INTAKE_EMAIL.send({
      from: "intake@pistacks.com",
      to: "nitin.sngwn@gmail.com",
      replyTo: email,
      subject: "ClearDPP check summary requested",
      text: `Reply to ${email} with this summary:\n\nClearDPP · ${passed} of ${total} ${unit} passed.\n${total - passed} need attention.\nThis check does not publish a passport.`,
    });
    return conversionJson({ ok: true }, 202);
  } catch {
    return error(503, "Couldn’t request a summary. Please try again.");
  }
}

export async function priceFeedback(
  request: Request,
  env: Env,
  body: Record<string, unknown>,
) {
  const error = (status: number, error: string) =>
    conversionJson({ ok: false, error }, status);
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (
    email.length > 254 ||
    !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(
      email,
    ) ||
    /^\.|\.\.|\.@|@-|-\.|\.-|-$/.test(email)
  )
    return error(422, "Enter a valid email address.");
  const note = body.note === undefined ? "" : body.note;
  if (typeof note !== "string" || note.length > 1000 || !NOTES_RE.test(note))
    return error(422, "Use up to 1,000 characters for your feedback.");
  const amount =
    /(?:[$€£₹]|\b(?:USD|EUR|GBP|CAD|INR))\s*\d{1,6}(?:[.,]\d{1,2})?\b|\b\d{1,6}(?:[.,]\d{1,2})?\s*(?:USD|EUR|GBP|CAD|INR|\/mo(?:nth)?)\b|^\d{1,6}(?:[.,]\d{1,2})?$/i;
  try {
    if (
      !(await enforcePerIpRateLimit(
        request,
        env.INTAKE_LIMIT,
        "price",
        5,
        60000,
      ))
    )
      return error(429, "Please try again later.");
    const response = await fetch(
      "https://ops.pistacks.com/v1/evals/price-feedback",
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          app: "cleardpp",
          plan: body.plan === "pack49" || body.plan === "starter29" ? body.plan : "pro",
          email,
          targetPrice: note.trim().match(amount)?.[0] ?? "",
          note: note.trim(),
          timestamp: new Date().toISOString(),
        }),
      },
    );
    if (response.ok) return conversionJson({ ok: true }, 202);
  } catch {}
  return error(502, "We couldn’t send your feedback. Please try again.");
}
