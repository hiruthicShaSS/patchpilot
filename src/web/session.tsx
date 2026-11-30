import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type HostInfo, type MeResponse } from "./api";

interface Session {
  me: MeResponse;
  hosts: HostInfo[];
  host: HostInfo | null;
  setHostId: (id: number) => void;
  refresh: () => Promise<void>;
}

const Ctx = createContext<Session | null>(null);
const KEY = "pp.host";

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("SessionProvider missing");
  return s;
}

function storedHost(): number | null {
  try {
    const v = localStorage.getItem(KEY);
    return v ? Number(v) : null;
  } catch {
    return null;
  }
}

export function SessionProvider({ me: initial, children }: { me: MeResponse; children: ReactNode }) {
  const [me, setMe] = useState(initial);
  const [hostId, setHost] = useState<number | null>(storedHost());
  const refresh = useCallback(async () => setMe(await api.me()), []);
  useEffect(() => {
    const t = setInterval(() => void refresh().catch(() => {}), 20000);
    return () => clearInterval(t);
  }, [refresh]);
  const host = me.hosts.find((h) => h.id === hostId) ?? me.hosts[0] ?? null;
  const setHostId = (id: number) => {
    setHost(id);
    try {
      localStorage.setItem(KEY, String(id));
    } catch {
      /* private mode */
    }
  };
  return <Ctx.Provider value={{ me, hosts: me.hosts, host, setHostId, refresh }}>{children}</Ctx.Provider>;
}
