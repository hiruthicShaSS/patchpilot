import { useEffect, useState, type ReactNode } from "react";
import { Bell, Check, HardDrive, KeyRound, Server, Sparkles, Trash2, X } from "lucide-react";
import { api, type PublicSettings } from "../api";
import { Badge, Button, Card, Field, Spinner, inputCls } from "../ui";

function Section({ icon, title, desc, children }: { icon: ReactNode; title: string; desc: string; children: ReactNode }) {
  return (
    <Card>
      <div className="grid gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">{icon}{title}</h2>
          <p className="mt-1 text-sm text-muted">{desc}</p>
        </div>
        <div className="space-y-4">{children}</div>
      </div>
    </Card>
  );
}

export function SettingsPage() {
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
        <p className="mt-1 text-sm text-muted">Stored in PatchPilot's data volume. Secrets are encrypted with AES-256-GCM and never sent back to the browser.</p>
      </div>
      {err && <p className="rounded-lg border border-bad/40 bg-bad/5 px-3 py-2 text-sm text-bad">{err}</p>}

      <Section icon={<KeyRound className="size-4" />} title="Gemini API key" desc="Your own key from Google AI Studio. PatchPilot only sends release notes and container metadata (never env values or secrets).">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {s.geminiKeySet ? (
            <>
              <Badge tone="ok" icon={<Check className="size-3" />}>Key set</Badge>
              <span className="font-mono text-muted">{s.geminiKeyHint}</span>
              <span className="text-muted">({s.geminiKeySource === "env" ? "from GEMINI_API_KEY" : "stored encrypted"})</span>
            </>
          ) : <Badge tone="warn">No key yet</Badge>}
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
          <Field label="Fast model" hint="Used for cheap summaries.">
            <select className={inputCls} value={v.fastModel} onChange={(e) => set({ fastModel: e.target.value })}>
              {modelOptions(v.fastModel).map((m) => <option key={m}>{m}</option>)}
            </select>
          </Field>
        </div>
      </Section>

      <Section icon={<Server className="size-4" />} title="Docker host" desc="Which Docker engine PatchPilot manages.">
        <Field label="Connection">
          <div className="flex gap-2">
            {(["local", "ssh"] as const).map((m) => (
              <button key={m} onClick={() => set({ hostMode: m })} className={`flex-1 rounded-lg border px-3 py-2 text-left text-sm ${v.hostMode === m ? "border-accent bg-accent/5" : "border-line hover:bg-panel-2"}`}>
                <div className="font-medium">{m === "local" ? "Mounted socket" : "SSH"}</div>
                <div className="text-xs text-muted">{m === "local" ? "/var/run/docker.sock inside the container" : "Key-based SSH to another machine"}</div>
              </button>
            ))}
          </div>
        </Field>
        {v.hostMode === "ssh" && (
          <Field label="SSH target" hint="Mount your SSH key and known_hosts into the container (see README).">
            <input className={`${inputCls} font-mono`} placeholder="user@host" value={v.sshTarget} onChange={(e) => set({ sshTarget: e.target.value })} />
          </Field>
        )}
        <Field label="Compose command" hint="Auto-detects `docker compose` (v2) and falls back to `docker-compose`.">
          <select className={inputCls} value={v.composeCommand} onChange={(e) => set({ composeCommand: e.target.value })}>
            <option value="auto">Auto-detect</option><option>docker compose</option><option>docker-compose</option>
          </select>
        </Field>
        <Field label="Never touch" hint="Comma-separated container or compose-project names; * wildcards allowed. PatchPilot won't even inspect these.">
          <input className={`${inputCls} font-mono`} placeholder="vaultwarden*, *-prod-db" value={(v.exclude ?? []).join(", ")}
            onChange={(e) => set({ exclude: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} />
        </Field>
        <Field label="Scan every (hours)" hint="0 disables scheduled scans.">
          <input className={`${inputCls} w-32`} type="number" min={0} max={168} value={v.scanIntervalHours} onChange={(e) => set({ scanIntervalHours: Number(e.target.value) })} />
        </Field>
      </Section>

      <Section icon={<HardDrive className="size-4" />} title="Backups" desc="Database dumps and volume archives taken before every upgrade.">
        <Field label="Backup location" hint="Path inside the PatchPilot container; mount a host directory there.">
          <input className={`${inputCls} font-mono`} value={v.backupDir} onChange={(e) => set({ backupDir: e.target.value })} />
        </Field>
      </Section>

      <Section icon={<Bell className="size-4" />} title="Notifications" desc="New updates found, upgrades finished, rollbacks.">
        <Field label="Webhook URL" hint="Receives JSON {title, message, text, content}. Works with Discord, Slack, ntfy, Gotify…">
          <input className={inputCls} placeholder="https://…" value={v.notifyWebhook} onChange={(e) => set({ notifyWebhook: e.target.value })} />
        </Field>
        <Field label="Email address">
          <input className={inputCls} type="email" placeholder="you@example.com" value={v.notifyEmail} onChange={(e) => set({ notifyEmail: e.target.value })} />
        </Field>
        <Field label="SMTP URL" hint={s.smtpUrlSet ? "An SMTP URL is stored. Enter a new one to replace it." : "e.g. smtps://user:password@smtp.example.com:465 — stored encrypted."}>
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
