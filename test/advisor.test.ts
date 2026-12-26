import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { evaluateArticle8Applicability } from "../src/advisorAgent";
import {
  isAllowedAdvisorOrigin,
  isRoomOwnedBySession,
  mintAdvisorSession,
  readVerifiedAdvisorSession,
} from "../src/advisorAuth";
import { samples } from "../src/samples";

describe("Pillar 2 — Advisor Session Auth, Isolation, Article 8 & Sync", () => {
  it("mints HTTPS __Host- cookies with Secure; HttpOnly; SameSite=Lax; Path=/ and fails closed without prod secret", () => {
    const prodUrl = new URL("https://cleardpp.pistacks.com/api/v1/advisor/session");
    expect(mintAdvisorSession({}, prodUrl)).toBeNull();

    const minted = mintAdvisorSession({ POLAR_WEBHOOK_SECRET: "test-secret-xyz" }, prodUrl);
    expect(minted).not.toBeNull();
    expect(minted!.setCookie).toContain("__Host-cleardpp_advisor_sid=");
    expect(minted!.setCookie).toContain("Secure");
    expect(minted!.setCookie).toContain("HttpOnly");
    expect(minted!.setCookie).toContain("SameSite=Lax");
    expect(minted!.setCookie).toContain("Path=/");
    expect(minted!.setCookie).not.toContain("Domain=");

    const cookiePair = minted!.setCookie.split(";")[0];
    const verified = readVerifiedAdvisorSession(
      new Request(prodUrl, { headers: { Cookie: cookiePair } }),
      { POLAR_WEBHOOK_SECRET: "test-secret-xyz" },
      prodUrl,
    );
    expect(verified?.sessionId).toBe(minted!.sessionId);
    expect(isRoomOwnedBySession(`s-${minted!.sessionId}-conv01`, minted!.sessionId)).toBe(true);
    expect(isRoomOwnedBySession(`s-${"0".repeat(32)}-conv01`, minted!.sessionId)).toBe(false);
  });

  it("enforces method-aware Origin checks (allowing same-origin GET without Origin, blocking POST/WS without Origin)", () => {
    const url = new URL("https://cleardpp.pistacks.com/agents/dpp-advisor-agent/s-abc-123/get-messages");
    expect(isAllowedAdvisorOrigin(new Request(url, { method: "GET" }), url)).toBe(true);
    expect(
      isAllowedAdvisorOrigin(new Request(url, { method: "GET", headers: { "Sec-Fetch-Site": "cross-site" } }), url),
    ).toBe(false);
    expect(isAllowedAdvisorOrigin(new Request(url, { method: "POST" }), url)).toBe(false);
    expect(
      isAllowedAdvisorOrigin(
        new Request(url, { method: "POST", headers: { Origin: "https://cleardpp.pistacks.com" } }),
        url,
      ),
    ).toBe(true);
    expect(
      isAllowedAdvisorOrigin(new Request(url, { method: "GET", headers: { Upgrade: "websocket" } }), url),
    ).toBe(false);
  });

  it("evaluates full Article 8(1), 8(2), and 8(3) applicability including LMT 2033/2036 and industrial external-storage review", () => {
    const ev = evaluateArticle8Applicability(samples[3]);
    expect(ev.status).toBe("applicable");
    expect(ev.art8_1_documentation).toContain("18 August 2028");
    expect(ev.art8_1_documentation).toContain("delegated act");

    const lmt = evaluateArticle8Applicability(samples[0]);
    expect(lmt.status).toBe("lmt_deferred_2033_2036");
    expect(lmt.art8_1_documentation).toContain("18 August 2033");
    expect(lmt.art8_3_revised_2036).toContain("18 August 2036");

    const indUnknown = evaluateArticle8Applicability(samples[1]);
    expect(indUnknown.status).toBe("undetermined_review_required");

    const indInScope = evaluateArticle8Applicability(samples[1], false);
    expect(indInScope.status).toBe("applicable");
  });

  it("rejects unauthorized agent namespaces (404), unauthenticated requests (401), and cross-session rooms (403)", async () => {
    // Non-advisor DO namespace is completely unreachable via /agents/*
    const otherNs = await SELF.fetch("http://localhost/agents/dpp-workspace-do/public-registry", {
      headers: { Origin: "http://localhost" },
    });
    expect(otherNs.status).toBe(404);

    // Unauthenticated request to advisor agent -> 401
    const unauth = await SELF.fetch("http://localhost/agents/dpp-advisor-agent/s-1234-room/proposals", {
      headers: { Origin: "http://localhost" },
    });
    expect(unauth.status).toBe(401);

    // Mint a local session cookie and verify own room succeeds while foreign room is 403
    const sessionResp = await SELF.fetch("http://localhost/api/v1/advisor/session", {
      method: "POST",
      headers: { Origin: "http://localhost" },
    });
    expect(sessionResp.status).toBe(200);
    const cookie = sessionResp.headers.get("set-cookie")!.split(";")[0];
    const { sessionId } = (await sessionResp.json()) as { sessionId: string };

    const foreignRoom = await SELF.fetch(
      `http://localhost/agents/dpp-advisor-agent/s-${"f".repeat(32)}-room1/proposals`,
      { headers: { Cookie: cookie } },
    );
    expect(foreignRoom.status).toBe(403);

    const ownRoom = `s-${sessionId}-conv01`;
    const syncResp = await SELF.fetch(`http://localhost/agents/dpp-advisor-agent/${ownRoom}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie: cookie },
      body: JSON.stringify({
        workspaceId: "ws-1",
        rowId: "row-1",
        revision: 2,
        data: samples[2],
        evidence: [],
      }),
    });
    expect(syncResp.status).toBe(200);
    expect(await syncResp.json()).toMatchObject({ ok: true, revision: 2 });

    // Obsolete revision for same workspace/row is rejected with 409 (P1-13)
    const staleSync = await SELF.fetch(`http://localhost/agents/dpp-advisor-agent/${ownRoom}/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie: cookie },
      body: JSON.stringify({
        workspaceId: "ws-1",
        rowId: "row-1",
        revision: 1,
        data: samples[2],
        evidence: [],
      }),
    });
    expect(staleSync.status).toBe(409);

    // Incomplete row in Article 8 returns undetermined_review_required (P1-14)
    const incomplete = evaluateArticle8Applicability({});
    expect(incomplete.status).toBe("undetermined_review_required");
    expect(incomplete.documentationStatus).toBe("undetermined_review_required");
    expect(incomplete.minContentStatus).toBe("undetermined_review_required");
  });
});
