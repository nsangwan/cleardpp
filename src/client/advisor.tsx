import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";

type ActionProposal = {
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

type WorkspaceSnapshot = {
  workspaceId: string;
  rowId: string;
  revision: number;
  data: Record<string, unknown>;
  evidence: unknown[];
  scoreText?: string;
  failedCount?: number;
  filename?: string;
};

type WorkspaceBridge = {
  getActive: () => WorkspaceSnapshot;
  applyPatch: (
    workspaceId: string,
    rowId: string,
    baseRevision: number,
    changes: { field: string; after: unknown }[],
  ) => { ok: boolean; error?: string; revision?: number };
  subscribe: (fn: (snap: WorkspaceSnapshot) => void) => () => void;
};

declare global {
  interface Window {
    __cleardppWorkspace?: WorkspaceBridge;
    __cleardppOpenAdvisor?: (autoPrompt?: string) => void;
    __cleardppCloseAdvisor?: () => void;
    __cleardppPendingAdvisorOpen?: { prompt?: string } | null;
  }
}

function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage disabled
  }
}

function randomConvId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const TOOL_LABELS: Record<string, string> = {
  inspect_passport_workspace: "Inspecting battery passport workspace",
  diagnose_gtin_and_gs1: "Checking GTIN Mod-10 & GS1 Digital Link",
  evaluate_regulation_thresholds: "Evaluating Regulation (EU) 2023/1542 scope & targets",
  propose_passport_patch: "Preparing verified field patch proposal",
};

