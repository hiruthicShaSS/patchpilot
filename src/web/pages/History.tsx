import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { History as HistoryIcon } from "lucide-react";
import { api } from "../api";
import { Badge, Card, Empty, RiskBadge, Spinner, cx, duration, timeAgo } from "../ui";
import { useMoney } from "../money";

const RUN_TONE = { running: "accent", paused: "warn", rolling_back: "warn", succeeded: "ok", failed: "bad", rolled_back: "warn", partial: "warn" } as const;
const PLAN_TONE: Record<string, "ok" | "warn" | "bad" | "muted" | "info" | "accent"> = {
  draft: "info", needs_answers: "accent", ready: "ok", blocked: "bad", approved: "muted", rejected: "muted", error: "bad",
};

export function HistoryPage() {
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof api.runs>> | null>(null);
  const [plans, setPlans] = useState<Awaited<ReturnType<typeof api.plans>> | null>(null);
  const [tab, setTab] = useState<"runs" | "plans">("runs");
  const { fmt } = useMoney();
  useEffect(() => {
    api.runs().then(setRuns).catch(() => setRuns([]));
    api.plans().then(setPlans).catch(() => setPlans([]));
  }, []);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">History</h1>
          <p className="mt-1 text-sm text-muted">Every plan and every run, with full logs.</p>
        </div>
        <div className="flex rounded-lg border border-line bg-panel p-0.5 text-sm">
          {(["runs", "plans"] as const).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={cx("rounded-md px-3 py-1.5 capitalize", tab === t ? "bg-panel-2 font-medium" : "text-muted hover:text-fg")}>{t}</button>
          ))}
        </div>
      </div>

      <Card pad={false}>
        {tab === "runs" ? (
          !runs ? <div className="flex justify-center py-12"><Spinner /></div> : runs.length === 0 ? (
            <Empty icon={<HistoryIcon className="size-8" />} title="No runs yet">Approve a plan to run an upgrade.</Empty>
          ) : (
            <div className="divide-y divide-line">
              {runs.map((r) => (
                <Link key={r.id} to={`/runs/${r.id}`} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 hover:bg-panel-2/50 md:grid-cols-[60px_minmax(0,1fr)_auto_90px_120px_100px]">
                  <span className="font-mono text-xs text-muted">#{r.id}</span>
                  <span className="truncate text-sm font-medium">{r.containerName}</span>
                  <Badge tone={RUN_TONE[r.status]}>{r.status.replace("_", " ")}</Badge>
                  <span className="text-xs text-muted max-md:hidden">{timeAgo(r.startedAt)}</span>
                  <span className="text-right text-xs tabular-nums text-muted max-md:hidden" title="AI cost: plan + run">{fmt(r.aiCostUsd)}</span>
                  <span className="text-right text-xs tabular-nums text-muted max-md:hidden">{duration(r.startedAt, r.finishedAt)}</span>
                </Link>
              ))}
            </div>
          )
        ) : !plans ? <div className="flex justify-center py-12"><Spinner /></div> : plans.length === 0 ? (
          <Empty icon={<HistoryIcon className="size-8" />} title="No plans yet">Pick an update on the Containers page and click “Plan update”.</Empty>
        ) : (
          <div className="divide-y divide-line">
            {plans.map((p) => (
              <Link key={p.id} to={`/plans/${p.id}`} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 hover:bg-panel-2/50 md:grid-cols-[60px_minmax(0,1fr)_minmax(0,1fr)_auto_auto_90px_100px]">
                <span className="font-mono text-xs text-muted">#{p.id}</span>
                <span className="truncate text-sm font-medium">{p.containerName}</span>
                <span className="truncate font-mono text-xs text-muted max-md:hidden">{p.fromTag} → {p.toTag}</span>
                <span className="max-md:hidden">{p.risk && <RiskBadge risk={p.risk} />}</span>
                <Badge tone={PLAN_TONE[p.status] ?? "muted"}>{p.status.replace("_", " ")}</Badge>
                <span className="text-right text-xs tabular-nums text-muted max-md:hidden" title="AI cost of this plan">{fmt(p.aiCostUsd)}</span>
                <span className="text-right text-xs text-muted max-md:hidden">{timeAgo(p.createdAt)}</span>
              </Link>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
