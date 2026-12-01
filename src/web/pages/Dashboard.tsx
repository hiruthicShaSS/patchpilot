import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertCircle, ArrowRight, Boxes, Database, FolderGit2, KeyRound, Layers, Link2, ListFilter, Play, RefreshCw, Search, ShieldAlert, ShieldCheck, Sparkles, Sprout } from "lucide-react";
import { VersionPicker } from "../VersionPicker";
import { StackPlanner } from "../StackPlanner";

const STANDALONE = "(standalone containers)";
import { api, type ScanContainer, type ScanResponse } from "../api";
import { Badge, Button, Card, Empty, RiskBadge, Spinner, cx, inputCls, timeAgo } from "../ui";
import { useSession } from "../session";

type Filter = "updates" | "upgrades" | "all" | "untracked" | "current";

/** Update = same version line (new build, patch, minor). Upgrade = a new major version. */
const hasUpdate = (c: ScanContainer) => c.update.status === "update";
const hasUpgrade = (c: ScanContainer) => Boolean(c.update.majorAvailable);

function riskOf(c: ScanContainer): { risk: string; estimate: boolean } {
  if (c.update.status === "untracked" || c.update.status === "error") return { risk: "untracked", estimate: false };
  if (c.plan?.risk && c.plan.toTag === c.update.targetTag) return { risk: c.plan.risk, estimate: false };
  return { risk: c.update.heuristicRisk, estimate: true };
}

const KIND_TONE = { digest: "info", patch: "ok", minor: "warn", major: "bad" } as const;

const UPDATE_LABEL = { digest: "new build", patch: "patch", minor: "minor" } as const;

/** Shows the update (same line) and the upgrade (new major) as two separate, clearly named options. */
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, moderate: 2, medium: 2, low: 1 };

/** Security advisories, brand-new releases and release groups, as small chips under the versions. */
function ChangeFacts({ c, maturityDays }: { c: ScanContainer; maturityDays: number }) {
  const u = c.update;
  const sec = u.security;
  const ageDays = u.targetPublishedAt ? (Date.now() - Date.parse(u.targetPublishedAt)) / 86400_000 : null;
  const fresh = hasUpdate(c) && ageDays !== null && ageDays < maturityDays && !sec?.fixedByUpdate;
  const worst = sec ? sec.advisories.reduce((w, a) => ((SEVERITY_RANK[a.severity] ?? 0) > (SEVERITY_RANK[w] ?? 0) ? a.severity : w), "low") : null;
  if (!sec && !fresh && !c.releaseGroup?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
      {sec && (
        <span className={cx("inline-flex items-center gap-1 rounded px-1.5 py-0.5", sec.fixedByUpdate || sec.fixedByUpgrade ? "bg-bad/10 text-bad" : "bg-warn/10 text-warn")}
          title={sec.advisories.map((a) => `${a.id} (${a.severity}): ${a.summary}`).join("\n")}>
          {sec.fixedByUpdate ? <ShieldCheck className="size-3.5" /> : <ShieldAlert className="size-3.5" />}
          {sec.advisories.length} advisor{sec.advisories.length > 1 ? "ies" : "y"} ({worst}){" "}
          {sec.fixedByUpdate ? "fixed by this update" : sec.fixedByUpgrade ? "fixed by the upgrade" : "not fixed yet"}
        </span>
      )}
      {fresh && (
        <span className="inline-flex items-center gap-1 rounded bg-panel-2 px-1.5 py-0.5 text-muted" title={`Released ${new Date(u.targetPublishedAt!).toLocaleString()}. Automatic updates wait ${maturityDays} days so early bugs can surface first.`}>
          <Sprout className="size-3.5" /> new release · {ageDays! < 1 ? "today" : `${Math.floor(ageDays!)}d old`}
        </span>
      )}
      {c.releaseGroup?.length ? (
        <span className="inline-flex items-center gap-1 rounded bg-accent/10 px-1.5 py-0.5 text-accent" title="Same publisher and version: these ship together and are updated together.">
          <Link2 className="size-3.5" /> moves with {c.releaseGroup.join(", ")}
        </span>
      ) : null}
    </div>
  );
}

