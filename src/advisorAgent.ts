import { AIChatAgent } from "@cloudflare/ai-chat";
import { createAI } from "agents/models/ai-sdk";
import { convertToModelMessages, stepCountIs, streamText, tool, type GenerateTextOnFinishCallback, type ToolSet } from "ai";
import { z } from "zod";
import { canonicalLink, link } from "./compiler";
import { diagnoseGtin } from "./ingestPrimitives";
import type { EvidenceEntry } from "./ingestPrimitives";
import type { Row } from "./samples";
import { codes, scope, verify } from "./verifier";

// SECURITY INVARIANT: DppAdvisorAgent MUST NEVER access DPP_DO, POLAR_*, INTAKE_EMAIL, or OPS_EVAL_INGEST_TOKEN.

export type ActionProposal = {
  proposalId: string;
  workspaceId: string;
  rowId: string;
  baseRevision: number;
  title: string;
  reason: string;
  regulationRef: string;
  changes: { field: string; before: unknown; after: unknown }[];
  projectedPassed: number;
  projectedWarnings: number;
  projectedFailed: number;
  projectedValid: boolean;
  status: "pending" | "applied" | "dismissed" | "stale";
};

export type AdvisorWorkspaceSnapshot = {
  workspaceId: string;
  rowId: string;
  revision: number;
  data: Row;
  evidence: EvidenceEntry[];
};

export type AdvisorState = {
  workspace: AdvisorWorkspaceSnapshot | null;
  proposals: Record<string, ActionProposal>;
  turnCount: number;
};

const MAX_TURNS_PER_CONVERSATION = 40;
const MAX_PROMPT_CHARS = 4_000;

// Strict server-validated allowlist of fields the advisor may propose patching.
// Deliberately excludes economicOperatorEori, docReference, testReportRef, and ceMarked
// so the advisor cannot fabricate legal identifiers, lab reports, or CE/collection attestations.
const PATCHABLE_FIELDS = new Set([
  "model",
  "gtin",
  "serial",
  "batch",
  "manufacturerName",
  "manufacturingCountry",
  "manufacturingDate",
  "placingOnMarketDate",
  "batteryCategory",
  "taricCode",
  "ratedCapacityAh",
  "nominalVoltageV",
  "ratedEnergyKwh",
  "massKg",
  "minVoltageV",
  "maxVoltageV",
  "cycleLifeCount",
  "calendarLifeYears",
  "capacityFadeThresholdPct",
  "chemistry",
  "cellFormFactor",
  "carbonFootprintKgCo2ePerKwh",
  "cfRawMaterialsPct",
  "cfManufacturingPct",
  "cfDistributionPct",
  "cfEndOfLifePct",
  "carbonFootprintClass",
  "recycledCobaltPct",
  "recycledLithiumPct",
  "recycledNickelPct",
  "recycledLeadPct",
  "mercuryPpm",
  "cadmiumPpm",
  "leadPpm",
  "extinguishingAgent",
  "recyclingInstructions",
  "disassemblyManualUrl",
  "bmsGuidance",
]);

