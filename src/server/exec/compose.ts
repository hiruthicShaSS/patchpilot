import YAML, { isMap, isScalar, isSeq, type Document, type YAMLMap } from "yaml";
import type { Host } from "../host/host.js";
import type { ContainerInfo } from "../shared/types.js";
import { getSettings } from "../settings.js";

const composeCache = new WeakMap<Host, string[]>();

/** Work out how to call compose on this host: `docker compose` (v2 plugin) or `docker-compose` (standalone). */
export async function composeBinary(host: Host): Promise<string[]> {
  const pref = getSettings().composeCommand;
  if (pref === "docker compose") return ["docker", "compose"];
  if (pref === "docker-compose") return ["docker-compose"];
  const cached = composeCache.get(host);
  if (cached) return cached;
  let bin: string[] | null = null;
  try {
    if ((await host.run(["docker", "compose", "version"], { timeoutMs: 15000 })).code === 0) bin = ["docker", "compose"];
  } catch {
    /* not available */
  }
  if (!bin) {
    try {
      if ((await host.run(["docker-compose", "version"], { timeoutMs: 15000 })).code === 0) bin = ["docker-compose"];
    } catch {
      /* not available */
    }
  }
  if (!bin) throw new Error("Neither `docker compose` nor `docker-compose` is available on the Docker host.");
  composeCache.set(host, bin);
  return bin;
}

/** Arguments that select exactly the project a container came from. Works for compose v1 and v2. */
export function projectArgs(c: Pick<ContainerInfo, "project" | "workingDir" | "configFiles">, mapPath: (p: string) => string = (p) => p): string[] {
  if (!c.project) throw new Error("Container is not part of a compose project");
  const args = ["-p", c.project];
  if (c.workingDir) args.push("--project-directory", mapPath(c.workingDir));
  for (const f of c.configFiles) args.push("-f", mapPath(f));
  return args;
}

function servicesMap(doc: Document): YAMLMap | null {
  const s = doc.get("services", true);
  return isMap(s) ? s : null;
}

export function serviceNode(doc: Document, service: string): YAMLMap | null {
  const svc = servicesMap(doc)?.get(service, true);
  return isMap(svc) ? svc : null;
}

export interface ImageEditResult {
  /** New compose text (unchanged if the image is set through a variable). */
  text: string;
  changed: boolean;
  /** When the image is `${VAR}`-driven, the variable to set in .env instead. */
  envVar?: { name: string; value: string };
  oldImage?: string;
}

/**
 * Replace a service's image in-place, preserving formatting, quoting and comments.
 * If the image uses `${VAR}` / `${VAR:-default}`, returns the variable to change in `.env`.
 */
export function editImage(text: string, service: string, newImage: string): ImageEditResult {
  const doc = YAML.parseDocument(text, { logLevel: "error" });
  const svc = serviceNode(doc, service);
  if (!svc) return { text, changed: false };
  const node = svc.get("image", true);
  if (!isScalar(node) || !node.range) return { text, changed: false };
  const old = String(node.value);
  const whole = /^\$\{(\w+)(?::?-[^}]*)?\}$/.exec(old);
  if (whole) return { text, changed: false, envVar: { name: whole[1]!, value: newImage }, oldImage: old };
  const tagVar = /^(.*):\$\{(\w+)(?::?-[^}]*)?\}$/.exec(old);
  if (tagVar) return { text, changed: false, envVar: { name: tagVar[2]!, value: newImage.slice(newImage.lastIndexOf(":") + 1) }, oldImage: old };
  const [start, end] = node.range;
  const src = text.slice(start, end);
  const quote = src.startsWith('"') ? '"' : src.startsWith("'") ? "'" : "";
  const out = text.slice(0, start) + quote + newImage + quote + text.slice(end);
  return { text: out, changed: old !== newImage, oldImage: old };
}

/** Find which of the compose files defines the service's image (later files override earlier ones). */
export function fileDefiningImage(texts: Array<{ path: string; text: string }>, service: string): string | null {
  let found: string | null = null;
  for (const { path, text } of texts) {
    try {
      const svc = serviceNode(YAML.parseDocument(text, { logLevel: "error" }), service);
      if (svc?.has("image")) found = path;
    } catch {
      /* skip unparsable */
    }
  }
  return found;
}

