import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import os from "node:os";
import { mapHostPath } from "../config.js";

export interface RunOptions {
  /** Called for each output line as it arrives (stdout and stderr). */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Feed this file into stdin. */
  stdinFile?: string;
  /** Write stdout to this file instead of buffering it. */
  stdoutFile?: string;
  timeoutMs?: number;
  /** Mask these substrings in streamed lines. */
  mask?: string[];
  env?: Record<string, string>;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * A Docker host PatchPilot talks to. Every interaction (docker CLI calls, compose, reading and
 * writing compose files) goes through this interface so the same code works locally (mounted
 * socket) and over SSH.
 */
export interface Host {
  readonly label: string;
  run(argv: string[], opts?: RunOptions): Promise<RunResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Translate a path from compose labels into the path to pass to commands on this host. */
  localPath(path: string): string;
  /** Size of a backup file (where stdoutFile/stdinFile live for this host), -1 if missing. */
  fileSize(path: string): Promise<number>;
  mkdirp(path: string): Promise<void>;
  /** Agents keep backups on their own machine and bring their own helper image. */
  readonly backupDir?: string;
  readonly helperImage?: string;
}

/** Backup files for local and SSH hosts live on the PatchPilot server itself. */
async function localFileSize(p: string) {
  try {
    return (await fs.stat(p)).size;
  } catch {
    return -1;
  }
}

const MAX_BUFFER = 64 * 1024 * 1024;

export function spawnCollect(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: [opts.stdinFile ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const out = opts.stdoutFile ? createWriteStream(opts.stdoutFile) : null;
    const partial = { stdout: "", stderr: "" };
    const emit = (stream: "stdout" | "stderr", chunk: string, flush = false) => {
      if (!opts.onLine) return;
      partial[stream] += chunk;
      const parts = partial[stream].split(/\r?\n/);
      partial[stream] = flush ? "" : parts.pop()!;
      for (let line of parts) {
        if (!line) continue;
        for (const m of opts.mask ?? []) if (m) line = line.split(m).join("•••");
        opts.onLine(line, stream);
      }
    };
    child.stdout!.on("data", (b: Buffer) => {
      if (out) out.write(b);
      else {
        if (stdout.length < MAX_BUFFER) stdout += b.toString("utf8");
        emit("stdout", b.toString("utf8"));
      }
    });
    child.stderr!.on("data", (b: Buffer) => {
      if (stderr.length < MAX_BUFFER) stderr += b.toString("utf8");
      emit("stderr", b.toString("utf8"));
    });
    if (opts.stdinFile && child.stdin) {
      const rs = createReadStream(opts.stdinFile);
      rs.on("error", (e) => child.kill() && reject(e));
      child.stdin.on("error", () => {});
      rs.pipe(child.stdin);
    }
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      emit("stdout", "\n", true);
      emit("stderr", "\n", true);
      const finish = () => resolve({ code: code ?? -1, stdout, stderr });
      if (out) out.end(finish);
      else finish();
    });
  });
}

/** Docker host reached through the local CLI (socket mounted into the container, or Docker Desktop). */
export class LocalHost implements Host {
  readonly label = "local";
  localPath(p: string) {
    return mapHostPath(p);
  }
  fileSize(p: string) {
    return localFileSize(p);
  }
  async mkdirp(p: string) {
    await fs.mkdir(p, { recursive: true });
  }
  run(argv: string[], opts?: RunOptions) {
    return spawnCollect(argv[0]!, argv.slice(1), opts);
  }
  readFile(p: string) {
    return fs.readFile(mapHostPath(p), "utf8");
  }
  writeFile(p: string, content: string) {
    return fs.writeFile(mapHostPath(p), content, "utf8");
  }
  async exists(p: string) {
    try {
      await fs.access(mapHostPath(p));
      return true;
    } catch {
      return false;
    }
  }
}

/** POSIX single-quote escaping for commands sent over SSH. */
export function shQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Docker host reached over SSH (key-based auth, BatchMode). Commands run on the remote machine,
 * so the remote compose binary and file paths are used as-is.
 */
export class SshHost implements Host {
  constructor(readonly target: string) {}
  get label() {
    return `ssh://${this.target}`;
  }
  localPath(p: string) {
    return p;
  }
  fileSize(p: string) {
    return localFileSize(p);
  }
  async mkdirp(p: string) {
    await fs.mkdir(p, { recursive: true });
  }
  private sshArgs(remote: string) {
    // Reuse one connection for the many short commands a scan makes (not supported by Windows OpenSSH).
    const mux = process.platform === "win32" ? [] : ["-o", "ControlMaster=auto", "-o", `ControlPath=${os.tmpdir()}/pp-ssh-%C`, "-o", "ControlPersist=120"];
    return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...mux, this.target, "--", remote];
  }
  run(argv: string[], opts?: RunOptions) {
    return spawnCollect("ssh", this.sshArgs(argv.map(shQuote).join(" ")), opts);
  }
  async readFile(p: string) {
    const r = await this.run(["cat", p]);
    if (r.code !== 0) throw new Error(`Cannot read ${p}: ${r.stderr.trim()}`);
    return r.stdout;
  }
  async writeFile(p: string, content: string) {
    const tmp = await fs.mkdtemp(os.tmpdir() + "/pp-");
    const f = `${tmp}/content`;
    await fs.writeFile(f, content);
    try {
      const r = await spawnCollect("ssh", this.sshArgs(`cat > ${shQuote(p)}`), { stdinFile: f });
      if (r.code !== 0) throw new Error(`Cannot write ${p}: ${r.stderr.trim()}`);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
  async exists(p: string) {
    return (await this.run(["test", "-e", p])).code === 0;
  }
}
