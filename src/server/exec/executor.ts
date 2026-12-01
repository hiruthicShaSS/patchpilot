import path from "node:path";
import type { Host, RunOptions } from "../host/host.js";
import type { ContainerInfo, PlanQuestion, PlanStep, RunLogLine, StepStatus, UpgradePlan } from "../shared/types.js";
import {
  addEnvReference,
  composeBinary,
  editImage,
  fileDefiningImage,
  projectArgs,
  shortVolumeName,
  swapVolume,
  upsertDotEnv,
  lineDiff,
} from "./compose.js";
import { FORBIDDEN, executableText } from "../plan/guards.js";

export interface BackupArtifact {
  stepId: string;
  kind: string;
  container: string;
  volume?: string;
  file: string;
  bytes: number;
  /** Row count per table (and "#indexes" per database) when the dump was taken; checked after a restore. */
  fingerprint?: Record<string, number>;
}

/**
 * Prints `<db>.<schema>.<table>|<rows>` for every user table, plus `<db>.#indexes|<n>`, for every
 * database. Run inside the database container (uses its own client and credentials).
 */
export const PG_FINGERPRINT = `U="\${POSTGRES_USER:-postgres}"
for d in $(psql -U "$U" -d postgres -Atc "select datname from pg_database where not datistemplate"); do
psql -U "$U" -d "$d" -At -F '|' <<'SQL'
select format('select %L, count(*) from %I.%I', current_database()||'.'||schemaname||'.'||relname, schemaname, relname) from pg_stat_user_tables \\gexec
select current_database()||'.#indexes', count(*) from pg_indexes where schemaname not in ('pg_catalog','information_schema');
SQL
done`;
export const MYSQL_FINGERPRINT = `C=mysql; command -v mariadb >/dev/null 2>&1 && C=mariadb; P="\${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"
$C -uroot \${P:+-p"$P"} -N -B -e "select concat('select ', quote(concat(table_schema,'.',table_name)), ', count(*) from ', char(96), table_schema, char(96), '.', char(96), table_name, char(96), ';') from information_schema.tables where table_type='BASE TABLE' and table_schema not in ('mysql','information_schema','performance_schema','sys')" | $C -uroot \${P:+-p"$P"} -N -B`;

/** Parse fingerprint output (`name|rows` or `name<TAB>rows` lines). */
export function parseFingerprint(out: string): Record<string, number> {
  const fp: Record<string, number> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.+?)[|\t](\d+)\s*$/.exec(line.trim());
    if (m) fp[m[1]!] = Number(m[2]);
  }
  return fp;
}

/** Differences that mean data was lost: tables missing or with a different row count. Index counts only warn. */
export function compareFingerprints(before: Record<string, number>, after: Record<string, number>): { lost: string[]; notes: string[] } {
  const lost: string[] = [];
  const notes: string[] = [];
  for (const [k, n] of Object.entries(before)) {
    const m = after[k];
    if (k.endsWith(".#indexes")) {
      if (m !== undefined && m < n) notes.push(`${k.replace(".#indexes", "")}: ${n} indexes before, ${m} after`);
      continue;
    }
    if (m === undefined) lost.push(`${k} is missing`);
    else if (m !== n) lost.push(`${k} has ${m} rows instead of ${n}`);
  }
  return { lost, notes };
}

/**
 * A restore point: what the stack looked like right after a change passed its health check. When a later
 * step fails, the run can go back to this point instead of undoing everything.
 */
export interface Checkpoint {
  /** The health-check step that completed just before this point. */
  stepId: string;
  index: number;
  label: string;
  at: string;
  /** Contents of every file the run had changed by then (null = did not exist). */
  files: Record<string, string | null>;
  /** The exact image each changed service was running at this point. */
  images: Record<string, { ref: string; id: string }>;
  /** How many backups had been taken by then (later ones belong to later steps). */
  backups: number;
  recreated: string[];
  dataTouched: string[];
  swappedVolumes: string[];
}

/** Everything needed to undo a run, persisted after every step. */
export interface RunState {
  /** Original contents of every file PatchPilot changed, keyed by host path. */
  originals: Record<string, string | null>;
  backups: BackupArtifact[];
  /** Services recreated during the run (they need recreating again on rollback). */
  recreated: string[];
  /** Containers whose data may have been changed by the new version. */
  dataTouched: string[];
  /** Volumes that were swapped out (the old one was left untouched). */
  swappedVolumes: string[];
  /**
   * The exact image each service ran before the upgrade (by ID). Floating tags like :latest move when
   * pulled, so rollback re-points the tag at this ID instead of trusting the tag.
   */
  previousImages: Record<string, { ref: string; id: string }>;
  rollbackAvailable: boolean;
  /** Restore points, oldest first. */
  checkpoints: Checkpoint[];
  /** Something changed since the last restore point (or since the start). */
  dirty: boolean;
  /** Containers whose data the run may have changed since the last restore point. */
  dataTouchedSince: string[];
}

/** Works for both Windows and POSIX paths (backups may live on an agent's Linux machine). */
const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;

export const emptyState = (): RunState => ({ originals: {}, backups: [], recreated: [], dataTouched: [], swappedVolumes: [], previousImages: {}, rollbackAvailable: false,
  checkpoints: [], dirty: false, dataTouchedSince: [] });

