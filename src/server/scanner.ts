import { createScan, finishScan, housekeeping, latestScan, listHosts } from "./db.js";
import { discover } from "./docker/discovery.js";
import { UpdateChecker, mapLimit } from "./updates.js";
import { enrichScan } from "./intel.js";
import { maybeAutoApply } from "./autoapply.js";
import { getHostById, getSettings } from "./settings.js";
import { isAgentOnline } from "./agent/hub.js";
import { config } from "./config.js";
import { notify } from "./notify.js";
import { log } from "./log.js";
import type { ScanResult } from "./shared/types.js";

const scanning = new Map<number, Promise<ScanResult | null>>();

export function isScanning(hostId: number) {
  return scanning.has(hostId);
}

/** Discover containers on one host and check each for updates. One scan per host at a time. */
export function scan(hostId: number): Promise<ScanResult | null> {
  const running = scanning.get(hostId);
  if (running) return running;
  const p = (async () => {
    const { rec, host } = getHostById(hostId);
    const settings = getSettings(rec.accountId);
    const id = createScan(hostId, host.label);
    try {
      const containers = await discover(host, settings.exclude);
      const checker = new UpdateChecker();
      const updates = await mapLimit(containers, 4, (c) => checker.check(c));
      const result = containers.map((c, i) => ({ ...c, update: updates[i]! }));
      // Release dates, security advisories and release groups; best effort, never fails the scan.
      await enrichScan(result).catch((e) => log.warn("Could not add release dates and advisories to the scan", e));
      const before = new Set((latestScan(hostId)?.containers ?? []).filter((c) => c.update.status === "update").map((c) => `${c.name}@${c.update.targetTag}`));
      finishScan(id, hostId, result);
      const fresh = result.filter((c) => c.update.status === "update" && !before.has(`${c.name}@${c.update.targetTag}`));
      if (fresh.length) {
        void notify(rec.accountId, `PatchPilot: ${fresh.length} new update${fresh.length > 1 ? "s" : ""} on ${rec.name}`,
          fresh.map((c) => `${c.name}: ${c.tag} → ${c.update.targetTag} (${c.update.kind})`).join("\n"));
      }
      log.info(`Scan ${id} (host ${hostId}): ${result.length} containers, ${result.filter((c) => c.update.status === "update").length} updates`);
      return latestScan(hostId);
    } catch (e) {
      log.error(`Scan of host ${hostId} failed`, e);
      finishScan(id, hostId, null, (e as Error).message);
      throw e;
    } finally {
      scanning.delete(hostId);
    }
  })();
  scanning.set(hostId, p);
  return p;
}

/** Hourly tick: scan every reachable host whose account interval has elapsed since its last scan. */
let timer: NodeJS.Timeout | null = null;
export function scheduleScans() {
  if (timer) clearInterval(timer);
  const tick = () => {
    for (const h of listHosts()) {
      if (h.kind === "local" && config.mode === "managed") continue;
      if (h.kind === "agent" && !isAgentOnline(h.id)) continue;
      const hours = getSettings(h.accountId).scanIntervalHours;
      if (hours <= 0) continue;
      const last = latestScan(h.id)?.finishedAt;
      if (!last || Date.now() - Date.parse(last) >= hours * 3600_000 - 60_000) scan(h.id).catch(() => {});
      try {
        maybeAutoApply(h.id);
      } catch (e) {
        log.warn(`Automatic updates check for host ${h.id} failed`, e);
      }
    }
  };
  let lastHousekeeping = 0;
  const daily = () => {
    if (Date.now() - lastHousekeeping < 86400_000) return;
    lastHousekeeping = Date.now();
    try {
      const r = housekeeping();
      if (r.logLines || r.research) log.info(`Housekeeping: removed ${r.logLines} old log lines and ${r.research} cached research entries`);
    } catch (e) {
      log.warn("Housekeeping failed", e);
    }
  };
  timer = setInterval(() => {
    tick();
    daily();
  }, 15 * 60_000);
  setTimeout(tick, 5000);
  setTimeout(daily, 60_000);
}
