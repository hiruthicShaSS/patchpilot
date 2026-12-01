import type {
  BackupKind,
  ContainerInfo,
  EvidenceSource,
  GuardIssue,
  PlanStep,
  Risk,
  UpdateKind,
  UpgradePlan,
} from "../shared/types.js";
import { STEP_TYPES } from "../shared/types.js";
import { repoOf, withTag } from "../registry/ref.js";
import { isMajorJump, parseTag } from "../versions/semver.js";

export interface PlanTarget {
  container: ContainerInfo;
  fromTag: string;
  toTag: string;
  updateKind: UpdateKind | null;
  /** Required stops between fromTag and toTag (see versions/path.ts). */
  path?: { via: string[]; why: string; source: string };
}

export interface PlanContext {
  /** Primary target (the only one for a single-container plan). */
  container: ContainerInfo;
  /** All containers in the same compose project (including `container`). */
  stack: ContainerInfo[];
  fromTag: string;
  toTag: string;
  updateKind: UpdateKind | null;
  evidence: EvidenceSource[];
  /** Stack plans upgrade several services at once; absent = just `container`. */
  targets?: PlanTarget[];
}

export function targetsOf(ctx: Omit<PlanContext, "evidence">): PlanTarget[] {
  return ctx.targets?.length ? ctx.targets : [{ container: ctx.container, fromTag: ctx.fromTag, toTag: ctx.toTag, updateKind: ctx.updateKind }];
}

export interface GuardResult {
  plan: UpgradePlan;
  issues: GuardIssue[];
  /** True when any error-level issue makes the plan unsafe to execute. */
  blocked: boolean;
}

/** Commands and fragments that can destroy data. Matched against every string in every step. */
export const FORBIDDEN: Array<[RegExp, string]> = [
  [/\bdocker(-compose)?\s+volume\s+(rm|remove|prune)\b/i, "removes Docker volumes"],
  [/\bvolume\s+rm\b/i, "removes Docker volumes"],
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*(r[a-z]*f|f[a-z]*r)[a-z]*\b/i, "uses rm -rf"],
  [/\brm\s+(-[a-z]*\s+)*--recursive\b/i, "uses recursive rm"],
  [/\bdown\b[^\n]*(\s-v\b|\s--volumes\b|\s-[a-z]*v[a-z]*\b)/i, "runs compose down -v (deletes volumes)"],
  [/\bprune\b/i, "prunes Docker resources"],
  [/\bdrop\s+(database|schema|table)\b/i, "drops database objects"],
  [/\bdropdb\b|\bmkfs\b|\bdd\s+if=|\bwipefs\b|\btruncate\s+table\b/i, "destroys data"],
  [/\bflushall\b|\bflushdb\b/i, "wipes Redis data"],
  [/:\s*>\s*\/|>\s*\/var\/lib\//i, "truncates data files"],
];

const DB_KINDS = new Set(["postgres", "mysql", "mariadb", "mongo"]);

/** Type-specific fields each step type may carry. */
const STEP_FIELDS: Record<string, string[]> = {
  backup: ["backupKind", "volume", "insertedByGuard"],
  edit_compose: ["image", "envSet", "volumeSwap", "insertedByGuard"],
  pull: ["insertedByGuard"],
  recreate: ["insertedByGuard"],
  exec: ["command", "timeoutSec", "requiresApproval"],
  wait_healthy: ["timeoutSec", "insertedByGuard"],
  verify_http: ["url", "expectStatus", "timeoutSec"],
  restore: ["backupStepId", "backupKind", "volume"],
  ask_user: ["questionId"],
};

/**
 * Health checks run inside the target's network namespace, so a URL using a host-published port
 * (127.0.0.1:18080 -> 80) must be rewritten to the container port.
 */
export function containerUrl(url: string, c: ContainerInfo): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(u.hostname)) return null;
  for (const p of c.ports) {
    const m = /(?:^|:)(\d+)->(\d+)\//.exec(p);
    if (m && m[1] === (u.port || (u.protocol === "https:" ? "443" : "80")) && m[1] !== m[2]) {
      u.hostname = "localhost";
      u.port = m[2]!;
      return u.toString();
    }
  }
  return null;
}
const RISK_ORDER: Risk[] = ["safe", "needs_backup", "manual_steps", "blocked"];
export const maxRisk = (a: Risk, b: Risk): Risk => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);
const ANSWER_RE = /\{\{answer:([\w-]+)\}\}/g;
const PLACEHOLDER_VALUE = /^(<.*>|changeme|change_me|your[_-].*|xxx+|todo|replace[_-]?me|example\.com|\*+)$/i;

