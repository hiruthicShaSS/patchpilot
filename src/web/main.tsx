import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { ChevronsUpDown, History as HistoryIcon, LayoutGrid, LogOut, Server, Settings as SettingsIcon } from "lucide-react";
import "./index.css";
import { api, type MeResponse } from "./api";
import { Button, cx, inputCls } from "./ui";
import { SessionProvider, useSession } from "./session";
import { Dashboard } from "./pages/Dashboard";
import { PlanPage } from "./pages/Plan";
import { RunPage } from "./pages/Run";
import { HistoryPage } from "./pages/History";
import { SettingsPage } from "./pages/Settings";
import { HostsPage } from "./pages/Hosts";

export function Logo({ small }: { small?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <svg viewBox="0 0 64 64" className="size-7 shrink-0" aria-hidden>
        <defs>
          <linearGradient id="pp-logo-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#6C6CF0" /><stop offset="1" stopColor="#4B3FD1" /></linearGradient>
        </defs>
        <rect width="64" height="64" rx="15" fill="url(#pp-logo-g)" />
        <path d="M21 47.5v-31h11.5a10.5 10.5 0 0 1 0 21H28" stroke="#fff" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        <path d="M30 42.5l7.5 7.5 13-15" stroke="#3CCF8E" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </svg>
      {!small && <span className="text-[15px] font-semibold tracking-tight">Patch<span className="text-accent">Pilot</span></span>}
    </div>
  );
}

function NavItem({ to, icon, children }: { to: string; icon: ReactNode; children: ReactNode }) {
  return (
    <NavLink
      to={to}
      end={to === "/"}
      className={({ isActive }) =>
        cx("flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors", isActive ? "bg-panel-2 font-medium text-fg" : "text-muted hover:bg-panel-2/60 hover:text-fg")
      }
    >
      {icon}
      <span className="max-md:hidden">{children}</span>
    </NavLink>
  );
}

function HostSwitcher() {
  const { hosts, host, setHostId } = useSession();
  const nav = useNavigate();
  if (!hosts.length) return null;
  return (
    <label className="relative mb-4 block max-md:hidden">
      <span className="mb-1 block px-1 text-[11px] font-medium uppercase tracking-wide text-muted">Host</span>
      <div className="relative">
        <span className={cx("absolute left-3 top-1/2 size-2 -translate-y-1/2 rounded-full", host?.online ? "bg-ok" : "bg-muted")} />
        <select
          className="h-9 w-full appearance-none rounded-lg border border-line bg-panel-2 pl-7 pr-8 text-sm outline-none focus:border-accent"
          value={host?.id}
          onChange={(e) => {
            setHostId(Number(e.target.value));
            nav("/");
          }}
        >
          {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}{h.online ? "" : " (offline)"}</option>)}
        </select>
        <ChevronsUpDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
      </div>
    </label>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const { me } = useSession();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [loc.pathname]);
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-16 shrink-0 flex-col border-r border-line bg-panel px-2 py-4 md:w-56 md:px-3">
        <div className="mb-6 px-1"><span className="md:hidden"><Logo small /></span><span className="max-md:hidden"><Logo /></span></div>
        <HostSwitcher />
        <nav className="flex flex-1 flex-col gap-1">
          <NavItem to="/" icon={<LayoutGrid className="size-4" />}>Containers</NavItem>
          <NavItem to="/history" icon={<HistoryIcon className="size-4" />}>History</NavItem>
          <NavItem to="/hosts" icon={<Server className="size-4" />}>Hosts</NavItem>
          <NavItem to="/settings" icon={<SettingsIcon className="size-4" />}>Settings</NavItem>
        </nav>
        <div className="space-y-1 border-t border-line pt-3">
          <a href="/docs/" className="flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-xs text-muted hover:text-fg max-md:hidden">Docs ↗</a>
          {me.authRequired && (
            <button onClick={() => api.logout().then(() => location.reload())} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted hover:text-fg">
              <LogOut className="size-4" /> <span className="max-md:hidden truncate">{me.account?.email ?? "Sign out"}</span>
            </button>
          )}
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-4 py-6 md:px-8">{children}</main>
    </div>
  );
}

function Login({ me, onDone }: { me: MeResponse; onDone: () => void }) {
  const managed = me.mode === "managed";
  // Self-hosted first run: the only option is creating the admin account.
  const firstRun = !managed && me.signupOpen;
  const [mode, setMode] = useState<"login" | "signup">(firstRun || (me.signupOpen && new URLSearchParams(location.search).has("signup")) ? "signup" : "login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form
        className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-panel p-6"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr("");
          try {
            if (mode === "signup") await api.signup(email, pw, name || undefined);
            else await api.login(pw, email);
            onDone();
          } catch (x) {
            setErr((x as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <a href="/"><Logo /></a>
        <p className="text-sm text-muted">
          {firstRun
            ? "Welcome! Create the admin account for this PatchPilot. You'll add your Gemini key in Settings next."
            : mode === "signup" ? "Create your PatchPilot account. You'll bring your own Gemini key." : "Sign in to PatchPilot."}
        </p>
        {mode === "signup" && <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" autoComplete="name" />}
        {<input autoFocus type="email" required className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" autoComplete="email" />}
        <input type="password" required minLength={mode === "signup" ? 10 : undefined} className={inputCls} value={pw} onChange={(e) => setPw(e.target.value)}
          placeholder={mode === "signup" ? "Password (10+ characters)" : "Password"} autoComplete={mode === "signup" ? "new-password" : "current-password"} />
        {err && <p className="text-sm text-bad">{err}</p>}
        <Button variant="primary" className="w-full" loading={busy}>{firstRun ? "Create admin account" : mode === "signup" ? "Create account" : "Sign in"}</Button>
        {managed && me.signupOpen && (
          <p className="text-center text-sm text-muted">
            {mode === "login" ? "New here? " : "Have an account? "}
            <button type="button" className="text-accent hover:underline" onClick={() => setMode(mode === "login" ? "signup" : "login")}>
              {mode === "login" ? "Create an account" : "Sign in"}
            </button>
          </p>
        )}
      </form>
    </div>
  );
}

function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const load = () => api.me().then(setMe).catch(() => setMe(null));
  useEffect(() => {
    void load();
    const h = () => void load();
    window.addEventListener("pp:unauthorized", h);
    return () => window.removeEventListener("pp:unauthorized", h);
  }, []);
  if (!me) return null;
  if (!me.account) return <Login me={me} onDone={load} />;
  return (
    <SessionProvider me={me}>
      <BrowserRouter basename="/app">
        <Shell>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/plans/:id" element={<PlanPage />} />
            <Route path="/runs/:id" element={<RunPage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/hosts" element={<HostsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
          </Routes>
        </Shell>
      </BrowserRouter>
    </SessionProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
