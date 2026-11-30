import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { History as HistoryIcon, LayoutGrid, LogOut, Settings as SettingsIcon } from "lucide-react";
import "./index.css";
import { api } from "./api";
import { Button, cx, inputCls } from "./ui";
import { Dashboard } from "./pages/Dashboard";
import { PlanPage } from "./pages/Plan";
import { RunPage } from "./pages/Run";
import { HistoryPage } from "./pages/History";
import { SettingsPage } from "./pages/Settings";

function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <svg viewBox="0 0 32 32" className="size-7" aria-hidden>
        <rect width="32" height="32" rx="8" className="fill-accent" />
        <path d="M9 17l5 5 9-11" className="stroke-accent-fg" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight">PatchPilot</span>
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

function Shell({ children, authRequired }: { children: ReactNode; authRequired: boolean }) {
  const loc = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [loc.pathname]);
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-16 shrink-0 flex-col border-r border-line bg-panel px-2 py-4 md:w-56 md:px-3">
        <div className="mb-6 px-1 max-md:[&_span]:hidden"><Logo /></div>
        <nav className="flex flex-1 flex-col gap-1">
          <NavItem to="/" icon={<LayoutGrid className="size-4" />}>Containers</NavItem>
          <NavItem to="/history" icon={<HistoryIcon className="size-4" />}>History</NavItem>
          <NavItem to="/settings" icon={<SettingsIcon className="size-4" />}>Settings</NavItem>
        </nav>
        {authRequired && (
          <button onClick={() => api.logout().then(() => location.reload())} className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted hover:text-fg">
            <LogOut className="size-4" /> <span className="max-md:hidden">Sign out</span>
          </button>
        )}
      </aside>
      <main className="min-w-0 flex-1 px-4 py-6 md:px-8">{children}</main>
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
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
            await api.login(pw);
            onDone();
          } catch (x) {
            setErr((x as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Logo />
        <p className="text-sm text-muted">Enter the password set in PATCHPILOT_PASSWORD.</p>
        <input autoFocus type="password" className={inputCls} value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Password" />
        {err && <p className="text-sm text-bad">{err}</p>}
        <Button variant="primary" className="w-full" loading={busy}>Sign in</Button>
      </form>
    </div>
  );
}

function App() {
  const [auth, setAuth] = useState<{ required: boolean; authenticated: boolean } | null>(null);
  const check = () => api.auth().then(setAuth).catch(() => setAuth({ required: false, authenticated: true }));
  useEffect(() => {
    void check();
    const h = () => setAuth((a) => (a ? { ...a, authenticated: false } : a));
    window.addEventListener("pp:unauthorized", h);
    return () => window.removeEventListener("pp:unauthorized", h);
  }, []);
  if (!auth) return null;
  if (auth.required && !auth.authenticated) return <Login onDone={check} />;
  return (
    <BrowserRouter>
      <Shell authRequired={auth.required}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/plans/:id" element={<PlanPage />} />
          <Route path="/runs/:id" element={<RunPage />} />
          <Route path="/history" element={<HistoryPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </Shell>
    </BrowserRouter>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
