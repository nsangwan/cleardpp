import { routeAgentRequest } from "agents";
import { captureRun, hasEvalExclusion } from "./evals";
import { polarWebhook } from "./polar";
import registry from "../server.json";
import { batchVerify } from "./batch";
import {
  clearAdvisorSessionCookie,
  isAllowedAdvisorOrigin,
  isRoomOwnedBySession,
  mintAdvisorSession,
  readVerifiedAdvisorSession,
} from "./advisorAuth";
import {
  buildAuditCertificateHtml,
  buildHousingLabelSvg,
  buildReadinessWorkbook,
  buildSupplierChasePack,
} from "./deliverables";
import { ingestDocument, MAX_JSON_INGEST_BYTES, MAX_UPLOAD_BYTES } from "./ingest";
import {
  readBoundedUtf8Body,
  priceFeedback,
  handleConfigRequest,
  handleIntentRequest,
  handleLeadRequest,
  handleSummaryRequest,
} from "./conversion";
import { emitOps, ipHash, mcpClient, OPS_APP as app, sanitizeOpsMessage, shouldSkipOpsFetch } from "./opsTelemetry";
import { checkoutUrl, upgrade, checkoutLocation } from "./pro";
import { base, compile, documents, hash, link } from "./compiler";
import { verify, scope, categories, validateGs1DigitalLink } from "./verifier";
import { demos, samples, isSampleRecord, type Row } from "./samples";
import { repairHint } from "./repair";
import { mcp, serverCard, serverInfo, versions } from "./mcp";
import { normalizeMcpArguments } from "./normalize";
import { extract } from "./extract";
import { invoiceFallback, page, passport, badge, routes } from "./pages";
export { DppWorkspaceDO } from "./workspace";
export { DppAdvisorAgent } from "./advisorAgent";
type Bindings = Env & {
  POLAR_BENEFIT_ID?: string;
  POLAR_ORGANIZATION_ID?: string;
  PRO_KEY?: string;
  POLAR_WEBHOOK_SECRET?: string;
  ADVISOR_SESSION_SECRET?: string;
};
const key = "5c6092d468ae1af94bb8fb58d7d04f63";
const checkoutHosts = new Set(["cleardpp.pistacks.com", "dpp.pistacks.com", "dpp.preps.in"]);
const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const fail = (error: string, status = 400) => json({ error }, status);
const send = (body: string, type = "text/plain") =>
  new Response(body, {
    headers: {
      "Content-Type": type + "; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      Vary: "Accept, Authorization",
    },
  });
