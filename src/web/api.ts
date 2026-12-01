import type {
  ContainerInfo, GuardIssue, HostInfo, MeResponse, MemoryEntry, PlanChange, PlanRecord, PublicSettings, RunEvent, RunLogLine, RunRecord, ScanResult, UpdateInfo,
} from "../server/shared/types";

export type { ContainerInfo, PlanRecord, RunRecord, RunLogLine, RunEvent, PublicSettings, GuardIssue, HostInfo, MeResponse, MemoryEntry };
export type VersionList = {
  current: string;
  rebuild: boolean;
  recommended?: string;
  versions: Array<{ tag: string; kind: "patch" | "minor" | "major" }>;
  plans: Array<{ id: number; toTag: string; status: string; risk?: string }>;
};
export interface UsageSummary {
  calls: number;
  tokens: number;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  searchQueries: number;
  costUsd: number;
  unpriced: number;
  byPurpose: Array<{ purpose: string; calls: number; tokens: number; costUsd: number }>;
}
export type HostCreated = { host: HostInfo; token?: string; install?: { docker: string; compose: string } };

export type ScanContainer = ContainerInfo & {
  update: UpdateInfo;
  plan?: { id: number; status: PlanRecord["status"]; risk?: string; toTag: string; plannedAt?: string };
  /** An existing plan for the new-major upgrade, if any. */
  upgradePlan?: { id: number; status: PlanRecord["status"]; risk?: string; toTag: string; plannedAt?: string };
};
export interface ScanResponse {
  host: HostInfo;
  scanning: boolean;
  lastError: { at: string; error: string } | null;
  activeRun: number | null;
  stackPlans: Record<string, { id: number; status: string; risk?: string; plannedAt?: string; targets: number }>;
  scan: (Omit<ScanResult, "containers"> & { containers: ScanContainer[] }) | null;
}
export type PlanDetail = PlanRecord & { planning: boolean; phase?: string; container?: ScanContainer; runId?: number; aiUsage?: UsageSummary; changes?: PlanChange[] };
export type RunDetail = RunRecord & { changes?: PlanChange[]; aiUsage?: { plan: UsageSummary; run: UsageSummary }; logs: RunLogLine[]; plan: { id: number; fromTag: string; toTag: string; risk?: string; summary?: string } | null };
export type StepPreview = { commands: string[]; diff?: string };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== "/api/auth/login") window.dispatchEvent(new Event("pp:unauthorized"));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? res.statusText, res.status);
  return data as T;
}

export const api = {
  me: () => req<MeResponse>("GET", "/api/me"),
  login: (password: string, email?: string) => req("POST", "/api/auth/login", { password, email }),
  signup: (email: string, password: string, name?: string) => req("POST", "/api/auth/signup", { email, password, name }),
  logout: () => req("POST", "/api/auth/logout", {}),
  hosts: () => req<HostInfo[]>("GET", "/api/hosts"),
  addHost: (h: { name: string; kind: "agent" | "ssh"; sshTarget?: string }) => req<HostCreated>("POST", "/api/hosts", h),
  renameHost: (id: number, name: string) => req<HostInfo>("PATCH", `/api/hosts/${id}`, { name }),
  rotateToken: (id: number) => req<HostCreated>("POST", `/api/hosts/${id}/token`, {}),
  deleteHost: (id: number) => req("DELETE", `/api/hosts/${id}`),
  scan: (hostId: number) => req<ScanResponse>("GET", `/api/hosts/${hostId}/scan`),
  startScan: (hostId: number) => req("POST", `/api/hosts/${hostId}/scan`, {}),
  versions: (hostId: number, name: string, pre = false) => req<VersionList>("GET", `/api/hosts/${hostId}/containers/${encodeURIComponent(name)}/versions${pre ? "?pre=1" : ""}`),
  memory: () => req<MemoryEntry[]>("GET", "/api/memory"),
  addMemory: (text: string, scope = "global") => req<MemoryEntry>("POST", "/api/memory", { text, scope }),
  updateMemory: (id: number, text: string) => req("PUT", `/api/memory/${id}`, { text }),
  deleteMemory: (id: number) => req("DELETE", `/api/memory/${id}`),
  plans: () => req<Array<Omit<PlanRecord, "plan" | "evidence"> & { risk?: string; aiCostUsd: number }>>("GET", "/api/plans"),
  usage: () => req<{ month: UsageSummary; monthStart: string; pricing: { url: string; checked: string }; searchFreePerMonth: number }>("GET", "/api/usage"),
  rates: () => req<{ rates: Record<string, number>; fetchedAt: string; source: string }>("GET", "/api/rates"),
  createPlan: (hostId: number, container: string, toTag?: string, force?: boolean) => req<PlanRecord>("POST", "/api/plans", { hostId, container, toTag, force }),
  createStackPlan: (hostId: number, project: string, targets?: Array<{ container: string; toTag?: string }>, force?: boolean) =>
    req<PlanRecord>("POST", "/api/plans", { hostId, project, targets, force }),
  refreshPlan: (id: number) => req<PlanRecord>("POST", `/api/plans/${id}/refresh`, {}),
  plan: (id: number) => req<PlanDetail>("GET", `/api/plans/${id}`),
  preview: (id: number) => req<Record<string, StepPreview>>("GET", `/api/plans/${id}/preview`),
  answer: (id: number, answers: Record<string, string>) => req<PlanRecord>("POST", `/api/plans/${id}/answers`, { answers }),
  retry: (id: number) => req<PlanRecord>("POST", `/api/plans/${id}/retry`, {}),
  reject: (id: number, reason?: string) => req<PlanRecord>("POST", `/api/plans/${id}/reject`, { reason }),
  approve: (id: number, ack: { acknowledgeExec?: boolean; acknowledgeManual?: boolean }) => req<RunRecord>("POST", `/api/plans/${id}/approve`, ack),
  runs: () => req<Array<Omit<RunRecord, "steps"> & { stepCount: number; aiCostUsd: number }>>("GET", "/api/runs"),
  run: (id: number) => req<RunDetail>("GET", `/api/runs/${id}`),
  rollback: (id: number) => req<RunRecord>("POST", `/api/runs/${id}/rollback`, {}),
  decide: (id: number, action: "fix" | "retry" | "skip" | "rollback" | "keep", opts: { acknowledgeExec?: boolean } = {}) =>
    req<RunRecord>("POST", `/api/runs/${id}/decision`, { action, ...opts }),
  settings: () => req<PublicSettings>("GET", "/api/settings"),
  saveSettings: (s: Partial<PublicSettings> & { smtpUrl?: string | null }) => req<PublicSettings>("PUT", "/api/settings", s),
  saveKey: (key: string | null) => req<PublicSettings>("PUT", "/api/settings/gemini-key", { key }),
  testKey: (key?: string) => req<{ ok: boolean; models: string[] }>("POST", "/api/settings/test-key", key ? { key } : {}),
};

/** Subscribe to a run's live events (SSE). Returns an unsubscribe function. */
export function subscribeRun(id: number, after: number, onEvent: (e: RunEvent) => void): () => void {
  const es = new EventSource(`/api/runs/${id}/events?after=${after}`);
  es.onmessage = (m) => onEvent(JSON.parse(m.data) as RunEvent);
  return () => es.close();
}
