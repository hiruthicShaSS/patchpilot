import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Search, Sparkles, X } from "lucide-react";
import { api, type VersionList } from "./api";
import { Badge, Button, RiskBadge, Spinner, cx, inputCls } from "./ui";

const KIND_TONE = { patch: "ok", minor: "warn", major: "bad" } as const;

/** Modal listing every version a container can move to; picking one starts (or opens) a plan. */
export function VersionPicker({ hostId, container, repository, onClose }: { hostId: number; container: string; repository: string; onClose: () => void }) {
  const nav = useNavigate();
  const [data, setData] = useState<VersionList | null>(null);
  const [pre, setPre] = useState(false);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "patch" | "minor" | "major">("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    setData(null);
    api.versions(hostId, container, pre).then(setData).catch((e) => setErr(e.message));
  }, [hostId, container, pre]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const list = useMemo(() => {
    const items = (data?.versions ?? []).filter((v) => (kind === "all" || v.kind === kind) && v.tag.toLowerCase().includes(q.trim().toLowerCase()));
    if (data?.rebuild && (kind === "all") && (!q || data.current.includes(q))) return [{ tag: data.current, kind: "rebuild" as const }, ...items];
    return items;
  }, [data, q, kind]);

  async function choose(tag: string) {
    setBusy(tag);
    setErr("");
    try {
      const p = await api.createPlan(hostId, container, tag);
      nav(`/plans/${p.id}`);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const counts = { patch: 0, minor: 0, major: 0 };
  for (const v of data?.versions ?? []) counts[v.kind]++;

  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center bg-black/50 px-4 pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label="Choose a version" className="flex max-h-[75vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl">
        <header className="flex items-start gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">Choose a version</h2>
            <p className="truncate font-mono text-xs text-muted">{repository} · running <span className="text-fg">{data?.current ?? "…"}</span></p>
          </div>
          <button onClick={onClose} className="rounded p-1 text-muted hover:text-fg" aria-label="Close"><X className="size-4" /></button>
        </header>
        <div className="space-y-2 border-b border-line px-4 py-3">
          <div className="relative">
            <Search className="absolute left-3 top-2.5 size-4 text-muted" />
            <input autoFocus className={cx(inputCls, "pl-9")} placeholder="Filter versions" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {(["all", "patch", "minor", "major"] as const).map((k) => (
              <button key={k} onClick={() => setKind(k)} className={cx("rounded-md px-2.5 py-1 capitalize", kind === k ? "bg-panel-2 font-medium" : "text-muted hover:text-fg")}>
                {k}{k !== "all" && data ? ` · ${counts[k]}` : ""}
              </button>
            ))}
            <label className="ml-auto flex items-center gap-1.5 text-xs text-muted">
              <input type="checkbox" checked={pre} onChange={(e) => setPre(e.target.checked)} className="accent-[var(--accent)]" /> pre-releases
            </label>
          </div>
        </div>
        <div className="scrollbar-thin min-h-40 flex-1 overflow-y-auto">
          {err && <p className="px-4 py-3 text-sm text-bad">{err}</p>}
          {!data && !err ? <div className="flex justify-center py-10"><Spinner /></div> : list.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-muted">No newer versions match.</p>
          ) : (
            <ul className="divide-y divide-line">
              {list.map((v) => {
                const plan = data?.plans.find((p) => p.toTag === v.tag);
                return (
                  <li key={v.tag} className="flex items-center gap-3 px-4 py-2.5 hover:bg-panel-2/50">
                    <ArrowRight className="size-3.5 shrink-0 text-muted" />
                    <code className="min-w-0 flex-1 truncate font-mono text-sm">{v.tag}</code>
                    {v.kind === "rebuild" ? <Badge tone="info">new build</Badge> : <Badge tone={KIND_TONE[v.kind]}>{v.kind}</Badge>}
                    {data?.recommended === v.tag && <Badge tone="accent">suggested</Badge>}
                    {plan?.risk && <RiskBadge risk={plan.risk} />}
                    <Button size="sm" variant={plan ? "secondary" : "primary"} loading={busy === v.tag} icon={plan ? undefined : <Sparkles className="size-3.5" />}
                      onClick={() => (plan ? (nav(`/plans/${plan.id}`), onClose()) : choose(v.tag))}>
                      {plan ? "View plan" : "Plan"}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <footer className="border-t border-line px-4 py-2.5 text-xs text-muted">
          Only versions with the same tag format as the running one are listed. Big jumps get extra checks, and database majors are always planned as dump and restore.
        </footer>
      </div>
    </div>
  );
}
