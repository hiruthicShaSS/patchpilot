import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, Flag, Hammer, PauseCircle, RotateCcw, SkipForward, Stethoscope, Undo2 } from "lucide-react";
import { api } from "./api";
import type { RunFailure } from "../server/shared/types";
import { Badge, Button, Code, STEP_ICON, Spinner, cx } from "./ui";

const CAUSE: Record<string, string> = {
  slow_start: "Still starting",
  wrong_check: "Wrong health check",
  config_needed: "Needs configuration",
  crash: "Crashing",
  image_problem: "Image problem",
  unknown: "Unclear",
};

function countdown(deadline?: string) {
  if (!deadline) return null;
  const s = Math.max(0, Math.round((Date.parse(deadline) - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Shown when a run stopped at a failed step: diagnosis, proposed fix and the user's options. */
export function PausedPanel({ runId, failure, stepTitle, onDecided }: { runId: number; failure: RunFailure; stepTitle: string; onDecided: () => void }) {
  const [, tick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [ackExec, setAckExec] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const d = failure.diagnosis;
  const fixHasExec = failure.fixSteps?.some((s) => s.type === "exec");
  const recommended = d?.recommendation;

  const rp = failure.restorePoint;
  async function act(action: "fix" | "retry" | "skip" | "rollback" | "keep") {
    if (action === "rollback" && !confirm("Roll back to the previous version (and data, where the new version touched it)?")) return;
    if (action === "keep" && !confirm(`Keep everything up to "${rp?.label}" and undo only what came after?`)) return;
    setBusy(action);
    setErr("");
    try {
      await api.decide(runId, action, { acknowledgeExec: ackExec });
      onDecided();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="overflow-hidden rounded-xl border border-warn/50 bg-panel">
      <header className="flex flex-wrap items-start gap-3 border-b border-line bg-warn/5 px-4 py-3">
        <PauseCircle className="mt-0.5 size-5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">Paused at “{stepTitle}”. Nothing has been rolled back yet.</p>
          <p className="mt-0.5 break-words text-sm text-muted">{failure.error}</p>
        </div>
        {failure.deadline && (
          <span className="rounded-md bg-panel-2 px-2 py-1 text-xs tabular-nums text-muted" title="PatchPilot rolls back on its own if nobody decides">
            auto-rollback in {countdown(failure.deadline)}
          </span>
        )}
      </header>

      <div className="space-y-4 p-4">
        {!d ? (
          <div className="flex items-center gap-2 text-sm text-muted"><Spinner /> Diagnosing: reading logs, checking which ports the app listens on…</div>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <Stethoscope className="mt-0.5 size-4 shrink-0 text-accent" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={d.cause === "crash" || d.cause === "image_problem" ? "bad" : d.cause === "unknown" ? "muted" : "warn"}>{CAUSE[d.cause] ?? d.cause}</Badge>
                  <Badge tone="muted">{d.confidence} confidence</Badge>
                  {d.model && <span className="text-xs text-muted">{d.model}</span>}
                </div>
                <p className="text-sm leading-relaxed">{d.summary}</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  <span>container: <span className="text-fg">{d.facts.container}</span> ({d.facts.status}{d.facts.restarts ? `, ${d.facts.restarts} restarts` : ""}{d.facts.health ? `, ${d.facts.health}` : ""})</span>
                  <span>listening on: <span className="font-mono text-fg">{d.facts.listeningPorts.length ? d.facts.listeningPorts.join(", ") : "unknown"}</span></span>
                  <span>{d.facts.stillLogging ? "still writing logs" : "logs quiet"}</span>
                </div>
                {d.facts.logTail.length > 0 && (
                  <div>
                    <button onClick={() => setShowLogs(!showLogs)} className="flex items-center gap-1 text-xs text-muted hover:text-fg">
                      <ChevronDown className={cx("size-3.5 transition-transform", showLogs && "rotate-180")} /> Last {d.facts.logTail.length} log lines
                    </button>
                    {showLogs && <Code className="mt-2 max-h-64 overflow-y-auto">{d.facts.logTail.join("\n")}</Code>}
                  </div>
                )}
              </div>
            </div>

            {failure.fixSteps?.length ? (
              <div className={cx("rounded-lg border p-3", recommended === "fix" ? "border-accent/50 bg-accent/5" : "border-line")}>
                <p className="flex items-center gap-2 text-sm font-medium"><Hammer className="size-4 text-accent" /> Proposed fix{recommended === "fix" && <Badge tone="accent">recommended</Badge>}</p>
                <p className="mt-1 text-sm text-muted">{d.fix?.explanation}</p>
                <ul className="mt-2 space-y-1.5">
                  {failure.fixSteps.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="text-muted">{STEP_ICON[s.type]}</span>
                      <span>{s.title}</span>
                      <code className="font-mono text-xs text-muted">
                        {s.url ?? ""}{s.timeoutSec ? ` · wait up to ${Math.round(s.timeoutSec / 60) || 1} min` : ""}{s.command ? s.command.join(" ") : ""}
                        {s.envSet?.map((e) => `${e.name}=${e.value}`).join(" ")}
                      </code>
                      {s.requiresApproval && <Badge tone="bad">runs a command</Badge>}
                    </li>
                  ))}
                </ul>
                {fixHasExec && (
                  <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={ackExec} onChange={(e) => setAckExec(e.target.checked)} className="accent-[var(--accent)]" /> I reviewed the command this fix runs</label>
                )}
              </div>
            ) : null}
            {failure.fixProblems?.length ? (
              <p className="flex items-start gap-2 text-xs text-warn"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> Parts of the suggested fix were refused by the safety checks: {failure.fixProblems.join(" ")}</p>
            ) : null}
          </>
        )}

        {rp && (
          <p className="flex items-start gap-2 rounded-lg border border-line px-3 py-2 text-sm">
            <Flag className="mt-0.5 size-4 shrink-0 text-ok" />
            <span>
              Restore point after <strong className="font-medium">{rp.label}</strong>
              {rp.kept.length ? <> ({rp.kept.join(", ")} already upgraded and healthy)</> : null}.{" "}
              {rp.blocker ? <span className="text-warn">Can't return to it: {rp.blocker}.</span> : <span className="text-muted">You can keep that part and undo only what came after.</span>}
            </span>
          </p>
        )}
        {err && <p className="text-sm text-bad">{err}</p>}
        <div className="flex flex-wrap gap-2">
          {failure.fixSteps?.length ? (
            <Button variant={recommended === "fix" ? "primary" : "secondary"} icon={<Hammer className="size-4" />} loading={busy === "fix"} disabled={fixHasExec && !ackExec} onClick={() => act("fix")}>
              Apply fix &amp; continue
            </Button>
          ) : null}
          <Button variant={recommended === "retry" ? "primary" : "secondary"} icon={<RotateCcw className="size-4" />} loading={busy === "retry"} onClick={() => act("retry")}>Retry step</Button>
          {failure.canSkip && (
            <Button variant={recommended === "skip" ? "primary" : "secondary"} icon={<SkipForward className="size-4" />} loading={busy === "skip"} onClick={() => act("skip")}
              title="Treat this check as passed and continue (use when you've checked the service yourself)">Skip check &amp; continue</Button>
          )}
          {rp && !rp.blocker && (
            <Button variant="secondary" icon={<Flag className="size-4" />} loading={busy === "keep"} onClick={() => act("keep")}
              title="Go back to the last restore point: keep the services that were already upgraded, undo the rest">Keep what worked, undo the rest</Button>
          )}
          <Button variant={recommended === "rollback" ? "danger" : "ghost"} icon={<Undo2 className="size-4" />} loading={busy === "rollback"} onClick={() => act("rollback")}>Roll back everything</Button>
        </div>
      </div>
    </section>
  );
}