const DEFAULT_VERIFY: Record<string, string> = {
  backup: "Backup file exists and is non-empty.",
  edit_compose: "Compose file re-parses and the service has the new settings.",
  pull: "The new image is present locally.",
  recreate: "The container is running the new image.",
  exec: "Command exits with code 0.",
  wait_healthy: "Container reports healthy (or stays running without restarts).",
  verify_http: "HTTP endpoint returns the expected status.",
  restore: "Restore command exits with code 0.",
  ask_user: "The question has an answer.",
};

function backupKindFor(c: ContainerInfo): BackupKind | null {
  const k = c.stateful.kind;
  if (k === "postgres") return "postgres";
  if (k === "mysql" || k === "mariadb") return "mysql";
  if (k === "mongo") return "mongo";
  if (k === "redis") return "redis";
  return null;
}

function namedVolumes(c: ContainerInfo): string[] {
  return c.mounts.filter((m) => m.type === "volume" && m.rw && m.name).map((m) => m.name!);
}

/** Steps PatchPilot inserts itself so data is always backed up before it can change. */
export function backupStepsFor(c: ContainerInfo, idPrefix: string): PlanStep[] {
  const steps: PlanStep[] = [];
  const bk = backupKindFor(c);
  if (bk) {
    steps.push({ id: `${idPrefix}db`, type: "backup", backupKind: bk, container: c.name, service: c.service,
      title: `Dump ${bk} data from ${c.name}`, why: "Logical backup before the database container changes.",
      verify: DEFAULT_VERIFY.backup!, insertedByGuard: true });
  }
  for (const [i, v] of namedVolumes(c).entries()) {
    steps.push({ id: `${idPrefix}v${i + 1}`, type: "backup", backupKind: "volume", volume: v, container: c.name, service: c.service,
      title: `Archive volume ${v}`, why: "Byte-for-byte copy so the old version can be restored exactly on rollback.",
      verify: DEFAULT_VERIFY.backup!, insertedByGuard: true });
  }
  return steps;
}

