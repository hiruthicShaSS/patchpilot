import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CheckCircle2, Clock, RotateCcw, Undo2, XCircle } from "lucide-react";
import { api, subscribeRun, type RunDetail, type RunLogLine } from "../api";
import type { StepStatus } from "../../server/shared/types";
import { Badge, Button, Card, Empty, STEP_ICON, Spinner, StatusIcon, cx, duration } from "../ui";
import { PausedPanel } from "../PausedPanel";
import { ChangeSummary } from "../ChangeSummary";
import { UsageBreakdown, compactTokens, useMoney } from "../money";
import type { UsageSummary } from "../api";
import { Coins } from "lucide-react";

/** Plan cost + what this run itself used (diagnosis, learning) = total AI cost of the upgrade. */
function RunCost({ usage, planId }: { usage: { plan: UsageSummary; run: UsageSummary }; planId: number }) {
  const { fmt } = useMoney();
  const [open, setOpen] = useState(false);
  const total = usage.plan.costUsd + usage.run.costUsd;
  const tokens = usage.plan.tokens + usage.run.tokens;
  return (
    <div className="rounded-xl border border-line bg-panel">
      <button onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2.5 text-left text-sm">
        <span className="flex items-center gap-2 font-medium"><Coins className="size-4 text-info" /> AI cost</span>
        <span className="text-muted">Plan <Link to={`/plans/${planId}`} className="text-fg tabular-nums hover:underline" onClick={(e) => e.stopPropagation()}>{fmt(usage.plan.costUsd)}</Link></span>
        <span className="text-muted">+ this run <span className="text-fg tabular-nums">{fmt(usage.run.costUsd)}</span>{usage.run.calls === 0 && <span className="text-xs"> (no AI used)</span>}</span>
        <span className="text-muted">= total <strong className="text-fg tabular-nums">{fmt(total)}</strong></span>
        <span className="ml-auto text-xs text-muted">{compactTokens(tokens)} tokens · details</span>
      </button>
      {open && (
        <div className="grid gap-4 border-t border-line p-4 text-xs md:grid-cols-2">
          <div><p className="mb-1 font-medium">Plan</p>{usage.plan.calls ? <UsageBreakdown usage={usage.plan} /> : <p className="text-muted">No AI calls recorded for this plan.</p>}</div>
          <div><p className="mb-1 font-medium">This run</p>{usage.run.calls ? <UsageBreakdown usage={usage.run} /> : <p className="text-muted">The run itself used no AI (no failures to diagnose).</p>}</div>
        </div>
      )}
    </div>
  );
}

const RUN_TONE = { running: "accent", paused: "warn", rolling_back: "warn", succeeded: "ok", failed: "bad", rolled_back: "warn", partial: "warn" } as const;
const RUN_LABEL = { running: "Running", paused: "Needs your decision", rolling_back: "Rolling back", succeeded: "Succeeded", failed: "Failed", rolled_back: "Rolled back", partial: "Partly upgraded" } as const;

