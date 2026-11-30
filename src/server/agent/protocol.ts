/** Wire protocol between the PatchPilot server and an agent (JSON over WebSocket). */

export const AGENT_PROTOCOL = 1;

export type AgentOp =
  | { op: "run"; argv: string[]; stdinFile?: string; stdoutFile?: string; timeoutMs?: number; stream?: boolean }
  | { op: "read"; path: string }
  | { op: "write"; path: string; content: string }
  | { op: "exists"; path: string }
  | { op: "size"; path: string }
  | { op: "mkdir"; path: string };

export type ServerMsg = { t: "req"; id: number } & AgentOp | { t: "ping" } | { t: "welcome"; hostId: number; name: string };

export interface AgentHello {
  t: "hello";
  protocol: number;
  version: string;
  hostname: string;
  docker?: string;
  compose?: string;
  backupDir: string;
  helperImage: string;
  readOnly: boolean;
}

export type AgentMsg =
  | AgentHello
  | { t: "line"; id: number; line: string; stream: "stdout" | "stderr" }
  | { t: "res"; id: number; ok: true; result: unknown }
  | { t: "res"; id: number; ok: false; error: string }
  | { t: "pong" };

/** Compose files, .env files and PatchPilot's .bak copies: the only files an agent will read or write. */
export function isComposeRelatedFile(p: string): boolean {
  const base = p.replace(/\\/g, "/").split("/").pop() ?? "";
  return /\.(ya?ml)$/i.test(base) || base === ".env" || /\.patchpilot-run\d+\.bak$/.test(base);
}

/**
 * Commands an agent refuses even if the server asks (defence in depth against a compromised
 * control plane or a bug): only docker / docker-compose, never volume removal or prune.
 */
export function agentCommandAllowed(argv: string[], readOnly: boolean, helperImage?: string): string | null {
  const bin = argv[0];
  if (bin !== "docker" && bin !== "docker-compose") return `only docker commands are allowed (got ${bin})`;
  const joined = argv.join(" ");
  if (/\bprune\b/.test(joined)) return "prune is never allowed";
  if (/\bvolume\s+(rm|remove)\b/.test(joined)) return "removing volumes is never allowed";
  if (/\bdown\b/.test(joined) && /(^|\s)(-v|--volumes)(\s|$)/.test(joined)) return "down -v is never allowed";
  if (bin === "docker" && ["rm", "rmi", "system", "volume", "network", "swarm", "plugin"].includes(argv[1] ?? "") && !(argv[1] === "volume" && argv[2] === "inspect"))
    return `docker ${argv[1]} is not allowed`;
  // `docker run` is only used for PatchPilot's own tar/wget helper containers.
  if (bin === "docker" && argv[1] === "run") {
    if (!helperImage || !argv.includes(helperImage)) return "docker run is only allowed with the helper image";
    if (argv.some((a) => /^--privileged|^--pid|^--cap-add|^-v\/|^\/:\//.test(a) || /^\/[^:]*:/.test(a))) return "helper containers may only mount volumes";
  }
  if (readOnly) {
    const readOnlyOk = [/^docker (ps|inspect|image inspect|version|info)\b/, /^docker compose version\b/, /^docker-compose version\b/, /\bconfig -q$/];
    if (!readOnlyOk.some((re) => re.test(joined))) return "agent is read-only";
  }
  return null;
}
