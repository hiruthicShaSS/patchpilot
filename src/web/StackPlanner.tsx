import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Database, Layers, Sparkles, X } from "lucide-react";
import { api, type ScanContainer } from "./api";
import { Badge, Button, cx, inputCls } from "./ui";

const KIND_TONE = { digest: "info", patch: "ok", minor: "warn", major: "bad" } as const;

/** Choose which services of a compose project to upgrade together, and to which version. */
export function StackPlanner({ hostId, project, containers, onClose }: { hostId: number; project: string; containers: ScanContainer[]; onClose: () => void }) {
  const nav = useNavigate();
  const upgradable = containers.filter((c) => c.update.status === "update");
  const [picked, setPicked] = useState<Record<string, string | null>>(() => Object.fromEntries(upgradable.map((c) => [c.name, c.update.targetTag ?? null])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const selected = Object.entries(picked).filter(([, v]) => v);
  const options = (c: ScanContainer) => {
    const vals = [c.update.targetTag, ...Object.values(c.update.candidates)].filter(Boolean) as string[];
    return [...new Set(vals)];
  };

  async function go() {
    setBusy(true);
    setErr("");
    try {
      const p = await api.createStackPlan(hostId, project, selected.map(([container, toTag]) => ({ container, toTag: toTag! })));
      nav(`/plans/${p.id}`);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center bg-black/50 px-4 pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label="Plan a stack upgrade" className="flex max-h-[75vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl">
        <header className="flex items-start gap-3 border-b border-line px-4 py-3">
          <Layers className="mt-0.5 size-5 text-accent" />
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">Upgrade the whole stack</h2>
            <p className="text-sm text-muted">One plan for <span className="font-mono text-fg">{project}</span>: shared backups, dependencies first, one rollback for everything.</p>
          </div>
          <button onClick={onClose} className="rounded p-1 text-muted hover:text-fg" aria-label="Close"><X className="size-4" /></button>
        </header>
        <ul className="scrollbar-thin flex-1 divide-y divide-line overflow-y-auto">
          {upgradable.map((c) => {
            const on = Boolean(picked[c.name]);
            return (
              <li key={c.id} className={cx("flex flex-wrap items-center gap-3 px-4 py-3", !on && "opacity-60")}>
                <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={on}
                  onChange={(e) => setPicked({ ...picked, [c.name]: e.target.checked ? c.update.targetTag ?? null : null })} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {c.service ?? c.name}
                    {c.stateful.kind && c.stateful.kind !== "volume" && <Database className="size-3.5 text-muted" aria-label="database" />}
                  </div>
                  <div className="truncate font-mono text-xs text-muted">{c.repository}:{c.tag}</div>
                </div>
                <span className="text-xs text-muted">→</span>
                <select className={cx(inputCls, "h-8 w-44 font-mono text-xs")} disabled={!on} value={picked[c.name] ?? c.update.targetTag ?? ""}
                  onChange={(e) => setPicked({ ...picked, [c.name]: e.target.value })}>
                  {options(c).map((t) => <option key={t} value={t}>{t === c.tag ? `${t} (new build)` : t}</option>)}
                </select>
                {c.update.kind && <Badge tone={KIND_TONE[c.update.kind]}>{c.update.kind === "digest" ? "new build" : c.update.kind}</Badge>}
              </li>
            );
          })}
        </ul>
        {err && <p className="border-t border-line px-4 py-2 text-sm text-bad">{err}</p>}
        <footer className="flex items-center gap-3 border-t border-line px-4 py-3">
          <span className="flex-1 text-xs text-muted">Need a version that isn't listed? Use <strong>Versions</strong> on the container first, or plan it on its own.</span>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Sparkles className="size-4" />} loading={busy} disabled={selected.length === 0} onClick={go}>
            Plan {selected.length} service{selected.length === 1 ? "" : "s"}
          </Button>
        </footer>
      </div>
    </div>
  );
}