export function evaluateArticle8Applicability(row: Row, externalStorage?: boolean) {
  const cat = String(row.batteryCategory ?? "").trim().toUpperCase();
  const kwh = Number(row.ratedEnergyKwh);
  const chem = String(row.chemistry ?? "").trim();

  // P1-14: Never claim "Not applicable" when category, chemistry, or industrial energy is missing!
  if (!cat || !chem || (cat === "INDUSTRIAL" && (!Number.isFinite(kwh) || kwh <= 0))) {
    return {
      status: "undetermined_review_required" as const,
      documentationStatus: "undetermined_review_required" as const,
      minContentStatus: "undetermined_review_required" as const,
      art8_1_documentation:
        "undetermined_review_required (provide batteryCategory, chemistry, and ratedEnergyKwh to evaluate Article 8(1))",
      art8_2_min_content_2031:
        "undetermined_review_required (missing batteryCategory, chemistry, or industrial ratedEnergyKwh)",
      art8_3_revised_2036: "undetermined_review_required",
    };
  }

  const hasActiveRegulatedMaterials = ["NMC", "NCA", "LCO", "LFP", "LMO", "LTO", "Pb-Acid", "NiMH"].includes(chem);

  if (cat === "INDUSTRIAL" && kwh > 2 && externalStorage === undefined) {
    return {
      status: "undetermined_review_required" as const,
      documentationStatus: "undetermined_review_required" as const,
      minContentStatus: "undetermined_review_required" as const,
      art8_1_documentation:
        "undetermined_review_required (confirm whether this industrial battery > 2 kWh has exclusively external storage and verify delegated-act commencement date)",
      art8_2_min_content_2031:
        "undetermined_review_required (industrial > 2 kWh is in scope from 18 Aug 2031 UNLESS exclusively external storage)",
      art8_3_revised_2036: "undetermined_review_required",
      targets2031: { cobaltPct: 16, lithiumPct: 6, nickelPct: 6, leadPct: 85 },
      targets2036: { cobaltPct: 26, lithiumPct: 12, nickelPct: 15, leadPct: 85 },
    };
  }

  const inCoreGroup =
    cat === "EV" ||
    cat === "SLI" ||
    (cat === "INDUSTRIAL" && kwh > 2 && externalStorage === false);

  if (inCoreGroup && hasActiveRegulatedMaterials) {
    return {
      status: "applicable" as const,
      documentationStatus: "undetermined_review_required" as const,
      minContentStatus: "applicable_2031" as const,
      art8_1_documentation:
        "Applies from the later of 18 August 2028 or 24 months after entry into force of the Article 8(1) delegated act (commencement status: undetermined_review_required until delegated-act entry date is verified).",
      art8_2_min_content_2031:
        "Mandatory from 18 August 2031 (Co 16%, Li 6%, Ni 6%, Pb 85% where present in active materials).",
      art8_3_revised_2036:
        "Revised mandatory minimums from 18 August 2036 (Co 26%, Li 12%, Ni 15%, Pb 85%).",
      targets2031: { cobaltPct: 16, lithiumPct: 6, nickelPct: 6, leadPct: 85 },
      targets2036: { cobaltPct: 26, lithiumPct: 12, nickelPct: 15, leadPct: 85 },
    };
  }

  if (cat === "LMT" && hasActiveRegulatedMaterials) {
    return {
      status: "lmt_deferred_2033_2036" as const,
      documentationStatus: "applicable_2033" as const,
      minContentStatus: "applicable_2036" as const,
      art8_1_documentation: "Applies to LMT batteries from 18 August 2033.",
      art8_2_min_content_2031: "Not mandatory for LMT in 2031 (verifier advisory still flags readiness).",
      art8_3_revised_2036:
        "LMT enters mandatory minimum recycled-content scope on 18 August 2036 (Co 26%, Li 12%, Ni 15%, Pb 85%).",
      targets2036: { cobaltPct: 26, lithiumPct: 12, nickelPct: 15, leadPct: 85 },
    };
  }

  return {
    status: "outside_scope" as const,
    documentationStatus: "outside_scope" as const,
    minContentStatus: "outside_scope" as const,
    art8_1_documentation: "Outside Article 8 recycled-content scope for this declared category/chemistry.",
    art8_2_min_content_2031: "Not applicable for this declared category/chemistry.",
    art8_3_revised_2036: "Not applicable for this declared category/chemistry.",
  };
}

export class DppAdvisorAgent extends AIChatAgent<Env, AdvisorState> {
  initialState: AdvisorState = {
    workspace: null,
    proposals: {},
    turnCount: 0,
  };

  validateStateChange(nextState: AdvisorState, source: unknown): void {
    // Reject untrusted client state replacement — only server-side agent methods may mutate state.
    if (source !== "server") {
      throw new Error("Client-side state mutation is not permitted.");
    }
    if (!nextState || typeof nextState !== "object" || typeof nextState.turnCount !== "number" || nextState.turnCount < 0) {
      throw new Error("Invalid advisor state payload.");
    }
  }