function ChangesCell({ c, maturityDays }: { c: ScanContainer; maturityDays: number }) {
  const u = c.update;
  if (u.status === "untracked") return <span className="text-sm text-muted" title={u.note}>{u.note ?? "Untracked"}</span>;
  if (u.status === "error") return <span className="text-sm text-bad" title={u.error}>Check failed</span>;
  if (!hasUpdate(c) && !hasUpgrade(c)) return <span className="text-sm text-muted">Up to date</span>;
  return (
    <div className="space-y-1">
      {hasUpdate(c) ? (
        <div className="flex items-center gap-2 whitespace-nowrap text-sm" title="Same version line: bug and security fixes, low risk">
          <span className="w-16 text-xs font-medium uppercase tracking-wide text-muted">Update</span>
          <ArrowRight className="size-3.5 text-muted" />
          <code className="font-mono text-[13px] font-medium">{u.targetTag}</code>
          {u.kind && u.kind !== "major" && <Badge tone={u.kind === "minor" ? "warn" : u.kind === "patch" ? "ok" : "info"}>{UPDATE_LABEL[u.kind]}</Badge>}
        </div>
      ) : (
        <div className="flex items-center gap-2 text-sm text-muted"><span className="w-16 text-xs font-medium uppercase tracking-wide">Update</span> latest {u.currentTag} build</div>
      )}
      {hasUpgrade(c) && (
        <div className="flex items-center gap-2 whitespace-nowrap text-sm" title="New major version: may need migrations or a dump and restore">
          <span className="w-16 text-xs font-medium uppercase tracking-wide text-muted">Upgrade</span>
          <ArrowRight className="size-3.5 text-muted" />
          <code className="font-mono text-[13px] font-medium">{u.majorAvailable}</code>
          <Badge tone="bad">major</Badge>
        </div>
      )}
      <ChangeFacts c={c} maturityDays={maturityDays} />
    </div>
  );
}

function PlanLink({ plan, label }: { plan: NonNullable<ScanContainer["plan"]>; label: string }) {
  const text = plan.status === "draft" ? "Planning…" : plan.status === "needs_answers" ? "Answer questions" : plan.status === "approved" ? "View run" : label;
  return (
    <Link to={`/plans/${plan.id}`}>
      <Button size="sm" variant={plan.status === "needs_answers" ? "primary" : "secondary"} icon={plan.status === "draft" ? <Spinner /> : undefined}
        title={plan.plannedAt ? `Cached plan from ${new Date(plan.plannedAt).toLocaleString()}. Open it to refresh.` : undefined}>
        {text}
        {plan.plannedAt && plan.status !== "draft" && <span className="text-xs font-normal text-muted">· {timeAgo(plan.plannedAt)}</span>}
      </Button>
    </Link>
  );
}

