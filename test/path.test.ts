import { describe, expect, it } from "vitest";
import { ruleFor, upgradePath } from "../src/server/versions/path.js";
import { guardPlan, type PlanContext } from "../src/server/plan/guards.js";
import type { ContainerInfo, PlanStep, UpgradePlan } from "../src/server/shared/types.js";

const noFetch = async () => new Response("", { status: 404 });

describe("upgrade paths", () => {
  it("Nextcloud goes one major at a time, through the latest release of each", async () => {
    const tags = ["27.1.4", "27.1.11", "28.0.1", "28.0.14", "29.0.0", "29.0.16", "30.0.0", "30.0.5", "31.0.0rc1", "28.0.14-apache"];
    const p = await upgradePath("library/nextcloud", "27.1.4", "30.0.5", tags, noFetch);
    expect(p?.via).toEqual(["28.0.14", "29.0.16"]);
    expect(p?.source).toMatch(/nextcloud\.com/);
    // Variant tags stay in their own shape.
    const apache = await upgradePath("nextcloud", "27.1.4-apache", "30.0.5-apache", [...tags, "29.0.16-apache", "30.0.5-apache"], noFetch);
    expect(apache?.via).toEqual(["28.0.14-apache", "29.0.16-apache"]);
  });

  it("MongoDB walks through each release series", async () => {
    const tags = ["4.4.29", "5.0.30", "5.0.31", "6.0.19", "7.0.15", "7.0.16"];
    expect((await upgradePath("mongo", "4.4.29", "7.0.16", tags, noFetch))?.via).toEqual(["5.0.31", "6.0.19"]);
    expect(await upgradePath("mongo", "6.0.19", "7.0.16", tags, noFetch)).toBeNull(); // next series: no stop needed
  });

  it("MySQL 5.7 goes through 8.0 before 8.4", async () => {
    const tags = ["5.7.44", "8.0.39", "8.0.40", "8.4.3", "9.1.0"];
    expect((await upgradePath("mysql", "5.7.44", "8.4.3", tags, noFetch))?.via).toEqual(["8.0.40"]);
    expect((await upgradePath("mysql", "8.0.40", "9.1.0", tags, noFetch))?.via).toEqual(["8.4.3"]);
  });

  it("GitLab follows its published required stops", async () => {
    const yml = "- major: 16\n  minor: 3\n- major: 16\n  minor: 7\n- major: 16\n  minor: 11\n- major: 17\n  minor: 3\n";
    const fetchImpl = async (u: string) => (u.includes("upgrade_path.yml") ? new Response(yml) : new Response("", { status: 404 }));
    const tags = ["16.1.6-ce.0", "16.3.9-ce.0", "16.7.10-ce.0", "16.11.10-ce.0", "17.3.7-ce.0", "17.5.1-ce.0"];
    expect((await upgradePath("gitlab/gitlab-ce", "16.1.6-ce.0", "17.5.1-ce.0", tags, fetchImpl as any))?.via).toEqual(["16.3.9-ce.0", "16.7.10-ce.0", "16.11.10-ce.0", "17.3.7-ce.0"]);
  });

  it("has no rule for ordinary images", async () => {
    expect(ruleFor("redis")).toBeNull();
    expect(await upgradePath("redis", "7.2.4", "8.0.0", ["7.2.4", "8.0.0"], noFetch)).toBeNull();
  });
});

const nc: ContainerInfo = {
  id: "1", name: "cloud-app-1", service: "app", image: "nextcloud:27.1.4", imageId: "", repoDigests: [], registry: "registry-1.docker.io", repository: "library/nextcloud", tag: "27.1.4",
  state: "running", status: "", created: "", project: "cloud", workingDir: "/srv/cloud", configFiles: ["/srv/cloud/docker-compose.yml"],
  mounts: [{ type: "volume", name: "cloud_html", source: "", destination: "/var/www/html", rw: true }], envNames: [], networks: [], dependsOn: [], ports: [],
  stateful: { kind: "volume", reasons: ["data volume"] },
};
const step = (s: Partial<PlanStep> & Pick<PlanStep, "id" | "type">): PlanStep => ({ title: s.type, why: "", verify: "ok", ...s });
const plan = (steps: PlanStep[]): UpgradePlan => ({ summary: "", releaseNotesSummary: "", risk: "needs_backup", riskReason: "", targetTag: "30.0.5", breakingChanges: [], questions: [],
  steps, healthCheck: { type: "container_health", timeoutSec: 120 }, rollback: [], assumptions: [] });