export interface ExecutorDeps {
  host: Host;
  runId: number;
  plan: UpgradePlan;
  /** Target container and the rest of its compose project, from the latest scan. */
  container: ContainerInfo;
  stack: ContainerInfo[];
  /** Services being upgraded (stack plans have several); defaults to [container]. */
  targets?: ContainerInfo[];
  answers: Record<string, string>;
  backupDir: string;
  helperImage: string;
  /** "auto", "docker compose" or "docker-compose". */
  composeCommand?: string;
  log: (line: Omit<RunLogLine, "seq" | "ts">) => void;
  setStep: (stepId: string, status: StepStatus) => void;
  saveState: (s: RunState) => void;
  state?: RunState;
  /** Poll interval for health waits (tests shorten it). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const ANSWER_RE = /\{\{answer:([\w-]+)\}\}/g;

export class StepError extends Error {}

/** A step failed; `index` is where to resume (plan.steps.length = the final health check). */
export class StepFailure extends Error {
  constructor(readonly index: number, readonly stepId: string, readonly cause: Error) {
    super(cause.message);
  }
}

/**
 * Helper containers (tar for backups/restores, wget for HTTP checks) get a low CPU weight so a large
 * archive never starves the user's own apps; they only slow down when the CPU is actually contended.
 */
export const HELPER_RUN = ["docker", "run", "--rm", "--cpu-shares", "256"] as const;

/** How long a health check keeps waiting past its timeout while the app is visibly still starting. */
const MAX_EXTRA_WAIT_SEC = 600;

export class Executor {
  state: RunState;
  private compose: string[] | null = null;
  private sleep: (ms: number) => Promise<void>;