  private createTools(turnSnapshot: AdvisorWorkspaceSnapshot | null) {
    return {
      inspect_passport_workspace: tool({
        description:
          "Inspect the active EU Battery Passport workspace, including current pack attributes, 26-rule Annex XIII pass/warning/fail status, Article 77 scope, and unconfirmed supplier evidence.",
        inputSchema: z.object({
          focus: z.string().optional().describe("Optional focus area such as 'failures', 'gtin', 'carbon', or 'all'"),
        }),
        execute: async () => {
          const ws = turnSnapshot;
          if (!ws) {
            return { loaded: false, message: "No battery pack is loaded in the workspace yet." };
          }
          const report = verify(ws.data);
          const passed = report.checks.filter((c) => c.status === "pass").length;
          const warnings = report.checks.filter((c) => c.status === "warning");
          const failures = report.checks.filter((c) => c.status === "fail");
          return {
            loaded: true,
            workspaceId: ws.workspaceId,
            rowId: ws.rowId,
            revision: ws.revision,
            summary: {
              passed,
              warnings: warnings.length,
              failed: failures.length,
              valid: report.valid,
              article77Mandatory: report.scope.mandatory,
              deadline: report.scope.deadline,
            },
            data: ws.data,
            failures,
            warnings,
            unconfirmedEvidence: (ws.evidence ?? []).filter((e) => e.reviewRequired).slice(0, 20),
          };
        },
      }),

      diagnose_gtin_and_gs1: tool({
        description:
          "Validate a GTIN-8/12/13/14 Mod-10 check digit (computing the exact corrected check digit if invalid) and build both legacy and canonical ISO/IEC 18975 GS1 Digital Link URIs.",
        inputSchema: z.object({
          gtin: z.string().describe("GTIN string (8, 12, 13, or 14 digits)"),
          serial: z.string().optional().describe("Serial identifier (AI 21)"),
          batch: z.string().optional().describe("Optional batch/lot identifier (AI 10)"),
        }),
        execute: async ({ gtin, serial, batch }) => {
          const diag = diagnoseGtin(gtin);
          const effectiveGtin = diag.gtin14 ?? diag.expectedGtin ?? gtin;
          const effectiveSerial = serial || String(turnSnapshot?.data?.serial ?? "SERIAL-001");
          const effectiveBatch = batch ?? String(turnSnapshot?.data?.batch ?? "");
          const canonical = canonicalLink({ gtin: effectiveGtin, serial: effectiveSerial, batch: effectiveBatch });
          const legacy = link({ gtin: effectiveGtin, serial: effectiveSerial, batch: effectiveBatch });
          return {
            ...diag,
            canonicalGs1DigitalLink: canonical,
            legacyGs1DigitalLink: legacy,
            canonicalLength: canonical.length,
            etchingRecommendedOk: canonical.length <= 120,
          };
        },
      }),

      evaluate_regulation_thresholds: tool({
        description:
          "Evaluate Regulation (EU) 2023/1542 Article 77 passport scope, Article 7 carbon footprint basis & lifecycle share sum, Article 8 recycled-content documentation & 2031/2036 targets, and EU CN/TARIC chemistry mapping.",
        inputSchema: z.object({
          externalStorage: z
            .boolean()
            .optional()
            .describe("For industrial batteries > 2 kWh: true if exclusively external storage, false if not, omit if unknown"),
        }),
        execute: async ({ externalStorage }) => {
          const row = turnSnapshot?.data ?? {};
          const art77 = scope(row);
          const art8 = evaluateArticle8Applicability(row, externalStorage);
          const expectedCn = typeof row.chemistry === "string" && Object.hasOwn(codes, row.chemistry) ? codes[row.chemistry] : null;
          const cfParts = [row.cfRawMaterialsPct, row.cfManufacturingPct, row.cfDistributionPct, row.cfEndOfLifePct];
          const cfNums = cfParts.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
          const cfSum = cfNums.length === 4 ? Number(cfNums.reduce((a, b) => a + b, 0).toFixed(4)) : null;
          const cfLifecycleBalanced = cfSum !== null && Math.abs(cfSum - 100) <= 0.5;
          return {
            article77: art77,
            article7: {
              intensityKgCo2ePerKwh: row.carbonFootprintKgCo2ePerKwh ?? null,
              performanceClass: row.carbonFootprintClass ?? null,
              lifecycleShareSumPct: cfSum,
              lifecycleSharesBalanced: cfLifecycleBalanced,
              basisNote:
                "Carbon footprint intensity under Art. 7(1)(d) is expressed in kg CO2e per kWh of total energy delivered over expected service life (not single-charge rated kWh).",
            },
            article8: art8,
            expectedCnCode: expectedCn,
            currentCnCode: row.taricCode ?? null,
          };
        },
      }),

      propose_passport_patch: tool({
        description:
          "Propose a verified, human-confirmed patch to fix failing EU Battery Passport checks (using human decimal units: kWh, Ah, V, kg, %, ppm, YYYY-MM-DD). Never fabricates EORI, lab report refs, DoC refs, or CE/collection confirmations.",
        inputSchema: z.object({
          title: z.string().describe("Short action title shown on the Confirm/Dismiss card"),
          reason: z.string().describe("Clear explanation of why this change fixes the compliance issue"),
          regulationRef: z.string().describe("Statutory or rule reference, e.g. 'Reg. (EU) 2023/1542 Art. 77 / DPP-02'"),
          patches: z
            .array(
              z.object({
                field: z.string().describe("Canonical field name, e.g. 'gtin', 'ratedEnergyKwh', 'carbonFootprintClass'"),
                value: z.string().describe("Proposed value in human decimal units as a string, e.g. '04260731420010', '0.72', 'B'"),
              }),
            )
            .describe("List of canonical battery passport field updates"),
        }),
        execute: async ({ title, reason, regulationRef, patches }) => {
          const ws = turnSnapshot;
          if (!ws) {
            return { error: "No battery pack is loaded in the workspace." };
          }
          const changes: { field: string; before: unknown; after: unknown }[] = [];
          const rejectedFields: string[] = [];
          const nextRow: Row = { ...ws.data };

          for (const item of patches) {
            const k = item.field;
            if (!PATCHABLE_FIELDS.has(k)) {
              rejectedFields.push(k);
              continue;
            }
            // Coerce to expected canonical type (number vs string) using samples[0]
            let v: string | number = item.value;
            if (
              [
                "ratedCapacityAh",
                "nominalVoltageV",
                "ratedEnergyKwh",
                "massKg",
                "minVoltageV",
                "maxVoltageV",
                "cycleLifeCount",
                "calendarLifeYears",
                "capacityFadeThresholdPct",
                "carbonFootprintKgCo2ePerKwh",
                "cfRawMaterialsPct",
                "cfManufacturingPct",
                "cfDistributionPct",
                "cfEndOfLifePct",
                "recycledCobaltPct",
                "recycledLithiumPct",
                "recycledNickelPct",
                "recycledLeadPct",
                "mercuryPpm",
                "cadmiumPpm",
                "leadPpm",
              ].includes(k)
            ) {
              const num = Number(item.value);
              if (!Number.isFinite(num)) {
                rejectedFields.push(k);
                continue;
              }
              v = num;
            }
            if (ws.data[k] !== v) {
              changes.push({ field: k, before: ws.data[k] ?? null, after: v });
              nextRow[k] = v;
            }
          }

          if (!changes.length) {
            return {
              error: rejectedFields.length
                ? `Cannot auto-patch protected legal/evidence fields (${rejectedFields.join(", ")}). Ask the user to supply and verify them manually.`
                : "No field values would change.",
            };
          }

          const projected = verify(nextRow);
          const proposalId = "prop_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
          // Mark stale immediately if the live workspace moved on while this turn was running (P1-13)
          const liveWs = this.state?.workspace;
          const stillCurrent =
            !liveWs ||
            (liveWs.workspaceId === ws.workspaceId &&
              liveWs.rowId === ws.rowId &&
              liveWs.revision === ws.revision);
          const proposal: ActionProposal = {
            proposalId,
            workspaceId: ws.workspaceId,
            rowId: ws.rowId,
            baseRevision: ws.revision,
            title,
            reason,
            regulationRef,
            changes,
            projectedPassed: projected.checks.filter((c) => c.status === "pass").length,
            projectedWarnings: projected.checks.filter((c) => c.status === "warning").length,
            projectedFailed: projected.checks.filter((c) => c.status === "fail").length,
            projectedValid: projected.valid,
            status: stillCurrent ? "pending" : "stale",
          };

          const proposals = { ...(this.state?.proposals ?? {}), [proposalId]: proposal };
          this.setState({
            workspace: liveWs ?? ws,
            proposals,
            turnCount: this.state?.turnCount ?? 0,
          });

          return {
            proposal,
            ...(rejectedFields.length
              ? { note: `Protected fields skipped (require manual user entry): ${rejectedFields.join(", ")}` }
              : {}),
          };
        },
      }),
    };
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const tail = url.pathname.split("/").pop();

    if (request.method === "POST" && tail === "sync") {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400 });
      }
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.slice(0, 64) : "";
      const rowId = typeof body.rowId === "string" ? body.rowId.slice(0, 64) : "";
      const revision = typeof body.revision === "number" && Number.isInteger(body.revision) && body.revision >= 0 ? body.revision : -1;
      const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as Row) : null;
      const evidence = Array.isArray(body.evidence) ? (body.evidence.slice(0, 100) as EvidenceEntry[]) : [];

      if (!workspaceId || !rowId || revision < 0 || !data) {
        return Response.json({ error: "Invalid workspace snapshot." }, { status: 400 });
      }

      // Reject obsolete revisions for the same workspace & row (P1-13)
      const currentWs = this.state?.workspace;
      if (
        currentWs &&
        currentWs.workspaceId === workspaceId &&
        currentWs.rowId === rowId &&
        revision < currentWs.revision
      ) {
        return Response.json(
          { error: "Obsolete workspace revision rejected.", currentRevision: currentWs.revision },
          { status: 409 },
        );
      }

      // Mark any pending proposals for older revisions / different workspaces as stale
      const nextProposals: Record<string, ActionProposal> = {};
      for (const [id, prop] of Object.entries(this.state?.proposals ?? {})) {
        if (
          prop.status === "pending" &&
          (prop.workspaceId !== workspaceId || prop.rowId !== rowId || prop.baseRevision !== revision)
        ) {
          nextProposals[id] = { ...prop, status: "stale" };
        } else {
          nextProposals[id] = prop;
        }
      }

      this.setState({
        workspace: { workspaceId, rowId, revision, data, evidence },
        proposals: nextProposals,
        turnCount: this.state?.turnCount ?? 0,
      });
      return Response.json({ ok: true, revision, proposals: nextProposals });
    }

    if (request.method === "POST" && tail === "proposal") {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400 });
      }
      const proposalId = typeof body.proposalId === "string" ? body.proposalId : "";
      const action = body.action === "apply" || body.action === "dismiss" ? body.action : null;
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
      const rowId = typeof body.rowId === "string" ? body.rowId : "";
      const revision = typeof body.revision === "number" ? body.revision : -1;

      const existing = this.state?.proposals?.[proposalId];
      if (!existing || !action) {
        return Response.json({ error: "Proposal not found." }, { status: 404 });
      }
      if (existing.status !== "pending") {
        return Response.json({ error: `Proposal already ${existing.status}.`, proposal: existing }, { status: 409 });
      }
      if (
        action === "apply" &&
        (existing.workspaceId !== workspaceId || existing.rowId !== rowId || existing.baseRevision !== revision)
      ) {
        const stale: ActionProposal = { ...existing, status: "stale" };
        this.setState({
          workspace: this.state.workspace,
          proposals: { ...this.state.proposals, [proposalId]: stale },
          turnCount: this.state.turnCount,
        });
        return Response.json({ error: "Proposal is outdated because the pack changed.", proposal: stale }, { status: 409 });
      }

      const updated: ActionProposal = { ...existing, status: action === "apply" ? "applied" : "dismissed" };
      this.setState({
        workspace: this.state.workspace,
        proposals: { ...this.state.proposals, [proposalId]: updated },
        turnCount: this.state.turnCount,
      });
      return Response.json({ ok: true, proposal: updated });
    }

    if (request.method === "GET" && tail === "proposals") {
      return Response.json({ proposals: this.state?.proposals ?? {} });
    }

    return super.onRequest(request);
  }

  async onChatMessage(
    onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: { abortSignal?: AbortSignal; body?: Record<string, unknown> },
  ): Promise<Response> {
    // Enforce revision ordering and capture immutable turnSnapshot BEFORE any async work (P1-13)
    const currentTurns = this.state?.turnCount ?? 0;
    if (currentTurns >= MAX_TURNS_PER_CONVERSATION) {
      return new Response("Conversation turn limit reached (40 turns). Start a new chat to continue.", { status: 429 });
    }

    const bodyWs = options?.body?.workspace as AdvisorWorkspaceSnapshot | undefined;
    const currentWs = this.state?.workspace ?? null;
    let effectiveWs = currentWs;
    let nextProposals = { ...(this.state?.proposals ?? {}) };

    if (bodyWs && bodyWs.workspaceId && bodyWs.rowId && typeof bodyWs.revision === "number" && bodyWs.data) {
      const isObsolete =
        currentWs &&
        currentWs.workspaceId === bodyWs.workspaceId &&
        currentWs.rowId === bodyWs.rowId &&
        bodyWs.revision < currentWs.revision;
      if (!isObsolete) {
        effectiveWs = {
          workspaceId: String(bodyWs.workspaceId).slice(0, 64),
          rowId: String(bodyWs.rowId).slice(0, 64),
          revision: bodyWs.revision,
          data: bodyWs.data,
          evidence: Array.isArray(bodyWs.evidence) ? bodyWs.evidence.slice(0, 100) : [],
        };
        const updatedProposals: Record<string, ActionProposal> = {};
        for (const [id, prop] of Object.entries(nextProposals)) {
          if (
            prop.status === "pending" &&
            (prop.workspaceId !== effectiveWs.workspaceId ||
              prop.rowId !== effectiveWs.rowId ||
              prop.baseRevision !== effectiveWs.revision)
          ) {
            updatedProposals[id] = { ...prop, status: "stale" };
          } else {
            updatedProposals[id] = prop;
          }
        }
        nextProposals = updatedProposals;
      }
    }

    const turnSnapshot: AdvisorWorkspaceSnapshot | null = effectiveWs
      ? {
          workspaceId: effectiveWs.workspaceId,
          rowId: effectiveWs.rowId,
          revision: effectiveWs.revision,
          data: { ...effectiveWs.data },
          evidence: [...(effectiveWs.evidence ?? [])],
        }
      : null;

    // Per-turn rate limiting inside onChatMessage (P0-4)
    if (this.env.INTENT_LIMIT) {
      const rateKey = `advisor-turn:${this.name.slice(0, 48)}`;
      const { success } = await this.env.INTENT_LIMIT.limit({ key: rateKey });
      if (!success) {
        return new Response("Too many advisor requests. Please wait a moment and try again.", { status: 429 });
      }
    }

    // Re-read live state after async rate-limit check so a concurrent /sync is never overwritten (P1-13)
    const latestState = this.state;
    const latestWs = latestState?.workspace ?? null;
    const newerArrived =
      latestWs &&
      (!effectiveWs ||
        latestWs.workspaceId !== effectiveWs.workspaceId ||
        latestWs.rowId !== effectiveWs.rowId ||
        latestWs.revision > effectiveWs.revision);

    this.setState({
      workspace: newerArrived ? latestWs : effectiveWs,
      proposals: newerArrived ? (latestState?.proposals ?? nextProposals) : nextProposals,
      turnCount: Math.max(latestState?.turnCount ?? 0, currentTurns) + 1,
    });

    // Bound latest user message length
    const lastMsg = this.messages[this.messages.length - 1];
    if (lastMsg?.role === "user") {
      const textLen = (lastMsg.parts ?? [])
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .reduce((acc, p) => acc + p.text.length, 0);
      if (textLen > MAX_PROMPT_CHARS) {
        return new Response(`Message exceeds ${MAX_PROMPT_CHARS} character limit.`, { status: 413 });
      }
    }

    const ai = createAI({ binding: this.env.AI });
    const tools = this.createTools(turnSnapshot);

    let activeContextBlock = "Active workspace: No pack loaded yet.";
    if (turnSnapshot) {
      const rep = verify(turnSnapshot.data);
      const fails = rep.checks.filter((c) => c.status === "fail").map((c) => `${c.id} (${c.field}): ${c.message}`);
      const warns = rep.checks.filter((c) => c.status === "warning").map((c) => `${c.id} (${c.field}): ${c.message}`);
      activeContextBlock = [
        `Active workspace pack (revision ${turnSnapshot.revision}):`,
        `- Model: ${turnSnapshot.data.model ?? "Unnamed"} | GTIN: ${turnSnapshot.data.gtin ?? "missing"} | Serial: ${turnSnapshot.data.serial ?? "missing"}`,
        `- Category: ${turnSnapshot.data.batteryCategory ?? "missing"} | Chemistry: ${turnSnapshot.data.chemistry ?? "missing"} | ${turnSnapshot.data.nominalVoltageV ?? "?"} V × ${turnSnapshot.data.ratedCapacityAh ?? "?"} Ah = ${turnSnapshot.data.ratedEnergyKwh ?? "?"} kWh`,
        `- Carbon: ${turnSnapshot.data.carbonFootprintKgCo2ePerKwh ?? "?"} kg CO2e/kWh, Class: ${turnSnapshot.data.carbonFootprintClass ?? "missing"}`,
        `- Failing checks (${fails.length}): ${fails.length ? fails.join(" ; ") : "None"}`,
        `- Warnings (${warns.length}): ${warns.length ? warns.join(" ; ") : "None"}`,
      ].join("\n");
    }

    const systemPrompt = [
      "You are the ClearDPP EU Battery Passport Engineer, a specialist in Regulation (EU) 2023/1542 (Article 7 Carbon Footprint, Article 8 Recycled Content, Article 77 & Annex XIII Battery Passport mandatory 18 February 2027) and ISO/IEC 18975 GS1 Digital Link.",
      activeContextBlock,
      "Use `diagnose_gtin_and_gs1` when checking or fixing GTIN Mod-10 check digits and GS1 URIs, and `evaluate_regulation_thresholds` for Article 77 scope and Article 8 documentation/minimum-content dates.",
      "Whenever concrete field corrections can fix failing checks on the active pack, ALWAYS call `propose_passport_patch` so the user receives a Confirm/Dismiss Action Proposal Card with projected score impact.",
      "STRICT INTEGRITY RULES:",
      "- Always write GS1 Digital Link URLs with explicit Application Identifiers /01/{gtin14}/21/{serial} (and optional /10/{batch}); NEVER omit /01/ or /21/.",
      "- Never invent EORI numbers, test report references, EU Declaration of Conformity references, or confirm CE + separate-collection markings on the user's behalf.",
      "- Never divide total embodied kg CO2e by single-charge rated kWh; Article 7 intensity is kg CO2e per kWh of total energy delivered over expected service life.",
      "- Never coerce ND, Below LOQ, or < X ppm detection limits to numeric zero.",
      "- Distinguish verifier validity (0 failures), perfect score (26/26 with 0 warnings), draft status, and permanent publication.",
      "- Be concise, structured, and cite exact rule IDs (e.g. DPP-02, DPP-06, DPP-11, DPP-17) and regulation articles.",
    ].join("\n");

    try {
      const result = streamText({
        model: ai("@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
        system: systemPrompt,
        messages: await convertToModelMessages(this.messages),
        tools,
        maxOutputTokens: 1200,
        stopWhen: stepCountIs(4),
        prepareStep: ({ stepNumber }) => (stepNumber >= 2 ? { activeTools: [] } : {}),
        abortSignal: options?.abortSignal,
        onFinish,
      });

      return result.toUIMessageStreamResponse();
    } catch {
      return new Response("The Battery Passport Engineer could not complete that response right now. Please try again.", {
        status: 502,
      });
    }
  }
}
