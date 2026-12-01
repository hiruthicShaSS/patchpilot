import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Info } from "lucide-react";
import { api } from "./api";
import type { PlanChange } from "../server/shared/types";
import { Badge, Button } from "./ui";

const WHAT = { digest: "newest build of", patch: "patch", minor: "minor version", major: "new major version" } as const;

function sentence(c: PlanChange, done: boolean): string {
  const name = c.service ?? c.containerName;
  if (c.upgrade) return `${name}: ${done ? "upgraded" : "upgrade"} from ${c.fromTag} to ${c.toTag} (new major version).`;
  if (c.kind === "digest") return `${name}: ${done ? "now on" : "pull"} the newest build of ${c.toTag}${done ? "" : `, staying on the same version line`}.`;
  return `${name}: ${done ? "updated" : "update"} ${c.fromTag} → ${c.toTag} (${c.kind ? WHAT[c.kind] : "update"}, same major).`;
}

const via = (c: PlanChange) => (c.via?.length ? ` Goes through ${c.via.join(" → ")} first: the app can't skip these versions.` : "");

/**
 * Plain-words description of a plan: what it changes per service, and what it does NOT include (a newer
 * major), with a one-click way to plan that next. Used before approval and after the run.
 */
export function ChangeSummary({ changes, hostId, done }: { changes?: PlanChange[]; hostId: number; done?: boolean }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  if (!changes?.length) return null;
  const skipped = changes.filter((c) => c.notIncluded);

  async function planUpgrade(c: PlanChange) {
    setBusy(c.containerName);
    setErr("");
    try {
      const p = await api.createPlan(hostId, c.containerName, c.notIncluded);
      nav(`/plans/${p.id}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="rounded-xl border border-line bg-panel p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Info className="size-4 text-accent" /> {done ? "What changed" : "What this plan does"}</h2>
      <ul className="space-y-1.5 text-sm">
        {changes.map((c) => (
          <li key={c.containerName} className="flex flex-wrap items-center gap-2">
            <Badge tone={c.upgrade ? "bad" : "info"}>{c.upgrade ? "upgrade" : "update"}</Badge>
            <span>{sentence(c, Boolean(done))}{via(c)}</span>
          </li>
        ))}
      </ul>
      {skipped.length > 0 && (
        <div className="mt-3 space-y-1.5 border-t border-line pt-3 text-sm">
          <p className="text-muted">{done ? "Still available (not part of this run):" : "Not included in this plan:"}</p>
          {skipped.map((c) => (
            <div key={c.containerName} className="flex flex-wrap items-center gap-2">
              <span>{c.service ?? c.containerName}</span>
              <ArrowRight className="size-3.5 text-muted" />
              <code className="font-mono text-[13px]">{c.notIncluded}</code>
              <Badge tone="bad">new major</Badge>
              {c.database && <span className="text-xs text-muted">(database: dump and restore)</span>}
              <Button size="sm" variant="ghost" loading={busy === c.containerName} onClick={() => planUpgrade(c)}>Plan upgrade to {c.notIncluded}</Button>
            </div>
          ))}
        </div>
      )}
      {err && <p className="mt-2 text-sm text-bad">{err}</p>}
    </section>
  );
}