  constructor(private d: ExecutorDeps) {
    this.state = { ...emptyState(), ...(d.state ?? {}) };
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // ---------- helpers ----------
  private info(line: string, stepId?: string) {
    this.d.log({ stream: "info", line, stepId });
  }

  private secretValues(): string[] {
    const secrets = new Set<string>();
    for (const q of this.d.plan.questions as PlanQuestion[]) if (q.kind === "secret" && this.d.answers[q.id]) secrets.add(this.d.answers[q.id]!);
    return [...secrets];
  }

  private async sh(argv: string[], stepId?: string, opts: RunOptions = {}) {
    const shown = argv.join(" ");
    this.d.log({ stream: "info", line: `$ ${this.mask(shown)}`, stepId });
    const r = await this.d.host.run(argv, {
      ...opts,
      mask: this.secretValues(),
      onLine: (line, stream) => this.d.log({ stream, line, stepId }),
    });
    return r;
  }

  private mask(s: string) {
    let out = s;
    for (const v of this.secretValues()) out = out.split(v).join("•••");
    return out;
  }

  private async must(argv: string[], stepId: string, what: string, opts: RunOptions = {}) {
    const r = await this.sh(argv, stepId, opts);
    if (r.code !== 0) throw new StepError(`${what} failed (exit ${r.code}): ${this.mask(r.stderr.trim().split("\n").slice(-3).join(" "))}`);
    return r;
  }

  private async composeCmd(): Promise<string[]> {
    if (!this.compose) this.compose = [...(await composeBinary(this.d.host, this.d.composeCommand)), ...projectArgs(this.d.container, (x) => this.d.host.localPath(x))];
    return this.compose;
  }

  private target(s: PlanStep): ContainerInfo {
    const t = (s.container && this.d.stack.find((c) => c.name === s.container)) || (s.service && this.d.stack.find((c) => c.service === s.service));
    if (!t) throw new StepError(`Step ${s.id} targets an unknown container`);
    return t;
  }

  /** Current container name for a compose service (it may have been recreated). */
  private async containerFor(t: ContainerInfo): Promise<string> {
    if (!t.project || !t.service) return t.name;
    const r = await this.d.host.run(["docker", "ps", "-a", "--filter", `label=com.docker.compose.project=${t.project}`,
      "--filter", `label=com.docker.compose.service=${t.service}`, "--format", "{{.Names}}"]);
    return r.stdout.split(/\s+/).filter(Boolean)[0] ?? t.name;
  }

  private async inspect(name: string): Promise<any | null> {
    const r = await this.d.host.run(["docker", "inspect", name]);
    if (r.code !== 0) return null;
    return JSON.parse(r.stdout)[0] ?? null;
  }

  private substitute(v: string): string {
    return v.replace(ANSWER_RE, (_, id: string) => {
      const a = this.d.answers[id];
      if (a === undefined) throw new StepError(`Question ${id} has no answer yet`);
      return a;
    });
  }

  private async backupFile(stepId: string, name: string, ext: string) {
    await this.d.host.mkdirp(this.d.backupDir);
    const join = this.d.backupDir.startsWith("/") ? path.posix.join : path.join;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return join(this.d.backupDir, `run${this.d.runId}-${stepId}-${name.replace(/[^\w.-]/g, "_")}-${stamp}.${ext}`);
  }

  /** Record that this run changed something (and, for stateful containers, possibly their data). */
  private touched(t?: ContainerInfo, data = false) {
    this.state.dirty = true;
    if (t && data && t.stateful.kind) {
      if (!this.state.dataTouched.includes(t.name)) this.state.dataTouched.push(t.name);
      if (!this.state.dataTouchedSince.includes(t.name)) this.state.dataTouchedSince.push(t.name);
    }
  }

  private async rememberOriginal(file: string) {
    this.state.dirty = true;
    if (file in this.state.originals) return;
    const exists = await this.d.host.exists(file);
    const text = exists ? await this.d.host.readFile(file) : null;
    this.state.originals[file] = text;
    if (text !== null) await this.d.host.writeFile(`${file}.patchpilot-run${this.d.runId}.bak`, text);
    this.d.saveState(this.state);
  }

  // ---------- run ----------
  get steps(): PlanStep[] {
    return this.d.plan.steps;
  }

  /** The plan being executed (fixes chosen during a pause are spliced into its steps). */
  get plan(): UpgradePlan {
    return this.d.plan;
  }

  /** Run the plan from step `from` (resuming after a pause). Throws StepFailure on the first failing step. */
  async run(from = 0): Promise<void> {
    // Defence in depth: refuse anything destructive even if the plan was tampered with after validation.
    for (const s of this.d.plan.steps) {
      const text = executableText(s);
      for (const [re, why] of FORBIDDEN) if (re.test(text)) throw new StepFailure(this.d.plan.steps.indexOf(s), s.id, new StepError(`Refusing step ${s.id}: it ${why}`));
    }
    for (let i = from; i < this.d.plan.steps.length; i++) {
      const s = this.d.plan.steps[i]!;
      this.d.setStep(s.id, "running");
      this.info(`▶ ${s.title}`, s.id);
      try {
        await this.runStep(s);
        this.d.setStep(s.id, "ok");
        this.info(`✓ ${s.verify}`, s.id);
        if ((s.type === "wait_healthy" || s.type === "verify_http") && this.state.dirty && this.state.recreated.length) await this.checkpoint(s, i);
      } catch (e) {
        this.d.setStep(s.id, "failed");
        this.d.log({ stream: "error", line: (e as Error).message, stepId: s.id });
        this.d.saveState(this.state);
        throw new StepFailure(i, s.id, e as Error);
      }
      this.d.saveState(this.state);
    }
    try {
      await this.finalCheck();
    } catch (e) {
      this.d.log({ stream: "error", line: (e as Error).message, stepId: "health" });
      throw new StepFailure(this.d.plan.steps.length, "health", e as Error);
    }
  }

  /** Final health check from the plan (skipped when the last step already verified a single target). */
  private async finalCheck() {
    const hc = this.d.plan.healthCheck;
    const targets = this.d.targets?.length ? this.d.targets : [this.d.container];
    const lastStep = this.d.plan.steps.at(-1);
    const alreadyChecked = targets.length === 1 && lastStep && (lastStep.type === "wait_healthy" || lastStep.type === "verify_http") && this.target(lastStep).name === this.d.container.name && (hc.type !== "http" || lastStep.type === "verify_http");
    if (!alreadyChecked) {
      this.info(`Final health check (${hc.type}${targets.length > 1 ? `, ${targets.length} services` : ""})`);
      if (hc.type === "http" && hc.url) await this.verifyHttp(this.d.container, hc.url, hc.expectStatus ?? 200, hc.timeoutSec, "health");
      for (const t of targets) await this.waitHealthy(t, hc.timeoutSec, "health");
    }
    this.info(targets.length > 1 ? `All steps completed and all ${targets.length} services are healthy.` : "All steps completed and the service is healthy.");
  }

  /** Remember the exact image a service runs before PatchPilot changes it (once per run). */
  private async rememberImage(t: ContainerInfo) {
    if (!t.service || this.state.previousImages[t.service]) return;
    const info = await this.inspect(await this.containerFor(t));
    if (info?.Image && info.Config?.Image) {
      this.state.previousImages[t.service] = { ref: info.Config.Image, id: info.Image };
      this.d.saveState(this.state);
    }
  }

  /**
   * Is the container still busy starting up (running, not restarting, still writing logs)?
   * Returns the latest log line if so. Used to wait past a health check's timeout for slow
   * starts such as database migrations.
   */
  private async stillStarting(name: string, restartsAtStart: number): Promise<string | null> {
    const info = await this.inspect(name);
    const st = info?.State;
    if (!st || st.Status !== "running" || (info.RestartCount ?? 0) !== restartsAtStart) return null;
    if (st.Health?.Status === "starting") return "Docker health check is still in its start period";
    const r = await this.d.host.run(["docker", "logs", "--since", "30s", "--tail", "1", name]);
    const line = (r.stdout + r.stderr).trim().split("\n").pop();
    return line ? line.slice(0, 160) : null;
  }

  async runStep(s: PlanStep): Promise<void> {
    switch (s.type) {
      case "backup":
        return this.backup(s);
      case "edit_compose":
        return this.editCompose(s);
      case "pull": {
        const t = this.target(s);
        await this.rememberImage(t);
        await this.must([...(await this.composeCmd()), "pull", t.service!], s.id, "Pull");
        return;
      }
      case "recreate": {
        const t = this.target(s);
        await this.rememberImage(t);
        this.state.rollbackAvailable = true;
        if (!this.state.recreated.includes(t.service!)) this.state.recreated.push(t.service!);
        this.touched(t, true);
        this.d.saveState(this.state);
        await this.must([...(await this.composeCmd()), "up", "-d", "--no-deps", t.service!], s.id, "Recreate");
        const name = await this.containerFor(t);
        const info = await this.inspect(name);
        if (!info || info.State?.Status !== "running" && info.State?.Status !== "restarting") throw new StepError(`${name} is not running after recreate (${info?.State?.Status ?? "missing"})`);
        if (s.image || t.name === this.d.container.name) this.info(`${name} now runs ${info.Config?.Image} (${String(info.Image).slice(7, 19)})`, s.id);
        return;
      }
      case "exec": {
        const t = this.target(s);
        if (!s.command?.length) throw new StepError("exec step without a command");
        this.touched(t, true);
        this.state.rollbackAvailable = true;
        const cmd = s.command.map((a) => this.substitute(a));
        await this.must(["docker", "exec", await this.containerFor(t), ...cmd], s.id, "Command", { timeoutMs: (s.timeoutSec ?? 900) * 1000 });
        return;
      }
      case "wait_healthy":
        return this.waitHealthy(this.target(s), s.timeoutSec ?? 120, s.id);
      case "verify_http":
        return this.verifyHttp(this.target(s), s.url!, s.expectStatus ?? 200, s.timeoutSec ?? 60, s.id);
      case "restore":
        return this.restore(s);
      case "ask_user":
        if (!s.questionId || this.d.answers[s.questionId] === undefined) throw new StepError(`Question ${s.questionId} is unanswered`);
        this.info("Answer provided.", s.id);
        return;
    }
  }

  // ---------- backups ----------
  private async backup(s: PlanStep) {
    const t = this.target(s);
    const name = await this.containerFor(t);
    const kind = s.backupKind ?? "volume";
    let file: string;
    const fingerprint = kind === "postgres" || kind === "mysql" ? await this.fingerprint(name, kind, s.id) : undefined;
    if (kind === "postgres") {
      file = await this.backupFile(s.id, name, "sql");
      await this.must(["docker", "exec", name, "sh", "-c", 'pg_dumpall -U "${POSTGRES_USER:-postgres}" --clean --if-exists'], s.id, "pg_dumpall", { stdoutFile: file, timeoutMs: 3600_000 });
    } else if (kind === "mysql") {
      file = await this.backupFile(s.id, name, "sql");
      const script = 'D=mysqldump; command -v mariadb-dump >/dev/null 2>&1 && D=mariadb-dump; P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; exec $D --all-databases --single-transaction --routines --events -uroot ${P:+-p"$P"}';
      await this.must(["docker", "exec", name, "sh", "-c", script], s.id, "mysqldump", { stdoutFile: file, timeoutMs: 3600_000 });
    } else if (kind === "mongo") {
      file = await this.backupFile(s.id, name, "archive.gz");
      const script = 'exec mongodump --archive --gzip ${MONGO_INITDB_ROOT_USERNAME:+-u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin}';
      await this.must(["docker", "exec", name, "sh", "-c", script], s.id, "mongodump", { stdoutFile: file, timeoutMs: 3600_000 });
    } else if (kind === "redis") {
      file = await this.backupFile(s.id, name, "rdb.tar");
      const cli = 'redis-cli ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD" --no-auth-warning}';
      const before = (await this.must(["docker", "exec", name, "sh", "-c", `${cli} LASTSAVE`], s.id, "LASTSAVE")).stdout.trim();
      await this.must(["docker", "exec", name, "sh", "-c", `${cli} BGSAVE`], s.id, "BGSAVE");
      let saved = false;
      for (let i = 0; i < 120 && !saved; i++) {
        await this.sleep(this.d.pollMs ?? 1000);
        const now = (await this.d.host.run(["docker", "exec", name, "sh", "-c", `${cli} LASTSAVE`])).stdout.trim();
        saved = now !== before && now !== "";
      }
      if (!saved) throw new StepError("Redis BGSAVE did not finish in time");
      const dir = (await this.d.host.run(["docker", "exec", name, "sh", "-c", `${cli} CONFIG GET dir | tail -n 1`])).stdout.trim() || "/data";
      await this.must(["docker", "cp", `${name}:${dir.replace(/\/$/, "")}/dump.rdb`, "-"], s.id, "Copy dump.rdb", { stdoutFile: file });
    } else {
      const vol = s.volume!;
      file = await this.backupFile(s.id, vol, "tar.gz");
      await this.archiveVolume(t, name, vol, file, s.id);
    }
    const bytes = await this.d.host.fileSize(file);
    if (bytes <= 0) throw new StepError(`Backup ${basename(file)} is empty`);
    this.state.backups.push({ stepId: s.id, kind, container: name, volume: s.volume, file, bytes, fingerprint });
    this.info(`Saved ${basename(file)} (${(bytes / 1024 / 1024).toFixed(2)} MB)`, s.id);
  }

  /** Row counts of every table, to prove later that a restore brought all the data back. Best effort. */
  private async fingerprint(container: string, kind: "postgres" | "mysql", stepId: string): Promise<Record<string, number> | undefined> {
    const r = await this.d.host.run(["docker", "exec", container, "sh", "-c", kind === "postgres" ? PG_FINGERPRINT : MYSQL_FINGERPRINT], { timeoutMs: 1800_000, mask: this.secretValues() });
    const fp = parseFingerprint(r.stdout);
    const tables = Object.keys(fp).filter((k) => !k.endsWith(".#indexes")).length;
    if (r.code !== 0 || !Object.keys(fp).length) {
      this.info(`Could not count the rows in ${container} before the dump (${r.stderr.trim().split("\n").pop() ?? `exit ${r.code}`}); the restore will not be checked table by table.`, stepId);
      return undefined;
    }
    this.info(`Counted the rows of ${tables} table${tables === 1 ? "" : "s"} in ${container}, to check the data after any restore.`, stepId);
    return fp;
  }

  /** Tar a volume through a throwaway helper container. Stateful containers are stopped briefly for a consistent copy. */
  private async archiveVolume(t: ContainerInfo, name: string, vol: string, file: string, stepId: string) {
    const info = await this.inspect(name);
    const running = info?.State?.Status === "running";
    const stop = running && Boolean(t.stateful.kind);
    if (stop) await this.must(["docker", "stop", "-t", "60", name], stepId, "Stop for consistent backup");
    try {
      await this.must([...HELPER_RUN, "-v", `${vol}:/data:ro`, this.d.helperImage, "tar", "czf", "-", "-C", "/data", "."], stepId, "Archive volume", { stdoutFile: file, timeoutMs: 3600_000 });
    } finally {
      if (stop) await this.must(["docker", "start", name], stepId, "Restart after backup");
    }
  }

  // ---------- compose edits ----------
  private async editCompose(s: PlanStep) {
    const t = this.target(s);
    const files = t.configFiles;
    const texts = await Promise.all(files.map(async (p) => ({ path: p, text: await this.d.host.readFile(p) })));
    const dotEnv = `${(t.workingDir ?? path.posix.dirname(files[0]!)).replace(/[\\/]+$/, "")}/.env`;
    const envVars: Record<string, string> = {};

    if (s.image) {
      const file = fileDefiningImage(texts, t.service!) ?? files[0]!;
      const entry = texts.find((x) => x.path === file)!;
      const res = editImage(entry.text, t.service!, s.image);
      if (res.envVar) {
        envVars[res.envVar.name] = res.envVar.value;
        this.info(`Image is set through \${${res.envVar.name}}; updating .env instead.`, s.id);
      } else if (res.changed) {
        await this.rememberOriginal(file);
        this.info(`--- ${file}\n${lineDiff(entry.text, res.text)}`, s.id);
        entry.text = res.text;
        await this.d.host.writeFile(file, res.text);
      } else this.info(`Image already ${s.image}.`, s.id);
    }
    if (s.volumeSwap) {
      const from = shortVolumeName(s.volumeSwap.from, t.project);
      const to = shortVolumeName(s.volumeSwap.to, t.project);
      const entry = texts.find((x) => x.text.includes(from)) ?? texts[0]!;
      await this.rememberOriginal(entry.path);
      const next = swapVolume(entry.text, t.service!, from, to);
      this.info(`--- ${entry.path}\n${lineDiff(entry.text, next)}`, s.id);
      entry.text = next;
      await this.d.host.writeFile(entry.path, next);
      this.state.swappedVolumes.push(from);
    }
    if (s.envSet?.length) {
      const names: string[] = [];
      for (const e of s.envSet) {
        envVars[e.name] = this.substitute(e.value);
        names.push(e.name);
      }
      const entry = texts.find((x) => x.path === (fileDefiningImage(texts, t.service!) ?? files[0])) ?? texts[0]!;
      await this.rememberOriginal(entry.path);
      const next = addEnvReference(entry.text, t.service!, names);
      this.info(`--- ${entry.path}\n${lineDiff(entry.text, next)}`, s.id);
      entry.text = next;
      await this.d.host.writeFile(entry.path, next);
    }
    if (Object.keys(envVars).length) {
      await this.rememberOriginal(dotEnv);
      const cur = this.state.originals[dotEnv] !== null && (await this.d.host.exists(dotEnv)) ? await this.d.host.readFile(dotEnv) : "";
      await this.d.host.writeFile(dotEnv, upsertDotEnv(cur, envVars));
      this.info(`Updated ${Object.keys(envVars).join(", ")} in ${dotEnv} (values hidden).`, s.id);
    }
    // Verify: compose still parses the project.
    const r = await this.sh([...(await this.composeCmd()), "config", "-q"], s.id);
    if (r.code !== 0) throw new StepError(`Compose file no longer validates: ${r.stderr.trim().split("\n").slice(-2).join(" ")}`);
    this.state.rollbackAvailable = true;
  }

  // ---------- health ----------
  async waitHealthy(t: ContainerInfo, timeoutSec: number, stepId: string) {
    let deadline = Date.now() + timeoutSec * 1000;
    const hardLimit = deadline + MAX_EXTRA_WAIT_SEC * 1000;
    let stableSince = 0;
    let lastRestarts = -1;
    const poll = this.d.pollMs ?? 2000;
    for (;;) {
      if (Date.now() >= deadline) {
        // Past the timeout: keep waiting while the app is visibly still starting (migrations etc.).
        const name = await this.containerFor(t);
        const busy = Date.now() < hardLimit ? await this.stillStarting(name, Math.max(0, lastRestarts)) : null;
        if (!busy) break;
        deadline = Math.min(hardLimit, Date.now() + 60_000);
        this.info(`${name} is still starting, waiting longer (latest log: ${busy})`, stepId);
      }
      const name = await this.containerFor(t);
      const info = await this.inspect(name);
      const st = info?.State;
      if (!st) throw new StepError(`${name} disappeared`);
      if (st.Status === "exited" || st.Status === "dead") throw new StepError(`${name} exited with code ${st.ExitCode}`);
      if (st.Health) {
        if (st.Health.Status === "healthy") return this.info(`${name} is healthy.`, stepId);
        if (st.Health.Status === "unhealthy") {
          const last = st.Health.Log?.at(-1);
          const out = last?.Output?.trim();
          throw new StepError(`${name} is unhealthy: healthcheck exited ${last?.ExitCode ?? "?"}${out ? ` (${out.slice(0, 300)})` : ""}`);
        }
      } else if (st.Status === "running") {
        const restarts = info.RestartCount ?? 0;
        if (restarts !== lastRestarts) {
          lastRestarts = restarts;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= Math.min(15000, timeoutSec * 500)) {
          return this.info(`${name} has been running without restarts (no healthcheck defined).`, stepId);
        }
      }
      await this.sleep(poll);
    }
    throw new StepError(`${t.name} did not become healthy within ${timeoutSec}s`);
  }

  /** HTTP check from inside the container's network namespace, so localhost URLs work without published ports. */
  async verifyHttp(t: ContainerInfo, url: string, expect: number, timeoutSec: number, stepId: string) {
    let deadline = Date.now() + timeoutSec * 1000;
    const hardLimit = deadline + MAX_EXTRA_WAIT_SEC * 1000;
    let last = "";
    const restartsAtStart = (await this.inspect(await this.containerFor(t)))?.RestartCount ?? 0;
    for (;;) {
      const name = await this.containerFor(t);
      if (Date.now() >= deadline) {
        const busy = Date.now() < hardLimit ? await this.stillStarting(name, restartsAtStart) : null;
        if (!busy) break;
        deadline = Math.min(hardLimit, Date.now() + 60_000);
        this.info(`${name} is still starting (${last || "no response yet"}), waiting longer (latest log: ${busy})`, stepId);
      }
      const r = await this.d.host.run([...HELPER_RUN, "--network", `container:${name}`, this.d.helperImage,
        "wget", "-q", "-S", "-O", "/dev/null", "-T", "10", url], { timeoutMs: 30000 });
      const m = /HTTP\/[\d.]+\s+(\d{3})/g;
      let status = 0;
      for (const x of (r.stderr + r.stdout).matchAll(m)) status = Number(x[1]);
      last = status ? `HTTP ${status}` : r.stderr.trim().split("\n").pop() ?? "";
      if (status === expect) return this.info(`${url} → ${status}`, stepId);
      await this.sleep(this.d.pollMs ?? 3000);
    }
    throw new StepError(`${url} did not return ${expect} within ${timeoutSec}s (last: ${last})`);
  }


  // ---------- restore ----------
  private async restore(s: PlanStep) {
    const b = this.state.backups.find((x) => x.stepId === s.backupStepId);
    if (!b) throw new StepError(`Backup ${s.backupStepId} was not taken in this run`);
    const t = this.target(s);
    const name = await this.containerFor(t);
    if (b.kind === "postgres") {
      await this.must(["docker", "exec", "-i", name, "sh", "-c", 'psql -q -U "${POSTGRES_USER:-postgres}" -d postgres -v ON_ERROR_STOP=0'], s.id, "psql restore", { stdinFile: b.file, timeoutMs: 3600_000 });
    } else if (b.kind === "mysql") {
      await this.must(["docker", "exec", "-i", name, "sh", "-c", 'C=mysql; command -v mariadb >/dev/null 2>&1 && C=mariadb; P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; exec $C -uroot ${P:+-p"$P"}'], s.id, "mysql restore", { stdinFile: b.file, timeoutMs: 3600_000 });
    } else if (b.kind === "mongo") {
      await this.must(["docker", "exec", "-i", name, "sh", "-c", 'exec mongorestore --archive --gzip ${MONGO_INITDB_ROOT_USERNAME:+-u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin}'], s.id, "mongorestore", { stdinFile: b.file, timeoutMs: 3600_000 });
    } else if (b.kind === "volume" && b.volume) {
      await this.restoreVolume(t, b, s.id);
    } else throw new StepError(`Cannot restore a ${b.kind} backup in place; use the volume backup.`);
    this.touched(t, true);
    if (b.fingerprint && (b.kind === "postgres" || b.kind === "mysql")) {
      const after = parseFingerprint((await this.d.host.run(["docker", "exec", name, "sh", "-c", b.kind === "postgres" ? PG_FINGERPRINT : MYSQL_FINGERPRINT],
        { timeoutMs: 1800_000, mask: this.secretValues() })).stdout);
      const { lost, notes } = compareFingerprints(b.fingerprint, after);
      for (const n of notes) this.info(`Note: ${n}.`, s.id);
      if (lost.length) throw new StepError(`The restored data does not match the dump: ${lost.slice(0, 6).join("; ")}${lost.length > 6 ? ` and ${lost.length - 6} more` : ""}.`);
      const tables = Object.keys(b.fingerprint).filter((k) => !k.endsWith(".#indexes")).length;
      const rows = Object.entries(b.fingerprint).filter(([k]) => !k.endsWith(".#indexes")).reduce((n, [, v]) => n + v, 0);
      this.info(`Data check passed: all ${tables} tables and ${rows.toLocaleString("en")} rows are back.`, s.id);
    }
  }

  /** Replace a volume's contents with an archive. Takes a safety archive of the current contents first. */
  private async restoreVolume(t: ContainerInfo, b: BackupArtifact, stepId: string) {
    const name = await this.containerFor(t);
    const safety = await this.backupFile(`${stepId}-prerestore`, b.volume!, "tar.gz");
    const info = await this.inspect(name);
    if (info?.State?.Status === "running") await this.must(["docker", "stop", "-t", "60", name], stepId, "Stop before restore");
    await this.must([...HELPER_RUN, "-v", `${b.volume}:/data:ro`, this.d.helperImage, "tar", "czf", "-", "-C", "/data", "."], stepId, "Safety archive", { stdoutFile: safety });
    this.info(`Current contents saved to ${basename(safety)} before restoring.`, stepId);
    await this.must([...HELPER_RUN, "-i", "-v", `${b.volume}:/data`, this.d.helperImage, "sh", "-c", "find /data -mindepth 1 -delete && tar xzf - -C /data"], stepId, "Restore volume", { stdinFile: b.file });
  }

  // ---------- restore points ----------
  private async checkpoint(s: PlanStep, index: number) {
    const files: Record<string, string | null> = {};
    for (const f of Object.keys(this.state.originals)) files[f] = (await this.d.host.exists(f)) ? await this.d.host.readFile(f) : null;
    const images: Record<string, { ref: string; id: string }> = {};
    for (const svc of this.state.recreated) {
      const t = this.d.stack.find((c) => c.service === svc);
      const info = t ? await this.inspect(await this.containerFor(t)) : null;
      if (info?.Image && info.Config?.Image) images[svc] = { ref: info.Config.Image, id: info.Image };
    }
    this.state.checkpoints.push({ stepId: s.id, index, label: s.title, at: new Date().toISOString(), files, images, backups: this.state.backups.length,
      recreated: [...this.state.recreated], dataTouched: [...this.state.dataTouched], swappedVolumes: [...this.state.swappedVolumes] });
    this.state.dirty = false;
    this.state.dataTouchedSince = [];
    this.d.saveState(this.state);
    this.info(`Restore point saved after "${s.title}".`, s.id);
  }

  /** The restore point a failure could go back to, or null when there is none or nothing changed since. */
  get restorePoint(): Checkpoint | null {
    const cp = this.state.checkpoints?.at(-1);
    return cp && this.state.dirty ? cp : null;
  }

  /**
   * Volume backups that can bring a container's data back to the restore point: ones taken after it if
   * the data had already changed before it, otherwise any (the data was untouched until after the point).
   */
  private backupsForRestorePoint(cp: Checkpoint, container: string): BackupArtifact[] {
    const vols = this.state.backups.map((b, i) => ({ b, i })).filter((x) => x.b.kind === "volume" && x.b.volume && x.b.container === container);
    const usable = cp.dataTouched.includes(container) ? vols.filter((x) => x.i >= cp.backups) : vols;
    const latest = new Map<string, BackupArtifact>();
    for (const x of usable) latest.set(x.b.volume!, x.b);
    return [...latest.values()];
  }

  /** Why the run cannot go back to its last restore point, or null if it can. */
  restorePointBlocker(): string | null {
    const cp = this.restorePoint;
    if (!cp) return "there is no restore point after a change";
    for (const name of this.state.dataTouchedSince ?? []) {
      const t = this.d.stack.find((c) => c.name === name);
      if (!t) continue;
      const hasVolumes = t.mounts.some((m) => m.type === "volume" && m.rw && m.name);
      if (hasVolumes && !this.backupsForRestorePoint(cp, name).length) return `${name}'s data has no backup from the restore point`;
    }
    return null;
  }

  /**
   * Undo only what happened after the last restore point: files, data (from backups that match the
   * point), and the services changed since, which go back to the exact images they ran at that point.
   */
  async rollbackToCheckpoint(reason: string): Promise<Checkpoint> {
    const cp = this.restorePoint;
    if (!cp) throw new StepError("There is no restore point to go back to.");
    const blocker = this.restorePointBlocker();
    if (blocker) throw new StepError(`Cannot go back to the restore point: ${blocker}.`);
    const rid = "rollback";
    this.info(`↩ Undoing what changed after "${cp.label}": ${reason}`, rid);
    for (const [file, original] of Object.entries(this.state.originals)) {
      const want = file in cp.files ? cp.files[file]! : original;
      if (want === null) continue;
      const cur = (await this.d.host.exists(file)) ? await this.d.host.readFile(file) : null;
      if (cur !== want) {
        await this.d.host.writeFile(file, want);
        this.info(`Restored ${file} to how it was at the restore point.`, rid);
      }
    }
    const services: string[] = [];
    for (const svc of this.state.recreated) {
      const t = this.d.stack.find((c) => c.service === svc);
      if (!t) continue;
      const at = cp.images[svc];
      const info = await this.inspect(await this.containerFor(t));
      if (!cp.recreated.includes(svc) || !at || info?.Image !== at.id) services.push(svc);
    }
    for (const name of this.state.dataTouchedSince ?? []) {
      const t = this.d.stack.find((c) => c.name === name);
      if (!t) continue;
      for (const b of this.backupsForRestorePoint(cp, name)) {
        const short = shortVolumeName(b.volume!, t.project);
        if (this.state.swappedVolumes.includes(short) && !cp.swappedVolumes.includes(short)) {
          this.info(`Volume ${b.volume} was never modified (the new version used a new volume); keeping it.`, rid);
          continue;
        }
        if (t.service) await this.sh([...(await this.composeCmd()), "stop", t.service], rid);
        await this.restoreVolume(t, b, rid);
        this.info(`Restored ${b.volume} from ${basename(b.file)}`, rid);
        if (t.service && !services.includes(t.service)) services.push(t.service);
      }
    }
    const want = (svc: string) => (cp.recreated.includes(svc) && cp.images[svc]) || this.state.previousImages?.[svc];
    for (const svc of services) {
      const prev = want(svc);
      if (prev) await this.must(["docker", "tag", prev.id, prev.ref], rid, `Re-tag ${svc} image`);
    }
    if (services.length) {
      await this.must([...(await this.composeCmd()), "up", "-d", "--no-deps", ...services], rid, "Recreate services from the restore point");
      for (const svc of services) {
        const t = this.d.stack.find((c) => c.service === svc);
        if (!t) continue;
        await this.waitHealthy(t, Math.max(60, this.d.plan.healthCheck.timeoutSec), rid);
        const prev = want(svc);
        const info = await this.inspect(await this.containerFor(t));
        if (prev && info?.Image !== prev.id && info?.Config?.Image === prev.ref)
          throw new StepError(`${svc} runs ${String(info?.Image).slice(7, 19)}, expected ${prev.id.slice(7, 19)} from the restore point`);
        if (prev && info?.Image === prev.id) this.info(`${svc} is back on ${prev.ref} (${prev.id.slice(7, 19)}).`, rid);
      }
    }
    // The run now stands exactly at the restore point; a later full rollback still goes back to the start.
    this.state.recreated = [...cp.recreated];
    this.state.dataTouched = [...cp.dataTouched];
    this.state.swappedVolumes = [...cp.swappedVolumes];
    this.state.dataTouchedSince = [];
    this.state.dirty = false;
    this.state.rollbackAvailable = cp.recreated.length > 0;
    this.d.saveState(this.state);
    this.info(`Back at the restore point after "${cp.label}". Everything up to there is kept.`, rid);
    return cp;
  }

  // ---------- rollback ----------
  /** Undo everything this run changed: files, then data (where the new version touched it), then containers. */
  async rollback(reason: string): Promise<void> {
    const rid = "rollback";
    this.info(`↩ Rolling back: ${reason}`, rid);
    for (const [file, text] of Object.entries(this.state.originals)) {
      if (text === null) {
        this.info(`${file} did not exist before; leaving the new copy in place (harmless without references).`, rid);
        continue;
      }
      await this.d.host.writeFile(file, text);
      this.info(`Restored ${file}`, rid);
    }
    const services = [...this.state.recreated];
    // Restore volume data for stateful containers the new version ran against (unless their volume was swapped out).
    for (const b of this.state.backups.filter((x) => x.kind === "volume" && x.volume)) {
      const t = this.d.stack.find((c) => c.name === b.container) ?? this.d.stack.find((c) => c.mounts.some((m) => m.name === b.volume));
      if (!t || !this.state.dataTouched.includes(t.name)) continue;
      if (this.state.swappedVolumes.includes(shortVolumeName(b.volume!, t.project))) {
        this.info(`Volume ${b.volume} was never modified (new version used a new volume); keeping it.`, rid);
        continue;
      }
      if (t.service) await this.sh([...(await this.composeCmd()), "stop", t.service], rid);
      await this.restoreVolume(t, b, rid);
      this.info(`Restored ${b.volume} from ${basename(b.file)}`, rid);
      if (t.service && !services.includes(t.service)) services.push(t.service);
    }
    // Floating tags (:latest, :16) were moved by the pull. Point each tag back at the exact image the
    // service ran before, so recreating really starts the previous version.
    for (const [svc, prev] of Object.entries(this.state.previousImages ?? {})) {
      if (!services.includes(svc)) continue;
      await this.must(["docker", "tag", prev.id, prev.ref], rid, `Re-tag previous ${svc} image`);
      this.info(`${prev.ref} points at the previous image again (${prev.id.slice(7, 19)}).`, rid);
    }
    if (services.length) {
      await this.must([...(await this.composeCmd()), "up", "-d", "--no-deps", ...services], rid, "Recreate previous version");
      const wrong: string[] = [];
      for (const svc of services) {
        const t = this.d.stack.find((c) => c.service === svc);
        if (!t) continue;
        await this.waitHealthy(t, Math.max(60, this.d.plan.healthCheck.timeoutSec), rid);
        const prev = this.state.previousImages?.[svc];
        if (prev) {
          const info = await this.inspect(await this.containerFor(t));
          const running = info?.Image;
          if (running === prev.id) this.info(`${svc} is back on its previous image (${prev.id.slice(7, 19)}).`, rid);
          else if (info?.Config?.Image && info.Config.Image !== prev.ref) {
            // The compose file and the running container had drifted before the upgrade (e.g. someone ran a
            // different tag by hand). We restored what the compose file says; say so instead of failing.
            this.d.log({ stream: "error", line: `Note: ${svc} now runs ${info.Config.Image} as your compose file specifies, but before the upgrade it was running ${prev.ref}. They had drifted apart; check which one you want.`, stepId: rid });
          } else wrong.push(`${svc} runs ${String(running).slice(7, 19)}, expected ${prev.id.slice(7, 19)}`);
        }
      }
      if (wrong.length) throw new StepError(`Rollback recreated the services but not on their previous images: ${wrong.join("; ")}`);
    }
    this.state.rollbackAvailable = false;
    this.d.saveState(this.state);
    this.info("Rollback finished; the previous version is running.", rid);
  }
}
