import YAML from "yaml";
import type { Host } from "../host/host.js";
import type { ContainerInfo, MountInfo, StatefulKind } from "../shared/types.js";
import { parseImageRef, displayRepo } from "../registry/ref.js";
import { log } from "../log.js";

const L = {
  project: "com.docker.compose.project",
  service: "com.docker.compose.service",
  workingDir: "com.docker.compose.project.working_dir",
  configFiles: "com.docker.compose.project.config_files",
  dependsOn: "com.docker.compose.depends_on",
  ociSource: "org.opencontainers.image.source",
  ociVersion: "org.opencontainers.image.version",
  ociUrl: "org.opencontainers.image.url",
  ociDocs: "org.opencontainers.image.documentation",
};

const DB_PATTERNS: Array<[RegExp, StatefulKind]> = [
  [/(^|\/)(postgres|postgis|timescaledb[\w-]*|pgvector|pgvecto-rs|postgresql)$/i, "postgres"],
  [/(^|\/)(mariadb)$/i, "mariadb"],
  [/(^|\/)(mysql|percona[\w-]*)$/i, "mysql"],
  [/(^|\/)(mongo|mongodb)$/i, "mongo"],
  [/(^|\/)(redis|valkey|keydb|redis-stack[\w-]*)$/i, "redis"],
];

/** Mount destinations that never hold application data. */
const NON_DATA_DEST = /^(\/var\/run\/docker\.sock|\/etc\/localtime|\/etc\/timezone|\/run\/|\/dev\/|\/sys\/|\/proc\/)/;

export function classifyStateful(repository: string, mounts: MountInfo[]): ContainerInfo["stateful"] {
  const reasons: string[] = [];
  for (const [re, kind] of DB_PATTERNS) {
    if (re.test(repository)) {
      reasons.push(`image ${repository} is a ${kind} database`);
      return { kind, reasons };
    }
  }
  const dataMounts = mounts.filter((m) => m.rw && (m.type === "volume" || m.type === "bind") && !NON_DATA_DEST.test(m.destination));
  const volumes = dataMounts.filter((m) => m.type === "volume");
  if (volumes.length) {
    reasons.push(`writes to volume${volumes.length > 1 ? "s" : ""} ${volumes.map((v) => v.name ?? v.destination).join(", ")}`);
    return { kind: "volume", reasons };
  }
  const dataBinds = dataMounts.filter((m) => /data|db|storage|conf|work|var\/lib|uploads|media|state/i.test(m.destination));
  if (dataBinds.length) {
    reasons.push(`writes to bind mount${dataBinds.length > 1 ? "s" : ""} ${dataBinds.map((m) => m.destination).join(", ")}`);
    return { kind: "volume", reasons };
  }
  return { kind: null, reasons };
}

interface ComposeServiceDef {
  image?: string;
  depends_on?: string[] | Record<string, unknown>;
}

async function loadComposeDeps(host: Host, files: string[]): Promise<Record<string, string[]>> {
  const deps: Record<string, string[]> = {};
  for (const f of files) {
    try {
      const doc = YAML.parse(await host.readFile(f), { logLevel: "error" }) as { services?: Record<string, ComposeServiceDef> } | null;
      for (const [name, svc] of Object.entries(doc?.services ?? {})) {
        const d = svc?.depends_on;
        const list = Array.isArray(d) ? d : d && typeof d === "object" ? Object.keys(d) : [];
        deps[name] = [...new Set([...(deps[name] ?? []), ...list])];
      }
    } catch (e) {
      log.warn(`Could not read compose file ${f}`, e);
    }
  }
  return deps;
}

