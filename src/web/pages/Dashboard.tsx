import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertCircle, ArrowRight, Boxes, Database, FolderGit2, KeyRound, Layers, ListFilter, Play, RefreshCw, Search, Sparkles } from "lucide-react";
import { VersionPicker } from "../VersionPicker";
import { StackPlanner } from "../StackPlanner";

const STANDALONE = "(standalone containers)";
import { api, type ScanContainer, type ScanResponse } from "../api";
import { Badge, Button, Card, Empty, RiskBadge, Spinner, cx, inputCls, timeAgo } from "../ui";
import { useSession } from "../session";

type Filter = "updates" | "all" | "untracked" | "current";

function riskOf(c: ScanContainer): { risk: string; estimate: boolean } {
  if (c.update.status === "untracked" || c.update.status === "error") return { risk: "untracked", estimate: false };
  if (c.plan?.risk && c.plan.toTag === c.update.targetTag) return { risk: c.plan.risk, estimate: false };
  return { risk: c.update.heuristicRisk, estimate: true };
}

const KIND_TONE = { digest: "info", patch: "ok", minor: "warn", major: "bad" } as const;

function UpdateCell({ c }: { c: ScanContainer }) {
  const u = c.update;
  if (u.status === "up_to_date")
    return (
      <span className="text-sm text-muted">
        Up to date
        {u.majorAvailable && <span className="ml-2 text-xs" title="A newer major version exists. Open Versions to plan it when you're ready.">· major <code className="font-mono">{u.majorAvailable}</code> available</span>}
      </span>
    );
  if (u.status === "untracked") return <span className="text-sm text-muted" title={u.note}>{u.note ?? "Untracked"}</span>;
  if (u.status === "error") return <span className="text-sm text-bad" title={u.error}>Check failed</span>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ArrowRight className="size-3.5 text-muted" />
      <code className="font-mono text-[13px] font-medium">{u.targetTag}</code>
      {u.kind && <Badge tone={KIND_TONE[u.kind]}>{u.kind === "digest" ? "new build" : u.kind}</Badge>}
      {u.kind === "digest" || Object.keys(u.candidates).length > 1 ? (
        <span className="text-xs text-muted">
          {Object.entries(u.candidates).filter(([, t]) => t !== u.targetTag).map(([k, t]) => `${k} ${t}`).join(" · ")}
        </span>
      ) : null}
    </div>
  );
}

function PlanButton({ c, busy, onPlan }: { c: ScanContainer; busy: boolean; onPlan: (c: ScanContainer, to?: string) => void }) {
  if (c.update.status !== "update") return null;
  if (c.plan && c.plan.toTag === c.update.targetTag && c.plan.status !== "error") {
    const label = c.plan.status === "draft" ? "Planning…" : c.plan.status === "needs_answers" ? "Answer questions" : c.plan.status === "approved" ? "View run" : "View plan";
    return (
      <Link to={`/plans/${c.plan.id}`}>
        <Button size="sm" variant={c.plan.status === "needs_answers" ? "primary" : "secondary"} icon={c.plan.status === "draft" ? <Spinner /> : undefined}
          title={c.plan.plannedAt ? `Cached plan from ${new Date(c.plan.plannedAt).toLocaleString()}. Open it to refresh.` : undefined}>
          {label}
          {c.plan.plannedAt && c.plan.status !== "draft" && <span className="text-xs font-normal text-muted">· {timeAgo(c.plan.plannedAt)}</span>}
        </Button>
      </Link>
    );
  }
  return (
    <Button size="sm" variant="secondary" loading={busy} icon={<Sparkles className="size-3.5" />} onClick={() => onPlan(c)}>
      Plan update
    </Button>
  );
}

export function Dashboard() {
  const { host } = useSession();
  if (!host) {
    return (
      <div className="mx-auto max-w-3xl">
        <Card>
          <Empty icon={<Boxes className="size-8" />} title="Connect your first Docker host">
            Install the lightweight PatchPilot agent on any machine that runs Docker. It connects out to PatchPilot; no ports to open.
            <div className="mt-4"><Link to="/hosts"><Button variant="primary">Add a host</Button></Link></div>
          </Empty>
        </Card>
      </div>
    );
  }
  return <HostDashboard key={host.id} hostId={host.id} />;
}

