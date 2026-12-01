import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Database, Layers, Sparkles, X } from "lucide-react";
import { api, type ScanContainer } from "./api";
import { Badge, Button, cx } from "./ui";

type Choice = { kind: "skip" } | { kind: "update" | "upgrade"; tag: string };

const isDb = (c: ScanContainer) => ["postgres", "mysql", "mariadb", "mongo"].includes(c.stateful.kind ?? "");

/** Every option for one service, named plainly: stay on the version line (update) or move to a new major (upgrade). */
function optionsFor(c: ScanContainer): Array<{ value: string; label: string; choice: Choice }> {
  const u = c.update;
  const out: Array<{ value: string; label: string; choice: Choice }> = [{ value: "skip", label: "Don't change", choice: { kind: "skip" } }];
  const seen = new Set<string>();
  const add = (kind: "update" | "upgrade", tag: string | undefined, what: string) => {
    if (!tag || seen.has(tag)) return;
    seen.add(tag);
    out.push({ value: `${kind}:${tag}`, label: kind === "update" ? `Update → ${tag} (${what})` : `Upgrade → ${tag} (new major)`, choice: { kind, tag } });
  };
  if (u.status === "update" && u.targetTag) add("update", u.targetTag, u.kind === "digest" ? "new build" : u.kind ?? "update");
  add("update", u.candidates.patch, "patch");
  add("update", u.candidates.minor, "minor");
  add("upgrade", u.majorAvailable ?? u.candidates.major, "major");
  return out;
}

/** Plan several services of a compose project together, choosing per service what happens. */
export function StackPlanner({ hostId, project, containers, onClose }: { hostId: number; project: string; containers: ScanContainer[]; onClose: () => void }) {
  const nav = useNavigate();
  const rows = containers.filter((c) => c.update.status === "update" || c.update.majorAvailable);
  // Default: routine updates on, upgrades off (they're deliberate decisions).
  const [picked, setPicked] = useState<Record<string, string>>(() =>
    Object.fromEntries(rows.map((c) => [c.name, c.update.status === "update" && c.update.targetTag ? `update:${c.update.targetTag}` : "skip"])),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  /** Choosing a version for one member of a release group moves its siblings to the same tag when they have it. */
  function choose(c: ScanContainer, value: string) {
    const next = { ...picked, [c.name]: value };
    const tag = value.includes(":") ? value.slice(value.indexOf(":") + 1) : null;
    for (const sib of c.releaseGroup ?? []) {
      const s = rows.find((r) => r.name === sib);
      if (!s) continue;
      const opt = optionsFor(s).find((o) => (tag ? o.value.endsWith(`:${tag}`) : o.value === "skip"));
      if (opt) next[s.name] = opt.value;
    }
    setPicked(next);
  }

  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const selected = rows.flatMap((c) => {
    const v = picked[c.name] ?? "skip";
    if (v === "skip") return [];
    const [kind, tag] = [v.slice(0, v.indexOf(":")), v.slice(v.indexOf(":") + 1)];
    return [{ c, kind, tag }];
  });
  const nUpd = selected.filter((s) => s.kind === "update").length;
  const nUpg = selected.filter((s) => s.kind === "upgrade").length;

  async function go() {
    setBusy(true);
    setErr("");
    try {
      const p = await api.createStackPlan(hostId, project, selected.map((s) => ({ container: s.c.name, toTag: s.tag })));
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
      <div role="dialog" aria-label="Plan a stack" className="flex max-h-[78vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-2xl">
        <header className="flex items-start gap-3 border-b border-line px-4 py-3">
          <Layers className="mt-0.5 size-5 text-accent" />
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">Plan the <span className="font-mono">{project}</span> stack</h2>
            <p className="text-sm text-muted">
              Choose per service. <strong className="font-medium text-fg">Update</strong> stays on the same version line (fixes, low risk).{" "}
              <strong className="font-medium text-fg">Upgrade</strong> moves to a new major version (may need migrations).
            </p>
          </div>
          <button onClick={onClose} className="rounded p-1 text-muted hover:text-fg" aria-label="Close"><X className="size-4" /></button>
        </header>
        <ul className="scrollbar-thin flex-1 divide-y divide-line overflow-y-auto">
          {rows.map((c) => {
            const v = picked[c.name] ?? "skip";
            const upgrading = v.startsWith("upgrade:");
            return (
              <li key={c.id} className={cx("space-y-2 px-4 py-3", v === "skip" && "opacity-70")}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      {c.service ?? c.name}
                      {isDb(c) && <Database className="size-3.5 text-muted" aria-label="database" />}
                    </div>
                    <div className="truncate font-mono text-xs text-muted">{c.repository}:{c.tag}</div>
                    {c.releaseGroup?.length ? <div className="text-xs text-accent">ships with {c.releaseGroup.join(", ")}; they move together</div> : null}
                  </div>
                  <select className="h-9 w-72 max-w-full rounded-lg border border-line bg-panel-2 px-2 text-sm outline-none focus:border-accent"
                    value={v} onChange={(e) => choose(c, e.target.value)}>
                    {optionsFor(c).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                {upgrading && isDb(c) && (
                  <p className="flex items-start gap-2 rounded-md bg-warn/10 px-2 py-1.5 text-xs text-warn">
                    <AlertTriangle className="mt-px size-3.5 shrink-0" />
                    Database major upgrade: PatchPilot will dump the data, start the new version on a fresh volume and restore it. Expect longer downtime; the old volume is kept for rollback.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {err && <p className="border-t border-line px-4 py-2 text-sm text-bad">{err}</p>}
        <footer className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3">
          <span className="flex flex-1 flex-wrap gap-2 text-xs text-muted">
            {nUpd > 0 && <Badge tone="info">{nUpd} update{nUpd > 1 ? "s" : ""}</Badge>}
            {nUpg > 0 && <Badge tone="bad">{nUpg} upgrade{nUpg > 1 ? "s" : ""}</Badge>}
            {selected.length === 0 && "Nothing selected"}
          </span>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Sparkles className="size-4" />} loading={busy} disabled={selected.length === 0} onClick={go}>
            Plan {selected.length} service{selected.length === 1 ? "" : "s"}
          </Button>
        </footer>
      </div>
    </div>
  );
}
