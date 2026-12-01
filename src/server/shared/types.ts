// Types shared between the server and the web UI. Keep this file dependency-free.

export type StatefulKind = "postgres" | "mysql" | "mariadb" | "mongo" | "redis" | "volume";

export interface MountInfo {
  type: "volume" | "bind" | "tmpfs" | string;
  /** Volume name for named volumes. */
  name?: string;
  /** Host path (bind) or volume mountpoint. */
  source: string;
  destination: string;
  rw: boolean;
}

export interface ContainerInfo {
  id: string;
  name: string;
  /** Image reference as configured (e.g. `postgres:16-alpine`). */
  image: string;
  imageId: string;
  repoDigests: string[];
  registry: string;
  repository: string;
  tag: string;
  state: string;
  status: string;
  health?: string;
  created: string;
  project?: string;
  service?: string;
  workingDir?: string;
  configFiles: string[];
  mounts: MountInfo[];
  /** Environment variable NAMES only. Values are never read into PatchPilot. */
  envNames: string[];
  networks: string[];
  dependsOn: string[];
  ports: string[];
  stateful: { kind: StatefulKind | null; reasons: string[] };
  ociSource?: string;
  ociVersion?: string;
  /** org.opencontainers.image.documentation, if the image declares it. */
  ociDocs?: string;
  /**
   * Other containers of the same stack from the same publisher on the same version (e.g. an app and its
   * worker). They ship together, so they should be updated together.
   */
  releaseGroup?: string[];
  /** The container's `patchpilot.auto` label (off, digest, patch, minor), overriding the account setting. */
  autoPolicy?: "off" | "digest" | "patch" | "minor";
}

export interface SecurityAdvisory {
  /** CVE id when there is one, else the GHSA id. */
  id: string;
  summary: string;
  severity: "low" | "medium" | "moderate" | "high" | "critical" | string;
  url: string;
  patched?: string;
}

export type UpdateKind = "digest" | "patch" | "minor" | "major";
export type UpdateStatus = "up_to_date" | "update" | "untracked" | "error" | "unknown";

export interface UpdateInfo {
  status: UpdateStatus;
  kind: UpdateKind | null;
  currentTag: string;
  currentVersion?: string;
  /** The recommended target tag (same tag for digest updates). */
  targetTag?: string;
  candidates: Partial<Record<"patch" | "minor" | "major", string>>;
  /** A newer major version exists (offered via Versions, not counted as an update). */
  majorAvailable?: string;
  localDigest?: string;
  remoteDigest?: string;
  floating: boolean;
  note?: string;
  error?: string;
  /** Rough pre-plan risk used for dashboard badges before an LLM plan exists. */
  heuristicRisk: Risk | "untracked";
  /** When the version the update moves to was published (for the "new release" wait). */
  targetPublishedAt?: string;
  /** Published security advisories that affect the running version. */
  security?: { advisories: SecurityAdvisory[]; fixedByUpdate: boolean; fixedByUpgrade: boolean };
}

export type Risk = "safe" | "needs_backup" | "manual_steps" | "blocked";

export interface ScanResult {
  id: number;
  startedAt: string;
  finishedAt?: string;
  host: string;
  containers: Array<ContainerInfo & { update: UpdateInfo }>;
  error?: string;
}

export const STEP_TYPES = [
  "backup",
  "edit_compose",
  "pull",
  "recreate",
  "exec",
  "wait_healthy",
  "verify_http",
  "restore",
  "ask_user",
] as const;
export type StepType = (typeof STEP_TYPES)[number];

export type BackupKind = "postgres" | "mysql" | "mongo" | "redis" | "volume";

export interface PlanStep {
  id: string;
  type: StepType;
  title: string;
  why: string;
  /** How success of this step is verified. */
  verify: string;
  service?: string;
  container?: string;
  backupKind?: BackupKind;
  volume?: string;
  image?: string;
  envSet?: Array<{ name: string; value: string }>;
  volumeSwap?: { from: string; to: string };
  command?: string[];
  url?: string;
  expectStatus?: number;
  timeoutSec?: number;
  backupStepId?: string;
  questionId?: string;
  /** Set by the guard: exec steps always need explicit approval. */
  requiresApproval?: boolean;
  /** Set by the guard when it inserted this step itself. */
  insertedByGuard?: boolean;
}

