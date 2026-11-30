import crypto from "node:crypto";
import type { Host, RunOptions, RunResult } from "../host/host.js";
import { findHostByToken, updateHost } from "../db.js";
import { log } from "../log.js";
import type { AgentHello, AgentMsg, AgentOp } from "./protocol.js";
import { AGENT_PROTOCOL } from "./protocol.js";

/** Minimal surface of a WebSocket we need (works with `ws`). */
interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(ev: "message", cb: (data: Buffer | string) => void): void;
  on(ev: "close", cb: () => void): void;
  on(ev: "pong", cb: () => void): void;
  ping(): void;
  readyState: number;
}

export const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
export const newAgentToken = () => `ppa_${crypto.randomBytes(24).toString("base64url")}`;

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  onLine?: RunOptions["onLine"];
  stdout: string;
  stderr: string;
  mask: string[];
  timer?: NodeJS.Timeout;
}

/** A Docker host reached through a connected agent. Paths for backups are on the agent's machine. */
export class AgentHost implements Host {
  private seq = 0;
  private pending = new Map<number, Pending>();
  readonly label: string;

  constructor(readonly hostId: number, private socket: Socket, readonly hello: AgentHello) {
    this.label = `agent:${hello.hostname}`;
  }

  get backupDir() {
    return this.hello.backupDir;
  }
  get helperImage() {
    return this.hello.helperImage;
  }

  handle(msg: AgentMsg) {
    if (msg.t === "line") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      let line = msg.line;
      for (const m of p.mask) if (m) line = line.split(m).join("•••");
      if (msg.stream === "stdout") p.stdout += msg.line + "\n";
      else p.stderr += msg.line + "\n";
      p.onLine?.(line, msg.stream);
    } else if (msg.t === "res") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(`agent: ${msg.error}`));
    }
  }

  close() {
    for (const p of this.pending.values()) p.reject(new Error("agent disconnected"));
    this.pending.clear();
  }

  private request<T>(op: AgentOp, extra: Partial<Pending> = {}, timeoutMs = 120_000): Promise<T> {
    if (this.socket.readyState !== 1) return Promise.reject(new Error("agent is offline"));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve, reject, stdout: "", stderr: "", mask: [], ...extra };
      p.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`agent did not answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs + 5000);
      this.pending.set(id, p);
      this.socket.send(JSON.stringify({ t: "req", id, ...op }));
    });
  }

  async run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    const timeoutMs = opts.timeoutMs ?? 3600_000;
    // Output lines stream back; the agent returns only the exit code (plus stdout when no stdoutFile).
    const res = await this.request<{ code: number; stdout?: string; stderr?: string }>(
      { op: "run", argv, stdinFile: opts.stdinFile, stdoutFile: opts.stdoutFile, timeoutMs, stream: Boolean(opts.onLine) },
      { onLine: opts.onLine, mask: opts.mask ?? [] },
      timeoutMs,
    );
    return { code: res.code, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  }
  readFile(path: string) {
    return this.request<string>({ op: "read", path });
  }
  async writeFile(path: string, content: string) {
    await this.request({ op: "write", path, content });
  }
  exists(path: string) {
    return this.request<boolean>({ op: "exists", path });
  }
  fileSize(path: string) {
    return this.request<number>({ op: "size", path });
  }
  async mkdirp(path: string) {
    await this.request({ op: "mkdir", path });
  }
  localPath(p: string) {
    return p;
  }
}

const agents = new Map<number, AgentHost>();

export function agentHostFor(hostId: number): AgentHost | undefined {
  return agents.get(hostId);
}
export function isAgentOnline(hostId: number) {
  return agents.has(hostId);
}

/** Accept an agent WebSocket. The token (Authorization: Bearer ppa_…) identifies the host. */
export function acceptAgent(socket: Socket, token: string | undefined) {
  const rec = token ? findHostByToken(hashToken(token)) : null;
  if (!rec || rec.kind !== "agent") {
    socket.close(4001, "invalid token");
    return;
  }
  let host: AgentHost | null = null;
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return socket.close(4002, "ping timeout");
    alive = false;
    socket.ping();
  }, 25_000);
  socket.on("pong", () => (alive = true));
  socket.on("message", (data) => {
    let msg: AgentMsg;
    try {
      msg = JSON.parse(String(data)) as AgentMsg;
    } catch {
      return;
    }
    alive = true;
    if (msg.t === "hello") {
      if (msg.protocol !== AGENT_PROTOCOL) {
        socket.close(4003, `unsupported protocol ${msg.protocol}`);
        return;
      }
      agents.get(rec.id)?.close();
      host = new AgentHost(rec.id, socket, msg);
      agents.set(rec.id, host);
      updateHost(rec.id, { lastSeen: true, info: { version: msg.version, hostname: msg.hostname, docker: msg.docker, compose: msg.compose, backupDir: msg.backupDir, helperImage: msg.helperImage, readOnly: msg.readOnly } });
      socket.send(JSON.stringify({ t: "welcome", hostId: rec.id, name: rec.name }));
      log.info(`Agent connected: host ${rec.id} (${msg.hostname}, v${msg.version}${msg.readOnly ? ", read-only" : ""})`);
      return;
    }
    host?.handle(msg);
  });
  socket.on("close", () => {
    clearInterval(ping);
    if (host && agents.get(rec.id) === host) {
      agents.delete(rec.id);
      updateHost(rec.id, { lastSeen: true });
      log.info(`Agent disconnected: host ${rec.id}`);
    }
    host?.close();
  });
}