const ctx: PlanContext = { container: nc, stack: [nc], fromTag: "27.1.4", toTag: "30.0.5", updateKind: "major", evidence: [],
  targets: [{ container: nc, fromTag: "27.1.4", toTag: "30.0.5", updateKind: "major", path: { via: ["28.0.14", "29.0.16"], why: "One major at a time.", source: "https://docs.nextcloud.com/x" } }] };

describe("guard: required stops", () => {
  const images = (p: UpgradePlan) => p.steps.filter((s) => s.type === "edit_compose" && s.image).map((s) => s.image);

  it("rebuilds a plan that jumps straight to the target into one stage per stop", () => {
    const r = guardPlan(plan([
      step({ id: "e", type: "edit_compose", service: "app", image: "nextcloud:30.0.5" }),
      step({ id: "p", type: "pull", service: "app" }),
      step({ id: "r", type: "recreate", service: "app" }),
      step({ id: "w", type: "wait_healthy", service: "app" }),
    ]), ctx);
    expect(r.blocked).toBe(false);
    expect(images(r.plan)).toEqual(["nextcloud:28.0.14", "nextcloud:29.0.16", "nextcloud:30.0.5"]);
    // Every stage: backup, edit, pull, recreate, wait.
    const types = r.plan.steps.map((s) => s.type).join(",");
    expect(types).toBe(Array(3).fill("backup,edit_compose,pull,recreate,wait_healthy").join(","));
    expect(r.issues.some((i) => i.level === "fixed" && /cannot skip versions/.test(i.message))).toBe(true);
  });

  it("keeps a plan that already follows the stops, filling in missing checks and backups", () => {
    const r = guardPlan(plan([
      step({ id: "b", type: "backup", container: "cloud-app-1", backupKind: "volume", volume: "cloud_html" }),
      step({ id: "e1", type: "edit_compose", service: "app", image: "nextcloud:28.0.14" }),
      step({ id: "p1", type: "pull", service: "app" }),
      step({ id: "r1", type: "recreate", service: "app" }),
      step({ id: "x1", type: "exec", service: "app", command: ["php", "occ", "upgrade"] }),
      step({ id: "e2", type: "edit_compose", service: "app", image: "nextcloud:29.0.16" }),
      step({ id: "r2", type: "recreate", service: "app" }),
      step({ id: "e3", type: "edit_compose", service: "app", image: "nextcloud:30.0.5" }),
      step({ id: "p3", type: "pull", service: "app" }),
      step({ id: "r3", type: "recreate", service: "app" }),
      step({ id: "w3", type: "wait_healthy", service: "app" }),
    ]), ctx);
    expect(images(r.plan)).toEqual(["nextcloud:28.0.14", "nextcloud:29.0.16", "nextcloud:30.0.5"]);
    expect(r.plan.steps.some((s) => s.id === "x1")).toBe(true); // the model's own step survives
    const ids = r.plan.steps.map((s) => s.id);
    // Stage 1 got a health wait, stage 2 a pull, a wait and its own backup.
    expect(ids.indexOf("g_stop1_wait")).toBeGreaterThan(ids.indexOf("r1"));
    expect(ids.indexOf("g_stop1_wait")).toBeLessThan(ids.indexOf("e2"));
    expect(ids.some((x) => x.startsWith("g_stop2_bk_"))).toBe(true);
    expect(ids.indexOf("g_stop2_pull")).toBeGreaterThan(ids.indexOf("e2"));
    expect(ids.indexOf("g_stop2_wait")).toBeLessThan(ids.indexOf("e3"));
  });
});