export interface BreakingChange {
  title: string;
  appliesToThisSetup: boolean;
  why: string;
  citation: { url: string; excerpt: string };
  /** Set by the guard: the citation was found in the gathered evidence. */
  verified?: boolean;
}

export interface PlanQuestion {
  id: string;
  prompt: string;
  kind: "text" | "secret" | "email" | "url" | "choice";
  options?: string[];
  why: string;
  envVar?: string;
}

export interface UpgradePlan {
  summary: string;
  releaseNotesSummary: string;
  risk: Risk;
  riskReason: string;
  targetTag: string;
  breakingChanges: BreakingChange[];
  questions: PlanQuestion[];
  steps: PlanStep[];
  healthCheck: { type: "container_health" | "http"; url?: string; expectStatus?: number; timeoutSec: number };
  rollback: PlanStep[];
  assumptions: string[];
}

export interface GuardIssue {
  level: "error" | "warning" | "fixed";
  message: string;
  stepId?: string;
}

export interface EvidenceSource {
  kind: "github_release" | "changelog" | "upgrade_guide" | "docs" | "web" | "dockerhub" | "label" | "note";
  title: string;
  url: string;
  text: string;
  /** When PatchPilot fetched it (research is cached per image and version pair). */
  fetchedAt?: string;
}

export interface PlanTargetInfo {
  containerName: string;
  service?: string;
  repository: string;
  fromTag: string;
  toTag: string;
  kind: UpdateKind | null;
  /** Required intermediate versions, oldest first (the app can't skip them). */
  via?: string[];
}

/** One service in a plan, described in plain terms. */
export interface PlanChange extends PlanTargetInfo {
  /** Moving to a new major version (vs. a new build / patch / minor of the same line). */
  upgrade: boolean;
  /** What the container runs now (latest scan). */
  currentTag?: string;
  /** A newer major that this plan does NOT move to. */
  notIncluded?: string;
  /** A database whose major upgrades need a dump and restore (Postgres, MySQL/MariaDB, Mongo). */
  database: boolean;
}