export function RunPage() {
  const id = Number(useParams().id);
  const [run, setRun] = useState<RunDetail | null>(null);
  const [logs, setLogs] = useState<RunLogLine[]>([]);
  const [stepFilter, setStepFilter] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [, tick] = useState(0);
  const [rolling, setRolling] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let unsub = () => {};
    api.run(id).then((r) => {
      setRun(r);
      setLogs(r.logs);
      const last = r.logs.at(-1)?.seq ?? -1;
      unsub = subscribeRun(id, last, (ev) => {
        if (ev.type === "log") setLogs((ls) => (ls.length && ls[ls.length - 1]!.seq >= ev.line.seq ? ls : [...ls, ev.line]));
        else if (ev.type === "step") setRun((cur) => (cur ? { ...cur, stepStatus: { ...cur.stepStatus, [ev.stepId]: ev.status } } : cur));
        else if (ev.type === "run") api.run(id).then((r) => setRun(r)).catch(() => {});
        else if (ev.type === "failure") setRun((cur) => (cur ? { ...cur, failure: ev.failure } : cur));
      });
    }).catch((e) => setErr(e.message));
    return () => unsub();
  }, [id]);

  const live = run?.status === "running" || run?.status === "rolling_back";
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [live]);
  useEffect(() => {
    if (stick.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs, stepFilter]);

  const shown = useMemo(() => (stepFilter ? logs.filter((l) => l.stepId === stepFilter) : logs), [logs, stepFilter]);
  const hasRollbackLogs = logs.some((l) => l.stepId === "rollback");

  if (err && !run) return <Empty title="Could not load run">{err}</Empty>;
  if (!run) return <div className="flex justify-center py-20"><Spinner className="size-6 text-muted" /></div>;

  const done = run.steps.filter((s) => run.stepStatus[s.id] === "ok").length;
  const pct = Math.round((done / Math.max(1, run.steps.length)) * 100);

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <Link to="/history" className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg"><ArrowLeft className="size-4" /> History</Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight">{run.containerName}</h1>
            <Badge tone={RUN_TONE[run.status]} icon={live ? <Spinner className="size-3" /> : undefined}>{RUN_LABEL[run.status]}</Badge>
          </div>
          {run.plan && (
            <div className="mt-1.5 flex items-center gap-2 font-mono text-sm">
              <code className="rounded bg-panel-2 px-1.5 py-0.5">{run.plan.fromTag}</code><ArrowRight className="size-3.5 text-muted" /><code className="rounded bg-accent/10 px-1.5 py-0.5 text-accent">{run.plan.toTag}</code>
              <Link to={`/plans/${run.plan.id}`} className="ml-2 font-sans text-xs text-muted hover:text-fg">plan #{run.plan.id}</Link>
            </div>
          )}
        </div>
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5 text-sm tabular-nums text-muted"><Clock className="size-4" />{duration(run.startedAt, run.finishedAt)}</span>
          {run.rollbackAvailable && !live && run.status !== "paused" && (
            <Button variant="secondary" icon={<RotateCcw className="size-4" />} loading={rolling}
              onClick={async () => {
                if (!confirm("Restore the previous version (and its data, if the new version touched it)?")) return;
                setRolling(true);
                try {
                  setRun({ ...(await api.rollback(id)), logs: [], plan: run.plan } as RunDetail);
                } catch (e) {
                  setErr((e as Error).message);
                } finally {
                  setRolling(false);
                }
              }}>
              Roll back
            </Button>
          )}
        </div>
      </div>

      {run.status === "succeeded" && (
        <div className="flex items-center gap-3 rounded-xl border border-ok/40 bg-ok/5 px-4 py-3 text-sm"><CheckCircle2 className="size-5 text-ok" /> Upgrade finished and the service passed its health check. Backups are kept in case you need them.</div>
      )}
      {run.status === "rolled_back" && (
        <div className="flex items-start gap-3 rounded-xl border border-warn/40 bg-warn/5 px-4 py-3 text-sm"><Undo2 className="mt-0.5 size-5 shrink-0 text-warn" /><div><p className="font-medium">The previous version was restored.</p>{run.error && <p className="mt-1 text-muted">Reason: {run.error}</p>}</div></div>
      )}
      {run.status === "partial" && (
        <div className="flex items-start gap-3 rounded-xl border border-warn/40 bg-warn/5 px-4 py-3 text-sm"><Undo2 className="mt-0.5 size-5 shrink-0 text-warn" /><div><p className="font-medium">Partly upgraded: the finished part was kept, the rest was undone.</p>{run.error && <p className="mt-1 text-muted">{run.error}</p>}</div></div>
      )}
      {run.status === "paused" && run.failure && (
        <PausedPanel runId={run.id} failure={run.failure}
          stepTitle={run.steps.find((s) => s.id === run.failure!.stepId)?.title ?? "Final health check"}
          onDecided={() => api.run(id).then(setRun).catch(() => {})} />
      )}
      {run.status === "failed" && (
        <div className="flex items-start gap-3 rounded-xl border border-bad/40 bg-bad/5 px-4 py-3 text-sm"><XCircle className="mt-0.5 size-5 shrink-0 text-bad" /><div><p className="font-medium text-bad">The run failed.</p>{run.error && <p className="mt-1 text-muted">{run.error}</p>}</div></div>
      )}
      {err && <p className="text-sm text-bad">{err}</p>}

      {run.status === "succeeded" && <ChangeSummary changes={run.changes} hostId={run.hostId} done />}
      {run.aiUsage && <RunCost usage={run.aiUsage} planId={run.planId} />}

      <div className="h-1.5 overflow-hidden rounded-full bg-panel-2">
        <div className={cx("h-full transition-all", run.status === "failed" ? "bg-bad" : run.status === "rolled_back" || run.status === "partial" ? "bg-warn" : "bg-accent")} style={{ width: `${run.status === "succeeded" ? 100 : pct}%` }} />
      </div>

      <div className="grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)]">
        <Card pad={false}>
          <ol className="p-2">
            {run.steps.map((s) => {
              const st = run.stepStatus[s.id] as StepStatus | undefined;
              return (
                <li key={s.id}>
                  <button onClick={() => setStepFilter(stepFilter === s.id ? null : s.id)}
                    className={cx("flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors", stepFilter === s.id ? "bg-panel-2" : "hover:bg-panel-2/60")}>
                    <StatusIcon status={st} />
                    <div className="min-w-0 flex-1">
                      <div className={cx("text-sm", st === "running" && "font-medium", (!st || st === "pending" || st === "skipped") && "text-muted")}>{s.title}</div>
                      <div className="mt-0.5 flex items-center gap-1 text-xs text-muted">{STEP_ICON[s.type]}<span>{s.type.replace("_", " ")}</span></div>
                    </div>
                  </button>
                </li>
              );
            })}
            {hasRollbackLogs && (
              <li>
                <button onClick={() => setStepFilter(stepFilter === "rollback" ? null : "rollback")}
                  className={cx("flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm", stepFilter === "rollback" ? "bg-panel-2" : "hover:bg-panel-2/60")}>
                  {run.status === "rolling_back" ? <Spinner className="size-5 text-warn" /> : <Undo2 className="size-5 text-warn" />} Rollback
                </button>
              </li>
            )}
          </ol>
        </Card>

        <Card pad={false} title={<span className="font-mono text-xs text-muted">{stepFilter ? `logs · ${stepFilter}` : "logs"}</span>}
          actions={stepFilter && <button className="text-xs text-accent" onClick={() => setStepFilter(null)}>Show all</button>}>
          <div ref={logRef} onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }} className="scrollbar-thin h-[60vh] overflow-auto bg-[#0a0c11] p-4 font-mono text-[12px] leading-relaxed text-[#d4d8e4]">
            {shown.length === 0 && <span className="text-[#7c8396]">{live ? "Waiting for output…" : "No output."}</span>}
            {shown.map((l) => (
              <div key={l.seq} className={cx("whitespace-pre-wrap break-all",
                l.stream === "error" && "text-[#ff7b84]", l.stream === "stderr" && "text-[#a9b0c2]",
                l.stream === "info" && l.line.startsWith("$ ") && "text-[#8fb6ff]",
                l.stream === "info" && /^(▶|↩)/.test(l.line) && "mt-2 font-semibold text-white",
                l.stream === "info" && l.line.startsWith("✓") && "text-[#5fd99c]")}>
                <span className="mr-3 select-none text-[#596075]">{l.ts.slice(11, 19)}</span>{l.line}
              </div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
