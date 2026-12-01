// Builds site/docs/*.html from site/docs-src/*.html fragments with a shared layout.
// Each fragment starts with a front-matter comment: <!-- title: …; lede: … -->
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const src = path.join(root, "site", "docs-src");
const out = path.join(root, "site", "docs");

const NAV = [
  ["Start", [["index", "Getting started"], ["managed", "Managed: connect a host"], ["self-hosting", "Self-hosting"]]],
  ["Concepts", [["how-it-works", "How a plan is made"], ["safety", "Safety model"], ["memory", "Preferences & memory"]]],
  ["Reference", [["agent", "Agent"], ["configuration", "Configuration"], ["faq", "FAQ & troubleshooting"]]],
];
const order = NAV.flatMap(([, items]) => items);

const logo = `<svg viewBox="0 0 64 64"><defs><linearGradient id="ppg3" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6C6CF0"/><stop offset="1" stop-color="#4B3FD1"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#ppg3)"/><path d="M21 47.5v-31h11.5a10.5 10.5 0 0 1 0 21H28" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M30 42.5l7.5 7.5 13-15" stroke="#3CCF8E" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`;

fs.mkdirSync(out, { recursive: true });
for (const [i, [slug, label]] of order.entries()) {
  const raw = fs.readFileSync(path.join(src, `${slug}.html`), "utf8");
  const meta = /<!--\s*title:\s*(.*?);\s*lede:\s*(.*?)\s*-->/s.exec(raw);
  const title = meta?.[1] ?? label;
  const lede = meta?.[2] ?? "";
  const body = raw.replace(/<!--[\s\S]*?-->/, "").trim();
  const aside = NAV.map(([h, items]) => `<h4>${h}</h4>${items.map(([s, l]) => `<a href="/docs/${s === "index" ? "" : s + ".html"}"${s === slug ? ' class="active"' : ""}>${l}</a>`).join("")}`).join("");
  const prev = order[i - 1];
  const next = order[i + 1];
  const link = (p) => `/docs/${p[0] === "index" ? "" : p[0] + ".html"}`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <title>${title} · PatchPilot docs</title>
  <meta name="description" content="${lede.replace(/"/g, "&quot;")}" />
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='%236C6CF0'/><stop offset='1' stop-color='%234B3FD1'/></linearGradient></defs><rect width='64' height='64' rx='15' fill='url(%23g)'/><path d='M21 47.5v-31h11.5a10.5 10.5 0 0 1 0 21H28' stroke='white' stroke-width='7' stroke-linecap='round' stroke-linejoin='round' fill='none'/><path d='M30 42.5l7.5 7.5 13-15' stroke='%233CCF8E' stroke-width='5.5' stroke-linecap='round' stroke-linejoin='round' fill='none'/></svg>" />
  <link rel="stylesheet" href="/assets/site.css" />
</head>
<body>
  <nav class="nav"><div class="wrap">
    <a class="brand" href="/">${logo}PatchPilot</a>
    <div class="links"><a href="/docs/">Docs</a><a class="hide-sm" href="/docs/safety.html">Safety</a><a class="btn sm" href="/app/">Open app</a></div>
  </div></nav>
  <div class="docs">
    <aside>${aside}</aside>
    <article>
      <h1>${title}</h1>
      <p class="lede">${lede}</p>
${body}
      <div class="next">${prev ? `<a href="${link(prev)}">← ${prev[1]}</a>` : "<span></span>"}${next ? `<a href="${link(next)}">${next[1]} →</a>` : "<span></span>"}</div>
    </article>
  </div>
</body>
</html>
`;
  fs.writeFileSync(path.join(out, `${slug}.html`), html);
}
console.log(`built ${order.length} docs pages`);
