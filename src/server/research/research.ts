import type { ContainerInfo, EvidenceSource } from "../shared/types.js";
import { getResearch, putResearch } from "../db.js";
import { config } from "../config.js";
import { parseImageRef, isDockerHub } from "../registry/ref.js";
import { compareNums, inRange, parseTag } from "../versions/semver.js";
import { log } from "../log.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Release-note locations for popular images that don't carry an OCI source label. */
const KNOWN_REPOS: Record<string, string> = {
  redis: "redis/redis",
  valkey: "valkey-io/valkey",
  "valkey/valkey": "valkey-io/valkey",
  traefik: "traefik/traefik",
  caddy: "caddyserver/caddy",
  "grafana/grafana": "grafana/grafana",
  "grafana/grafana-oss": "grafana/grafana",
  "prom/prometheus": "prometheus/prometheus",
  "portainer/portainer-ce": "portainer/portainer",
  "nextcloud": "nextcloud/server",
  "vaultwarden/server": "dani-garcia/vaultwarden",
  "louislam/uptime-kuma": "louislam/uptime-kuma",
  "n8nio/n8n": "n8n-io/n8n",
  "jellyfin/jellyfin": "jellyfin/jellyfin",
  "gitea/gitea": "go-gitea/gitea",
  "minio/minio": "minio/minio",
  "pihole/pihole": "pi-hole/docker-pi-hole",
  "containrrr/watchtower": "containrrr/watchtower",
  "crazymax/diun": "crazy-max/diun",
  "gitlab/gitlab-runner": "gitlabhq/gitlab-runner",
  mongo: "mongodb/mongo",
  "cloudflare/cloudflared": "cloudflare/cloudflared",
  "adguard/adguardhome": "AdguardTeam/AdGuardHome",
  "homeassistant/home-assistant": "home-assistant/core",
  "ghcr.io/home-assistant/home-assistant": "home-assistant/core",
  "ghcr.io/immich-app/immich-server": "immich-app/immich",
  "ghcr.io/paperless-ngx/paperless-ngx": "paperless-ngx/paperless-ngx",
};

const MAX_SOURCE_CHARS = 8000;
const MAX_TOTAL_CHARS = 60000;

