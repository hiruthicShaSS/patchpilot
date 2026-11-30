/**
 * PatchPilot agent: runs next to Docker on a machine you want PatchPilot to manage, connects
 * OUT to a PatchPilot server (self-hosted or managed) over WebSocket and executes the typed
 * operations the server asks for. No inbound port is opened.
 *
 * Env:
 *   PATCHPILOT_URL          https://patchpilot.example.com (required)
 *   PATCHPILOT_AGENT_TOKEN  ppa_… from "Add host" in the UI (required)
 *   PATCHPILOT_BACKUP_DIR   where dumps/archives are written on THIS machine (default /backups)
 *   PATCHPILOT_AGENT_READONLY=true  only allow discovery (docker ps/inspect, reading compose files)
 *   PATCHPILOT_AGENT_ROOTS  comma-separated directories whose compose files may be read/written
 *                           (default: any path, but only compose/.env/.bak files)
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { spawnCollect } from "../host/host.js";
import { AGENT_PROTOCOL, agentCommandAllowed, isComposeRelatedFile, type AgentMsg, type ServerMsg } from "./protocol.js";

const VERSION = process.env.npm_package_version ?? "0.2.0";
const url = (process.env.PATCHPILOT_URL ?? "").replace(/\/+$/, "");
const token = process.env.PATCHPILOT_AGENT_TOKEN ?? "";
const backupDir = path.resolve(process.env.PATCHPILOT_BACKUP_DIR ?? "/backups");
const readOnly = /^(1|true|yes)$/i.test(process.env.PATCHPILOT_AGENT_READONLY ?? "");
const roots = (process.env.PATCHPILOT_AGENT_ROOTS ?? "").split(",").map((r) => r.trim()).filter(Boolean).map((r) => path.resolve(r));

function log(msg: string) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

if (!url || !token) {
  console.error("PATCHPILOT_URL and PATCHPILOT_AGENT_TOKEN are required.");
  process.exit(2);
}

const inside = (p: string, dir: string) => {
  const r = path.relative(dir, path.resolve(p));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
function checkComposePath(p: string, write: boolean) {
  if (!path.isAbsolute(p)) throw new Error("path must be absolute");
  if (!isComposeRelatedFile(p)) throw new Error("only compose, .env and .bak files are accessible");
  if (roots.length && !roots.some((r) => inside(p, r))) throw new Error("path is outside PATCHPILOT_AGENT_ROOTS");
  if (write && readOnly) throw new Error("agent is read-only");
}
function checkBackupPath(p: string) {
  if (!inside(p, backupDir)) throw new Error(`backup files must be inside ${backupDir}`);
}

async function detectHelperImage(): Promise<string> {
  if (process.env.PATCHPILOT_HELPER_IMAGE) return process.env.PATCHPILOT_HELPER_IMAGE;
  if (existsSync("/.dockerenv")) {
    const r = await spawnCollect("docker", ["inspect", "--format", "{{.Config.Image}}", os.hostname()]).catch(() => null);
    if (r?.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return "alpine:3.21";
}

async function versions() {
  const d = await spawnCollect("docker", ["version", "--format", "{{.Server.Version}}"]).catch(() => null);
  let compose = await spawnCollect("docker", ["compose", "version", "--short"]).catch(() => null);
  if (!compose || compose.code !== 0) compose = await spawnCollect("docker-compose", ["version", "--short"]).catch(() => null);
  return { docker: d?.code === 0 ? d.stdout.trim() : undefined, compose: compose?.code === 0 ? compose.stdout.trim() : undefined };
}

async function handle(msg: ServerMsg & { t: "req" }, send: (m: AgentMsg) => void, helperImage: string): Promise<unknown> {
  switch (msg.op) {
    case "run": {
      const why = agentCommandAllowed(msg.argv, readOnly, helperImage);
      if (why) throw new Error(`refused: ${why}`);
      if (msg.stdoutFile) checkBackupPath(msg.stdoutFile);
      if (msg.stdinFile) checkBackupPath(msg.stdinFile);
      const r = await spawnCollect(msg.argv[0]!, msg.argv.slice(1), {
        stdinFile: msg.stdinFile,
        stdoutFile: msg.stdoutFile,
        timeoutMs: msg.timeoutMs,
        onLine: msg.stream ? (line, stream) => send({ t: "line", id: msg.id, line, stream }) : undefined,
      });
      return { code: r.code, stdout: msg.stdoutFile ? "" : r.stdout, stderr: r.stderr.slice(-20000) };
    }
    case "read":
      checkComposePath(msg.path, false);
      return fs.readFile(msg.path, "utf8");
    case "write":
      checkComposePath(msg.path, true);
      await fs.writeFile(msg.path, msg.content, "utf8");
      return true;
    case "exists":
      checkComposePath(msg.path, false);
      return existsSync(msg.path);
    case "size":
      checkBackupPath(msg.path);
      return fs.stat(msg.path).then((s) => s.size, () => -1);
    case "mkdir":
      checkBackupPath(msg.path);
      if (readOnly) throw new Error("agent is read-only");
      await fs.mkdir(msg.path, { recursive: true });
      return true;
  }
}

async function connect(attempt = 0): Promise<void> {
  const helperImage = await detectHelperImage();
  const v = await versions();
  const wsUrl = `${url.replace(/^http/, "ws")}/api/agent/connect`;
  // Node's built-in WebSocket can't set headers, so the token goes in the subprotocol list.
  const ws = new WebSocket(wsUrl, ["patchpilot-agent", `token.${token}`]);
  const send = (m: AgentMsg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  let opened = false;
  ws.addEventListener("open", () => {
    opened = true;
    attempt = 0;
    send({ t: "hello", protocol: AGENT_PROTOCOL, version: VERSION, hostname: process.env.PATCHPILOT_AGENT_NAME || os.hostname(), docker: v.docker, compose: v.compose, backupDir, helperImage, readOnly });
  });
  ws.addEventListener("message", (ev) => {
    let msg: ServerMsg;
    try {
      msg = JSON.parse(String(ev.data)) as ServerMsg;
    } catch {
      return;
    }
    if (msg.t === "welcome") log(`Connected to ${url} as host #${msg.hostId} "${msg.name}"${readOnly ? " (read-only)" : ""}.`);
    else if (msg.t === "ping") send({ t: "pong" });
    else if (msg.t === "req") {
      handle(msg, send, helperImage).then(
        (result) => send({ t: "res", id: msg.id, ok: true, result }),
        (e: Error) => send({ t: "res", id: msg.id, ok: false, error: e.message }),
      );
    }
  });
  await new Promise<void>((resolve) => {
    ws.addEventListener("close", (ev) => {
      log(opened ? `Disconnected (${ev.code} ${ev.reason || ""}).` : `Could not connect to ${wsUrl} (${ev.code} ${ev.reason || ""}).`);
      if (ev.code === 4001) {
        console.error("The server rejected the agent token. Create a new one in PatchPilot → Hosts.");
        process.exit(3);
      }
      resolve();
    });
  });
  const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
  setTimeout(() => void connect(attempt + 1), delay);
}

await fs.mkdir(backupDir, { recursive: true }).catch(() => {});
log(`PatchPilot agent ${VERSION} starting; backups in ${backupDir}${readOnly ? "; READ-ONLY" : ""}.`);
void connect();