export interface PlanRecord {
  id: number;
  hostId: number;
  /** "container": one service. "stack": several services of a compose project upgraded together. */
  scope: "container" | "stack";
  targets?: PlanTargetInfo[];
  /** When the LLM last produced this plan (plans are cached until you refresh them). */
  plannedAt?: string;
  containerName: string;
  project?: string;
  service?: string;
  fromTag: string;
  toTag: string;
  status: "draft" | "needs_answers" | "ready" | "blocked" | "approved" | "rejected" | "error";
  plan?: UpgradePlan;
  issues: GuardIssue[];
  review?: { verdict: string; issues: string[] };
  evidence: EvidenceSource[];
  /** Question ids that have answers. Values are never sent to the browser. */
  answered: string[];
  /** Non-secret answers, shown back to the user. */
  answerPreview: Record<string, string>;
  model?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export type StepStatus = "pending" | "running" | "ok" | "failed" | "skipped" | "rolled_back";

export interface FailureFacts {
  container: string;
  image?: string;
  status: string;
  exitCode?: number;
  restarts: number;
  health?: string;
  exposedPorts: number[];
  /** TCP ports something inside the container is actually listening on. */
  listeningPorts: number[];
  /** The container wrote log lines in the last 30 seconds. */
  stillLogging: boolean;
  logTail: string[];
}

export interface Diagnosis {
  summary: string;
  cause: "slow_start" | "wrong_check" | "config_needed" | "crash" | "image_problem" | "unknown";
  recommendation: "fix" | "retry" | "skip" | "rollback";
  confidence: "low" | "medium" | "high";
  fix?: { explanation: string; replaceStep?: PlanStep; extraSteps?: PlanStep[] };
  facts: FailureFacts;
  model?: string;
}

/** A run that stopped at a failed step and is waiting for the user's decision. */
export interface RunFailure {
  stepId: string;
  index: number;
  error: string;
  at: string;
  /** When PatchPilot rolls back on its own if nobody decides. */
  deadline?: string;
  diagnosis?: Diagnosis;
  /** Validated fix steps ready to apply (from the diagnosis). */
  fixSteps?: PlanStep[];
  fixProblems?: string[];
  /** The failed step is a check, so "skip and continue" is allowed. */
  canSkip: boolean;
  /**
   * The last restore point (after a service or upgrade stage passed its health check). "Keep what worked"
   * goes back to it instead of undoing the whole run.
   */
  restorePoint?: { label: string; stepId: string; kept: string[]; blocker?: string };
  attempts: number;
}

export interface RunRecord {
  id: number;
  hostId: number;
  failure?: RunFailure;
  planId: number;
  containerName: string;
  /** "partial": stopped at a restore point; the changes before it are kept, the rest was undone. */
  status: "running" | "paused" | "succeeded" | "failed" | "rolled_back" | "rolling_back" | "partial";
  startedAt: string;
  finishedAt?: string;
  stepStatus: Record<string, StepStatus>;
  steps: PlanStep[];
  error?: string;
  rollbackAvailable: boolean;
}

export interface RunLogLine {
  seq: number;
  ts: string;
  stepId?: string;
  stream: "info" | "stdout" | "stderr" | "error";
  line: string;
}

export type RunEvent =
  | { type: "log"; line: RunLogLine }
  | { type: "step"; stepId: string; status: StepStatus }
  | { type: "run"; status: RunRecord["status"]; error?: string }
  | { type: "failure"; failure: RunFailure };

export interface PublicSettings {
  geminiKeySet: boolean;
  geminiKeySource: "env" | "stored" | null;
  geminiKeyHint?: string;
  planModel: string;
  fastModel: string;
  scanIntervalHours: number;
  notifyEmail: string;
  notifyWebhook: string;
  smtpUrlSet: boolean;
  backupDir: string;
  composeCommand: string;
  exclude: string[];
  /** Free text the user wants every plan to respect (maintenance windows, preferences, conventions). */
  aboutYou: string;
  /** Learn from plans, answers and runs and feed the lessons back into future plans. */
  learning: boolean;
  /** When a step fails: pause, diagnose and ask ("ask"), or roll back straight away ("rollback"). */
  onFailure: "ask" | "rollback";
  /** With "ask": roll back automatically if nobody decides within this many minutes (0 = wait forever). */
  failureTimeoutMinutes: number;
  aiMode: "economy" | "balanced" | "thorough";
  currency: string;
  /** Releases younger than this are shown but not applied automatically (unless they fix a vulnerability). */
  maturityDays: number;
  /** Which updates apply on their own: off (default), new builds only, up to patch, or up to minor. Never majors. */
  autoUpdate: "off" | "digest" | "patch" | "minor";
  /** Hours when automatic updates may run, e.g. "02-05" (server time); empty = any time. */
  autoWindow: string;
}

export interface AccountInfo {
  id: number;
  email: string;
  name?: string;
  createdAt: string;
}

export type HostKind = "local" | "ssh" | "agent";
export interface HostInfo {
  id: number;
  name: string;
  kind: HostKind;
  sshTarget?: string;
  /** Agent-reported details: version, hostname, docker version, backup dir, helper image. */
  info: { version?: string; hostname?: string; docker?: string; compose?: string; backupDir?: string; helperImage?: string; readOnly?: boolean };
  lastSeen?: string;
  createdAt: string;
  online?: boolean;
}

export interface MemoryEntry {
  id: number;
  /** "global", "image:<repo>" or "project:<name>". */
  scope: string;
  text: string;
  source: "user" | "learned" | "answer";
  createdAt: string;
}

export interface MeResponse {
  mode: "selfhosted" | "managed";
  account: AccountInfo | null;
  authRequired: boolean;
  signupOpen: boolean;
  hosts: HostInfo[];
}