function HostDashboard({ hostId }: { hostId: number }) {
  const [data, setData] = useState<ScanResponse | null>(null);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState<Filter>("updates");
  const [q, setQ] = useState("");
  const [planning, setPlanning] = useState<string | null>(null);
  const [picker, setPicker] = useState<ScanContainer | null>(null);
  const [stackFor, setStackFor] = useState<string | null>(null);
  const [keySet, setKeySet] = useState(true);
  const nav = useNavigate();

  const load = useCallback(() => api.scan(hostId).then(setData).catch((e) => setErr(e.message)), [hostId]);
  useEffect(() => {
    void load();
    api.settings().then((s) => setKeySet(s.geminiKeySet)).catch(() => {});
  }, [load]);
  useEffect(() => {
    if (!data?.scanning) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [data?.scanning, load]);

  const containers = data?.scan?.containers ?? [];
  const counts = useMemo(() => ({
    updates: containers.filter((c) => c.update.status === "update").length,
    attention: containers.filter((c) => c.update.status === "update" && ["manual_steps", "blocked"].includes(riskOf(c).risk)).length,
    current: containers.filter((c) => c.update.status === "up_to_date").length,
    untracked: containers.filter((c) => c.update.status === "untracked" || c.update.status === "error").length,
  }), [containers]);

  const stacks = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (filter === "updates" && c.update.status !== "update") return false;
      if (filter === "untracked" && !(c.update.status === "untracked" || c.update.status === "error")) return false;
      if (filter === "current" && c.update.status !== "up_to_date") return false;
      if (needle && !`${c.name} ${c.image} ${c.project ?? ""}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    const groups = new Map<string, ScanContainer[]>();
    for (const c of list) {
      const k = c.project ?? STANDALONE;
      groups.set(k, [...(groups.get(k) ?? []), c]);
    }
    const order = (cs: ScanContainer[]) => -cs.filter((c) => c.update.status === "update").length;
    return [...groups.entries()].sort((a, b) => order(a[1]) - order(b[1]) || a[0].localeCompare(b[0]));
  }, [containers, filter, q]);

  async function scanNow() {
    setErr("");
    try {
      await api.startScan(hostId);
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    setData((d) => (d ? { ...d, scanning: true } : d));
    setTimeout(load, 500);
  }

  async function plan(c: ScanContainer, to?: string) {
    setPlanning(c.name);
    setErr("");
    try {
      const p = await api.createPlan(hostId, c.name, to);
      nav(`/plans/${p.id}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPlanning(null);
    }
  }

  const stat = (label: string, value: number, tone: string, f?: Filter) => (
    <button
      onClick={() => f && setFilter(f)}
      className={cx("rounded-xl border bg-panel p-4 text-left transition-colors", f && filter === f ? "border-accent" : "border-line hover:border-muted/50")}
    >
      <div className={cx("text-2xl font-semibold tabular-nums", tone)}>{value}</div>
      <div className="mt-0.5 text-sm text-muted">{label}</div>
    </button>
  );

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Containers</h1>
          <p className="mt-1 text-sm text-muted">
            {data?.host && <span className="font-medium text-fg">{data.host.name}</span>}
            {data?.host && data.host.online === false && <Badge tone="warn" className="ml-2">agent offline</Badge>}
            {data?.scan ? <> · last scan {timeAgo(data.scan.finishedAt)} · {containers.length} containers</> : " · no scan yet"}
          </p>
        </div>
        <Button variant="primary" icon={<RefreshCw className={cx("size-4", data?.scanning && "animate-spin")} />} disabled={data?.scanning || data?.host.online === false} onClick={scanNow}>
          {data?.scanning ? "Scanning…" : "Scan now"}
        </Button>
      </div>

      {!keySet && (
        <div className="flex items-center gap-3 rounded-xl border border-accent/40 bg-accent/5 px-4 py-3 text-sm">
          <KeyRound className="size-4 text-accent" />
          <span className="flex-1">Add a Gemini API key to generate upgrade plans. Scanning works without one.</span>
          <Link to="/settings"><Button size="sm" variant="primary">Add key</Button></Link>
        </div>
      )}
      {data?.activeRun && (
        <Link to={`/runs/${data.activeRun}`} className="flex items-center gap-3 rounded-xl border border-accent/40 bg-accent/5 px-4 py-3 text-sm">
          <Play className="size-4 text-accent" /> <span className="flex-1">An upgrade is running.</span> <span className="text-accent">Watch progress →</span>
        </Link>
      )}
      {(err || data?.lastError) && (
        <div className="flex items-start gap-3 rounded-xl border border-bad/40 bg-bad/5 px-4 py-3 text-sm text-bad">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{err || `Last scan failed: ${data?.lastError?.error}`}</span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {stat("Updates available", counts.updates, "text-accent", "updates")}
        {stat("Need attention", counts.attention, counts.attention ? "text-bad" : "text-fg")}
        {stat("Up to date", counts.current, "text-ok", "current")}
        {stat("Untracked", counts.untracked, "text-muted", "untracked")}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-56 flex-1">
          <Search className="absolute left-3 top-2.5 size-4 text-muted" />
          <input className={cx(inputCls, "pl-9")} placeholder="Filter by name, image or stack" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="flex rounded-lg border border-line bg-panel p-0.5 text-sm">
          {(["updates", "all", "current", "untracked"] as Filter[]).map((f) => (
            <button key={f} onClick={() => setFilter(f)} className={cx("rounded-md px-3 py-1.5 capitalize", filter === f ? "bg-panel-2 font-medium" : "text-muted hover:text-fg")}>
              {f === "current" ? "Up to date" : f}
            </button>
          ))}
        </div>
      </div>

      {!data ? (
        <div className="flex justify-center py-20"><Spinner className="size-6 text-muted" /></div>
      ) : !data.scan ? (
        <Card><Empty icon={<Boxes className="size-8" />} title={data.scanning ? "Scanning your Docker host…" : "No scan yet"}>PatchPilot lists every container, checks registries for newer images and estimates the risk.</Empty></Card>
      ) : stacks.length === 0 ? (
        <Card><Empty icon={<Boxes className="size-8" />} title={filter === "updates" ? "Everything is up to date" : "Nothing matches"} /></Card>
      ) : (
        <div className="space-y-4">
          {stacks.map(([project, cs]) => (
            <section key={project} className="overflow-hidden rounded-xl border border-line bg-panel">
              <header className="flex flex-wrap items-center gap-2 border-b border-line bg-panel-2/50 px-4 py-2.5">
                <FolderGit2 className="size-4 text-muted" />
                <h2 className="text-sm font-semibold">{project}</h2>
                {cs[0]?.workingDir && <span className="truncate font-mono text-xs text-muted">{cs[0].workingDir}</span>}
                <span className="ml-auto text-xs text-muted">{cs.length} container{cs.length > 1 ? "s" : ""}</span>
                {data.stackPlans?.[project] ? (
                  <Link to={`/plans/${data.stackPlans[project].id}`}>
                    <Button size="sm" variant="secondary" icon={<Layers className="size-3.5" />}>
                      Stack plan
                      {data.stackPlans[project].plannedAt && <span className="text-xs font-normal text-muted">· {timeAgo(data.stackPlans[project].plannedAt)}</span>}
                    </Button>
                  </Link>
                ) : null}
                {project !== STANDALONE && (data.scan?.containers ?? []).filter((c) => c.project === project && c.update.status === "update").length >= 2 && (
                  <Button size="sm" variant={data.stackPlans?.[project] ? "ghost" : "secondary"} icon={<Layers className="size-3.5" />}
                    onClick={() => setStackFor(project)} title="Plan every update in this stack together">
                    {data.stackPlans?.[project] ? "New stack plan" : `Plan whole stack (${(data.scan?.containers ?? []).filter((c) => c.project === project && c.update.status === "update").length})`}
                  </Button>
                )}
              </header>
              <div className="divide-y divide-line">
                {cs.map((c) => {
                  const r = riskOf(c);
                  return (
                    <div key={c.id} className="grid grid-cols-1 items-center gap-x-4 gap-y-2 px-4 py-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.4fr)_auto_auto]">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={cx("size-2 shrink-0 rounded-full", c.state === "running" ? (c.health === "unhealthy" ? "bg-bad" : "bg-ok") : "bg-muted")} title={c.status} />
                          <span className="truncate text-sm font-medium">{c.service ?? c.name}</span>
                          {c.stateful.kind && c.stateful.kind !== "volume" && <Database className="size-3.5 shrink-0 text-muted" aria-label="database" />}
                        </div>
                        <div className="truncate pl-4 font-mono text-xs text-muted" title={c.image}>{c.repository}:<span className="text-fg/80">{c.tag}</span></div>
                      </div>
                      <div className="min-w-0 pl-4 md:pl-0"><UpdateCell c={c} /></div>
                      <div className="pl-4 md:pl-0">{(c.update.status === "update" || c.update.status === "untracked") && <RiskBadge risk={r.risk} estimate={r.estimate} />}</div>
                      <div className="flex justify-end gap-1.5 pl-4 md:pl-0">
                        <PlanButton c={c} busy={planning === c.name} onPlan={plan} />
                        {(c.update.status === "update" || c.update.status === "up_to_date") && (
                          <Button size="sm" variant="ghost" icon={<ListFilter className="size-3.5" />} title="See every available version and pick one" onClick={() => setPicker(c)}>
                            <span className="max-lg:hidden">Versions</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
      {stackFor && <StackPlanner hostId={hostId} project={stackFor} containers={(data?.scan?.containers ?? []).filter((c) => c.project === stackFor)} onClose={() => setStackFor(null)} />}
      {picker && <VersionPicker hostId={hostId} container={picker.name} repository={picker.repository} onClose={() => setPicker(null)} />}
    </div>
  );
}