/** The parts of a step that are actually executed (prose fields like title/why are not). */
export function executableText(s: PlanStep): string {
  return [s.image, s.url, s.volume, s.volumeSwap?.from, s.volumeSwap?.to, (s.command ?? []).join(" "), ...(s.envSet ?? []).flatMap((e) => [e.name, e.value])]
    .filter(Boolean)
    .join("\n");
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_>#\-\s]+/g, " ").trim();

/** Is this citation backed by gathered evidence? URL must be one we gathered and the excerpt must appear in it. */
export function citationVerified(cite: { url: string; excerpt: string }, evidence: EvidenceSource[]): boolean {
  const clean = (u: string) => u.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const cu = clean(cite.url);
  // Every gathered source whose URL matches (exact, or one is a sub-path of the other) is a candidate.
  const candidates = evidence.filter((e) => e.url && (clean(e.url) === cu || cu.startsWith(clean(e.url) + "/") || clean(e.url).startsWith(cu + "/")));
  if (!candidates.length) return false;
  const ex = norm(cite.excerpt.replace(/^["'“]|["'”]$/g, "").replace(/…|\.\.\./g, " "));
  if (ex.length < 8) return false;
  // Accept if a meaningful chunk of the excerpt is verbatim in the source (models trim/punctuate).
  const head = ex.slice(0, Math.min(60, ex.length));
  const tail = ex.slice(-Math.min(60, ex.length));
  return candidates.some((src) => {
    const body = norm(src.text);
    return body.includes(head) || body.includes(tail);
  });
}

const tagOf = (image?: string) => (image ? image.slice(image.lastIndexOf(":") + 1) : null);

/**
 * A target with required stops must visit each one in order, and every stage must be backed up (for
 * stateful services), pulled, recreated and health-checked before the next. If the plan already has the
 * stages in order, missing pieces are filled in; otherwise the target's stages are rebuilt
 * deterministically, keeping the model's other steps (env changes, checks, commands).
 */
function enforceStops(plan: UpgradePlan, t: PlanTarget, tid: (base: string, c: ContainerInfo) => string, fixed: (m: string, id?: string) => void) {
  const tc = t.container;
  const via = t.path!.via;
  const hops = [...via, t.toTag];
  const name = tc.service ?? tc.name;
  const isT = (s: PlanStep) => s.container === tc.name;
  const isImageEdit = (s: PlanStep) => isT(s) && s.type === "edit_compose" && !!s.image;
  const wait = (i: number): PlanStep => ({ id: tid(`g_stop${i + 1}_wait`, tc), type: "wait_healthy", service: tc.service, container: tc.name,
    timeoutSec: Math.max(plan.healthCheck?.timeoutSec ?? 120, 300), title: `Wait for ${name} to finish starting on ${hops[i]}`,
    why: "Each stage must be healthy (and done migrating) before the next one starts.", verify: DEFAULT_VERIFY.wait_healthy!, insertedByGuard: true });
  const stage = (i: number): PlanStep[] => [
    ...(tc.stateful.kind ? backupStepsFor(tc, `g_stop${i + 1}_bk_${tc.name}_`) : []),
    { id: tid(`g_stop${i + 1}_edit`, tc), type: "edit_compose", service: tc.service, container: tc.name, image: withTag(tc.image, hops[i]!),
      title: i < via.length ? `Set ${name} to ${hops[i]} (required stop)` : `Set ${name} to ${hops[i]}`,
      why: i < via.length ? t.path!.why : "The upgrade itself.", verify: DEFAULT_VERIFY.edit_compose!, insertedByGuard: true },
    { id: tid(`g_stop${i + 1}_pull`, tc), type: "pull", service: tc.service, container: tc.name, title: `Pull ${tc.repository}:${hops[i]}`,
      why: "Download before stopping anything.", verify: DEFAULT_VERIFY.pull!, insertedByGuard: true },
    { id: tid(`g_stop${i + 1}_recreate`, tc), type: "recreate", service: tc.service, container: tc.name, title: `Recreate ${name} on ${hops[i]}`,
      why: "Start this stage's version.", verify: DEFAULT_VERIFY.recreate!, insertedByGuard: true },
    wait(i),
  ];

  const edits = plan.steps.filter(isImageEdit).map((s) => tagOf(s.image));
  if (edits.length === hops.length && edits.every((x, i) => x === hops[i])) {
    // Stages are there in order: make sure each one is complete.
    for (let i = 0; i < hops.length; i++) {
      const editAt = plan.steps.findIndex((s) => isImageEdit(s) && tagOf(s.image) === hops[i]);
      const nextAt = (() => { const n = plan.steps.findIndex((s, k) => k > editAt && isImageEdit(s)); return n < 0 ? plan.steps.length : n; })();
      const seg = plan.steps.slice(editAt + 1, nextAt);
      const add: PlanStep[] = [];
      const st = stage(i).slice(-3); // pull, recreate, wait
      if (!seg.some((s) => isT(s) && s.type === "pull")) add.push(st[0]!);
      if (!seg.some((s) => isT(s) && s.type === "recreate")) add.push(st[1]!);
      if (!seg.some((s) => isT(s) && (s.type === "wait_healthy" || s.type === "verify_http"))) add.push(st[2]!);
      if (add.length) {
        plan.steps.splice(nextAt, 0, ...add);
        fixed(`Completed stage ${i + 1} (${hops[i]}) of ${name}: ${add.map((s) => s.type).join(", ")}.`, add[0]!.id);
      }
      // Later stages of a stateful service need their own backup, so each stage has a restore point.
      if (i > 0 && tc.stateful.kind) {
        const prevEdit = plan.steps.findIndex((s) => isImageEdit(s) && tagOf(s.image) === hops[i - 1]);
        const thisEdit = plan.steps.findIndex((s) => isImageEdit(s) && tagOf(s.image) === hops[i]);
        const between = plan.steps.slice(prevEdit + 1, thisEdit);
        if (!between.some((s) => isT(s) && s.type === "backup" && s.backupKind === "volume")) {
          const bk = backupStepsFor(tc, `g_stop${i + 1}_bk_${tc.name}_`);
          plan.steps.splice(thisEdit, 0, ...bk);
          if (bk.length) fixed(`Backed up ${name} again before stage ${i + 1} (${hops[i]}).`, bk[0]!.id);
        }
      }
    }
    return;
  }
  // The plan skipped or reordered the required stops: rebuild this target's stages.
  const core = (s: PlanStep) => isT(s) && (s.type === "pull" || s.type === "recreate" || s.type === "wait_healthy" || (isImageEdit(s) && !s.envSet?.length && !s.volumeSwap));
  for (const s of plan.steps) if (isImageEdit(s) && (s.envSet?.length || s.volumeSwap)) delete s.image; // keep env/volume changes, images come from the stages
  let at = plan.steps.findIndex(core);
  plan.steps = plan.steps.filter((s) => !core(s));
  if (at < 0 || at > plan.steps.length) at = plan.steps.length;
  plan.steps.splice(at, 0, ...hops.flatMap((_, i) => stage(i)));
  fixed(`${name} cannot skip versions: ${t.path!.why} Rebuilt its upgrade as ${hops.length} stages (${[t.fromTag, ...hops].join(" → ")}), each backed up and health-checked.`);
}

export function guardPlan(input: UpgradePlan, ctx: PlanContext): GuardResult {
  const plan: UpgradePlan = structuredClone(input);
  const issues: GuardIssue[] = [];
  const err = (message: string, stepId?: string) => issues.push({ level: "error", message, stepId });
  const warn = (message: string, stepId?: string) => issues.push({ level: "warning", message, stepId });
  const fixed = (message: string, stepId?: string) => issues.push({ level: "fixed", message, stepId });

  const c = ctx.container;
  const targets = targetsOf(ctx);
  const multi = targets.length > 1;
  const tid = (base: string, t: ContainerInfo) => (multi ? `${base}_${(t.service ?? t.name).replace(/[^\w-]/g, "_")}` : base);
  const targetFor = (name?: string) => targets.find((t) => t.container.name === name);
  const byName = new Map(ctx.stack.map((s) => [s.name, s]));
  const byService = new Map(ctx.stack.filter((s) => s.service).map((s) => [s.service!, s]));
  const resolve = (s: PlanStep) => (s.container && byName.get(s.container)) || (s.service && byService.get(s.service)) || undefined;
  const all = () => [...plan.steps, ...plan.rollback];

  for (const t of targets) {
    if (!t.container.project || !t.container.configFiles.length) {
      err(`${t.container.name} is not managed by Docker Compose, so PatchPilot cannot edit and recreate it safely.`);
    }
  }

  // 0. Drop fields that don't belong to a step's type (models like to fill every optional field).
  for (const s of all()) {
    const allowed = new Set(["id", "type", "title", "why", "verify", "service", "container", ...(STEP_FIELDS[s.type] ?? [])]);
    for (const k of Object.keys(s) as Array<keyof PlanStep>) {
      const v = s[k];
      if (!allowed.has(k) || v === "" || v === null || (Array.isArray(v) && !v.length)) delete s[k];
    }
  }

  // 1. Whitelisted step types and destructive commands.
  for (const s of all()) {
    if (!(STEP_TYPES as readonly string[]).includes(s.type)) err(`Step type "${s.type}" is not allowed.`, s.id);
    for (const [re, why] of FORBIDDEN) if (re.test(executableText(s))) err(`Step "${s.title}" ${why}; PatchPilot never does that.`, s.id);
  }

  // 2. Unique ids, ensure verification text.
  const ids = new Set<string>();
  for (const s of all()) {
    if (ids.has(s.id)) {
      const nid = `${s.id}_${ids.size}`;
      fixed(`Duplicate step id ${s.id} renamed to ${nid}.`, nid);
      s.id = nid;
    }
    ids.add(s.id);
    if (!s.verify?.trim()) {
      s.verify = DEFAULT_VERIFY[s.type] ?? "Step completes without error.";
      fixed(`Step "${s.title}" had no verification; using the built-in check.`, s.id);
    }
  }

  // 3. Per-type required fields and target checks.
  const questionIds = new Set(plan.questions.map((q) => q.id));
  const allBackupIds = new Set(all().filter((s) => s.type === "backup").map((s) => s.id));
  for (const s of all()) {
    const target = resolve(s);
    if (["backup", "exec", "restore", "pull", "recreate", "wait_healthy", "verify_http", "edit_compose"].includes(s.type) && !target) {
      err(`Step "${s.title}" targets "${s.container ?? s.service ?? "nothing"}", which is not part of this stack.`, s.id);
      continue;
    }
    if (target) {
      s.container = target.name;
      s.service = target.service;
    }
    switch (s.type) {
      case "backup":
        if (!s.backupKind) s.backupKind = (target && backupKindFor(target)) || "volume";
        if (s.backupKind === "volume" && !s.volume) {
          const vols = target ? namedVolumes(target) : [];
          if (vols.length === 1) s.volume = vols[0];
          else err(`Volume backup "${s.title}" does not name a volume.`, s.id);
        }
        if (s.backupKind === "volume" && s.volume && target && !namedVolumes(target).includes(s.volume) && !target.mounts.some((m) => m.name === s.volume))
          err(`Volume ${s.volume} is not mounted by ${target.name}.`, s.id);
        break;
      case "edit_compose": {
        if (!s.service) err("edit_compose needs a service.", s.id);
        if (!s.image && !s.envSet?.length && !s.volumeSwap) err(`edit_compose "${s.title}" changes nothing.`, s.id);
        if (s.image && target) {
          if (repoOf(s.image) !== repoOf(target.image)) err(`edit_compose would switch ${target.service} to a different image (${s.image}).`, s.id);
          const isRollback = plan.rollback.includes(s);
          const tt = targetFor(target.name);
          const hop = isRollback ? undefined : tt?.path?.via.find((v) => s.image === withTag(target.image, v) || s.image!.endsWith(`:${v}`));
          const want = tt ? withTag(target.image, isRollback ? tt.fromTag : hop ?? tt.toTag) : s.image;
          if (tt && s.image !== want) {
            fixed(`Image reference normalised to ${want}.`, s.id);
            s.image = want;
          }
        }
        for (const e of s.envSet ?? []) {
          if (PLACEHOLDER_VALUE.test(e.value.trim())) err(`${e.name} is set to a placeholder ("${e.value}"); it must come from a question.`, s.id);
          for (const m of e.value.matchAll(ANSWER_RE)) if (!questionIds.has(m[1]!)) err(`${e.name} references unknown question ${m[1]}.`, s.id);
        }
        if (s.volumeSwap && target && !plan.rollback.includes(s) && !target.mounts.some((m) => m.name === s.volumeSwap!.from || m.name?.endsWith(`_${s.volumeSwap!.from}`)))
          err(`Volume swap source ${s.volumeSwap.from} is not mounted by ${target.name}.`, s.id);
        break;
      }
      case "exec":
        if (!s.command?.length) err(`exec "${s.title}" has no command.`, s.id);
        s.requiresApproval = true;
        break;
      case "verify_http":
        if (!s.url || !/^https?:\/\//.test(s.url)) err(`verify_http "${s.title}" needs an http(s) URL.`, s.id);
        else if (target) {
          const inside = containerUrl(s.url, target);
          if (inside) {
            fixed(`Health URL ${s.url} uses a host-published port; checking ${inside} inside the container instead.`, s.id);
            s.url = inside;
          }
        }
        break;
      case "restore":
        if (!s.backupStepId || !allBackupIds.has(s.backupStepId)) err(`restore "${s.title}" must reference a backup step.`, s.id);
        break;
      case "ask_user":
        if (!s.questionId || !questionIds.has(s.questionId)) err(`ask_user "${s.title}" references an unknown question.`, s.id);
        break;
    }
  }

  // 3b. Required upgrade stops: each stop is its own stage (backup, edit, pull, recreate, health check).
  for (const t of targets) if (t.path?.via.length) enforceStops(plan, t, tid, fixed);

  // 4. Required structure: every target service must actually be updated, pulled, recreated and checked.
  for (const t of targets) {
    const tc = t.container;
    const isTarget = (s: PlanStep) => s.container === tc.name;
    if (t.fromTag !== t.toTag && !plan.steps.some((s) => s.type === "edit_compose" && isTarget(s) && s.image)) {
      const firstForTarget = plan.steps.findIndex(isTarget);
      plan.steps.splice(firstForTarget < 0 ? plan.steps.length : firstForTarget, 0, { id: tid("g_edit", tc), type: "edit_compose", service: tc.service, container: tc.name, image: withTag(tc.image, t.toTag),
        title: `Set ${tc.service ?? tc.name} image to ${t.toTag}`, why: "The upgrade itself.", verify: DEFAULT_VERIFY.edit_compose!, insertedByGuard: true });
      fixed(`Plan never changed ${tc.service ?? tc.name}'s image tag; added the edit_compose step.`, tid("g_edit", tc));
    }
    let recreateIdx = plan.steps.findIndex((s) => s.type === "recreate" && isTarget(s));
    if (recreateIdx < 0) {
      const lastForTarget = plan.steps.map(isTarget).lastIndexOf(true);
      recreateIdx = lastForTarget < 0 ? plan.steps.length : lastForTarget + 1;
      plan.steps.splice(recreateIdx, 0, { id: tid("g_recreate", tc), type: "recreate", service: tc.service, container: tc.name, title: `Recreate ${tc.service ?? tc.name}`,
        why: "Start the container on the new image.", verify: DEFAULT_VERIFY.recreate!, insertedByGuard: true });
      fixed(`Plan never recreated ${tc.name}; added a recreate step.`, tid("g_recreate", tc));
    }
    if (!plan.steps.slice(0, recreateIdx).some((s) => s.type === "pull" && isTarget(s))) {
      plan.steps.splice(recreateIdx, 0, { id: tid("g_pull", tc), type: "pull", service: tc.service, container: tc.name, title: `Pull the new ${tc.repository} image`,
        why: "Download before stopping anything to keep downtime short.", verify: DEFAULT_VERIFY.pull!, insertedByGuard: true });
      recreateIdx++;
      fixed(`Added a pull step before recreating ${tc.name}.`, tid("g_pull", tc));
    }
    if (!plan.steps.slice(recreateIdx + 1).some((s) => (s.type === "wait_healthy" || s.type === "verify_http") && isTarget(s))) {
      plan.steps.splice(recreateIdx + 1, 0, { id: tid("g_wait", tc), type: "wait_healthy", service: tc.service, container: tc.name, timeoutSec: plan.healthCheck?.timeoutSec ?? 120,
        title: `Wait for ${tc.name} to be healthy`, why: "Every change needs a check that it worked.", verify: DEFAULT_VERIFY.wait_healthy!, insertedByGuard: true });
      fixed(`Added a health wait after recreating ${tc.name}.`, tid("g_wait", tc));
    }
  }

  // 5. Backup before any data-affecting step.
  const dataAffecting = (s: PlanStep) => {
    const t = resolve(s);
    if (!t || !t.stateful.kind) return false;
    return s.type === "recreate" || s.type === "exec" || s.type === "restore" || (s.type === "edit_compose" && !!s.volumeSwap);
  };
  const backedUp = new Set<string>();
  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i]!;
    if (s.type === "backup" && s.container) backedUp.add(s.container);
    if (dataAffecting(s) && !backedUp.has(s.container!)) {
      const t = resolve(s)!;
      const inserted = backupStepsFor(t, `g_bk_${t.name}_`);
      if (!inserted.length) {
        warn(`${t.name} looks stateful (${t.stateful.reasons.join("; ")}) but has no named volume or database to back up automatically.`, s.id);
        backedUp.add(t.name);
        continue;
      }
      // Back up before anything else touches this container (ahead of edits/pulls too).
      const at = Math.max(0, plan.steps.findIndex((x) => resolve(x)?.name === t.name));
      const pos = Math.min(at, i);
      plan.steps.splice(pos, 0, ...inserted);
      i += inserted.length;
      backedUp.add(t.name);
      fixed(`Inserted backup of ${t.name} before "${s.title}".`, s.id);
    }
  }

  for (const t of targets) {
    const tc = t.container;
    const isTarget = (s: PlanStep) => s.container === tc.name;
    const tagChanges = t.fromTag !== t.toTag;

    // 6. Database major version jumps.
    const dbKind = tc.stateful.kind && DB_KINDS.has(tc.stateful.kind) ? tc.stateful.kind : null;
    if (dbKind && tagChanges && isMajorJump(t.fromTag, t.toTag)) {
      plan.risk = maxRisk(plan.risk, "manual_steps");
      const hasDump = plan.steps.some((s) => s.type === "backup" && s.container === tc.name && s.backupKind !== "volume");
      if (!hasDump) {
        const bk = backupKindFor(tc)!;
        const first = Math.max(0, plan.steps.findIndex((s) => s.container === tc.name && s.type !== "backup" && s.type !== "pull"));
        plan.steps.splice(first, 0, { id: tid("g_dump", tc), type: "backup", backupKind: bk, container: tc.name, service: tc.service,
          title: `Dump all ${bk} data from ${tc.name}`, why: "Major database versions need a dump and restore.", verify: DEFAULT_VERIFY.backup!, insertedByGuard: true });
        fixed(`Database major upgrade of ${tc.name}: inserted a logical dump.`, tid("g_dump", tc));
      }
      if (dbKind === "postgres" && !plan.steps.some((s) => s.type === "edit_compose" && s.volumeSwap && isTarget(s))) {
        err(`PostgreSQL major upgrade of ${tc.name} must move to a NEW data volume (volumeSwap) and restore the dump; reusing the old data directory will not start.`);
      }
      if (!plan.steps.some((s) => (s.type === "restore" || s.type === "exec") && isTarget(s)) && dbKind === "postgres") {
        err(`PostgreSQL major upgrade of ${tc.name} has no step that restores the dump into the new version.`);
      }
    }

    // 6b. Known trap: official postgres images >= 18 moved PGDATA to /var/lib/postgresql/<major>/docker.
    // A volume still mounted at /var/lib/postgresql/data would silently stop holding the data.
    if (dbKind === "postgres" && tagChanges) {
      const fromMajor = parseTag(t.fromTag)?.nums[0] ?? 0;
      const toMajor = parseTag(t.toTag)?.nums[0] ?? 0;
      const oldStyleMount = tc.mounts.some((m) => m.destination.replace(/\/$/, "") === "/var/lib/postgresql/data");
      const edit = plan.steps.find((s) => s.type === "edit_compose" && isTarget(s) && s.image);
      if (fromMajor < 18 && toMajor >= 18 && oldStyleMount && edit && !edit.envSet?.some((e) => e.name === "PGDATA")) {
        edit.envSet = [...(edit.envSet ?? []), { name: "PGDATA", value: "/var/lib/postgresql/data" }];
        fixed("PostgreSQL 18+ images store data under /var/lib/postgresql/<major>/docker; pinned PGDATA to the mounted /var/lib/postgresql/data so the volume keeps holding the data.", edit.id);
      }
    }

    // 7. Risk floor from the setup.
    if (tc.stateful.kind) plan.risk = maxRisk(plan.risk, "needs_backup");
    if (t.updateKind === "major") plan.risk = maxRisk(plan.risk, "needs_backup");
  }
  if (plan.steps.some((s) => s.type === "exec")) plan.risk = maxRisk(plan.risk, "manual_steps");

  // 8. Citations must come from the evidence.
  for (const b of plan.breakingChanges) {
    b.verified = citationVerified(b.citation, ctx.evidence);
    if (!b.verified) {
      warn(`Breaking change "${b.title}" could not be matched to the gathered release notes; treat it with care.`);
      if (b.appliesToThisSetup) plan.risk = maxRisk(plan.risk, "needs_backup");
    }
  }

  // 9. Rollback and health check.
  if (!plan.rollback.length) {
    plan.rollback = targets.flatMap((t, i) => [
      { id: `r${i * 2 + 1}`, type: "edit_compose" as const, service: t.container.service, container: t.container.name, image: withTag(t.container.image, t.fromTag),
        title: `Restore ${t.container.service ?? t.container.name} to ${t.fromTag}`, why: "Return to the version that was running.", verify: DEFAULT_VERIFY.edit_compose!, insertedByGuard: true },
      { id: `r${i * 2 + 2}`, type: "recreate" as const, service: t.container.service, container: t.container.name, title: `Recreate ${t.container.name} on the old image`,
        why: "Start the old version.", verify: DEFAULT_VERIFY.recreate!, insertedByGuard: true },
    ]);
    fixed("Plan had no rollback; added the standard tag-revert rollback.");
  }
  if (!plan.healthCheck) plan.healthCheck = { type: "container_health", timeoutSec: 120 };
  if (plan.healthCheck.type === "http" && !plan.healthCheck.url) {
    plan.healthCheck = { type: "container_health", timeoutSec: plan.healthCheck.timeoutSec };
    fixed("HTTP health check had no URL; using container health instead.");
  }

  // 10. Size limit (each required stop is a stage of its own).
  const maxSteps = 40 + 15 * (targets.length - 1) + 7 * targets.reduce((n, t) => n + (t.path?.via.length ?? 0), 0);
  if (plan.steps.length > maxSteps) err(`Plan has more than ${maxSteps} steps; refusing to run something that large automatically.`);

  plan.targetTag = multi ? targets.map((t) => `${t.container.service ?? t.container.name}:${t.toTag}`).join(", ") : ctx.toTag;
  const blocked = issues.some((i) => i.level === "error") || plan.risk === "blocked";
  return { plan, issues, blocked };
}
