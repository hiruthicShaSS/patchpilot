import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle, ArrowLeft, ArrowRight, BadgeCheck, Check, ChevronDown, ExternalLink, FileText, Info, ListChecks, ListFilter, RefreshCcw,
  ShieldQuestion, Sparkles, Wrench, X, Layers, History, RefreshCw, BookOpen,
} from "lucide-react";
import { api, type PlanDetail, type StepPreview } from "../api";
import type { PlanQuestion, PlanStep } from "../../server/shared/types";
import { Badge, Button, Card, Code, Diff, Empty, Field, RiskBadge, STEP_ICON, STEP_LABEL, Spinner, cx, inputCls, timeAgo } from "../ui";
import { VersionPicker } from "../VersionPicker";
import { AiCostBadge } from "../money";
import { ChangeSummary } from "../ChangeSummary";

const SOURCE_KIND: Record<string, { label: string; tone: "ok" | "info" | "accent" | "muted" | "warn" }> = {
  github_release: { label: "release", tone: "ok" },
  changelog: { label: "changelog", tone: "ok" },
  upgrade_guide: { label: "upgrade guide", tone: "accent" },
  docs: { label: "official docs", tone: "accent" },
  web: { label: "web", tone: "info" },
  dockerhub: { label: "Docker Hub", tone: "muted" },
  label: { label: "image label", tone: "muted" },
  note: { label: "note", tone: "warn" },
};

const PHASES = [
  { id: "research", label: "Gathering release notes" },
  { id: "plan", label: "Drafting the plan with Gemini" },
  { id: "review", label: "Independent review" },
  { id: "revise", label: "Revising after review" },
  { id: "guard", label: "Safety checks" },
];

