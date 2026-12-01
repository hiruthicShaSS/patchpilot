import { getSetting, setSetting } from "./db.js";
import { log } from "./log.js";

/**
 * USD exchange rates for showing AI cost in the user's currency. Fetched from a free public API
 * (no key, no user data sent) and cached for 12 hours; stale rates are used if a refresh fails.
 */
export interface Rates {
  base: "USD";
  rates: Record<string, number>;
  fetchedAt: string;
  source: string;
}

const KEY = "fx_rates";
const TTL_MS = 12 * 3600_000;
let inflight: Promise<Rates> | null = null;

function cached(): Rates | null {
  const raw = getSetting(KEY);
  return raw ? (JSON.parse(raw) as Rates) : null;
}

async function fetchRates(): Promise<Rates> {
  const sources: Array<[string, (b: any) => Record<string, number> | undefined]> = [
    ["https://open.er-api.com/v6/latest/USD", (b) => (b.result === "success" ? b.rates : undefined)],
    ["https://api.frankfurter.dev/v1/latest?base=USD", (b) => (b.rates ? { USD: 1, ...b.rates } : undefined)],
  ];
  for (const [url, pick] of sources) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
      if (!res.ok) continue;
      const rates = pick(await res.json());
      if (rates && typeof rates.INR === "number") return { base: "USD", rates, fetchedAt: new Date().toISOString(), source: new URL(url).hostname };
    } catch (e) {
      log.warn(`Exchange rates from ${url} failed`, e);
    }
  }
  throw new Error("No exchange-rate source reachable");
}

export async function getRates(): Promise<Rates> {
  const c = cached();
  if (c && Date.now() - Date.parse(c.fetchedAt) < TTL_MS) return c;
  inflight ??= fetchRates()
    .then((r) => {
      setSetting(KEY, JSON.stringify(r));
      return r;
    })
    .catch((e) => {
      if (c) return c; // stale beats nothing
      log.warn("No exchange rates available; showing USD", e);
      return { base: "USD" as const, rates: { USD: 1 }, fetchedAt: new Date(0).toISOString(), source: "none" };
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
