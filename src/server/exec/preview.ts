import path from "node:path";
import type { Host } from "../host/host.js";
import type { ContainerInfo, PlanStep, UpgradePlan } from "../shared/types.js";
import { addEnvReference, composeBinary, editImage, fileDefiningImage, lineDiff, projectArgs, shortVolumeName, swapVolume } from "./compose.js";

export interface StepPreview {
  /** Commands exactly as PatchPilot will run them (secrets shown as placeholders). */
  commands: string[];
  /** For edit_compose: the diff that will be applied. */
  diff?: string;
}

const q = (a: string) => (/[\s"'$;&|<>]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a);

/** Dry-run every step so the user sees the exact commands and file diffs before approving. */
export async function previewPlan(host: Host, plan: UpgradePlan, c: ContainerInfo, stack: ContainerInfo[], helper = "<helper>"): Promise<Record<string, StepPreview>> {
  const out: Record<string, StepPreview> = {};
  let compose: string[];
  try {
    compose = [...(await composeBinary(host)), ...projectArgs(c, (x) => host.localPath(x))];
  } catch {
    compose = ["docker", "compose", "-p", c.project ?? "?"];
  }
  const cmd = (argv: string[]) => argv.map(q).join(" ");
  const target = (s: PlanStep) => stack.find((x) => x.name === s.container) ?? stack.find((x) => x.service === s.service) ?? c;
  const texts = new Map<string, string>();
  const read = async (p: string) => {
    if (!texts.has(p)) texts.set(p, await host.readFile(p).catch(() => ""));
    return texts.get(p)!;
  };

  for (const s of [...plan.steps, ...plan.rollback]) {
    const t = target(s);
    const p: StepPreview = { commands: [] };
    try {
      switch (s.type) {
        case "backup":
          if (s.backupKind === "postgres") p.commands.push(cmd(["docker", "exec", t.name, "sh", "-c", 'pg_dumpall -U "${POSTGRES_USER:-postgres}" --clean --if-exists']) + " > backup.sql");
          else if (s.backupKind === "mysql") p.commands.push(`docker exec ${t.name} mysqldump --all-databases --single-transaction … > backup.sql`);
          else if (s.backupKind === "mongo") p.commands.push(`docker exec ${t.name} mongodump --archive --gzip > backup.archive.gz`);
          else if (s.backupKind === "redis") p.commands.push(`docker exec ${t.name} redis-cli BGSAVE`, `docker cp ${t.name}:/data/dump.rdb - > dump.rdb.tar`);
          else {
            if (t.stateful.kind) p.commands.push(`docker stop ${t.name}`);
            p.commands.push(cmd(["docker", "run", "--rm", "--cpu-shares", "256", "-v", `${s.volume}:/data:ro`, helper, "tar", "czf", "-", "-C", "/data", "."]) + " > volume.tar.gz");
            if (t.stateful.kind) p.commands.push(`docker start ${t.name}`);
          }
          break;
        case "edit_compose": {
          const files = t.configFiles;
          const all = await Promise.all(files.map(async (f) => ({ path: f, text: await read(f) })));
          const diffs: string[] = [];
          if (s.image) {
            const file = fileDefiningImage(all, t.service!) ?? files[0]!;
            const before = await read(file);
            const r = editImage(before, t.service!, s.image);
            if (r.envVar) diffs.push(`--- ${path.posix.join(t.workingDir ?? "", ".env")}\n+ ${r.envVar.name}=${r.envVar.value}`);
            else if (r.changed) {
              diffs.push(`--- ${file}\n${lineDiff(before, r.text)}`);
              texts.set(file, r.text);
            }
          }
          if (s.volumeSwap) {
            const from = shortVolumeName(s.volumeSwap.from, t.project);
            const file = all.find((x) => x.text.includes(from))?.path ?? files[0]!;
            const before = await read(file);
            const after = swapVolume(before, t.service!, from, shortVolumeName(s.volumeSwap.to, t.project));
            diffs.push(`--- ${file}\n${lineDiff(before, after)}`);
            texts.set(file, after);
          }
          if (s.envSet?.length) {
            const file = fileDefiningImage(all, t.service!) ?? files[0]!;
            const before = await read(file);
            const after = addEnvReference(before, t.service!, s.envSet.map((e) => e.name));
            diffs.push(`--- ${file}\n${lineDiff(before, after)}`);
            texts.set(file, after);
            diffs.push(`--- ${path.posix.join(t.workingDir ?? "", ".env")}\n${s.envSet.map((e) => `+ ${e.name}=${e.value}`).join("\n")}`);
          }
          p.diff = diffs.join("\n\n") || "(no change)";
          p.commands.push(cmd([...compose, "config", "-q"]));
          break;
        }
        case "pull":
          p.commands.push(cmd([...compose, "pull", t.service ?? "?"]));
          break;
        case "recreate":
          p.commands.push(cmd([...compose, "up", "-d", "--no-deps", t.service ?? "?"]));
          break;
        case "exec":
          p.commands.push(cmd(["docker", "exec", t.name, ...(s.command ?? [])]));
          break;
        case "wait_healthy":
          p.commands.push(`poll docker inspect ${t.name} until healthy (timeout ${s.timeoutSec ?? 120}s)`);
          break;
        case "verify_http":
          p.commands.push(cmd(["docker", "run", "--rm", "--cpu-shares", "256", "--network", `container:${t.name}`, helper, "wget", "-q", "-S", "-O", "/dev/null", s.url ?? ""]));
          break;
        case "restore":
          p.commands.push(`restore backup from step ${s.backupStepId} into ${t.name}`);
          break;
        case "ask_user":
          p.commands.push(`(uses your answer to ${s.questionId})`);
          break;
      }
    } catch (e) {
      p.commands.push(`(preview unavailable: ${(e as Error).message})`);
    }
    out[s.id] = p;
  }
  return out;
}
