import { useEffect, useState } from "react";
import { Coins } from "lucide-react";
import { api } from "./api";
import type { UsageSummary } from "./api";
import { Badge, cx } from "./ui";

/** Region → currency for a sensible default when the user hasn't picked one. */
const REGION_CURRENCY: Record<string, string> = {
  IN: "INR", US: "USD", GB: "GBP", CA: "CAD", AU: "AUD", NZ: "NZD", SG: "SGD", JP: "JPY", CN: "CNY", HK: "HKD", KR: "KRW",
  CH: "CHF", SE: "SEK", NO: "NOK", DK: "DKK", PL: "PLN", CZ: "CZK", BR: "BRL", MX: "MXN", ZA: "ZAR", AE: "AED", SA: "SAR",
  ID: "IDR", MY: "MYR", TH: "THB", PH: "PHP", VN: "VND", TR: "TRY", IL: "ILS", NG: "NGN", KE: "KES", PK: "PKR", BD: "BDT", LK: "LKR",
  DE: "EUR", FR: "EUR", ES: "EUR", IT: "EUR", NL: "EUR", BE: "EUR", AT: "EUR", IE: "EUR", PT: "EUR", FI: "EUR", GR: "EUR",
};

export function localeCurrency(): string {
  try {
    const loc = new Intl.Locale(navigator.language).maximize();
    return REGION_CURRENCY[loc.region ?? ""] ?? "USD";
  } catch {
    return "USD";
  }
}

export const CURRENCIES = ["USD", "EUR", "GBP", "INR", "JPY", "CAD", "AUD", "SGD", "CHF", "CNY", "SEK", "NOK", "DKK", "PLN", "BRL", "MXN", "ZAR", "AED", "NZD", "HKD", "KRW", "IDR", "MYR", "THB", "PHP", "TRY", "ILS", "PKR", "BDT", "LKR", "NGN", "KES", "VND", "SAR", "CZK"];

let cache: { currency: string; rate: number } | null = null;
let loading: Promise<{ currency: string; rate: number }> | null = null;

async function load() {
  const [settings, rates] = await Promise.all([api.settings(), api.rates().catch(() => ({ rates: { USD: 1 } as Record<string, number> }))]);
  const want = settings.currency || localeCurrency();
  const rate = rates.rates[want];
  cache = rate ? { currency: want, rate } : { currency: "USD", rate: 1 };
  return cache;
}

/** Call after the currency setting changes. */
export function resetMoney() {
  cache = null;
  loading = null;
}

export function formatMoney(usd: number, m: { currency: string; rate: number }): string {
  const v = usd * m.rate;
  // Tiny amounts keep two significant digits so they don't all round to "0.00".
  const digits = v === 0 ? 2 : v < 0.01 ? 4 : v < 1 ? 3 : 2;
  try {
    return new Intl.NumberFormat(navigator.language, { style: "currency", currency: m.currency, maximumFractionDigits: digits, minimumFractionDigits: Math.min(2, digits) }).format(v);
  } catch {
    return `${m.currency} ${v.toFixed(digits)}`;
  }
}

/** `fmt(usd)` in the user's currency (falls back to USD until rates load). */
export function useMoney() {
  const [m, setM] = useState(cache);
  useEffect(() => {
    if (cache) return;
    loading ??= load();
    loading.then(setM).catch(() => setM({ currency: "USD", rate: 1 }));
  }, []);
  const cur = m ?? { currency: "USD", rate: 1 };
  return { fmt: (usd: number) => formatMoney(usd, cur), currency: cur.currency };
}

export const compactTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

const PURPOSE: Record<string, string> = {
  plan: "Writing the plan", review: "Second-opinion review", revise: "Revising after review", research: "Web search for official notes",
  diagnosis: "Diagnosing a failure", learning: "Learning for next time", test: "Key test",
};

/** Small "AI · ₹3.10 · 41k tokens" badge; click for the breakdown by purpose. */
export function AiCostBadge({ usage, label = "AI" }: { usage?: UsageSummary; label?: string }) {
  const { fmt } = useMoney();
  const [open, setOpen] = useState(false);
  if (!usage) return null;
  if (!usage.calls) return <Badge tone="muted" icon={<Coins className="size-3" />}>{label}: no AI calls</Badge>;
  return (
    <span className="relative inline-block">
      <button onClick={() => setOpen(!open)} title="AI tokens and cost (Google list prices)">
        <Badge tone="info" icon={<Coins className="size-3" />}>{label} {fmt(usage.costUsd)} · {compactTokens(usage.tokens)} tokens</Badge>
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-2 w-80 rounded-lg border border-line bg-panel p-3 text-xs shadow-xl" onMouseLeave={() => setOpen(false)}>
          <UsageBreakdown usage={usage} />
        </div>
      )}
    </span>
  );
}

export function UsageBreakdown({ usage, className }: { usage: UsageSummary; className?: string }) {
  const { fmt } = useMoney();
  return (
    <div className={cx("space-y-2", className)}>
      <table className="w-full">
        <tbody>
          {usage.byPurpose.map((p) => (
            <tr key={p.purpose}>
              <td className="py-0.5 pr-2">{PURPOSE[p.purpose] ?? p.purpose}{p.calls > 1 && <span className="text-muted"> ×{p.calls}</span>}</td>
              <td className="py-0.5 pr-2 text-right tabular-nums text-muted">{compactTokens(p.tokens)}</td>
              <td className="py-0.5 text-right tabular-nums">{fmt(p.costUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-line pt-2 text-muted">
        <span>input {compactTokens(usage.promptTokens)}</span>
        {usage.cachedTokens > 0 && <span className="text-ok">cached {compactTokens(usage.cachedTokens)} (90% off)</span>}
        <span>output {compactTokens(usage.outputTokens)}</span>
        <span>thinking {compactTokens(usage.thinkingTokens)}</span>
        {usage.searchQueries > 0 && <span>{usage.searchQueries} web searches</span>}
      </div>
      {usage.unpriced > 0 && <p className="text-warn">{usage.unpriced} call(s) used a model without a known price; not included.</p>}
      <p className="text-muted">Google list prices. Free-tier usage costs nothing, so your bill may be lower.</p>
    </div>
  );
}
