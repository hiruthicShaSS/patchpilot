import { clsx } from "clsx";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import {
  AlertTriangle, Archive, CheckCircle2, CircleDashed, CircleHelp, Download, FileDiff, Globe, HeartPulse, Loader2,
  RefreshCw, RotateCcw, ShieldCheck, ShieldAlert, ShieldX, Terminal, XCircle, MinusCircle, Undo2,
} from "lucide-react";
import type { StepStatus, StepType } from "../server/shared/types";

export const cx = clsx;

export function Button({ variant = "secondary", size = "md", loading, icon, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  loading?: boolean;
  icon?: ReactNode;
}) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || loading}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap",
        size === "sm" ? "h-8 px-3 text-[13px]" : "h-9 px-4 text-sm",
        variant === "primary" && "bg-accent text-accent-fg hover:brightness-110",
        variant === "secondary" && "border border-line bg-panel hover:bg-panel-2",
        variant === "ghost" && "hover:bg-panel-2 text-muted hover:text-fg",
        variant === "danger" && "bg-bad text-white hover:brightness-110",
        className,
      )}
    >
      {loading ? <Loader2 className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  );
}

export function Card({ children, className, title, actions, pad = true }: { children: ReactNode; className?: string; title?: ReactNode; actions?: ReactNode; pad?: boolean }) {
  return (
    <section className={cx("rounded-xl border border-line bg-panel", className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          {actions}
        </header>
      )}
      <div className={pad ? "p-4" : undefined}>{children}</div>
    </section>
  );
}

type Tone = "ok" | "warn" | "bad" | "info" | "muted" | "accent";
const toneCls: Record<Tone, string> = {
  ok: "text-ok bg-ok/10 ring-ok/25",
  warn: "text-warn bg-warn/10 ring-warn/25",
  bad: "text-bad bg-bad/10 ring-bad/25",
  info: "text-info bg-info/10 ring-info/25",
  muted: "text-muted bg-panel-2 ring-line",
  accent: "text-accent bg-accent/10 ring-accent/25",
};
export function Badge({ tone = "muted", children, icon, className, title }: { tone?: Tone; children: ReactNode; icon?: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap", toneCls[tone], className)}>
      {icon}
      {children}
    </span>
  );
}

export const RISK: Record<string, { tone: Tone; label: string; icon: ReactNode; hint: string }> = {
  safe: { tone: "ok", label: "Safe", icon: <ShieldCheck className="size-3.5" />, hint: "Low-risk update; no data at stake." },
  needs_backup: { tone: "warn", label: "Needs backup", icon: <ShieldAlert className="size-3.5" />, hint: "Automatic, with backups taken first." },
  manual_steps: { tone: "bad", label: "Manual steps", icon: <ShieldAlert className="size-3.5" />, hint: "Migrations, DB majors or config changes: review carefully." },
  blocked: { tone: "bad", label: "Blocked", icon: <ShieldX className="size-3.5" />, hint: "PatchPilot will not run this plan." },
  untracked: { tone: "muted", label: "Untracked", icon: <CircleHelp className="size-3.5" />, hint: "Local or private image; no registry to compare with." },
};
export function RiskBadge({ risk, estimate }: { risk?: string; estimate?: boolean }) {
  const r = RISK[risk ?? "untracked"] ?? RISK.untracked!;
  return (
    <Badge tone={r.tone} icon={r.icon} title={`${r.hint}${estimate ? " (estimate until a plan exists)" : ""}`} className={estimate ? "opacity-85" : undefined}>
      {r.label}
      {estimate && <span className="opacity-60">·est</span>}
    </Badge>
  );
}

export const STEP_ICON: Record<StepType | "rollback", ReactNode> = {
  backup: <Archive className="size-4" />,
  edit_compose: <FileDiff className="size-4" />,
  pull: <Download className="size-4" />,
  recreate: <RefreshCw className="size-4" />,
  exec: <Terminal className="size-4" />,
  wait_healthy: <HeartPulse className="size-4" />,
  verify_http: <Globe className="size-4" />,
  restore: <RotateCcw className="size-4" />,
  ask_user: <CircleHelp className="size-4" />,
  rollback: <Undo2 className="size-4" />,
};
export const STEP_LABEL: Record<StepType, string> = {
  backup: "Backup", edit_compose: "Edit compose", pull: "Pull image", recreate: "Recreate", exec: "Run command",
  wait_healthy: "Health check", verify_http: "HTTP check", restore: "Restore", ask_user: "Your input",
};

export function StatusIcon({ status }: { status?: StepStatus }) {
  switch (status) {
    case "running": return <Loader2 className="size-5 animate-spin text-accent" />;
    case "ok": return <CheckCircle2 className="size-5 text-ok" />;
    case "failed": return <XCircle className="size-5 text-bad" />;
    case "skipped": return <MinusCircle className="size-5 text-muted" />;
    case "rolled_back": return <Undo2 className="size-5 text-warn" />;
    default: return <CircleDashed className="size-5 text-muted" />;
  }
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-4 animate-spin", className)} />;
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
      <div className="text-muted">{icon ?? <AlertTriangle className="size-8" />}</div>
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-md text-sm text-muted">{children}</div>}
    </div>
  );
}

export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cx("scrollbar-thin overflow-x-auto rounded-lg border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] leading-relaxed", className)}>{children}</pre>;
}

export function Diff({ text }: { text: string }) {
  return (
    <Code>
      {text.split("\n").map((l, i) => (
        <div key={i} className={cx(l.startsWith("+ ") && "text-ok", l.startsWith("- ") && "text-bad", l.startsWith("---") && "text-muted")}>{l || " "}</div>
      ))}
    </Code>
  );
}

export function timeAgo(iso?: string): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function duration(fromIso: string, toIso?: string): string {
  const ms = (toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso);
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export const inputCls = "h-9 w-full rounded-lg border border-line bg-panel-2 px-3 text-sm outline-none placeholder:text-muted/70 focus:border-accent focus:ring-2 focus:ring-accent/25";
