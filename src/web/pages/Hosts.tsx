import { useState } from "react";
import { Check, Copy, KeyRound, Laptop, Plus, Server, Terminal, Trash2, Wifi, WifiOff } from "lucide-react";
import { api, type HostCreated, type HostInfo } from "../api";
import { useSession } from "../session";
import { Badge, Button, Card, Code, Field, cx, inputCls, timeAgo } from "../ui";

function CopyBlock({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <Code className="pr-12 whitespace-pre">{text}</Code>
      <button
        className="absolute right-2 top-2 rounded-md border border-line bg-panel p-1.5 text-muted hover:text-fg"
        title="Copy"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          });
        }}
      >
        {done ? <Check className="size-4 text-ok" /> : <Copy className="size-4" />}
      </button>
    </div>
  );
}

function Install({ created, onClose }: { created: HostCreated; onClose: () => void }) {
  const [tab, setTab] = useState<"docker" | "compose">("docker");
  if (!created.install) return null;
  return (
    <Card className="border-accent/50" title={<span className="flex items-center gap-2"><KeyRound className="size-4 text-accent" /> Install the agent on “{created.host.name}”</span>}
      actions={<Button size="sm" variant="ghost" onClick={onClose}>Done</Button>}>
      <div className="space-y-4 text-sm">
        <p className="text-muted">
          Run this on the machine that runs Docker. The agent connects <strong className="text-fg">out</strong> to PatchPilot, so no port needs to be opened. The token is shown only once.
          Mount the folder that holds your compose projects at the same path as on the host (edit <code className="font-mono">/srv</code> to match).
        </p>
        <div className="flex rounded-lg border border-line bg-panel p-0.5 text-sm w-fit">
          {(["docker", "compose"] as const).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={cx("rounded-md px-3 py-1.5", tab === t ? "bg-panel-2 font-medium" : "text-muted hover:text-fg")}>
              {t === "docker" ? "docker run" : "docker-compose.yml"}
            </button>
          ))}
        </div>
        <CopyBlock text={tab === "docker" ? created.install.docker : created.install.compose} />
        <p className="text-xs text-muted">
          Want PatchPilot to only look, never change anything? Add <code className="font-mono">-e PATCHPILOT_AGENT_READONLY=true</code>. Restrict file access with <code className="font-mono">-e PATCHPILOT_AGENT_ROOTS=/srv</code>.
          This page updates when the agent connects.
        </p>
      </div>
    </Card>
  );
}

function HostRow({ h, onChanged, onToken }: { h: HostInfo; onChanged: () => void; onToken: (c: HostCreated) => void }) {
  const [busy, setBusy] = useState("");
  const icon = h.kind === "local" ? <Laptop className="size-4" /> : h.kind === "ssh" ? <Terminal className="size-4" /> : <Server className="size-4" />;
  return (
    <div className="flex flex-wrap items-center gap-4 px-4 py-3">
      <div className="flex size-9 items-center justify-center rounded-lg bg-panel-2 text-muted">{icon}</div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{h.name}</span>
          <Badge tone="muted">{h.kind === "local" ? "local socket" : h.kind}</Badge>
          {h.kind === "agent" && (h.online ? <Badge tone="ok" icon={<Wifi className="size-3" />}>online</Badge> : <Badge tone="warn" icon={<WifiOff className="size-3" />}>offline</Badge>)}
          {h.info.readOnly && <Badge tone="info">read-only</Badge>}
        </div>
        <div className="mt-0.5 truncate text-xs text-muted">
          {h.kind === "ssh" && <span className="font-mono">{h.sshTarget}</span>}
          {h.kind === "agent" && (h.info.hostname ? <>{h.info.hostname} · Docker {h.info.docker ?? "?"} · compose {h.info.compose ?? "?"} · agent {h.info.version} · last seen {timeAgo(h.lastSeen)}</> : "Waiting for the agent to connect…")}
          {h.kind === "local" && "The Docker socket mounted into PatchPilot"}
        </div>
      </div>
      {h.kind === "agent" && (
        <Button size="sm" variant="ghost" loading={busy === "t"} onClick={async () => {
          if (!confirm("Create a new token? The agent using the old one will be disconnected.")) return;
          setBusy("t");
          try { onToken(await api.rotateToken(h.id)); } finally { setBusy(""); }
        }}>New token</Button>
      )}
      {h.kind !== "local" && (
        <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} loading={busy === "d"} onClick={async () => {
          if (!confirm(`Remove ${h.name}? Its history stays; the agent will be disconnected.`)) return;
          setBusy("d");
          try { await api.deleteHost(h.id); onChanged(); } finally { setBusy(""); }
        }} />
      )}
    </div>
  );
}

export function HostsPage() {
  const { me, hosts, refresh, setHostId } = useSession();
  const [adding, setAdding] = useState<"agent" | "ssh" | null>(hosts.length === 0 ? "agent" : null);
  const [name, setName] = useState("");
  const [ssh, setSsh] = useState("");
  const [created, setCreated] = useState<HostCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Hosts</h1>
          <p className="mt-1 text-sm text-muted">Every Docker machine PatchPilot manages. Agents connect out over a WebSocket; nothing needs to be exposed.</p>
        </div>
        <div className="flex gap-2">
          {me.mode === "selfhosted" && <Button icon={<Terminal className="size-4" />} onClick={() => setAdding("ssh")}>Add SSH host</Button>}
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setAdding("agent")}>Add agent</Button>
        </div>
      </div>

      {created && <Install created={created} onClose={() => { setCreated(null); void refresh(); }} />}

      {adding && !created && (
        <Card title={adding === "agent" ? "Add a host with the PatchPilot agent" : "Add a host over SSH"}>
          <form className="space-y-4" onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr("");
            try {
              const c = await api.addHost({ name, kind: adding, sshTarget: adding === "ssh" ? ssh : undefined });
              await refresh();
              setHostId(c.host.id);
              if (c.install) setCreated(c);
              setAdding(null);
              setName("");
              setSsh("");
            } catch (x) {
              setErr((x as Error).message);
            } finally {
              setBusy(false);
            }
          }}>
            <Field label="Name"><input className={inputCls} required value={name} onChange={(e) => setName(e.target.value)} placeholder="homelab, nas, vps-1…" /></Field>
            {adding === "ssh" && (
              <Field label="SSH target" hint="Key-based auth: mount your key and known_hosts into the PatchPilot container at /root/.ssh.">
                <input className={`${inputCls} font-mono`} required value={ssh} onChange={(e) => setSsh(e.target.value)} placeholder="user@host" />
              </Field>
            )}
            {err && <p className="text-sm text-bad">{err}</p>}
            <div className="flex gap-2">
              <Button variant="primary" loading={busy}>{adding === "agent" ? "Create & show install command" : "Add host"}</Button>
              <Button type="button" variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}

      <Card pad={false}>
        {hosts.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-muted">No hosts yet. Add an agent to connect your first Docker machine.</p>
        ) : (
          <div className="divide-y divide-line">{hosts.map((h) => <HostRow key={h.id} h={h} onChanged={refresh} onToken={setCreated} />)}</div>
        )}
      </Card>
    </div>
  );
}
