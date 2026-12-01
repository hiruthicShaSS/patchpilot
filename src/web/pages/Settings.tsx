import { useEffect, useState, type ReactNode } from "react";
import { Bell, Brain, Check, Coins, HardDrive, KeyRound, LifeBuoy, Pencil, Plus, RefreshCcwDot, ScanSearch, Sparkles, Trash2, UserRound, X } from "lucide-react";
import { api, type MemoryEntry, type PublicSettings } from "../api";
import { useSession } from "../session";
import { Badge, Button, Card, Field, Spinner, cx, inputCls, timeAgo } from "../ui";
import { CURRENCIES, UsageBreakdown, compactTokens, localeCurrency, resetMoney, useMoney } from "../money";

function Section({ icon, title, desc, children }: { icon: ReactNode; title: string; desc: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <div className="grid gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">{icon}{title}</h2>
          <p className="mt-1 text-sm text-muted">{desc}</p>
        </div>
        <div className="min-w-0 space-y-4">{children}</div>
      </div>
    </Card>
  );
}

const SOURCE_LABEL: Record<MemoryEntry["source"], { label: string; tone: "accent" | "info" | "muted" }> = {
  user: { label: "you", tone: "accent" },
  learned: { label: "learned", tone: "info" },
  answer: { label: "your answer", tone: "muted" },
};

function scopeLabel(scope: string) {
  if (scope === "global") return "everywhere";
  const [kind, ...rest] = scope.split(":");
  return `${kind === "image" ? "image" : "stack"} ${rest.join(":")}`;
}

