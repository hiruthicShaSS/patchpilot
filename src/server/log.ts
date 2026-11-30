/** Tiny logger that scrubs anything that looks like a credential before printing. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]"], // Google API keys
  [/gh[pousr]_[0-9A-Za-z]{20,}/g, "[redacted]"], // GitHub tokens
  [/(Bearer\s+)[\w.~+/-]+=*/g, "$1[redacted]"],
  [/(x-goog-api-key|authorization|password|passwd|token|secret|api_key|apikey)(["']?\s*[:=]\s*["']?)(?!Bearer\s|\[redacted|[+\-$])([^\s"',}]+)/gi, "$1$2[redacted]"],
  [/(\w+:\/\/[^:/\s]+:)[^@\s]+@/g, "$1[redacted]@"], // credentials in URLs (smtp://user:pass@host)
];

export function redact(s: string): string {
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

function fmt(level: string, msg: string, extra?: unknown) {
  const tail = extra === undefined ? "" : " " + (extra instanceof Error ? extra.message : JSON.stringify(extra));
  return redact(`${new Date().toISOString()} ${level} ${msg}${tail}`);
}

export const log = {
  info: (msg: string, extra?: unknown) => console.log(fmt("INFO", msg, extra)),
  warn: (msg: string, extra?: unknown) => console.warn(fmt("WARN", msg, extra)),
  error: (msg: string, extra?: unknown) => console.error(fmt("ERROR", msg, extra)),
};
