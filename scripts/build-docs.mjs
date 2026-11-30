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

const logo = `<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="var(--accent)"/><path d="M9 17l5 5 9-11" stroke="var(--accent-fg)" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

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
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%236366f1'/><path d='M9 17l5 5 9-11' stroke='white' stroke-width='3.2' fill='none' stroke-linecap='round' stroke-linejoin='round'/></svg>" />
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