/** Glob-ish matcher for exclude patterns: `vaultwarden*`, `*-caddy`, `exact-name`. */
export function matchesAny(value: string | undefined, patterns: string[]): boolean {
  if (!value) return false;
  const glob = (p: string) => new RegExp("^" + p.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");
  return patterns.some((p) => glob(p).test(value));
}

/**
 * List every container on the host with everything the planner needs to know about it.
 * Containers whose name or compose project matches `exclude`, or that carry the label
 * `patchpilot.ignore=true`, are skipped before they are inspected — PatchPilot never reads them.
 */
export async function discover(host: Host, exclude: string[] = []): Promise<ContainerInfo[]> {
  const ps = await host.run(["docker", "ps", "-a", "--no-trunc", "--format",
    '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "patchpilot.ignore"}}'], { timeoutMs: 30000 });
  if (ps.code !== 0) throw new Error(`docker ps failed: ${ps.stderr.trim() || ps.stdout.trim()}`);
  const ids = ps.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.split("\t"))
    .filter(([, name, project, ignore]) => ignore !== "true" && !matchesAny(name, exclude) && !matchesAny(project, exclude))
    .map(([id]) => id!);
  if (!ids.length) return [];

  const inspected: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const r = await host.run(["docker", "inspect", ...ids.slice(i, i + 100)], { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`docker inspect failed: ${r.stderr.trim()}`);
    inspected.push(...JSON.parse(r.stdout));
  }

  const imageIds = [...new Set(inspected.map((c) => c.Image as string))];
  const images = new Map<string, any>();
  for (let i = 0; i < imageIds.length; i += 100) {
    // `docker image inspect` fails as a whole if one image vanished; fall back to one-by-one.
    const batch = imageIds.slice(i, i + 100);
    const r = await host.run(["docker", "image", "inspect", ...batch], { timeoutMs: 60000 });
    if (r.code === 0) for (const img of JSON.parse(r.stdout)) images.set(img.Id, img);
    else
      for (const id of batch) {
        const one = await host.run(["docker", "image", "inspect", id]);
        if (one.code === 0) images.set(id, JSON.parse(one.stdout)[0]);
      }
  }

  // depends_on per compose project, read from the compose files when the label is absent (compose v1).
  const projectFiles = new Map<string, string[]>();
  for (const c of inspected) {
    const labels = c.Config?.Labels ?? {};
    const proj = labels[L.project];
    const files = (labels[L.configFiles] as string | undefined)?.split(",").filter(Boolean) ?? [];
    if (proj && files.length && !projectFiles.has(proj)) projectFiles.set(proj, files);
  }
  const projectDeps = new Map<string, Record<string, string[]>>();
  for (const [proj, files] of projectFiles) projectDeps.set(proj, await loadComposeDeps(host, files));

  return inspected.map((c) => toContainerInfo(c, images.get(c.Image), projectDeps));
}

export function toContainerInfo(c: any, img: any, projectDeps: Map<string, Record<string, string[]>>): ContainerInfo {
  const labels: Record<string, string> = c.Config?.Labels ?? {};
  const imgLabels: Record<string, string> = img?.Config?.Labels ?? {};
  const image: string = c.Config?.Image ?? img?.RepoTags?.[0] ?? c.Image;
  const ref = parseImageRef(image.startsWith("sha256:") ? "unknown" : image);
  const mounts: MountInfo[] = (c.Mounts ?? []).map((m: any) => ({
    type: m.Type, name: m.Name || undefined, source: m.Source, destination: m.Destination, rw: Boolean(m.RW),
  }));
  const project = labels[L.project];
  const service = labels[L.service];
  let dependsOn: string[] = [];
  const depLabel = labels[L.dependsOn];
  if (depLabel) dependsOn = depLabel.split(",").map((s) => s.split(":")[0]!).filter(Boolean);
  else if (project && service) dependsOn = projectDeps.get(project)?.[service] ?? [];
  const env: string[] = c.Config?.Env ?? [];
  const ports: string[] = [];
  for (const [cport, bindings] of Object.entries<any>(c.NetworkSettings?.Ports ?? {})) {
    for (const b of bindings ?? []) ports.push(`${b.HostIp && b.HostIp !== "0.0.0.0" ? b.HostIp + ":" : ""}${b.HostPort}->${cport}`);
  }
  return {
    id: c.Id,
    name: String(c.Name ?? "").replace(/^\//, ""),
    image,
    imageId: c.Image,
    repoDigests: img?.RepoDigests ?? [],
    registry: ref.registry,
    repository: displayRepo(ref),
    tag: ref.tag || (ref.digest ? "@" + ref.digest.slice(7, 19) : "latest"),
    state: c.State?.Status ?? "unknown",
    status: c.State?.Status === "running" ? `Up since ${c.State.StartedAt}` : `${c.State?.Status} (exit ${c.State?.ExitCode})`,
    health: c.State?.Health?.Status,
    created: c.Created,
    project,
    service,
    workingDir: labels[L.workingDir],
    configFiles: labels[L.configFiles]?.split(",").filter(Boolean) ?? [],
    mounts,
    // Only the NAME before "=" — values never leave this function.
    envNames: env.map((e) => e.split("=")[0]!).filter(Boolean),
    networks: Object.keys(c.NetworkSettings?.Networks ?? {}),
    dependsOn,
    ports,
    stateful: classifyStateful(displayRepo(ref), mounts),
    ociSource: imgLabels[L.ociSource] || imgLabels[L.ociUrl] || undefined,
    ociVersion: imgLabels[L.ociVersion] || undefined,
    ociDocs: imgLabels[L.ociDocs] || (imgLabels[L.ociUrl] && !/github\.com/.test(imgLabels[L.ociUrl]!) ? imgLabels[L.ociUrl] : undefined),
    autoPolicy: ["off", "digest", "patch", "minor"].includes(labels["patchpilot.auto"] ?? "") ? (labels["patchpilot.auto"] as ContainerInfo["autoPolicy"]) : undefined,
  };
}