function ChatSession({
  room,
  workspace,
  onClose,
  onNewChat,
  pendingPrompt,
  onConsumedPrompt,
}: {
  room: string;
  workspace: WorkspaceSnapshot;
  onClose: () => void;
  onNewChat: () => void;
  pendingPrompt: string | null;
  onConsumedPrompt: () => void;
}) {
  const [input, setInput] = useState("");
  const [proposalStates, setProposalStates] = useState<Record<string, ActionProposal["status"]>>({});
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({});
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const agent = useAgent({
    agent: "dpp-advisor-agent",
    name: room,
  });

  const { messages, sendMessage, status, stop, clearHistory, error } = useAgentChat({
    agent,
  });

  const isStreaming = status === "submitted" || status === "streaming";

  // Sync persisted proposal statuses on mount / room switch
  useEffect(() => {
    let active = true;
    fetch(`/agents/dpp-advisor-agent/${encodeURIComponent(room)}/proposals`, {
      credentials: "same-origin",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { proposals?: Record<string, ActionProposal> } | null) => {
        if (!active || !data?.proposals) return;
        const map: Record<string, ActionProposal["status"]> = {};
        for (const [id, p] of Object.entries(data.proposals)) {
          map[id] = p.status;
        }
        setProposalStates(map);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [room]);

  // Sync canonical workspace snapshot to agent whenever revision or room changes
  const syncWorkspace = useCallback(async () => {
    await fetch(`/agents/dpp-advisor-agent/${encodeURIComponent(room)}/sync`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: workspace.workspaceId,
        rowId: workspace.rowId,
        revision: workspace.revision,
        data: workspace.data,
        evidence: workspace.evidence ?? [],
      }),
    }).catch(() => {});
  }, [room, workspace]);

  useEffect(() => {
    syncWorkspace();
  }, [syncWorkspace]);

  // Auto-scroll to newest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, isStreaming]);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const submitPrompt = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || isStreaming) return;
      setInput("");
      await syncWorkspace();
      await sendMessage(
        { text: trimmed },
        {
          body: {
            workspace: {
              workspaceId: workspace.workspaceId,
              rowId: workspace.rowId,
              revision: workspace.revision,
              data: workspace.data,
              evidence: workspace.evidence ?? [],
            },
          },
        },
      );
    },
    [isStreaming, sendMessage, syncWorkspace, workspace],
  );

  useEffect(() => {
    if (pendingPrompt && !isStreaming) {
      onConsumedPrompt();
      submitPrompt(pendingPrompt);
    }
  }, [pendingPrompt, isStreaming, onConsumedPrompt, submitPrompt]);

  const handleProposalAction = async (proposal: ActionProposal, action: "apply" | "dismiss") => {
    // Check local canonical workspace before committing server status (P1-12)
    const live = window.__cleardppWorkspace?.getActive() ?? workspace;
    if (
      action === "apply" &&
      (proposal.workspaceId !== live.workspaceId ||
        proposal.rowId !== live.rowId ||
        proposal.baseRevision !== live.revision)
    ) {
      setProposalStates((prev) => ({ ...prev, [proposal.proposalId]: "stale" }));
      setProposalErrors((prev) => ({
        ...prev,
        [proposal.proposalId]: "Pack changed since this proposal was generated.",
      }));
      return;
    }

    setBusyProposalId(proposal.proposalId);
    setProposalErrors((prev) => ({ ...prev, [proposal.proposalId]: "" }));
    try {
      const resp = await fetch(`/agents/dpp-advisor-agent/${encodeURIComponent(room)}/proposal`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposalId: proposal.proposalId,
          action,
          workspaceId: live.workspaceId,
          rowId: live.rowId,
          revision: live.revision,
        }),
      });
      const result = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        proposal?: ActionProposal;
      };
      if (!resp.ok || !result.ok) {
        const nextStatus = result.proposal?.status;
        if (nextStatus) {
          setProposalStates((prev) => ({ ...prev, [proposal.proposalId]: nextStatus }));
        }
        setProposalErrors((prev) => ({
          ...prev,
          [proposal.proposalId]: result.error || "Could not update proposal.",
        }));
        return;
      }
      const serverChanges = result.proposal?.changes ?? proposal.changes;
      if (action === "apply" && window.__cleardppWorkspace) {
        const applied = window.__cleardppWorkspace.applyPatch(
          live.workspaceId,
          live.rowId,
          live.revision,
          serverChanges.map((c) => ({ field: c.field, after: c.after })),
        );
        if (!applied.ok) {
          setProposalStates((prev) => ({ ...prev, [proposal.proposalId]: "stale" }));
          setProposalErrors((prev) => ({
            ...prev,
            [proposal.proposalId]: applied.error || "Pack changed before applying.",
          }));
          return;
        }
      }
      setProposalStates((prev) => ({
        ...prev,
        [proposal.proposalId]: action === "apply" ? "applied" : "dismissed",
      }));
    } catch {
      setProposalErrors((prev) => ({
        ...prev,
        [proposal.proposalId]: "Network error updating proposal.",
      }));
    } finally {
      setBusyProposalId(null);
    }
  };

  const quickPrompts = useMemo(
    () => [
      "Audit failing checks and propose fixes",
      "Check GTIN Mod-10 and GS1 Digital Link",
      "Explain Article 77 & Article 8 timelines for this pack",
    ],
    [],
  );

  return (
    <div className="advisor-panel" role="dialog" aria-label="EU Battery Passport Engineer">
      <div className="advisor-header">
        <div>
          <strong className="advisor-title">EU Battery Passport Engineer</strong>
          <div className="advisor-context">
            <span>{String(workspace.data.model || workspace.data.serial || "Active Pack")}</span>
            {workspace.scoreText ? <span className="advisor-pill">{workspace.scoreText}</span> : null}
            {workspace.filename ? <span className="advisor-pill">{workspace.filename}</span> : null}
          </div>
        </div>
        <div className="advisor-header-actions">
          <button
            type="button"
            className="advisor-btn-ghost"
            onClick={() => {
              clearHistory();
              onNewChat();
            }}
          >
            New chat
          </button>
          <button type="button" className="advisor-btn-ghost" onClick={onClose} aria-label="Close engineer panel">
            ✕
          </button>
        </div>
      </div>

      <div className="advisor-messages" aria-live="polite">
        {messages.length === 0 ? (
          <div className="advisor-empty">
            <p>
              Ask about failing Annex XIII rules, GTIN Mod-10 check digits, Article 7 carbon footprint basis, or
              Article 8 recycled-content dates. Proposed edits require your confirmation before modifying the pack.
            </p>
            <div className="advisor-chips">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="advisor-chip"
                  onClick={() => submitPrompt(prompt)}
                  disabled={isStreaming}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((msg) => (
          <div key={msg.id} className={`advisor-msg advisor-msg-${msg.role}`}>
            <div className="advisor-msg-role">{msg.role === "user" ? "You" : "Passport Engineer"}</div>
            <div className="advisor-msg-body">
              {(msg.parts ?? []).map((part, idx) => {
                if (part.type === "text") {
                  return (
                    <div key={idx} className="advisor-text">
                      {part.text}
                    </div>
                  );
                }
                if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
                  const p = part as {
                    type: string;
                    toolName?: string;
                    state?: string;
                    output?: { proposal?: ActionProposal; error?: string };
                  };
                  const toolName = p.toolName || part.type.replace(/^tool-/, "");
                  const isDone = p.state === "output-available" || p.state === "result";
                  const proposal = p.output?.proposal;

                  return (
                    <div key={idx} className="advisor-tool-wrap">
                      <details className="advisor-tool-card">
                        <summary>
                          <span className={`advisor-dot ${isDone ? "done" : "running"}`} />
                          <span>{TOOL_LABELS[toolName] || toolName}</span>
                          <span className="advisor-tool-state">{isDone ? "Done" : "Running…"}</span>
                        </summary>
                        {p.output ? (
                          <pre className="advisor-tool-json">{JSON.stringify(p.output, null, 2).slice(0, 1200)}</pre>
                        ) : null}
                      </details>

                      {proposal ? (
                        <ProposalCard
                          proposal={proposal}
                          effectiveStatus={
                            proposalStates[proposal.proposalId] ??
                            (proposal.workspaceId !== workspace.workspaceId ||
                            proposal.rowId !== workspace.rowId ||
                            proposal.baseRevision !== workspace.revision
                              ? "stale"
                              : proposal.status)
                          }
                          busy={busyProposalId === proposal.proposalId}
                          errorText={proposalErrors[proposal.proposalId]}
                          onApply={() => handleProposalAction(proposal, "apply")}
                          onDismiss={() => handleProposalAction(proposal, "dismiss")}
                        />
                      ) : null}
                    </div>
                  );
                }
                return null;
              })}
            </div>
          </div>
        ))}

        {isStreaming ? (
          <div className="advisor-typing" role="status">
            <span className="advisor-spinner" />
            <span>Analyzing Regulation (EU) 2023/1542 checks…</span>
          </div>
        ) : null}

        {error ? (
          <div className="advisor-error" role="alert">
            {error.message || "Unable to reach the Battery Passport Engineer. Please retry."}
          </div>
        ) : null}
        <div ref={messagesEndRef} />
      </div>

      <form
        className="advisor-composer"
        onSubmit={(e) => {
          e.preventDefault();
          submitPrompt(input);
        }}
      >
        <textarea
          ref={inputRef}
          rows={2}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submitPrompt(input);
            }
          }}
          placeholder="Ask to fix failing checks, verify GTIN/GS1, or explain Annex XIII requirements…"
          maxLength={4000}
          aria-label="Message EU Battery Passport Engineer"
        />
        <div className="advisor-composer-actions">
          {isStreaming ? (
            <button type="button" className="secondary" onClick={() => stop()}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!input.trim()}>
              Send →
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function ProposalCard({
  proposal,
  effectiveStatus,
  busy,
  errorText,
  onApply,
  onDismiss,
}: {
  proposal: ActionProposal;
  effectiveStatus: ActionProposal["status"];
  busy: boolean;
  errorText?: string;
  onApply: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className={`advisor-proposal advisor-proposal-${effectiveStatus}`}>
      <div className="advisor-proposal-head">
        <strong>{proposal.title}</strong>
        <span className="advisor-proposal-ref">{proposal.regulationRef}</span>
      </div>
      <p className="advisor-proposal-reason">{proposal.reason}</p>
      <table className="advisor-diff-table">
        <thead>
          <tr>
            <th>Field</th>
            <th>Current</th>
            <th>Proposed</th>
          </tr>
        </thead>
        <tbody>
          {proposal.changes.map((ch) => (
            <tr key={ch.field}>
              <td>
                <code>{ch.field}</code>
              </td>
              <td>{ch.before == null || ch.before === "" ? "—" : String(ch.before)}</td>
              <td>
                <strong>{String(ch.after)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="advisor-proposal-impact">
        Projected: <strong>{proposal.projectedPassed} passed</strong> · {proposal.projectedWarnings} warnings ·{" "}
        {proposal.projectedFailed} failed
      </div>
      {errorText ? (
        <div className="advisor-error" role="alert">
          {errorText}
        </div>
      ) : null}
      <div className="advisor-proposal-actions">
        {effectiveStatus === "pending" ? (
          <>
            <button type="button" onClick={onApply} disabled={busy}>
              {busy ? "Applying…" : "Confirm & Apply"}
            </button>
            <button type="button" className="secondary" onClick={onDismiss} disabled={busy}>
              Dismiss
            </button>
          </>
        ) : (
          <span className="advisor-status-badge">
            {effectiveStatus === "applied"
              ? "Applied to pack ✓"
              : effectiveStatus === "dismissed"
                ? "Dismissed"
                : "Outdated — pack was edited"}
          </span>
        )}
      </div>
    </div>
  );
}

function AdvisorShell() {
  const [open, setOpen] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [convId, setConvId] = useState<string>(() => {
    const existing = safeStorageGet("cleardpp_advisor_conv");
    if (existing && /^[a-f0-9]{8,24}$/.test(existing)) return existing;
    const fresh = randomConvId();
    safeStorageSet("cleardpp_advisor_conv", fresh);
    return fresh;
  });
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot>(() => {
    return (
      window.__cleardppWorkspace?.getActive() ?? {
        workspaceId: "ws-init",
        rowId: "row-1",
        revision: 0,
        data: {},
        evidence: [],
      }
    );
  });

  useEffect(() => {
    if (!window.__cleardppWorkspace) return;
    return window.__cleardppWorkspace.subscribe((snap) => setWorkspace(snap));
  }, []);

  const ensureSession = useCallback(async () => {
    if (sessionId) return sessionId;
    setSessionError(null);
    try {
      const resp = await fetch("/api/v1/advisor/session", {
        method: "POST",
        credentials: "same-origin",
      });
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; sessionId?: string; error?: string };
      if (!resp.ok || !data.ok || !data.sessionId) {
        setSessionError(data.error || "Could not start advisor session.");
        return null;
      }
      setSessionId(data.sessionId);
      return data.sessionId;
    } catch {
      setSessionError("Network error starting advisor session.");
      return null;
    }
  }, [sessionId]);

  const openPanel = useCallback(
    (autoPrompt?: string) => {
      setOpen(true);
      const rootEl = document.getElementById("advisor-root");
      if (rootEl) rootEl.hidden = false;
      if (autoPrompt) setPendingPrompt(autoPrompt);
      ensureSession();
    },
    [ensureSession],
  );

  const closePanel = useCallback(() => {
    setOpen(false);
    const rootEl = document.getElementById("advisor-root");
    if (rootEl) rootEl.hidden = true;
    const trigger = document.getElementById("open-advisor");
    if (trigger) trigger.focus();
  }, []);

  useEffect(() => {
    window.__cleardppOpenAdvisor = openPanel;
    window.__cleardppCloseAdvisor = closePanel;
    // Complete first-click open handshake if triggered while script was loading (P1-11)
    if (window.__cleardppPendingAdvisorOpen) {
      const pending = window.__cleardppPendingAdvisorOpen;
      window.__cleardppPendingAdvisorOpen = null;
      openPanel(pending.prompt);
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) closePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, openPanel, closePanel]);

  if (!open) return null;

  const room = sessionId ? `s-${sessionId}-${convId}` : null;

  return (
    <div className="advisor-backdrop">
      {sessionError ? (
        <div className="advisor-panel">
          <div className="advisor-header">
            <strong className="advisor-title">EU Battery Passport Engineer</strong>
            <button type="button" className="advisor-btn-ghost" onClick={closePanel}>
              ✕
            </button>
          </div>
          <div className="advisor-error" role="alert">
            {sessionError}
          </div>
        </div>
      ) : room ? (
        <ChatSession
          key={room}
          room={room}
          workspace={workspace}
          onClose={closePanel}
          onNewChat={() => {
            const next = randomConvId();
            safeStorageSet("cleardpp_advisor_conv", next);
            setConvId(next);
          }}
          pendingPrompt={pendingPrompt}
          onConsumedPrompt={() => setPendingPrompt(null)}
        />
      ) : (
        <div className="advisor-panel">
          <div className="advisor-header">
            <strong className="advisor-title">EU Battery Passport Engineer</strong>
            <button type="button" className="advisor-btn-ghost" onClick={closePanel}>
              ✕
            </button>
          </div>
          <div className="advisor-typing">
            <span className="advisor-spinner" />
            <span>Connecting secure session…</span>
          </div>
        </div>
      )}
    </div>
  );
}

const mountEl = document.getElementById("advisor-root");
if (mountEl) {
  createRoot(mountEl).render(<AdvisorShell />);
}
