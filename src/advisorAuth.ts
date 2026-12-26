import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_TTL_SECONDS = 86_400; // 24 hours

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function cookieNameForUrl(url: URL): string {
  return url.protocol === "https:" ? "__Host-cleardpp_advisor_sid" : "cleardpp_advisor_sid";
}

function deriveSigningKey(env: { ADVISOR_SESSION_SECRET?: string; POLAR_WEBHOOK_SECRET?: string }, url: URL): string | null {
  const baseSecret = env.ADVISOR_SESSION_SECRET || env.POLAR_WEBHOOK_SECRET;
  if (baseSecret) {
    return createHmac("sha256", baseSecret).update("cleardpp-advisor-session-v1").digest("hex");
  }
  if (isLocalhost(url.hostname)) {
    return createHmac("sha256", "cleardpp-local-dev-only-secret").update("cleardpp-advisor-session-v1").digest("hex");
  }
  return null; // Fail closed in production when signing material is unavailable
}

function signToken(sessionId: string, exp: number, key: string): string {
  return createHmac("sha256", key).update(`${sessionId}.${exp}`).digest("hex");
}

export function mintAdvisorSession(
  env: { ADVISOR_SESSION_SECRET?: string; POLAR_WEBHOOK_SECRET?: string },
  url: URL,
): { sessionId: string; setCookie: string; expiresAt: number } | null {
  const key = deriveSigningKey(env, url);
  if (!key) return null;
  const sessionId = randomBytes(16).toString("hex");
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const sig = signToken(sessionId, exp, key);
  const name = cookieNameForUrl(url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  const setCookie = `${name}=${sessionId}.${exp}.${sig}${secure}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
  return { sessionId, setCookie, expiresAt: exp * 1000 };
}

export function clearAdvisorSessionCookie(url: URL): string {
  const name = cookieNameForUrl(url);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${name}=; Max-Age=0${secure}; HttpOnly; SameSite=Lax; Path=/`;
}

export function readVerifiedAdvisorSession(
  req: Request,
  env: { ADVISOR_SESSION_SECRET?: string; POLAR_WEBHOOK_SECRET?: string },
  url: URL,
): { sessionId: string; exp: number } | null {
  const key = deriveSigningKey(env, url);
  if (!key) return null;
  const cookieHeader = req.headers.get("cookie") ?? "";
  const targetName = cookieNameForUrl(url);
  const pairs = cookieHeader.split(";").map((p) => p.trim());
  let rawVal = "";
  for (const pair of pairs) {
    if (pair.startsWith(targetName + "=")) {
      rawVal = pair.slice(targetName.length + 1);
      break;
    }
  }
  if (!rawVal) return null;
  const parts = rawVal.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, expStr, sig] = parts;
  if (!/^[a-f0-9]{32}$/.test(sessionId) || !/^\d+$/.test(expStr) || !/^[a-f0-9]{64}$/.test(sig)) {
    return null;
  }
  const exp = Number(expStr);
  if (exp <= Math.floor(Date.now() / 1000)) return null;
  const expected = signToken(sessionId, exp, key);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { sessionId, exp };
}

/**
 * Method-aware Origin enforcement (P0-4):
 * - WebSocket upgrades and mutating HTTP (POST/PUT/PATCH/DELETE) MUST carry Origin === url.origin.
 * - Authenticated read-only GET requests allow omitted Origin (standard browser same-origin GET)
 *   while still rejecting mismatched Origin or cross-site Sec-Fetch-Site.
 */
export function isAllowedAdvisorOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  const isWs = (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  const isReadOnly = req.method === "GET" || req.method === "HEAD";

  if (isWs || !isReadOnly) {
    return origin === url.origin;
  }
  if (origin !== null) {
    return origin === url.origin;
  }
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  return true;
}

export function isRoomOwnedBySession(room: string, sessionId: string): boolean {
  return room.startsWith(`s-${sessionId}-`) && /^s-[a-f0-9]{32}-[a-zA-Z0-9_-]{4,48}$/.test(room);
}