/** One explicit button per option, so the target is never chosen silently. */
function ChangeButtons({ c, busy, onPlan }: { c: ScanContainer; busy: string | null; onPlan: (c: ScanContainer, to: string) => void }) {
  const u = c.update;
  const live = (p?: ScanContainer["plan"]) => p && p.status !== "error";
  return (
    <>
      {hasUpdate(c) && u.targetTag && (live(c.plan) && c.plan!.toTag === u.targetTag
        ? <PlanLink plan={c.plan!} label="View update plan" />
        : <Button size="sm" variant="secondary" loading={busy === `${c.name}@${u.targetTag}`} icon={<Sparkles className="size-3.5" />} onClick={() => onPlan(c, u.targetTag!)}>Update</Button>)}
      {hasUpgrade(c) && u.majorAvailable && (live(c.upgradePlan)
        ? <PlanLink plan={c.upgradePlan!} label="View upgrade plan" />
        : <Button size="sm" variant="ghost" loading={busy === `${c.name}@${u.majorAvailable}`} onClick={() => onPlan(c, u.majorAvailable!)}
            title={`Plan a move to ${u.majorAvailable} (new major version)`}>Upgrade to {u.majorAvailable}</Button>)}
    </>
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
  const [maturityDays, setMaturityDays] = useState(3);
  const nav = useNavigate();

  const load = useCallback(() => api.scan(hostId).then(setData).catch((e) => setErr(e.message)), [hostId]);
  useEffect(() => {
    void load();
    api.settings().then((s) => {
      setKeySet(s.geminiKeySet);
      setMaturityDays(s.maturityDays ?? 3);
    }).catch(() => {});
  }, [load]);
  useEffect(() => {
    if (!data?.scanning) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [data?.scanning, load]);

  const containers = data?.scan?.containers ?? [];
  const counts = useMemo(() => ({
    updates: containers.filter(hasUpdate).length,
    upgrades: containers.filter(hasUpgrade).length,
    attention: containers.filter((c) => c.update.status === "update" && ["manual_steps", "blocked"].includes(riskOf(c).risk)).length,
    current: containers.filter((c) => c.update.status === "up_to_date").length,
    untracked: containers.filter((c) => c.update.status === "untracked" || c.update.status === "error").length,
  }), [containers]);

  const stacks = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (filter === "updates" && !hasUpdate(c)) return false;
      if (filter === "upgrades" && !hasUpgrade(c)) return false;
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
    const order = (cs: ScanContainer[]) => -cs.filter((c) => hasUpdate(c) || hasUpgrade(c)).length;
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
    // Services that ship together are planned together, with their siblings moving to the same version.
    if (c.releaseGroup?.length && c.project) return setStackFor(c.project);
    setPlanning(`${c.name}@${to ?? ""}`);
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

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {stat("Updates", counts.updates, "text-accent", "updates")}
        {stat("Upgrades (new major)", counts.upgrades, counts.upgrades ? "text-warn" : "text-fg", "upgrades")}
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
          {(["updates", "upgrades", "all", "current", "untracked"] as Filter[]).map((f) => (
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
        <Card><Empty icon={<Boxes className="size-8" />} title={filter === "updates" ? "Everything is on its latest build" : filter === "upgrades" ? "No new major versions" : "Nothing matches"} /></Card>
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
                {project !== STANDALONE && (() => {
                  const inStack = (data.scan?.containers ?? []).filter((c) => c.project === project);
                  const nUpd = inStack.filter(hasUpdate).length;
                  const nUpg = inStack.filter(hasUpgrade).length;
                  // A stack plan only makes sense when at least two services have something to change.
                  if (inStack.filter((c) => hasUpdate(c) || hasUpgrade(c)).length < 2) return null;
                  return (
                    <Button size="sm" variant={data.stackPlans?.[project] ? "ghost" : "secondary"} icon={<Layers className="size-3.5" />}
                      onClick={() => setStackFor(project)} title="Choose per service: update, upgrade or skip, in one plan">
                      {data.stackPlans?.[project] ? "New stack plan" : `Plan stack (${[nUpd && `${nUpd} update${nUpd > 1 ? "s" : ""}`, nUpg && `${nUpg} upgrade${nUpg > 1 ? "s" : ""}`].filter(Boolean).join(" · ")})`}
                    </Button>
                  );
                })()}
              </header>
              <div className="divide-y divide-line">
                {cs.map((c) => {
                  const r = riskOf(c);
                  return (
                    <div key={c.id} className="grid grid-cols-1 items-center gap-x-4 gap-y-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto_auto]">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={cx("size-2 shrink-0 rounded-full", c.state === "running" ? (c.health === "unhealthy" ? "bg-bad" : "bg-ok") : "bg-muted")} title={c.status} />
                          <span className="truncate text-sm font-medium">{c.service ?? c.name}</span>
                          {c.stateful.kind && c.stateful.kind !== "volume" && <Database className="size-3.5 shrink-0 text-muted" aria-label="database" />}
                        </div>
                        <div className="truncate pl-4 font-mono text-xs text-muted" title={c.image}>{c.repository}:<span className="text-fg/80">{c.tag}</span></div>
                      </div>
                      <div className="min-w-0 pl-4 md:pl-0"><ChangesCell c={c} maturityDays={maturityDays} /></div>
                      <div className="pl-4 md:pl-0">{(hasUpdate(c) || c.update.status === "untracked") && <RiskBadge risk={r.risk} estimate={r.estimate} />}</div>
                      <div className="flex flex-wrap justify-end gap-1.5 pl-4 md:col-span-3 md:pl-0 xl:col-span-1">
                        <ChangeButtons c={c} busy={planning} onPlan={plan} />
                        {(c.update.status === "update" || c.update.status === "up_to_date") && (
                          <Button size="sm" variant="ghost" icon={<ListFilter className="size-3.5" />} title="See every available version and pick one" onClick={() => setPicker(c)}>
                            <span className="max-lg:hidden">All versions</span>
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
