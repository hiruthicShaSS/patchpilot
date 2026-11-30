import { getSetting, setSetting } from "./db.js";
import { DEFAULT_FAST_MODEL, DEFAULT_PLAN_MODEL, getApiKey } from "./llm/gemini.js";
import { encrypt } from "./crypto.js";
import type { PublicSettings } from "./shared/types.js";
import { LocalHost, SshHost, type Host } from "./host/host.js";
import path from "node:path";
import { config } from "./config.js";

export interface Settings {
  planModel: string;
  fastModel: string;
  scanIntervalHours: number;
  notifyEmail: string;
  notifyWebhook: string;
  backupDir: string;
  hostMode: "local" | "ssh";
  sshTarget: string;
  /** "auto", "docker compose" or "docker-compose". */
  composeCommand: string;
  /** Container or compose-project name patterns PatchPilot must never inspect or touch. */
  exclude: string[];
}

const DEFAULTS: Settings = {
  planModel: process.env.PATCHPILOT_PLAN_MODEL ?? DEFAULT_PLAN_MODEL,
  fastModel: process.env.PATCHPILOT_FAST_MODEL ?? DEFAULT_FAST_MODEL,
  scanIntervalHours: Number(process.env.PATCHPILOT_SCAN_INTERVAL_HOURS ?? 12),
  notifyEmail: "",
  notifyWebhook: "",
  backupDir: process.env.PATCHPILOT_BACKUP_DIR ?? path.join(config.dataDir, "backups"),
  hostMode: (process.env.PATCHPILOT_HOST_MODE as "local" | "ssh") ?? "local",
  sshTarget: process.env.PATCHPILOT_SSH_TARGET ?? "",
  composeCommand: process.env.PATCHPILOT_COMPOSE ?? "auto",
  exclude: (process.env.PATCHPILOT_EXCLUDE ?? "").split(",").map((s) => s.trim()).filter(Boolean),
};

export function getSettings(): Settings {
  const raw = getSetting("settings");
  return { ...DEFAULTS, ...(raw ? (JSON.parse(raw) as Partial<Settings>) : {}) };
}

export function saveSettings(patch: Partial<Settings> & { smtpUrl?: string | null }) {
  const cur = getSettings();
  const { smtpUrl, ...rest } = patch;
  const next: Settings = { ...cur };
  for (const k of Object.keys(DEFAULTS) as Array<keyof Settings>) {
    if (rest[k] !== undefined) (next as any)[k] = rest[k];
  }
  next.scanIntervalHours = Math.max(0, Math.min(168, Number(next.scanIntervalHours) || 0));
  if (next.hostMode !== "ssh") next.hostMode = "local";
  next.exclude = (next.exclude ?? []).map((s) => String(s).trim()).filter(Boolean).slice(0, 100);
  if (next.sshTarget && !/^[\w.@-]+(:\d+)?$/.test(next.sshTarget)) throw new Error("SSH target must look like user@host");
  setSetting("settings", JSON.stringify(next));
  if (smtpUrl !== undefined) setSetting("smtp_url_enc", smtpUrl ? encrypt(smtpUrl) : null);
}

export function publicSettings(): PublicSettings {
  const s = getSettings();
  const key = getApiKey();
  return {
    ...s,
    geminiKeySet: Boolean(key),
    geminiKeySource: key?.source ?? null,
    geminiKeyHint: key?.source === "stored" ? getSetting("gemini_key_hint") : key ? `…${key.key.slice(-4)}` : undefined,
    smtpUrlSet: Boolean(getSetting("smtp_url_enc") || process.env.PATCHPILOT_SMTP_URL),
  };
}

let cachedHost: { key: string; host: Host } | null = null;
export function getHost(): Host {
  const s = getSettings();
  const key = `${s.hostMode}:${s.sshTarget}`;
  if (cachedHost?.key !== key) {
    cachedHost = { key, host: s.hostMode === "ssh" && s.sshTarget ? new SshHost(s.sshTarget) : new LocalHost() };
  }
  return cachedHost.host;
}
