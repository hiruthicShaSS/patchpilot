import { describe, expect, it } from "vitest";
import { autoCandidates, autoSafe, inWindow, policyFor } from "../src/server/autoapply.js";
import { createRoutinePlan } from "../src/server/plan/planner.js";
import { createScan, ensureSelfHostedAccount, finishScan } from "../src/server/db.js";
import type { ContainerInfo, PlanRecord, UpdateInfo } from "../src/server/shared/types.js";

const u = (over: Partial<UpdateInfo>): UpdateInfo => ({ status: "update", kind: "patch", currentTag: "1.0.0", targetTag: "1.0.1", candidates: {}, floating: false, heuristicRisk: "safe",
  targetPublishedAt: "2026-01-01T00:00:00Z", ...over });
const c = (name: string, update: UpdateInfo, over: Partial<ContainerInfo> = {}) => ({
  id: name, name, image: `acme/${name}:1.0.0`, imageId: "", repoDigests: [], registry: "registry-1.docker.io", repository: `acme/${name}`, tag: "1.0.0",
  state: "running", status: "", created: "", project: "app", service: name, workingDir: "/srv/app", configFiles: ["/srv/app/docker-compose.yml"],
  mounts: [], envNames: [], networks: [], dependsOn: [], ports: [], stateful: { kind: null, reasons: [] }, ...over, update,
}) as ContainerInfo & { update: UpdateInfo };

const NOW = Date.parse("2026-12-10T00:00:00Z");

describe("automatic update policy", () => {
  it("lets a container label override the account setting", () => {
    expect(policyFor({ autoPolicy: "off" }, "minor")).toBe("off");
    expect(policyFor({ autoPolicy: "minor" }, "off")).toBe("minor");
    expect(policyFor({}, "patch")).toBe("patch");
  });

  it("respects the time window, including windows across midnight", () => {
    const at = (h: number) => new Date(2026, 11, 10, h, 30);
    expect(inWindow("", at(14))).toBe(true);
    expect(inWindow("02-05", at(3))).toBe(true);
    expect(inWindow("02-05", at(5))).toBe(false);
    expect(inWindow("22-04", at(23))).toBe(true);
    expect(inWindow("22-04", at(1))).toBe(true);
    expect(inWindow("22-04", at(12))).toBe(false);
  });

  it("picks only allowed, mature, compose-managed updates and never majors", () => {
    const list = [
      c("digest", u({ kind: "digest", targetTag: "1.0.0" })),
      c("patch", u({ kind: "patch" })),
      c("minor", u({ kind: "minor", targetTag: "1.1.0" })),
      c("major", u({ kind: "major", targetTag: "2.0.0" })),
      c("fresh", u({ targetPublishedAt: "2026-12-09T12:00:00Z" })),
      c("fresh-security", u({ targetPublishedAt: "2026-12-09T12:00:00Z", security: { advisories: [], fixedByUpdate: true, fixedByUpgrade: true } })),
      c("loose", u({}), { project: undefined, configFiles: [] }),
      c("grouped", u({}), { releaseGroup: ["other"] }),
      c("failed-before", u({})),
      c("labelled-off", u({}), { autoPolicy: "off" }),
      c("labelled-minor", u({ kind: "minor", targetTag: "1.2.0" }), { autoPolicy: "minor" }),
    ];
    const { ok, waiting } = autoCandidates(list, "patch", 3, { "failed-before@1.0.1": "2026-12-01" }, NOW);
    expect(ok.map((x) => x.name)).toEqual(["digest", "patch", "fresh-security", "labelled-minor"]);
    expect(waiting).toEqual(["fresh 1.0.1 (new release)"]);
    expect(autoCandidates(list, "off", 3, {}, NOW).ok.map((x) => x.name)).toEqual(["labelled-minor"]);
  });

  it("only runs plans that are safe to run unattended", () => {
    const rec = (over: Partial<NonNullable<PlanRecord["plan"]>> = {}, status: PlanRecord["status"] = "ready"): PlanRecord => ({
      id: 1, hostId: 1, scope: "container", containerName: "x", fromTag: "1", toTag: "2", status, issues: [], evidence: [], answered: [], answerPreview: {}, createdAt: "", updatedAt: "",
      plan: { summary: "", releaseNotesSummary: "", risk: "needs_backup", riskReason: "", targetTag: "2", breakingChanges: [], questions: [], steps: [], healthCheck: { type: "container_health", timeoutSec: 60 }, rollback: [], assumptions: [], ...over },
    });
    expect(autoSafe(rec())).toBeNull();
    expect(autoSafe(rec({ risk: "manual_steps" }))).toMatch(/risk/);
    expect(autoSafe(rec({ steps: [{ id: "x", type: "exec", title: "", why: "", verify: "", command: ["x"] }] }))).toMatch(/commands/);
    expect(autoSafe(rec({ questions: [{ id: "q", prompt: "", kind: "text", why: "" }] }))).toMatch(/answers/);
    expect(autoSafe(rec({ breakingChanges: [{ title: "", appliesToThisSetup: true, why: "", citation: { url: "", excerpt: "" } }] }))).toMatch(/breaking/);
    expect(autoSafe(rec({}, "needs_answers"))).toMatch(/plan is needs_answers/);
  });
});

describe("routine plans (no AI)", () => {
  it("builds backup, update, health check and rollback from the safety checks alone", () => {
    const { hostId } = ensureSelfHostedAccount();
    const db = c("db", u({ kind: "patch", targetTag: "16.4-alpine", currentTag: "16.2-alpine" }), {
      image: "postgres:16.2-alpine", repository: "postgres", tag: "16.2-alpine",
      mounts: [{ type: "volume", name: "app_pgdata", source: "", destination: "/var/lib/postgresql/data", rw: true }], stateful: { kind: "postgres", reasons: ["db"] },
    });
    const scanId = createScan(hostId, "test");
    finishScan(scanId, hostId, [db]);
    const rec = createRoutinePlan(hostId, "db");
    expect(rec.status).toBe("ready");
    expect(rec.model).toBe("routine (no AI)");
    const types = rec.plan!.steps.map((s) => s.type);
    expect(types).toEqual(["backup", "backup", "edit_compose", "pull", "recreate", "wait_healthy"]);
    expect(rec.plan!.steps.find((s) => s.type === "edit_compose")!.image).toBe("postgres:16.4-alpine");
    expect(rec.plan!.rollback.length).toBeGreaterThan(0);
    expect(autoSafe(rec)).toBeNull();
  });
});