function Planning({ phase }: { phase?: string }) {
  const idx = Math.max(0, PHASES.findIndex((p) => p.id === phase));
  return (
    <Card>
      <div className="mx-auto max-w-md space-y-3 py-6">
        <p className="mb-4 text-center text-sm text-muted">Working out a safe upgrade path. This usually takes under a minute.</p>
        {PHASES.filter((p) => p.id !== "revise" || phase === "revise").map((p, i) => {
          const realIdx = PHASES.indexOf(p);
          const state = realIdx < idx ? "done" : realIdx === idx ? "active" : "todo";
          return (
            <div key={p.id} className={cx("flex items-center gap-3 text-sm", state === "todo" && "text-muted")}>
              {state === "done" ? <Check className="size-4 text-ok" /> : state === "active" ? <Spinner className="text-accent" /> : <span className="size-4 rounded-full border border-line" />}
              <span className={state === "active" ? "font-medium" : undefined}>{p.label}</span>
              {i === 0 && null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function Questions({ plan, onSubmit }: { plan: PlanDetail; onSubmit: (a: Record<string, string>) => Promise<void> }) {
  const qs = plan.plan?.questions ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const open = qs.filter((q) => !plan.answered.includes(q.id));
  if (!qs.length) return null;
  const input = (q: PlanQuestion) => {
    const common = { className: inputCls, value: values[q.id] ?? "", onChange: (e: { target: { value: string } }) => setValues({ ...values, [q.id]: e.target.value }) };
    if (q.kind === "choice" && q.options?.length)
      return (
        <div className="flex flex-wrap gap-2">
          {q.options.map((o) => (
            <button type="button" key={o} onClick={() => setValues({ ...values, [q.id]: o })}
              className={cx("rounded-lg border px-3 py-1.5 text-sm", values[q.id] === o ? "border-accent bg-accent/10 text-accent" : "border-line hover:bg-panel-2")}>{o}</button>
          ))}
        </div>
      );
    return <input {...common} type={q.kind === "secret" ? "password" : q.kind === "email" ? "email" : q.kind === "url" ? "url" : "text"} autoComplete="off" placeholder={q.envVar ? `Value for ${q.envVar}` : undefined} />;
  };
  return (
    <Card title={<span className="flex items-center gap-2"><ShieldQuestion className="size-4 text-accent" /> PatchPilot needs {open.length ? `${open.length} answer${open.length > 1 ? "s" : ""}` : "nothing else"} from you</span>}
      className={open.length ? "border-accent/50" : undefined}>
      <form
        className="space-y-5"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await onSubmit(values);
          } finally {
            setBusy(false);
          }
        }}
      >
        {qs.map((q) => (
          <Field key={q.id} label={q.prompt} hint={<>{q.why}{q.kind === "secret" && " · Stored encrypted and never sent to Gemini."}</>}>
            {plan.answered.includes(q.id) && !values[q.id] ? (
              <div className="flex items-center gap-2 text-sm text-ok"><Check className="size-4" /> Answered: <span className="font-mono">{plan.answerPreview[q.id]}</span></div>
            ) : input(q)}
          </Field>
        ))}
        {open.length > 0 && <Button variant="primary" loading={busy} disabled={open.some((q) => !values[q.id])}>Submit answers & finish plan</Button>}
      </form>
    </Card>
  );
}

function StepRow({ s, preview, index, last }: { s: PlanStep; preview?: StepPreview; index: number; last: boolean }) {
  const [open, setOpen] = useState(index < 99 && (s.type === "edit_compose" || s.type === "exec"));
  return (
    <li className="relative flex gap-4">
      <div className="flex flex-col items-center">
        <div className={cx("z-10 flex size-9 items-center justify-center rounded-full border", s.type === "exec" ? "border-bad/50 bg-bad/10 text-bad" : s.type === "backup" ? "border-ok/40 bg-ok/10 text-ok" : "border-line bg-panel-2 text-fg")}>
          {STEP_ICON[s.type]}
        </div>
        {!last && <div className="w-px flex-1 bg-line" />}
      </div>
      <div className="min-w-0 flex-1 pb-6">
        <button className="flex w-full items-start gap-2 text-left" onClick={() => setOpen(!open)}>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium uppercase tracking-wide text-muted">{index + 1} · {STEP_LABEL[s.type]}</span>
              {s.insertedByGuard && <Badge tone="info" title="PatchPilot's safety checks added this step">added by guard</Badge>}
              {s.requiresApproval && <Badge tone="bad">needs your approval</Badge>}
            </div>
            <div className="mt-0.5 font-medium">{s.title}</div>
            <p className="mt-1 text-sm text-muted">{s.why}</p>
          </div>
          <ChevronDown className={cx("mt-1 size-4 shrink-0 text-muted transition-transform", open && "rotate-180")} />
        </button>
        {open && (
          <div className="mt-3 space-y-2">
            {preview?.diff && <Diff text={preview.diff} />}
            {preview?.commands.map((c, i) => <Code key={i}><span className="select-none text-muted">$ </span>{c}</Code>)}
            {!preview && <div className="text-xs text-muted">Loading exact commands…</div>}
          </div>
        )}
        <div className="mt-2 flex items-start gap-1.5 text-xs text-muted"><BadgeCheck className="mt-px size-3.5 shrink-0 text-ok" /> Verified by: {s.verify}</div>
      </div>
    </li>
  );
}

export function PlanPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const [p, setP] = useState<PlanDetail | null>(null);
  const [preview, setPreview] = useState<Record<string, StepPreview>>({});
  const [err, setErr] = useState("");
  const [ack, setAck] = useState({ exec: false, manual: false });
  const [busy, setBusy] = useState<"" | "approve" | "reject" | "retry" | "refresh">("");
  const [showRollback, setShowRollback] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [reason, setReason] = useState("");

  const load = () => api.plan(id).then(setP).catch((e) => setErr(e.message));
  useEffect(() => {
    void load();
  }, [id]);
  useEffect(() => {
    if (!p?.planning) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [p?.planning]);
  useEffect(() => {
    if (p?.plan && !p.planning) api.preview(id).then(setPreview).catch(() => {});
  }, [p?.plan, p?.planning, id]);

  const plan = p?.plan;
  const hasExec = plan?.steps.some((s) => s.type === "exec");
  const needsManual = plan?.risk === "manual_steps";
  const issues = p?.issues ?? [];
  const errors = issues.filter((i) => i.level === "error");
  const sources = useMemo(() => (p?.evidence ?? []).filter((e) => e.url), [p?.evidence]);
  const citedUrls = useMemo(() => new Set((p?.plan?.breakingChanges ?? []).filter((b) => b.verified).map((b) => b.citation.url)), [p?.plan]);
  const isStack = p?.scope === "stack";
  const fetchedAt = useMemo(() => (p?.evidence ?? []).map((e) => e.fetchedAt).filter(Boolean).sort()[0], [p?.evidence]);
  // A plan is worth refreshing after a week, or when a container no longer runs the planned "from" version.
  const stale = Boolean(p?.plannedAt && Date.now() - Date.parse(p.plannedAt) > 7 * 86400_000);

  if (err && !p) return <Empty title="Could not load plan">{err}</Empty>;
  if (!p) return <div className="flex justify-center py-20"><Spinner className="size-6 text-muted" /></div>;

  async function act(kind: "approve" | "reject" | "retry" | "refresh") {
    setBusy(kind);
    setErr("");
    try {
      if (kind === "approve") {
        const run = await api.approve(id, { acknowledgeExec: ack.exec, acknowledgeManual: ack.manual });
        nav(`/runs/${run.id}`);
      } else if (kind === "reject") {
        await api.reject(id, reason || undefined);
        nav("/");
      } else if (kind === "refresh") {
        await api.refreshPlan(id);
        await load();
      } else {
        await api.retry(id);
        await load();
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-5 pb-28">
      <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg"><ArrowLeft className="size-4" /> Containers</Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="truncate text-xl font-semibold tracking-tight">{isStack ? p.containerName : p.service ?? p.containerName}</h1>
            {isStack && <Badge tone="accent" icon={<Layers className="size-3" />}>stack plan · {p.targets?.length} services</Badge>}
            {plan && !p.planning && <RiskBadge risk={plan.risk} />}
            {!p.planning && <AiCostBadge usage={p.aiUsage} label="Plan cost" />}
          </div>
          {isStack ? (
            <ul className="mt-2 space-y-1">
              {(p.targets ?? []).map((t) => (
                <li key={t.containerName} className="flex flex-wrap items-center gap-2 font-mono text-sm">
                  <span className="w-32 truncate font-sans font-medium">{t.service ?? t.containerName}</span>
                  <span className="text-muted">{t.repository}</span>
                  <code className="rounded bg-panel-2 px-1.5 py-0.5">{t.fromTag}</code>
                  <ArrowRight className="size-3.5 text-muted" />
                  <code className="rounded bg-accent/10 px-1.5 py-0.5 text-accent">{t.toTag}</code>
                </li>
              ))}
            </ul>
          ) : (
            <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-sm">
              <span className="text-muted">{p.container?.repository}</span>
              <code className="rounded bg-panel-2 px-1.5 py-0.5">{p.fromTag}</code>
              <ArrowRight className="size-3.5 text-muted" />
              <code className="rounded bg-accent/10 px-1.5 py-0.5 text-accent">{p.toTag}</code>
            </div>
          )}
          <p className="mt-1 text-xs text-muted">{!isStack && p.project && <>Stack <span className="font-mono">{p.project}</span> · </>}Plan #{p.id}{p.model && <> · {p.model}</>}</p>
        </div>
        <div className="flex gap-1">
          {p.status !== "approved" && !isStack && (
            <Button size="sm" variant="ghost" icon={<ListFilter className="size-3.5" />} onClick={() => setPicking(true)}>Change version</Button>
          )}
        </div>
      </div>

      {!p.planning && p.status !== "approved" && <ChangeSummary changes={p.changes} hostId={p.hostId} />}

      {!p.planning && p.status !== "approved" && (p.plannedAt || p.status === "error") && (
        <div className={cx("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-4 py-2.5 text-sm", stale ? "border-warn/40 bg-warn/5" : "border-line bg-panel")}>
          <History className={cx("size-4 shrink-0", stale ? "text-warn" : "text-muted")} />
          <span className="min-w-0 flex-1">
            {p.plannedAt ? <>
              <strong>Cached plan</strong> from {timeAgo(p.plannedAt)}
              {fetchedAt && <> · sources fetched {timeAgo(fetchedAt)}</>}
              {stale && <span className="text-warn"> · may be out of date</span>}
            </> : "No plan yet."}
          </span>
          <Button size="sm" variant="ghost" icon={<RefreshCcw className="size-3.5" />} loading={busy === "retry"} onClick={() => act("retry")}
            title="Plan again with the same sources (cheaper)">Re-plan</Button>
          <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" />} loading={busy === "refresh"} onClick={() => act("refresh")}
            title="Fetch release notes, docs and web sources again, then plan from scratch">Refresh sources &amp; plan</Button>
        </div>
      )}

      {p.status === "error" && (
        <Card className="border-bad/50">
          <div className="flex items-start gap-3 text-sm"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" /><div><p className="font-medium text-bad">Planning failed</p><p className="mt-1 text-muted">{p.error}</p></div></div>
        </Card>
      )}

      {p.planning ? <Planning phase={p.phase} /> : plan && (
        <>
          <Card>
            <p className="leading-relaxed">{plan.summary}</p>
            <p className="mt-3 flex items-start gap-2 text-sm text-muted"><Info className="mt-0.5 size-4 shrink-0" />{plan.riskReason}</p>
          </Card>

          <Questions plan={p} onSubmit={async (a) => { await api.answer(id, a); await load(); }} />

          {issues.length > 0 && (
            <Card title={<span className="flex items-center gap-2"><Wrench className="size-4" /> Safety checks</span>}>
              <ul className="space-y-2 text-sm">
                {issues.map((i, k) => (
                  <li key={k} className="flex items-start gap-2">
                    {i.level === "error" ? <X className="mt-0.5 size-4 shrink-0 text-bad" /> : i.level === "warning" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" /> : <Check className="mt-0.5 size-4 shrink-0 text-info" />}
                    <span className={i.level === "error" ? "text-bad" : undefined}>{i.message}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card title={<span className="flex items-center gap-2"><AlertTriangle className="size-4" /> Breaking changes</span>}>
            {plan.breakingChanges.length === 0 ? (
              <p className="text-sm text-muted">No breaking changes found in the release notes between these versions.</p>
            ) : (
              <ul className="space-y-4">
                {plan.breakingChanges.map((b, i) => (
                  <li key={i} className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{b.title}</span>
                      <Badge tone={b.appliesToThisSetup ? "bad" : "muted"}>{b.appliesToThisSetup ? "affects your setup" : "doesn't affect you"}</Badge>
                      {b.verified ? <Badge tone="ok" icon={<BadgeCheck className="size-3" />}>cited</Badge> : <Badge tone="warn" title="The quote could not be found in the gathered notes">unverified</Badge>}
                    </div>
                    <p className="text-sm text-muted">{b.why}</p>
                    <blockquote className="border-l-2 border-line pl-3 text-sm italic text-muted">“{b.citation.excerpt}”
                      {b.citation.url && <a href={b.citation.url} target="_blank" rel="noreferrer" className="ml-2 not-italic text-accent hover:underline">source <ExternalLink className="inline size-3" /></a>}
                    </blockquote>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title={<span className="flex items-center gap-2"><FileText className="size-4" /> What's new</span>}>
            <p className="whitespace-pre-line text-sm leading-relaxed">{plan.releaseNotesSummary}</p>
          </Card>

          <Card pad={false} title={<span className="flex items-center gap-2"><BookOpen className="size-4" /> Sources ({sources.length})</span>}
            actions={<span className="text-xs text-muted">What the plan was built from. Breaking changes must quote one of these.</span>}>
            {sources.length === 0 ? <p className="px-4 py-6 text-sm text-muted">No sources were found for this upgrade.</p> : (
              <ul className="divide-y divide-line">
                {sources.map((s, i) => {
                  const cited = citedUrls.has(s.url);
                  const meta = SOURCE_KIND[s.kind] ?? { label: s.kind, tone: "muted" as const };
                  let host = "";
                  try { host = new URL(s.url).hostname.replace(/^www\./, ""); } catch { /* no url */ }
                  return (
                    <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      <a href={s.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:underline" title={s.url}>{s.title}</a>
                      {cited && <Badge tone="ok" icon={<BadgeCheck className="size-3" />}>cited</Badge>}
                      <span className="text-xs text-muted">{host}{s.fetchedAt && <> · {timeAgo(s.fetchedAt)}</>} · {Math.max(1, Math.round(s.text.length / 1000))}k chars</span>
                      <a href={s.url} target="_blank" rel="noreferrer" className="text-muted hover:text-fg" aria-label="Open source"><ExternalLink className="size-3.5" /></a>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card title={<span className="flex items-center gap-2"><ListChecks className="size-4" /> Steps</span>}
            actions={<span className="text-xs text-muted">Health check: {plan.healthCheck.type === "http" ? plan.healthCheck.url : "container health"} · {plan.healthCheck.timeoutSec}s</span>}>
            <ol>{plan.steps.map((s, i) => <StepRow key={s.id} s={s} index={i} preview={preview[s.id]} last={i === plan.steps.length - 1} />)}</ol>
            <button onClick={() => setShowRollback(!showRollback)} className="mt-2 flex items-center gap-2 text-sm text-muted hover:text-fg">
              <ChevronDown className={cx("size-4 transition-transform", showRollback && "rotate-180")} /> If something fails: automatic rollback ({plan.rollback.length} steps)
            </button>
            {showRollback && (
              <div className="mt-4 rounded-lg border border-line p-4">
                <p className="mb-4 text-sm text-muted">PatchPilot restores the original compose files, restores volume backups for any database the new version touched, and recreates the previous version. The model's rollback plan for reference:</p>
                <ol>{plan.rollback.map((s, i) => <StepRow key={s.id} s={s} index={i} preview={preview[s.id]} last={i === plan.rollback.length - 1} />)}</ol>
              </div>
            )}
          </Card>

          {plan.assumptions.length > 0 && (
            <Card title="Assumptions">
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted">{plan.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul>
            </Card>
          )}
        </>
      )}

      {plan && !p.planning && ["ready", "needs_answers", "blocked"].includes(p.status) && (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-panel/95 backdrop-blur md:left-56">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-3 px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
              {p.status === "blocked" ? (
                <span className="text-bad">Blocked: {errors[0]?.message ?? plan.riskReason}</span>
              ) : p.status === "needs_answers" ? (
                <span className="text-muted">Answer the questions above to finish the plan.</span>
              ) : (
                <>
                  {hasExec && <label className="flex items-center gap-2"><input type="checkbox" checked={ack.exec} onChange={(e) => setAck({ ...ack, exec: e.target.checked })} className="accent-[var(--accent)]" /> I reviewed the commands this plan runs inside containers</label>}
                  {needsManual && <label className="flex items-center gap-2"><input type="checkbox" checked={ack.manual} onChange={(e) => setAck({ ...ack, manual: e.target.checked })} className="accent-[var(--accent)]" /> I understand this upgrade has manual-risk steps</label>}
                  {!hasExec && !needsManual && <span className="text-muted">Backups run first; failures roll back automatically.</span>}
                </>
              )}
              {err && <span className="text-bad">{err}</span>}
            </div>
            {rejecting ? (
              <div className="flex w-full flex-wrap items-center gap-2">
                <input autoFocus className={cx(inputCls, "min-w-64 flex-1")} value={reason} onChange={(e) => setReason(e.target.value)}
                  placeholder="Why? (optional; PatchPilot remembers this for future plans)" />
                <Button variant="ghost" onClick={() => setRejecting(false)}>Cancel</Button>
                <Button variant="danger" loading={busy === "reject"} onClick={() => act("reject")}>Reject plan</Button>
              </div>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setRejecting(true)} icon={<X className="size-4" />}>Reject</Button>
                <Button variant="primary" loading={busy === "approve"} icon={<Sparkles className="size-4" />}
                  disabled={p.status !== "ready" || (hasExec && !ack.exec) || (needsManual && !ack.manual)} onClick={() => act("approve")}>
                  Approve & run
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      {p.status === "approved" && <Card><p className="text-sm">This plan was approved. <Link className="text-accent" to={p.runId ? `/runs/${p.runId}` : "/history"}>Open its run →</Link></p></Card>}
      {p.status === "rejected" && <Card><p className="text-sm text-muted">This plan was rejected.</p></Card>}
      {picking && <VersionPicker hostId={p.hostId} container={p.containerName} repository={p.container?.repository ?? p.containerName} onClose={() => setPicking(false)} />}
    </div>
  );
}
