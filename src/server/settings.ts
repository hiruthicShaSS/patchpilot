import path from "node:path";
import { getHostRecord, getSetting, setSetting, type HostRecord } from "./db.js";
import { DEFAULT_FAST_MODEL, DEFAULT_PLAN_MODEL } from "./llm/gemini.js";
import { decrypt, encrypt } from "./crypto.js";
import type { PublicSettings } from "./shared/types.js";
import { LocalHost, SshHost, type Host } from "./host/host.js";
import { config } from "./config.js";
import { agentHostFor } from "./agent/hub.js";

/** Per-account settings. Hosts (local / SSH / agent) are separate records. */
export interface Settings {
  planModel: string;
  fastModel: string;
  scanIntervalHours: number;
  notifyEmail: string;
  notifyWebhook: string;
  backupDir: string;
  /** "auto", "docker compose" or "docker-compose". */
  composeCommand: string;
  /** Container or compose-project name patterns PatchPilot must never inspect or touch. */
  exclude: string[];
  aboutYou: string;
  learning: boolean;
  onFailure: "ask" | "rollback";
  failureTimeoutMinutes: number;
  /** How much AI each job gets: economy, balanced (default) or thorough. */
  aiMode: "economy" | "balanced" | "thorough";
  /** ISO currency code for showing AI costs ("" = pick from the browser's locale). */
  currency: string;
  /** Releases younger than this many days are not applied automatically (security fixes excepted). */
  maturityDays: number;
  /** Updates that apply on their own: "off", "digest", "patch" or "minor" (never majors). */
  autoUpdate: "off" | "digest" | "patch" | "minor";
  /** "02-05" style window (server time) for automatic updates; "" = any time. */
  autoWindow: string;
}

