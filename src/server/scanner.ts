import { createScan, finishScan, latestScan } from "./db.js";
import { discover } from "./docker/discovery.js";
import { UpdateChecker, mapLimit } from "./updates.js";
import { getHost, getSettings } from "./settings.js";
import { notify } from "./notify.js";
import { log } from "./log.js";
import type { ScanResult } from "./shared/types.js";

let scanning: Promise<ScanResult | null> | null = null;

export function isScanning() {
  return scanning !== null;
}

/** Discover containers and check each for updates. Only one scan runs at a time. */
export function scan(): Promise<ScanResult | null> {
  if (scanning) return scanning;
  scanning = (async () => {
    const host = getHost();
    const id = createScan(host.label);
    try {
      const containers = await discover(host, getSettings().exclude);
      const checker = new UpdateChecker();
      const updates = await mapLimit(containers, 6, (c) => checker.check(c));
      const result = containers.map((c, i) => ({ ...c, update: updates[i]! }));
      const before = new Set((latestScan()?.containers ?? []).filter((c) => c.update.status === "update").map((c) => `${c.name}@${c.update.targetTag}`));
      finishScan(id, result);
      const fresh = result.filter((c) => c.update.status === "update" && !before.has(`${c.name}@${c.update.targetTag}`));
      if (fresh.length) {
        void notify(`PatchPilot: ${fresh.length} new update${fresh.length > 1 ? "s" : ""}`,
          fresh.map((c) => `${c.name}: ${c.tag} → ${c.update.targetTag} (${c.update.kind})`).join("\n"));
      }
      log.info(`Scan ${id}: ${result.length} containers, ${result.filter((c) => c.update.status === "update").length} updates`);
      return latestScan();
    } catch (e) {
      log.error("Scan failed", e);
      finishScan(id, null, (e as Error).message);
      throw e;
    } finally {
      scanning = null;
    }
  })();
  return scanning;
}

let timer: NodeJS.Timeout | null = null;
/** (Re)arm the periodic scan from settings. 0 hours disables it. */
export function scheduleScans() {
  if (timer) clearInterval(timer);
  timer = null;
  const hours = getSettings().scanIntervalHours;
  if (hours > 0) timer = setInterval(() => scan().catch(() => {}), hours * 3600_000);
}