/** Set `NAME: ${NAME}` in the service's environment (map or list form). */
export function addEnvReference(text: string, service: string, names: string[]): string {
  const doc = YAML.parseDocument(text, { logLevel: "error" });
  const svc = serviceNode(doc, service);
  if (!svc) throw new Error(`Service ${service} not found in compose file`);
  let env = svc.get("environment", true);
  if (!env) {
    svc.set("environment", doc.createNode({}));
    env = svc.get("environment", true);
  }
  for (const name of names) {
    if (isMap(env)) env.set(name, "${" + name + "}");
    else if (isSeq(env)) {
      const idx = env.items.findIndex((i) => isScalar(i) && String(i.value).split("=")[0] === name);
      const val = doc.createNode(`${name}=\${${name}}`);
      if (idx >= 0) env.items[idx] = val;
      else env.items.push(val);
    }
  }
  return doc.toString();
}

/** Point a service at a new named volume (the old one is left untouched) and declare it. */
export function swapVolume(text: string, service: string, from: string, to: string): string {
  const doc = YAML.parseDocument(text, { logLevel: "error" });
  const svc = serviceNode(doc, service);
  if (!svc) throw new Error(`Service ${service} not found in compose file`);
  const vols = svc.get("volumes", true);
  if (!isSeq(vols)) throw new Error(`Service ${service} has no volumes list`);
  let swapped = false;
  vols.items = vols.items.map((item) => {
    if (isScalar(item)) {
      const parts = String(item.value).split(":");
      if (parts[0] === from) {
        swapped = true;
        parts[0] = to;
        return doc.createNode(parts.join(":"));
      }
    } else if (isMap(item) && item.get("source") === from) {
      swapped = true;
      item.set("source", to);
    }
    return item;
  });
  if (!swapped) throw new Error(`Volume ${from} not used by service ${service}`);
  let top = doc.get("volumes", true);
  if (!isMap(top)) {
    doc.set("volumes", doc.createNode({}));
    top = doc.get("volumes", true);
  }
  if (isMap(top) && !top.has(to)) top.set(to, doc.createNode({}));
  return doc.toString();
}

/** Upsert KEY=value lines in a .env file, keeping everything else verbatim. */
export function upsertDotEnv(text: string, vars: Record<string, string>): string {
  const lines = text ? text.split(/\r?\n/) : [];
  const quote = (v: string) => (/[\s#"'$]/.test(v) ? `'${v.replace(/'/g, "'\\''")}'` : v);
  for (const [k, v] of Object.entries(vars)) {
    const idx = lines.findIndex((l) => new RegExp(`^\\s*(export\\s+)?${k}\\s*=`).test(l));
    const line = `${k}=${quote(v)}`;
    if (idx >= 0) lines[idx] = line;
    else {
      if (lines.length && lines[lines.length - 1] === "") lines.splice(lines.length - 1, 0, line);
      else lines.push(line);
    }
  }
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : out + "\n";
}

/** Strip the compose project prefix from a volume name (`myproj_db-data` -> `db-data`). */
export function shortVolumeName(name: string, project?: string): string {
  return project && name.startsWith(`${project}_`) ? name.slice(project.length + 1) : name;
}

/** Simple unified-ish diff for the UI (line based, good enough for small compose edits). */
export function lineDiff(before: string, after: string): string {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    // find next sync point
    let synced = false;
    for (let k = 1; k < 20 && !synced; k++) {
      if (i + k < a.length && a[i + k] === b[j]) {
        for (let x = 0; x < k; x++) out.push(`- ${a[i + x]}`);
        i += k;
        synced = true;
      } else if (j + k < b.length && a[i] === b[j + k]) {
        for (let x = 0; x < k; x++) out.push(`+ ${b[j + x]}`);
        j += k;
        synced = true;
      }
    }
    if (!synced) {
      if (i < a.length) out.push(`- ${a[i++]}`);
      if (j < b.length) out.push(`+ ${b[j++]}`);
    }
  }
  return out.join("\n");
}