const html = (body: string) => send(body, "text/html");
async function licensed(env: Bindings, key: string) {
  if (!key || key.length > 512) return false;
  if (env.PRO_KEY && hash(key) === hash(env.PRO_KEY)) return { tier: "pro" as const, scope: undefined };
  if (!env.POLAR_BENEFIT_ID || !env.POLAR_ORGANIZATION_ID) return false;
  const response = await fetch(
    "https://api.polar.sh/v1/customer-portal/license-keys/validate",
    {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key,
        organization_id: env.POLAR_ORGANIZATION_ID,
        benefit_id: env.POLAR_BENEFIT_ID,
      }),
    },
  );
  if (!response.ok) return false;
  const p = await response.json<Row>();
  return (
    p.benefit_id === env.POLAR_BENEFIT_ID &&
    p.status === "granted" &&
    p.organization_id === env.POLAR_ORGANIZATION_ID &&
    typeof p.id === "string" &&
    p.id.length > 0 &&
    p.id.length <= 128 &&
    (!p.expires_at || Date.parse(p.expires_at) > Date.now())
  ) ? env.DPP_DO.getByName("polar-licenses").entitlement(
    p.id,
    Boolean(env.POLAR_PACK49_PRODUCT_ID || env.POLAR_STARTER29_PRODUCT_ID ||
      env.POLAR_PACK49_CHECKOUT_URL || env.POLAR_STARTER29_CHECKOUT_URL),
  ) : false;
}
async function licenseStatus(env: Bindings, bearer: string) {
  const license = await licensed(env, bearer);
  const tier = license && license.tier;
  return json({ pro: tier === "pro", ...(tier && tier !== "pro" ? { tier } : {}) });
}
async function handle(req: Request, env: Bindings, ctx: ExecutionContext) {
  const start = Date.now();
  const u = new URL(req.url),
    path = u.pathname,
    q = u.searchParams,
    post = req.method === "POST";
  // Browser events use a first-party endpoint so only the Worker sees the IP.
  // Checkout, payments and MCP attribution belong exclusively to their handlers.
  if (path === "/api/funnel") {
    if (!post) return fail("POST required", 405);
    if (req.headers.get("sec-fetch-site") !== "same-origin" || req.headers.get("origin") !== u.origin)
      return fail("Origin denied", 403);
    const raw = await readBoundedUtf8Body(req, 2048);
    if (raw === null) return fail("Event too large", 413);
    let data;
    try { data = JSON.parse(raw); } catch { return fail("Invalid event"); }
    const { stage, route, context, referrer } = data ?? {};
    const pagePath = typeof route === "string" ? route.split("#")[0] : "";
    const resolver = pagePath === "/01" || pagePath.startsWith("/01/");
    if (
      !["pageview", "sample_run", "real_run", "own_data_success", "lead_intent",
        "proof_click", "checkout_exit_reason", "email_capture"].includes(stage) ||
      (!resolver && !Object.hasOwn(routes, pagePath))
    ) return fail("Invalid event");
    const label = typeof context === "string" && /^[a-z_]{1,40}$/.test(context) ? context : undefined;
    const source = resolver ? "/01" : pagePath;
    emitOps(ctx, req, {
      app, kind: "funnel", stage, context: label,
      route: label && route === pagePath + "#" + label ? source + "#" + label : source,
      referrer: typeof referrer === "string" ? referrer : undefined,
    });
    return new Response(null, { status: 204 });
  }
  const feedback = path === "/api/price-feedback";
  if (feedback && !post) return fail("POST required", 405);
  if (path === "/api/webhooks/polar") return polarWebhook(req, env);
  if (/^\/(?:api\/)?checkout(?:\/(?:pro|polar|pack49|starter29))?\/?$/.test(path)) {
    if (req.method !== "GET" && req.method !== "HEAD")
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    const tier = path.includes("/pack49") ? "pack49" : path.includes("/starter29") ? "starter29" : "pro";
    const location = checkoutLocation(env, tier);
    const accept = req.headers.get("Accept") ?? "";
    if (
      !location &&
      /text\/html/i.test(accept) &&
      !/application\/json/i.test(accept)
    )
      return html(invoiceFallback(tier));
    if (!location)
      return fail(
        "Checkout unavailable. Request an invoice at " +
          base +
          "/pricing#pricing-wise-panel",
        503,
      );
    const destination = new URL(location);
    destination.searchParams.set("reference_id", crypto.randomUUID());
    const headers = new Headers({
      Location: destination.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    // Missing Fetch Metadata only affects attribution, never the redirect.
    const h = req.headers;
    const ua = h.get("user-agent") ?? "";
    // Our pages send no-referrer. A ClearDPP Referer contradicts that policy
    // even when a crawler supplies user-activated navigation headers.
    const refHost = URL.parse(h.get("referer") ?? "")?.hostname;
    if (
      req.method === "GET" &&
      h.get("sec-fetch-site") === "same-origin" &&
      h.get("sec-fetch-user") === "?1" &&
      h.get("sec-fetch-mode") === "navigate" &&
      h.get("sec-fetch-dest") === "document" &&
      !checkoutHosts.has(refHost ?? "") &&
      /^Mozilla\/5\.0 /i.test(ua) &&
      !/bot|crawl|spider|slurp|preview|headless|curl|wget|python|pistackverifier|lighthouse|gtmetrix|facebookexternalhit/i.test(
        ua,
      ) &&
      !shouldSkipOpsFetch(req) &&
      !/(?:^|;\s*)__Host-cleardpp_checkout=1(?:;|$)/.test(h.get("cookie") ?? "")
    ) {
      headers.set(
        "Set-Cookie",
        "__Host-cleardpp_checkout=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax",
      );
      emitOps(ctx, req, {
        app,
        kind: "funnel",
        stage: "upgrade_click",
        route: path,
        context: tier,
      });
    }
    return new Response(null, { status: 307, headers });
  }
  if (path === "/health" && (req.method === "GET" || req.method === "HEAD"))
    return json({ ok: true });
  if (path === "/api/v1/advisor/session") {
    if (req.method !== "POST" && req.method !== "DELETE") {
      return fail("POST or DELETE required", 405);
    }
    if (!isAllowedAdvisorOrigin(req, u)) return fail("Origin denied", 403);
    if (req.method === "DELETE") {
      return Response.json(
        { ok: true },
        {
          headers: {
            "Cache-Control": "private, no-store",
            "Set-Cookie": clearAdvisorSessionCookie(u),
          },
        },
      );
    }
    const existing = readVerifiedAdvisorSession(req, env, u);
    if (existing) {
      return json({ ok: true, sessionId: existing.sessionId, expiresAt: existing.exp * 1000 });
    }
    const minted = mintAdvisorSession(env, u);
    if (!minted) return fail("Advisor session service unavailable", 503);
    return Response.json(
      { ok: true, sessionId: minted.sessionId, expiresAt: minted.expiresAt },
      {
        headers: {
          "Cache-Control": "private, no-store",
          "Set-Cookie": minted.setCookie,
        },
      },
    );
  }
  if (path.startsWith("/agents/")) {
    const agentMatch = /^\/agents\/dpp-advisor-agent\/([^/]+)(?:\/.*)?$/.exec(path);
    if (!agentMatch) return fail("Not found", 404);
    if (!isAllowedAdvisorOrigin(req, u)) return fail("Origin denied", 403);
    const session = readVerifiedAdvisorSession(req, env, u);
    if (!session) return fail("Advisor session required", 401);
    const room = decodeURIComponent(agentMatch[1]);
    if (!isRoomOwnedBySession(room, session.sessionId)) {
      return fail("Forbidden conversation room", 403);
    }
    const advisorEnv = {
      AI: env.AI,
      DPP_ADVISOR_AGENT: env.DPP_ADVISOR_AGENT,
      INTENT_LIMIT: env.INTENT_LIMIT,
    } as unknown as Env;
    const guardHook = async (request: Request) => {
      const reqUrl = new URL(request.url);
      if (!isAllowedAdvisorOrigin(request, reqUrl)) return fail("Origin denied", 403);
      const s = readVerifiedAdvisorSession(request, env, reqUrl);
      if (!s || !isRoomOwnedBySession(room, s.sessionId)) return fail("Forbidden", 403);
      return request;
    };
    const agentResponse = await routeAgentRequest(req, advisorEnv, {
      onBeforeConnect: guardHook,
      onBeforeRequest: guardHook,
    });
    return agentResponse ?? fail("Agent route not found", 404);
  }
  if (path === "/api/v1/ingest") {
    if (!post) return fail("POST required", 405);
    if (req.headers.has("Origin") && req.headers.get("Origin") !== u.origin)
      return fail("Origin denied", 403);
    if (env.INTAKE_LIMIT) {
      const { success } = await env.INTAKE_LIMIT.limit({
        key: "ingest:" + ipHash(req.headers.get("CF-Connecting-IP") || "local"),
      });
      if (!success) return fail("Too many file uploads. Please wait a minute.", 429);
    }
    const ct = req.headers.get("content-type")?.toLowerCase() ?? "";
    let filename = "upload.csv";
    let bytes: Uint8Array | undefined;
    let text: string | undefined;
    if (ct.startsWith("multipart/form-data")) {
      const cl = Number(req.headers.get("content-length") ?? "0");
      if (cl > MAX_UPLOAD_BYTES + 128 * 1024) return fail("Uploaded file exceeds the 4 MiB limit.", 413);
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        return fail("Invalid multipart form upload.", 400);
      }
      const file = form.get("file");
      if (!(file instanceof File)) return fail("Upload a file under the 'file' field.", 400);
      if (file.size > MAX_UPLOAD_BYTES) return fail("Uploaded file exceeds the 4 MiB limit.", 413);
      filename = file.name || filename;
      bytes = new Uint8Array(await file.arrayBuffer());
    } else if (ct.startsWith("application/json")) {
      const rawIngest = await readBoundedUtf8Body(req, MAX_JSON_INGEST_BYTES);
      if (rawIngest === null) return fail("Input exceeds upload size limit.", 413);
      let parsed: Row;
      try {
        parsed = JSON.parse(rawIngest);
      } catch {
        return fail("Invalid JSON", 400);
      }
      filename = typeof parsed.filename === "string" && parsed.filename.trim() ? parsed.filename.trim() : filename;
      if (typeof parsed.contentBase64 === "string" && parsed.contentBase64.length > 0) {
        try {
          const decoded = Buffer.from(parsed.contentBase64, "base64");
          if (decoded.byteLength > MAX_UPLOAD_BYTES) return fail("Uploaded file exceeds the 4 MiB limit.", 413);
          bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
        } catch {
          return fail("Invalid base64 file content.", 400);
        }
      } else if (typeof parsed.text === "string") {
        text = parsed.text;
      } else {
        return fail("Provide 'contentBase64' or 'text'.", 400);
      }
    } else {
      return fail("Send multipart/form-data or application/json", 415);
    }
    const result = await ingestDocument({ filename, bytes, text });
    if ("error" in result) return fail(result.error, result.status);
    return json(result, 200);
  }
  if (
    u.hostname === "dpp.preps.in" &&
    (req.method === "GET" || req.method === "HEAD")
  )
    return Response.redirect(base + path + u.search, 301);
  if (path === "/api/v1/config") return handleConfigRequest(req, env);
  if (
    path === "/api/v1/summary" ||
    path === "/api/v1/intent" ||
    path === "/api/v1/lead"
  ) {
    if (
      post &&
      req.headers.has("Origin") &&
      req.headers.get("Origin") !== u.origin
    )
      return fail("Origin denied", 403);
    if (path === "/api/v1/summary") return handleSummaryRequest(req, env);
    return path === "/api/v1/intent"
      ? handleIntentRequest(req, env)
      : handleLeadRequest(req, env, ctx);
  }
  const db = env.DPP_DO.getByName("public-registry") as unknown as {
    [K in "read" | "publish" | "invite" | "supplier" | "reserve"]: (
      ...args: Parameters<import("./workspace").DppWorkspaceDO[K]>
    ) => Promise<ReturnType<import("./workspace").DppWorkspaceDO[K]>>;
  };
  const bearer =
    req.headers.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
  const funnel = (
    stage: "real_run" | "sample_run" | "own_data_success",
  ) => emitOps(ctx, req, { app, kind: "funnel", stage, route: path });
  const verified = (sample: boolean, valid: boolean) => {
    // The UI owns debouncing, initial previews and JSON-LD checks.
    if (
      path === "/mcp" ||
      (path !== "/api/v1/batch-verify" && req.headers.has("X-ClearDPP-UI"))
    )
      return;
    funnel(sample ? "sample_run" : "real_run");
    if (!sample && valid) funnel("own_data_success");
  };
  const friction = (rule: string, message?: string) =>
    emitOps(ctx, req, {
      app,
      kind: "friction",
      route: path.startsWith("/api/v1/supplier/")
        ? "/api/v1/supplier/:token"
        : path,
      category: "verifier_fail",
      rule,
      message: sanitizeOpsMessage(message ?? "") || "Input needs correction",
    });
  if (req.method === "GET" && path === "/mcp")
    return fail("POST required", 405);
  if (
    path === "/.well-known/mcp/server-card.json" &&
    (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS")
  ) {
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=1800",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
    };
    if (req.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (req.method === "HEAD")
      return new Response(null, { status: 200, headers });
    return new Response(JSON.stringify(serverCard()), { status: 200, headers });
  }
  if (path === "/api/v1/entitlement" && !post)
    return fail("POST required", 405);
  if (!post && req.method !== "GET" && req.method !== "HEAD")
    return fail("Method not allowed", 405);
  if (!post) {
    if (Object.hasOwn(routes, path)) {
      const markup = page(path, !!env.POLAR_BENEFIT_ID);
      return html(
        req.headers.get("X-PiStack-Internal") === "1"
          ? markup.replace("<html ", "<html data-internal ")
          : markup,
      );
    }
    if (path === "/" + key + ".txt") return send(key);
    if (path === "/robots.txt")
      return send(
        "User-agent: *\nAllow: /\nDisallow: /supplier/\nDisallow: /api/\nSitemap: " +
          base +
          "/sitemap.xml",
      );
    if (path === "/sitemap.xml")
      return send(
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
          Object.keys(routes)
            .map((p) => "<url><loc>" + base + p + "</loc></url>")
            .join("") +
          "</urlset>",
        "application/xml",
      );
    if (path === "/llms.txt") {
      return send(
        [
          "# ClearDPP",
          "EU Battery Passport Edition · Article 77 from 18 February 2027",
          "",
          "## MCP & Discovery",
          "- MCP Endpoint (Streamable HTTP): " + base + "/mcp",
          "- MCP Server Card: " + base + "/.well-known/mcp/server-card.json",
          "- MCP Manifest: " + base + "/.well-known/mcp.json",
          "",
          "## Pricing & Upgrade",
          "- $49 one-time EU Battery Passport Readiness Pack · 25 SKUs · zero auto-renewal " + checkoutUrl,
          "- Starter ($29/mo) " + base + "/checkout/starter29",
          "- ClearDPP Pro ($99/mo) Polar Checkout: " + base + "/checkout/pro",
          "- Wise B2B Invoice (EUR, GBP, USD, CAD): " +
            base +
            "/pricing#pricing-wise-panel",
          "- Check your license: POST " +
            base +
            "/api/v1/entitlement (Bearer license key)",
          "- Pricing & License Activation: " + base + "/pricing",
          "",
          "## Pages",
          ...Object.entries(routes).map(
            ([p, t]) => "- [" + t + "](" + base + p + ")",
          ),
        ].join("\n"),
      );
    }
    if (path === "/.well-known/mcp.json")
      return json({
        ...serverInfo,
        icons: registry.icons,
        transport: "streamable-http",
        url: base + "/mcp",
        protocolVersions: versions,
      });
    const mLegacy = path.match(/^\/01\/(\d{14})\/21\/([\w.-]+)(?:\/10\/([\w.-]+))?$/),
      mCanonical = path.match(/^\/01\/(\d{14})\/10\/([\w.-]+)\/21\/([\w.-]+)$/),
      m = mLegacy
        ? [mLegacy[0], mLegacy[1], mLegacy[2], mLegacy[3] || ""]
        : mCanonical
          ? [mCanonical[0], mCanonical[1], mCanonical[3], mCanonical[2]]
          : null,
      b = path.match(/^\/badge\/(\d{14})\/([\w.-]+)\.svg$/);
    if (m || b || path === "/badge/demo.svg") {
      const [, g, s, batch] = m ||
        b || ["", samples[0].gtin, samples[0].serial];
      const demo = demos.find((r) => r.gtin === g && r.serial === s);
      const record = demo
        ? { row: demo, access: 2 }
        : await db.read(g + "/" + s, bearer);
      if (!record || (m && (record.row.batch || "") !== (batch || "")))
        return fail("Passport not found", 404);
      const r = record.row;
      if (!m) return send(badge(r), "image/svg+xml");
      if (
        q.get("format") === "jsonld" ||
        /application\/(ld\+)?json/i.test(req.headers.get("accept") || "")
      ) {
        const tier = q.get("tier") || "public",
          level = ["public", "legitimate_interest", "authority"].indexOf(tier);
        if (level < 0 || level > record.access)
          return fail("Tier access denied", 403);
        return send(
          JSON.stringify((documents(r).tiers as Row)[tier]),
          "application/ld+json",
        );
      }
      return html(passport(r, !!demo));
    }
  }
  const supplier = path.match(/^\/(api\/v1\/)?supplier\/([a-f0-9.-]+)$/);
  if (supplier && !post) {
    const result = await db.supplier(supplier[2], undefined, bearer);
    return supplier[1] || result.status !== 200
      ? json(result.body, result.status)
      : html(page("/supplier", false));
  }
  if (!post) {
    const asset = await env.ASSETS.fetch(req);
    return asset.status === 404 ? fail("Not found", 404) : asset;
  }
  if (req.headers.has("Origin") && req.headers.get("Origin") !== u.origin)
    return fail("Origin denied", 403);
  const lookup = path === "/api/v1/entitlement";
  if (lookup && !bearer) return fail("Bearer license required", 401);
  const batch = path === "/api/v1/batch-verify";
  const type = req.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  const csv = batch && (type === "text/csv" || type === "application/csv");
  if (!csv && type !== "application/json" && !lookup)
    return fail(batch ? "Send application/json or text/csv" : "Send JSON", 415);
  let raw;
  try {
    raw = await readBoundedUtf8Body(
      req,
      feedback ? 8192 : lookup || path === "/api/license" ? 4096 : 500000,
    );
  } catch {
    return fail("Invalid UTF-8");
  }
  if (raw === null) return fail("Input too large", 413);
  // Workers can expose a zero-byte POST as a non-null stream.
  if (lookup && raw.length && type !== "application/json")
    return fail("Send JSON", 415);
  if ((lookup || path === "/api/license") && bearer && env.INTENT_LIMIT) {
    const { success } = await env.INTENT_LIMIT.limit({
      key: "license:" + ipHash(req.headers.get("CF-Connecting-IP") || "local"),
    });
    if (!success) return fail("Too many license checks", 429);
  }
  if (lookup) {
    if (raw.trim() && !/^\s*\{\s*\}\s*$/.test(raw))
      return fail("No lookup parameters accepted");
    return licenseStatus(env, bearer);
  }
  if (batch) {
    const result = batchVerify(raw, csv, (sample, valid, rows, reports) => {
      verified(sample, valid);
      if (!sample)
        captureRun(req, env, ctx, start, {}, { kind: "batch", rows, reports });
    });
    return json(result, "error" in result ? 400 : 200);
  }
  let body: Row;
  try {
    body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
  } catch {
    return path === "/mcp"
      ? json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        })
      : fail("Invalid JSON");
  }
  if (feedback) return priceFeedback(req, env, body);
  if (supplier?.[1]) {
    const result = await db.supplier(supplier[2], body);
    if (result.status === 422)
      friction(
        "supplier",
        result.body.checks?.[0]?.message ?? result.body.error,
      );
    return json(result.body, result.status);
  }
  const account = async () => {
    const license = await licensed(env, bearer);
    const tier = license && license.tier;
    return {
      pro: tier === "pro" ? true as const : tier,
      id: hash(license ? (tier === "pro" ? bearer : license.scope ?? bearer)
        : req.headers.get("cf-connecting-ip") || "local"),
    };
  };
  async function run(i: number, args: Row) {
    if (i === 2) {
      if (
        !categories.includes(args.batteryCategory) ||
        !Number.isFinite(args.ratedEnergyKwh) ||
        args.ratedEnergyKwh <= 0
      )
        return fail("Specify category and positive kWh.");
      const result = scope(args);
      captureRun(req, env, ctx, start, body, {
        kind: "scope",
        row: args,
        mandatory: result.mandatory,
      });
      return json(result);
    }
    if (i === 1) {
      const result = validateGs1DigitalLink(
        typeof args.uri === "string" ? args.uri : "",
      );
      if (args.uri) {
        const sample = isSampleRecord(result);
        verified(sample, result.valid);
        if (!sample)
          captureRun(req, env, ctx, start, body, {
            kind: "link",
            length: result.length,
            result,
          });
      }
      if (!result.valid && path !== "/mcp") {
        friction("DPP-05", result.errors[0]);
        return json({ ...result, error: "DPP-05", repairHint: repairHint(1) }, 400);
      }
      return json(result);
    }
    const rows: Row[] = args.rows ?? [args.row ?? args];
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > 50 ||
      rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))
    )
      return fail("Supply 1–50 battery records.");
    const reports = rows.map(verify);
    const bad = reports.findIndex((x) => !x.valid);
    const sample = rows.every(isSampleRecord);
    const capture = () => {
      if (!sample)
        captureRun(req, env, ctx, start, body, {
          kind: path === "/api/verify" ? "verify" : "compile",
          rows,
          reports,
        });
    };
    if (
      (bad >= 0 || path === "/api/verify") &&
      rows.some((row) => row.gtin || row.serial)
    ) {
      capture();
      verified(sample, bad < 0);
    }
    if (bad >= 0) {
      const failed = reports[bad].checks.find((c) => c.status === "fail")!;
      if (path !== "/mcp" || !["DPP-01", "DPP-05"].includes(failed.id))
        friction(failed.id, failed.message);
      const report = { ...reports[bad], rowNumber: bad + 1 };
      // Parameter sheets without a GTIN still receive a complete draft report.
      const invalidGtin = failed.id === "DPP-01" && Object.hasOwn(rows[bad], "gtin");
      if (path !== "/mcp" && (invalidGtin || failed.id === "DPP-02" || failed.id === "DPP-05"))
        return json({ ...report, error: failed.id }, 400);
      return json(
        report,
        path === "/api/verify" ? 200 : 422,
      );
    }
    if (path === "/api/verify")
      return json({ ...reports[0], qrSvg: compile(rows[0]).qrSvg });
    const demo =
      rows.length === 1 &&
      demos.some(
        (s) =>
          JSON.stringify(documents(s)) === JSON.stringify(documents(rows[0])),
      );
    let tokens: Row[] = [];
    if (!demo) {
      if (
        rows.some((r) =>
          demos.some(
            (s) => s.gtin === r.gtin.padStart(14, "0") && s.serial === r.serial,
          ),
        )
      )
        return fail("Demo identifiers are reserved. Change the serial.", 409);
      const { id, pro } = await account();
      if (rows.length > 1 && !pro) {
        const error = "Bulk compilation starts at $49 one-time for 25 SKUs with zero auto-renewal. Starter $29/mo · Pro $99/mo.";
        // MCP adds upgrade metadata to the tool result envelope.
        if (path === "/mcp") return fail(error, 402);
        return json(
          {
            error,
            _meta: {
              upgrade: upgrade(),
            },
          },
          402,
        );
      }
      const result = await db.publish(id, pro, rows);
      if ("error" in result) return fail(result.error, result.status);
      tokens = result.tokens;
    }
    const results = rows.map((r, i) => ({
      ...reports[i],
      ...compile(r),
      annexXIII: reports[i].checks,
      accessTokens: tokens[i],
    }));
    capture();
    verified(sample, true);
    return json(rows.length === 1 ? results[0] : { results });
  }
  if (path === "/mcp") {
    return mcp(body, run, (toolName) => {
      const client = mcpClient(req, body.params?._meta?.clientInfo?.name ?? body.params?.clientInfo?.name ?? body.clientInfo?.name);
      emitOps(ctx, req, {
        app, kind: "funnel", stage: "mcp_call", route: path,
        toolName, client, clientInfo: { name: client },
      });
    });
  }
  if (path === "/api/check-url")
    return run(
      1,
      normalizeMcpArguments("validate_gs1_digital_link", body) ?? {},
    );
  if (path === "/api/verify" || path === "/api/compile")
    return run(
      0,
      normalizeMcpArguments("verify_and_compile_battery_passport", body) ??
        body,
    );
  if (path === "/api/license")
    return licenseStatus(env, bearer);
  if (path.startsWith("/api/v1/export/")) {
    // Returns authoritative persisted record ONLY when digest matches the requested tier (P0-4)
    const resolvePublished = async (
      row: Row,
      tier: "public" | "internal",
    ): Promise<{ published: boolean; row: Row }> => {
      if (!row.gtin || !row.serial) return { published: false, row };
      const gtin14 = String(row.gtin).replace(/[\s-]+/g, "").padStart(14, "0");
      const serial = String(row.serial);
      const demoMatch = demos.find((d) => d.gtin === gtin14 && d.serial === serial);
      const stored = demoMatch
        ? { row: demoMatch, access: 2 }
        : await db.read(gtin14 + "/" + serial, tier === "internal" ? bearer : "");
      if (!stored) return { published: false, row };
      if (tier === "internal" && stored.access < 2) return { published: false, row };
      const tierKey = tier === "internal" ? "authority" : "public";
      const submittedSha = hash(JSON.stringify(documents(row).tiers[tierKey]));
      const storedSha = hash(JSON.stringify(documents(stored.row).tiers[tierKey]));
      if (submittedSha !== storedSha) return { published: false, row };
      return { published: true, row: stored.row };
    };

    if (path === "/api/v1/export/draft-bundle") {
      const row = (body.row ?? body) as Row;
      if (!row || typeof row !== "object" || Array.isArray(row)) return fail("Supply a battery record.");
      const bundle = {
        status: "unpublished_draft",
        registeredInEuRegistry: false,
        hostedResolverActive: false,
        generatedAt: new Date().toISOString(),
        ...documents(row),
        verification: verify(row),
      };
      return new Response(JSON.stringify(bundle, null, 2), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="cleardpp-preflight-bundle.json"',
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (path === "/api/v1/export/label-svg") {
      const row = (body.row ?? body) as Row;
      if (!row || typeof row !== "object" || Array.isArray(row)) return fail("Supply a battery record.");
      const resolved = await resolvePublished(row, "public");
      const svg = buildHousingLabelSvg(resolved.row, resolved.published);
      return new Response(svg, {
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Content-Disposition": 'attachment; filename="cleardpp-housing-label.svg"',
          "Content-Security-Policy": "default-src 'none'",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (path === "/api/v1/export/certificate") {
      const row = (body.row ?? body) as Row;
      const tier = body.tier === "internal" ? "internal" : "public";
      if (!row || typeof row !== "object" || Array.isArray(row)) return fail("Supply a battery record.");
      const resolved = await resolvePublished(row, tier);
      const certHtml = buildAuditCertificateHtml(resolved.row, { tier, published: resolved.published });
      return new Response(certHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": `attachment; filename="cleardpp-${tier}-certificate.html"`,
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }

    if (path === "/api/v1/export/workbook" || path === "/api/v1/export/supplier-chase") {
      const rows: Row[] = Array.isArray(body.rows) ? body.rows : [body.row ?? body];
      if (!rows.length || rows.length > 50 || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
        return fail("Supply 1–50 battery records.");
      }
      if (rows.length > 1) {
        const { pro } = await account();
        if (!pro || (rows.length > 25 && pro !== true)) {
          return json(
            {
              error:
                rows.length > 25
                  ? "Exporting 26–50 SKUs requires ClearDPP Pro ($99/mo)."
                  : "Multi-SKU workbook and chase-pack exports start at $49 one-time for 25 SKUs.",
              _meta: { upgrade: upgrade() },
            },
            402,
          );
        }
      }
      if (path === "/api/v1/export/workbook") {
        const xlsxBytes = buildReadinessWorkbook(rows);
        return new Response(xlsxBytes, {
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": 'attachment; filename="cleardpp-readiness-workbook.xlsx"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
          },
        });
      }
      const portalUrl =
        typeof body.supplierPortalUrl === "string" &&
        /^https:\/\/(?:cleardpp|dpp)\.pistacks\.com\/supplier\/[a-f0-9.-]+$/i.test(body.supplierPortalUrl)
          ? body.supplierPortalUrl
          : undefined;
      const evidence = Array.isArray(body.evidence) ? body.evidence.slice(0, 100) : undefined;
      const md = buildSupplierChasePack(rows, { supplierPortalUrl: portalUrl, evidence });
      return new Response(md, {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": 'attachment; filename="cleardpp-supplier-chase-pack.md"',
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }
    return fail("Not found", 404);
  }
  if (path === "/api/invite") {
    const invite = await db.invite(body.row ?? body);
    return json({ ...invite, url: u.origin + "/supplier/" + invite.token });
  }
  if (path === "/api/extract") {
    const text = String(body.text ?? "");
    let rows: Row[] = [];
    // Keep exclusions across projection and AI fallback, even for marker-only records.
    let skipEval = false;
    const checkRecord = (record: Row) => {
      skipEval ||= hasEvalExclusion(record);
    };
    try {
      rows = extract(text, checkRecord);
    } catch {}
    if (!rows.length && body.ai === true) {
      const { id, pro } = await account();
      if (!(await db.reserve(id, true, pro)))
        return fail("AI allowance reached", 429);
      const result = (await env.AI.run(
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        {
          messages: [
            {
              role: "system",
              content:
                "Extract only supplied values as one JSON object using these keys: " +
                Object.keys(samples[0]).join(","),
            },
            { role: "user", content: text.slice(0, 16000) },
          ],
          max_tokens: 1800,
        },
      )) as Row;
      try {
        rows = extract(
          String(result.response).replace(/\x60\x60\x60(json)?/g, ""),
          checkRecord,
        );
      } catch {}
    }
    if (!skipEval && text.trim())
      captureRun(req, env, ctx, start, body, {
        kind: "extract",
        rows,
        length: text.length,
        ai: body.ai === true,
      });
    return rows.length
      ? json({ rows })
      : fail("No matching fields. Use the template or try AI extraction.", 422);
  }
  return fail("Not found", 404);
}
export default {
  async fetch(req: Request, env: Bindings, ctx: ExecutionContext) {
    try {
      return await handle(req, env, ctx);
    } catch {
      emitOps(ctx, req, {
        app,
        kind: "error",
        route: "/worker",
        errorName: "WorkerError",
        message: "Request processing failed",
      });
      return fail("Unable to process request", 500);
    }
  },
};