function MemoryList() {
  const [items, setItems] = useState<MemoryEntry[] | null>(null);
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const load = () => api.memory().then(setItems).catch(() => setItems([]));
  useEffect(() => {
    void load();
  }, []);
  return (
    <div className="space-y-3">
      <form className="flex gap-2" onSubmit={async (e) => {
        e.preventDefault();
        if (!text.trim()) return;
        await api.addMemory(text.trim());
        setText("");
        void load();
      }}>
        <input className={cx(inputCls, "flex-1")} value={text} onChange={(e) => setText(e.target.value)} placeholder="Teach PatchPilot something, e.g. “Never upgrade Immich without reading the breaking-changes post first”" />
        <Button icon={<Plus className="size-4" />}>Add</Button>
      </form>
      {!items ? <Spinner /> : items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-sm text-muted">Nothing learned yet. Lessons appear here after plans, answers, rejections and runs.</p>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {items.map((m) => (
            <li key={m.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                {editing?.id === m.id ? (
                  <form className="flex gap-2" onSubmit={async (e) => {
                    e.preventDefault();
                    await api.updateMemory(m.id, editing.text);
                    setEditing(null);
                    void load();
                  }}>
                    <input autoFocus className={cx(inputCls, "flex-1")} value={editing.text} onChange={(e) => setEditing({ id: m.id, text: e.target.value })} />
                    <Button size="sm" variant="primary" icon={<Check className="size-3.5" />}>Save</Button>
                    <Button size="sm" type="button" variant="ghost" icon={<X className="size-3.5" />} onClick={() => setEditing(null)} />
                  </form>
                ) : <p>{m.text}</p>}
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                  <Badge tone={SOURCE_LABEL[m.source].tone}>{SOURCE_LABEL[m.source].label}</Badge>
                  <span>{scopeLabel(m.scope)}</span>
                  <span>· {timeAgo(m.createdAt)}</span>
                </div>
              </div>
              {editing?.id !== m.id && (
                <div className="flex shrink-0 gap-1">
                  <button className="rounded p-1 text-muted hover:text-fg" title="Edit" onClick={() => setEditing({ id: m.id, text: m.text })}><Pencil className="size-3.5" /></button>
                  <button className="rounded p-1 text-muted hover:text-bad" title="Forget" onClick={async () => { await api.deleteMemory(m.id); void load(); }}><Trash2 className="size-3.5" /></button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const MODES = [
  ["economy", "Economy", "Fast model for planning and review, minimal thinking, review only for risky plans, web search only when no release notes exist. Roughly 10x cheaper; fine for routine updates."],
  ["balanced", "Balanced (recommended)", "Pro model plans with medium thinking; a cheaper model reviews risky plans; web search only when notes are thin or for major upgrades."],
  ["thorough", "Thorough", "Pro model with full thinking for everything, every plan reviewed and searched. Best for critical databases; costs the most."],
] as const;

function AiCostSection({ value, onChange }: { value: { aiMode: PublicSettings["aiMode"]; currency: string }; onChange: (v: Partial<PublicSettings>) => void }) {
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof api.usage>> | null>(null);
  const { fmt, currency } = useMoney();
  useEffect(() => {
    api.usage().then(setUsage).catch(() => {});
  }, []);
  return (
    <Section icon={<Coins className="size-4" />} title="AI cost" desc={<>How much AI PatchPilot uses, and what it costs at Google's <a className="text-accent hover:underline" href={usage?.pricing.url ?? "https://ai.google.dev/gemini-api/docs/pricing"} target="_blank" rel="noreferrer">list prices</a>{usage && <> (checked {usage.pricing.checked})</>}.</>}>
      {usage && (
        <div className="rounded-lg border border-line p-3">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-2xl font-semibold tabular-nums">{fmt(usage.month.costUsd)}</span>
            <span className="text-sm text-muted">this month · {compactTokens(usage.month.tokens)} tokens · {usage.month.calls} calls</span>
          </div>
          {usage.month.calls > 0 && <UsageBreakdown usage={usage.month} className="mt-2 text-xs" />}
          {usage.month.searchQueries > 0 && <p className="mt-1 text-xs text-muted">Web searches: the first {usage.searchFreePerMonth.toLocaleString()} per month are free with Google; they're counted at full price here.</p>}
        </div>
      )}
      <div className="grid gap-2">
        {MODES.map(([val, label, hint]) => (
          <button key={val} onClick={() => onChange({ aiMode: val })}
            className={`rounded-lg border px-3 py-2 text-left text-sm ${value.aiMode === val ? "border-accent bg-accent/5" : "border-line hover:bg-panel-2"}`}>
            <div className="font-medium">{label}</div>
            <div className="text-xs text-muted">{hint}</div>
          </button>
        ))}
      </div>
      <Field label="Show costs in" hint={`Converted from USD with a daily exchange rate. Currently ${currency}.`}>
        <select className={`${inputCls} w-48`} value={value.currency} onChange={(e) => onChange({ currency: e.target.value })}>
          <option value="">Automatic ({localeCurrency()})</option>
          {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </Field>
    </Section>
  );
}

export function SettingsPage() {
  const { me } = useSession();
  const [s, setS] = useState<PublicSettings | null>(null);
  const [draft, setDraft] = useState<Partial<PublicSettings> & { smtpUrl?: string }>({});
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [test, setTest] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [saved, setSaved] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    api.settings().then((x) => {
      setS(x);
      if (x.geminiKeySet) api.testKey().then((r) => setModels(r.models)).catch(() => {});
    }).catch((e) => setErr(e.message));
  }, []);
  if (!s) return <div className="flex justify-center py-20"><Spinner className="size-6 text-muted" /></div>;
  const v = { ...s, ...draft };
  const set = (patch: typeof draft) => setDraft({ ...draft, ...patch });

  async function run(name: string, fn: () => Promise<void>) {
    setBusy(name);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  const saveAll = () => run("save", async () => {
    const next = await api.saveSettings(draft);
    if (draft.currency !== undefined) resetMoney();
    setS(next);
    setDraft({});
    setSaved("Saved");
    setTimeout(() => setSaved(""), 2000);
  });

  const modelOptions = (current: string) => [...new Set([current, ...models])].filter(Boolean);

  return (
    <div className="mx-auto max-w-4xl space-y-5 pb-24">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted">Secrets are encrypted with AES-256-GCM and never sent back to the browser.</p>
      </div>
      {err && <p className="rounded-lg border border-bad/40 bg-bad/5 px-3 py-2 text-sm text-bad">{err}</p>}

      <Section icon={<KeyRound className="size-4" />} title="Gemini API key" desc="Your own key from Google AI Studio. PatchPilot sends release notes and container metadata, never env values or secrets.">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {s.geminiKeySet ? (
            <>
              <Badge tone="ok" icon={<Check className="size-3" />}>Key set</Badge>
              <span className="font-mono text-muted">{s.geminiKeyHint}</span>
              <span className="text-muted">({s.geminiKeySource === "env" ? "from GEMINI_API_KEY" : "stored encrypted"})</span>
            </>
          ) : <Badge tone="warn">No key yet</Badge>}
          <a className="ml-auto text-xs text-accent hover:underline" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Get a key ↗</a>
        </div>
        <div className="flex flex-wrap gap-2">
          <input className={`${inputCls} min-w-64 flex-1 font-mono`} type="password" autoComplete="off" placeholder="Paste a new key (AIza…)" value={key} onChange={(e) => setKey(e.target.value)} />
          <Button loading={busy === "test"} disabled={!key && !s.geminiKeySet} onClick={() => run("test", async () => {
            try {
              const r = await api.testKey(key || undefined);
              setModels(r.models);
              setTest({ ok: true, msg: `Key works · ${r.models.length} Gemini models available` });
            } catch (e) {
              setTest({ ok: false, msg: (e as Error).message });
            }
          })}>Test key</Button>
          <Button variant="primary" disabled={!key} loading={busy === "key"} onClick={() => run("key", async () => {
            setS(await api.saveKey(key));
            setKey("");
            setTest(null);
            api.testKey().then((r) => setModels(r.models)).catch(() => {});
          })}>Save key</Button>
          {s.geminiKeySource === "stored" && (
            <Button variant="ghost" icon={<Trash2 className="size-4" />} loading={busy === "del"} onClick={() => run("del", async () => setS(await api.saveKey(null)))}>Remove</Button>
          )}
        </div>
        {test && <p className={`flex items-center gap-1.5 text-sm ${test.ok ? "text-ok" : "text-bad"}`}>{test.ok ? <Check className="size-4" /> : <X className="size-4" />}{test.msg}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Planning model" hint="A Pro-class model writes and reviews plans.">
            <select className={inputCls} value={v.planModel} onChange={(e) => set({ planModel: e.target.value })}>
              {modelOptions(v.planModel).map((m) => <option key={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="Fast model" hint="Distils lessons for the memory.">
            <select className={inputCls} value={v.fastModel} onChange={(e) => set({ fastModel: e.target.value })}>
              {modelOptions(v.fastModel).map((m) => <option key={m}>{m}</option>)}
            </select>
          </Field>
        </div>
      </Section>

      <AiCostSection value={{ aiMode: v.aiMode, currency: v.currency }} onChange={(x) => set(x)} />

      <Section icon={<UserRound className="size-4" />} title="About you & your setup" desc="Anything every plan should respect. It's sent with each planning request, so leave secrets out.">
        <textarea
          className={cx(inputCls, "h-36 resize-y py-2 leading-relaxed")}
          maxLength={4000}
          value={v.aboutYou}
          onChange={(e) => set({ aboutYou: e.target.value })}
          placeholder={"e.g.\n- Upgrades only on weekends; prefer patch/minor over major.\n- My stacks live in ~/services/<app>; databases are Postgres 16/17.\n- Always check https://<app>.example.com/health after upgrading web apps.\n- Admin email for apps that need one: ops@example.com"}
        />
        <p className="text-xs text-muted">{(v.aboutYou ?? "").length}/4000 · Preferences can make plans more careful but never override PatchPilot's safety rules.</p>
      </Section>

      <Section icon={<Brain className="size-4" />} title="Memory" desc="What PatchPilot has learned from your plans, answers, rejections and runs. Relevant lessons are added to future plans.">
        <label className="flex items-center gap-3 text-sm">
          <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={v.learning} onChange={(e) => set({ learning: e.target.checked })} />
          Learn from each interaction (uses the fast model; secrets are never stored)
        </label>
        <MemoryList />
      </Section>

      <Section icon={<RefreshCcwDot className="size-4" />} title="Automatic updates" desc="Let routine updates apply on their own. New major versions are never automatic; you always choose those.">
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            ["off", "Off", "Nothing happens until you approve a plan."],
            ["digest", "New builds only", "Same tag, newer image (e.g. :latest, :16-alpine). No AI cost."],
            ["patch", "Up to patch releases", "Bug and security fixes on your version line. No AI cost."],
            ["minor", "Up to minor releases", "Also minor versions; these get an AI plan and only run if it finds nothing risky."],
          ] as const).map(([val, label, hint]) => (
            <button key={val} onClick={() => set({ autoUpdate: val })}
              className={`rounded-lg border px-3 py-2 text-left text-sm ${v.autoUpdate === val ? "border-accent bg-accent/5" : "border-line hover:bg-panel-2"}`}>
              <div className="font-medium">{label}</div>
              <div className="text-xs text-muted">{hint}</div>
            </button>
          ))}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Wait for new releases (days)" hint="Lets early bugs surface first. Releases that fix a security advisory in your version skip the wait. 0 = no wait.">
            <input className={`${inputCls} w-32`} type="number" min={0} max={60} value={v.maturityDays} onChange={(e) => set({ maturityDays: Number(e.target.value) })} />
          </Field>
          <Field label="Only between (hours, server time)" hint='For example 02-05, or 22-04 across midnight. Empty = any time. Runs at most once a day.'>
            <input className={`${inputCls} w-32 font-mono`} placeholder="02-05" value={v.autoWindow} onChange={(e) => set({ autoWindow: e.target.value })} />
          </Field>
        </div>
        <p className="text-xs text-muted">
          Every automatic update backs up stateful data first, is health-checked, and rolls back immediately if anything fails (that version is then left for you).
          One update at a time per host; you get one summary notification. Override per container with the label{" "}
          <code className="font-mono">patchpilot.auto=off|digest|patch|minor</code>. Services that ship together (release groups) are left for you to plan.
        </p>
      </Section>

      <Section icon={<LifeBuoy className="size-4" />} title="When a step fails" desc="What PatchPilot does if a step or health check fails during an upgrade.">
        <div className="grid gap-2">
          {([
            ["ask", "Pause, diagnose and ask me", "PatchPilot reads the logs and ports, proposes a fix, and waits: apply the fix, retry, skip the check, or roll back."],
            ["rollback", "Roll back immediately", "Restore the previous version and data straight away, without asking."],
          ] as const).map(([val, label, hint]) => (
            <button key={val} onClick={() => set({ onFailure: val })}
              className={`rounded-lg border px-3 py-2 text-left text-sm ${v.onFailure === val ? "border-accent bg-accent/5" : "border-line hover:bg-panel-2"}`}>
              <div className="font-medium">{label}</div>
              <div className="text-xs text-muted">{hint}</div>
            </button>
          ))}
        </div>
        {v.onFailure === "ask" && (
          <Field label="Roll back automatically if nobody decides within (minutes)" hint="0 waits forever. The new version stays in place while PatchPilot waits.">
            <input className={`${inputCls} w-32`} type="number" min={0} max={1440} value={v.failureTimeoutMinutes} onChange={(e) => set({ failureTimeoutMinutes: Number(e.target.value) })} />
          </Field>
        )}
      </Section>

      <Section icon={<ScanSearch className="size-4" />} title="Scanning" desc="How PatchPilot looks at your hosts.">
        <Field label="Scan every (hours)" hint="0 disables scheduled scans.">
          <input className={`${inputCls} w-32`} type="number" min={0} max={168} value={v.scanIntervalHours} onChange={(e) => set({ scanIntervalHours: Number(e.target.value) })} />
        </Field>
        <Field label="Never touch" hint="Comma-separated container or compose-project names; * wildcards allowed. PatchPilot won't even inspect these.">
          <input className={`${inputCls} font-mono`} placeholder="vaultwarden*, *-prod-db" value={(v.exclude ?? []).join(", ")}
            onChange={(e) => set({ exclude: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} />
        </Field>
        <Field label="Compose command" hint="Auto-detects `docker compose` (v2) and falls back to `docker-compose`.">
          <select className={inputCls} value={v.composeCommand} onChange={(e) => set({ composeCommand: e.target.value })}>
            <option value="auto">Auto-detect</option><option>docker compose</option><option>docker-compose</option>
          </select>
        </Field>
      </Section>

      {me.mode === "selfhosted" && (
        <Section icon={<HardDrive className="size-4" />} title="Backups" desc="Database dumps and volume archives for the local and SSH hosts. Agents keep backups on their own machine.">
          <Field label="Backup location" hint="Path inside the PatchPilot container; mount a host directory there.">
            <input className={`${inputCls} font-mono`} value={v.backupDir} onChange={(e) => set({ backupDir: e.target.value })} />
          </Field>
        </Section>
      )}

      <Section icon={<Bell className="size-4" />} title="Notifications" desc="New updates found, upgrades finished, rollbacks.">
        <Field label="Webhook URL" hint="Receives JSON {title, message, text, content}. Works with Discord, Slack, ntfy, Gotify…">
          <input className={inputCls} placeholder="https://…" value={v.notifyWebhook} onChange={(e) => set({ notifyWebhook: e.target.value })} />
        </Field>
        <Field label="Email address">
          <input className={inputCls} type="email" placeholder="you@example.com" value={v.notifyEmail} onChange={(e) => set({ notifyEmail: e.target.value })} />
        </Field>
        <Field label="SMTP URL" hint={s.smtpUrlSet ? "An SMTP URL is stored. Enter a new one to replace it." : "e.g. smtps://user:password@smtp.example.com:465 (stored encrypted)."}>
          <input className={`${inputCls} font-mono`} type="password" autoComplete="off" placeholder={s.smtpUrlSet ? "••••••••" : "smtps://…"} value={draft.smtpUrl ?? ""} onChange={(e) => set({ smtpUrl: e.target.value })} />
        </Field>
      </Section>

      {Object.keys(draft).length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-panel/95 backdrop-blur md:left-56">
          <div className="mx-auto flex max-w-4xl items-center justify-end gap-3 px-4 py-3">
            <span className="mr-auto text-sm text-muted">Unsaved changes</span>
            <Button variant="ghost" onClick={() => setDraft({})}>Discard</Button>
            <Button variant="primary" icon={<Sparkles className="size-4" />} loading={busy === "save"} onClick={saveAll}>Save settings</Button>
          </div>
        </div>
      )}
      {saved && <div className="fixed bottom-4 right-4 rounded-lg bg-ok px-3 py-2 text-sm text-white">{saved}</div>}
    </div>
  );
}