export function githubRepoFrom(url?: string): string | null {
  if (!url) return null;
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/i.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Keep the lines that matter for upgrades when a release body is too long. */
export function condense(text: string, max = MAX_SOURCE_CHARS): string {
  if (text.length <= max) return text;
  const important = /breaking|deprecat|remov|migrat|require|must|warning|important|upgrade|environment|env var|config|renam|drop|no longer|security|cve|default/i;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (/^#{1,4}\s/.test(l) || important.test(l)) {
      kept.push(l);
      size += l.length + 1;
      if (size > max) break;
    }
  }
  return kept.join("\n").slice(0, max) + "\n[…condensed: only headings and upgrade-relevant lines kept]";
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<header[\s\S]*?<\/header>|<footer[\s\S]*?<\/footer>/gi, "")
    .replace(/<\/(p|div|li|h\d|tr|pre)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class Researcher {
  constructor(private fetchImpl: FetchLike = (u, i) => fetch(u, i)) {}

  private async get(url: string, headers: Record<string, string> = {}): Promise<Response | null> {
    try {
      const res = await this.fetchImpl(url, { headers: { "User-Agent": "PatchPilot", ...headers }, signal: AbortSignal.timeout(15000) });
      return res.ok ? res : null;
    } catch (e) {
      log.warn(`research fetch failed: ${url}`, e);
      return null;
    }
  }

  private gh(path: string) {
    const h: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (config.githubToken) h.Authorization = `Bearer ${config.githubToken}`;
    return this.get(`https://api.github.com${path}`, h);
  }

  /** Work out which GitHub repo publishes this image's releases. */
  async resolveRepo(c: Pick<ContainerInfo, "image" | "repository" | "registry" | "ociSource">, hubDescription?: string): Promise<string | null> {
    const fromLabel = githubRepoFrom(c.ociSource);
    if (fromLabel) return fromLabel;
    const known = KNOWN_REPOS[c.repository] ?? KNOWN_REPOS[c.repository.split("/").pop()!];
    if (known) return known;
    if (c.registry === "ghcr.io") {
      const [owner, name] = c.repository.replace(/^ghcr\.io\//, "").split("/");
      if (owner && name) return `${owner}/${name}`;
    }
    if (hubDescription) {
      const repos = [...hubDescription.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)/gi)]
        .map((m) => `${m[1]}/${m[2]!.replace(/\.git$/, "")}`)
        .filter((r) => !/^(docker-library|docker|moby)\//i.test(r));
      const name = c.repository.split("/").pop()!.toLowerCase();
      return repos.find((r) => r.toLowerCase().includes(name)) ?? repos[0] ?? null;
    }
    return null;
  }

  async dockerHubDescription(image: string): Promise<EvidenceSource | null> {
    const ref = parseImageRef(image);
    if (!isDockerHub(ref)) return null;
    const res = await this.get(`https://hub.docker.com/v2/repositories/${ref.repository}/`);
    if (!res) return null;
    const body = (await res.json()) as { full_description?: string; description?: string };
    const text = body.full_description || body.description;
    if (!text) return null;
    const repoPath = ref.repository.replace(/^library\//, "_/");
    return { kind: "dockerhub", title: `Docker Hub: ${ref.repository.replace(/^library\//, "")}`, url: `https://hub.docker.com/r/${repoPath}`, text: condense(text, 6000) };
  }

  async githubReleases(repo: string, from: string, to: string, floatingTag?: string): Promise<EvidenceSource[]> {
    const out: EvidenceSource[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await this.gh(`/repos/${repo}/releases?per_page=100&page=${page}`);
      if (!res) break;
      const releases = (await res.json()) as Array<{ tag_name: string; name: string; body: string | null; html_url: string; prerelease: boolean; draft: boolean; published_at: string }>;
      if (!releases.length) break;
      for (const r of releases) {
        if (r.draft || r.prerelease) continue;
        const ver = r.tag_name.replace(/^[^\d]*(?=\d)/, "");
        let match = inRange(ver, from, to);
        if (!match && floatingTag) {
          // Digest update on a floating tag such as "16" or "latest": include the newest releases on that line.
          const ft = parseTag(floatingTag);
          const rv = parseTag(ver);
          match = !!rv && (!ft || compareNums(rv.nums.slice(0, ft.nums.length), ft.nums) === 0);
        }
        if (match) out.push({ kind: "github_release", title: `${repo} ${r.tag_name}`, url: r.html_url, text: condense(r.body ?? "(no release notes)") });
      }
      if (floatingTag && out.length >= 3) break;
      const last = releases[releases.length - 1]!.tag_name.replace(/^[^\d]*(?=\d)/, "");
      const lp = parseTag(last);
      const fp = parseTag(from.replace(/^[^\d]*(?=\d)/, ""));
      if (lp && fp && compareNums(lp.nums, fp.nums) <= 0) break; // paged past the running version
    }
    return floatingTag ? out.slice(0, 3) : out.slice(0, 25);
  }

  /** Extract the CHANGELOG section(s) between two versions. */
  async changelog(repo: string, from: string, to: string): Promise<EvidenceSource | null> {
    for (const file of ["CHANGELOG.md", "CHANGES.md", "HISTORY.md", "changelog.md"]) {
      const res = await this.get(`https://raw.githubusercontent.com/${repo}/HEAD/${file}`);
      if (!res) continue;
      const text = await res.text();
      const section = extractChangelogSection(text, from, to);
      if (section) return { kind: "changelog", title: `${repo} ${file}`, url: `https://github.com/${repo}/blob/HEAD/${file}`, text: condense(section, 15000) };
    }
    return null;
  }

  /** PostgreSQL publishes per-version release notes; the official image has no source label. */
  async postgresNotes(from: string, to: string): Promise<EvidenceSource[]> {
    const t = parseTag(to);
    const f = parseTag(from);
    if (!t) return [];
    const out: EvidenceSource[] = [];
    const urls: string[] = [];
    if (f && t.nums[0] !== f.nums[0]) urls.push(`https://www.postgresql.org/docs/release/${t.nums[0]}.0/`, `https://www.postgresql.org/docs/current/upgrading.html`);
    else if (t.nums.length >= 2) {
      // Every minor release between the two (newest first, capped): each may carry "if upgrading from earlier than X" notes.
      const fromMinor = f?.nums[1] ?? 0;
      for (let m = t.nums[1]!; m > fromMinor && urls.length < 8; m--) urls.push(`https://www.postgresql.org/docs/release/${t.nums[0]}.${m}/`);
    }
    const per = urls.length > 2 ? 3500 : 12000;
    for (const u of urls) {
      const res = await this.get(u);
      if (res) out.push({ kind: "changelog", title: `PostgreSQL notes (${u.split("/").filter(Boolean).slice(-1)[0]})`, url: u, text: condense(stripHtml(await res.text()), per) });
    }
    return out;
  }

  /** Gather evidence for one update, cached per (image, from, to). */
  async gather(c: ContainerInfo, from: string, to: string, opts: { force?: boolean } = {}): Promise<EvidenceSource[]> {
    const key = `${c.registry}/${c.repository}`;
    if (!opts.force) {
      const cached = getResearch(key, from, to);
      if (cached) return cached;
    }
    const evidence: EvidenceSource[] = [];
    const hub = await this.dockerHubDescription(c.image);
    const repo = await this.resolveRepo(c, hub?.text);
    const floating = from === to ? from : undefined;
    if (c.ociSource) evidence.push({ kind: "label", title: "Image source label", url: c.ociSource, text: `org.opencontainers.image.source=${c.ociSource}${c.ociVersion ? `\norg.opencontainers.image.version=${c.ociVersion}` : ""}` });
    if (/(^|\/)postgres$/.test(c.repository)) evidence.push(...(await this.postgresNotes(from, to)));
    if (repo) {
      evidence.push(...(await this.githubReleases(repo, from, to, floating)));
      if (!evidence.some((e) => e.kind === "github_release") && !floating) {
        const cl = await this.changelog(repo, from, to);
        if (cl) evidence.push(cl);
      }
    }
    if (hub) evidence.push(hub);
    if (!evidence.some((e) => e.kind === "github_release" || e.kind === "changelog")) {
      evidence.push({ kind: "note", title: "No release notes found", url: "", text: `PatchPilot could not find release notes for ${c.repository} between ${from} and ${to}${repo ? ` (looked in github.com/${repo})` : ""}.` });
    }
    // Enforce a total budget so prompts stay small.
    let total = 0;
    const trimmed = evidence.filter((e) => (total += e.text.length) <= MAX_TOTAL_CHARS || e.kind === "note");
    putResearch(key, from, to, trimmed);
    return trimmed;
  }
}

/**
 * Pull the part of a changelog that lies between `to` (newest, included) and `from` (excluded),
 * based on headings that mention version numbers.
 */
export function extractChangelogSection(text: string, from: string, to: string): string | null {
  const lines = text.split(/\r?\n/);
  const headingVer = (l: string) => {
    if (!/^(#{1,4}\s|\[?v?\d+\.\d+)/.test(l)) return null;
    const m = /v?(\d+\.\d+(?:\.\d+)?)/.exec(l);
    return m ? m[1]! : null;
  };
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const v = headingVer(lines[i]!);
    if (!v) continue;
    if (start < 0 && inRange(v, from, to)) start = i;
    else if (start >= 0 && !inRange(v, from, to)) {
      end = i;
      break;
    }
  }
  if (start < 0) return null;
  return lines.slice(start, end).join("\n").trim() || null;
}
