import type {
  ContainerInfo, GuardIssue, PlanRecord, PublicSettings, RunEvent, RunLogLine, RunRecord, ScanResult, UpdateInfo,
} from "../server/shared/types";

export type { ContainerInfo, PlanRecord, RunRecord, RunLogLine, RunEvent, PublicSettings, GuardIssue };

export type ScanContainer = ContainerInfo & {
  update: UpdateInfo;
  plan?: { id: number; status: PlanRecord["status"]; risk?: string; toTag: string };
};
export interface ScanResponse {
  scanning: boolean;
  lastError: { at: string; error: string } | null;
  activeRun: number | null;
  scan: (Omit<ScanResult, "containers"> & { containers: ScanContainer[] }) | null;
}
export type PlanDetail = PlanRecord & { planning: boolean; phase?: string; container?: ScanContainer };
export type RunDetail = RunRecord & { logs: RunLogLine[]; plan: { id: number; fromTag: string; toTag: string; risk?: string; summary?: string } | null };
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
  auth: () => req<{ required: boolean; authenticated: boolean }>("GET", "/api/auth"),
  login: (password: string) => req("POST", "/api/auth/login", { password }),
  logout: () => req("POST", "/api/auth/logout", {}),
  scan: () => req<ScanResponse>("GET", "/api/scan"),
  startScan: () => req("POST", "/api/scan", {}),
  plans: () => req<Array<Omit<PlanRecord, "plan" | "evidence"> & { risk?: string }>>("GET", "/api/plans"),
  createPlan: (container: string, toTag?: string, force?: boolean) => req<PlanRecord>("POST", "/api/plans", { container, toTag, force }),
  plan: (id: number) => req<PlanDetail>("GET", `/api/plans/${id}`),
  preview: (id: number) => req<Record<string, StepPreview>>("GET", `/api/plans/${id}/preview`),
  answer: (id: number, answers: Record<string, string>) => req<PlanRecord>("POST", `/api/plans/${id}/answers`, { answers }),
  retry: (id: number) => req<PlanRecord>("POST", `/api/plans/${id}/retry`, {}),
  reject: (id: number) => req<PlanRecord>("POST", `/api/plans/${id}/reject`, {}),
  approve: (id: number, ack: { acknowledgeExec?: boolean; acknowledgeManual?: boolean }) => req<RunRecord>("POST", `/api/plans/${id}/approve`, ack),
  runs: () => req<Array<Omit<RunRecord, "steps"> & { stepCount: number }>>("GET", "/api/runs"),
  run: (id: number) => req<RunDetail>("GET", `/api/runs/${id}`),
  rollback: (id: number) => req<RunRecord>("POST", `/api/runs/${id}/rollback`, {}),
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