const DEFAULTS: Settings = {
  planModel: process.env.PATCHPILOT_PLAN_MODEL ?? DEFAULT_PLAN_MODEL,
  fastModel: process.env.PATCHPILOT_FAST_MODEL ?? DEFAULT_FAST_MODEL,
  scanIntervalHours: Number(process.env.PATCHPILOT_SCAN_INTERVAL_HOURS ?? 12),
  notifyEmail: "",
  notifyWebhook: "",
  backupDir: process.env.PATCHPILOT_BACKUP_DIR ?? path.join(config.dataDir, "backups"),
  composeCommand: process.env.PATCHPILOT_COMPOSE ?? "auto",
  exclude: (process.env.PATCHPILOT_EXCLUDE ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  aboutYou: "",
  learning: true,
  onFailure: "ask",
  failureTimeoutMinutes: 30,
  aiMode: "balanced",
  currency: "",
  maturityDays: 3,
  autoUpdate: "off",
  autoWindow: "",
};

const key = (accountId: number, k: string) => `a${accountId}:${k}`;

export function getSettings(accountId: number): Settings {
  const raw = getSetting(key(accountId, "settings"));
  const s = { ...DEFAULTS, ...(raw ? (JSON.parse(raw) as Partial<Settings>) : {}) };
  // Env excludes always apply on top of saved ones (operators can protect containers globally).
  s.exclude = [...new Set([...DEFAULTS.exclude, ...s.exclude])];
  return s;
}

export function saveSettings(accountId: number, patch: Partial<Settings> & { smtpUrl?: string | null }) {
  const cur = getSettings(accountId);
  const { smtpUrl, ...rest } = patch;
  const next: Settings = { ...cur };
  for (const k of Object.keys(DEFAULTS) as Array<keyof Settings>) {
    if (rest[k] !== undefined) (next as any)[k] = rest[k];
  }
  next.scanIntervalHours = Math.max(0, Math.min(168, Number(next.scanIntervalHours) || 0));
  next.exclude = (next.exclude ?? []).map((s) => String(s).trim()).filter(Boolean).slice(0, 100);
  next.aboutYou = String(next.aboutYou ?? "").slice(0, 4000);
  next.onFailure = next.onFailure === "rollback" ? "rollback" : "ask";
  next.aiMode = ["economy", "balanced", "thorough"].includes(next.aiMode) ? next.aiMode : "balanced";
  next.currency = /^[A-Z]{3}$/.test(String(next.currency ?? "")) ? next.currency : "";
  next.autoUpdate = ["off", "digest", "patch", "minor"].includes(next.autoUpdate) ? next.autoUpdate : "off";
  next.autoWindow = /^\s*\d{1,2}\s*-\s*\d{1,2}\s*$/.test(String(next.autoWindow ?? "")) ? String(next.autoWindow).replace(/\s+/g, "") : "";
  next.maturityDays = Math.max(0, Math.min(60, Math.round(Number(next.maturityDays) || 0)));
  next.failureTimeoutMinutes = Math.max(0, Math.min(24 * 60, Math.round(Number(next.failureTimeoutMinutes) || 0)));
  // Tenants of a managed instance must not choose where the server writes files.
  if (config.mode === "managed") next.backupDir = cur.backupDir;
  setSetting(key(accountId, "settings"), JSON.stringify(next));
  if (smtpUrl !== undefined) setSetting(key(accountId, "smtp_url_enc"), smtpUrl ? encrypt(smtpUrl) : null);
}

// ---------- Gemini key (per account) ----------
export function getApiKey(accountId: number): { key: string; source: "env" | "stored" } | null {
  const stored = getSetting(key(accountId, "gemini_key_enc"));
  if (stored) {
    try {
      return { key: decrypt(stored), source: "stored" };
    } catch {
      /* secret rotated; fall through */
    }
  }
  // The operator's env key is only shared in self-hosted mode; managed tenants bring their own.
  if (config.mode === "selfhosted" && config.geminiKeyEnv) return { key: config.geminiKeyEnv, source: "env" };
  return null;
}

export function storeApiKey(accountId: number, k: string | null) {
  setSetting(key(accountId, "gemini_key_enc"), k ? encrypt(k.trim()) : null);
  setSetting(key(accountId, "gemini_key_hint"), k ? `…${k.trim().slice(-4)}` : null);
}

export function getSmtpUrl(accountId: number): string | undefined {
  const enc = getSetting(key(accountId, "smtp_url_enc"));
  if (enc) return decrypt(enc);
  return config.mode === "selfhosted" ? process.env.PATCHPILOT_SMTP_URL : undefined;
}

export function publicSettings(accountId: number): PublicSettings {
  const s = getSettings(accountId);
  const k = getApiKey(accountId);
  return {
    ...s,
    geminiKeySet: Boolean(k),
    geminiKeySource: k?.source ?? null,
    geminiKeyHint: k?.source === "stored" ? getSetting(key(accountId, "gemini_key_hint")) : k ? `…${k.key.slice(-4)}` : undefined,
    smtpUrlSet: Boolean(getSmtpUrl(accountId)),
  };
}

// ---------- hosts ----------
const hostCache = new Map<number, { sig: string; host: Host }>();

/** The Host implementation for a host record (local socket, SSH, or a connected agent). */
export function hostFor(rec: HostRecord): Host {
  if (rec.kind === "agent") {
    const h = agentHostFor(rec.id);
    if (!h) throw Object.assign(new Error(`Agent "${rec.name}" is offline.`), { statusCode: 409 });
    return h;
  }
  if (rec.kind === "local" && config.mode === "managed") throw new Error("Local Docker access is disabled in managed mode.");
  const sig = `${rec.kind}:${rec.sshTarget ?? ""}`;
  const cached = hostCache.get(rec.id);
  if (cached?.sig === sig) return cached.host;
  const host = rec.kind === "ssh" && rec.sshTarget ? new SshHost(rec.sshTarget) : new LocalHost();
  hostCache.set(rec.id, { sig, host });
  return host;
}

export function getHostById(hostId: number): { rec: HostRecord; host: Host } {
  const rec = getHostRecord(hostId);
  if (!rec) throw Object.assign(new Error("Host not found"), { statusCode: 404 });
  return { rec, host: hostFor(rec) };
}
