import { describe, expect, it } from "vitest";
import { heuristicDiagnosis, parseListeningPorts, validateFix } from "../src/server/exec/diagnose.js";
import type { ContainerInfo, FailureFacts, PlanStep } from "../src/server/shared/types.js";

const PROC = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1
   1: 0B00007F:A0A5 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1
   2: 0100007F:1F40 0100007F:9C4E 01 00000000:00000000 00:00000000 00000000     0        0 3 1
  sl  local_address                         remote_address                        st
   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000`;

const facts = (over: Partial<FailureFacts> = {}): FailureFacts => ({
  container: "homelable-backend-1", status: "running", restarts: 0, exposedPorts: [8000], listeningPorts: [8000], stillLogging: false, logTail: [], ...over,
});
const verify: PlanStep = { id: "s4", type: "verify_http", title: "Verify backend", why: "", verify: "", container: "homelable-backend-1", url: "http://localhost:8000/docs", timeoutSec: 60 };

describe("diagnosis", () => {
  it("parses listening ports from /proc/net/tcp and tcp6", () => {
    expect(parseListeningPorts(PROC)).toEqual([80, 8000, 41125]);
  });

  it("treats a running, still-logging container as a slow start and proposes a longer wait", () => {
    const d = heuristicDiagnosis(verify, "did not return 200 within 60s", facts({ stillLogging: true }));
    expect(d.cause).toBe("slow_start");
    expect(d.recommendation).toBe("fix");
    expect(d.fix?.replaceStep).toMatchObject({ type: "verify_http", url: verify.url, timeoutSec: 600 });
  });

  it("spots a health check on the wrong port", () => {
    const d = heuristicDiagnosis(verify, "connection refused", facts({ listeningPorts: [3000] }));
    expect(d.cause).toBe("wrong_check");
    expect(d.fix?.replaceStep?.url).toBe("http://localhost:3000/docs");
  });

  it("recommends rollback for a crashing container", () => {
    expect(heuristicDiagnosis(verify, "x", facts({ status: "restarting", restarts: 5 })).recommendation).toBe("rollback");
    expect(heuristicDiagnosis(verify, "x", facts({ status: "exited", exitCode: 1 })).cause).toBe("crash");
  });
});

describe("fix validation", () => {
  const stack = [{ name: "homelable-backend-1", service: "backend", ports: [], mounts: [] } as unknown as ContainerInfo];
  it("accepts checks and env fixes inside the stack, rejects image changes, destructive commands and outsiders", () => {
    const ok = validateFix({ explanation: "wait longer", replaceStep: { ...verify, timeoutSec: 99999 } }, stack, "fix1_");
    expect(ok.problems).toEqual([]);
    expect(ok.steps[0]).toMatchObject({ id: "fix1_1", timeoutSec: 1800 });

    const bad = validateFix({
      explanation: "",
      extraSteps: [
        { id: "a", type: "edit_compose", title: "swap image", why: "", verify: "", service: "backend", image: "evil/backend:1" },
        { id: "b", type: "exec", title: "wipe", why: "", verify: "", service: "backend", command: ["sh", "-c", "rm -rf /data"] },
        { id: "c", type: "recreate", title: "other", why: "", verify: "", service: "vaultwarden" },
        { id: "d", type: "backup", title: "nope", why: "", verify: "", service: "backend" },
      ],
    }, stack, "fix1_");
    expect(bad.steps).toEqual([]);
    expect(bad.problems).toHaveLength(4);

    const exec = validateFix({ explanation: "", extraSteps: [{ id: "e", type: "exec", title: "migrate", why: "", verify: "", service: "backend", command: ["alembic", "upgrade", "head"] }] }, stack, "fix2_");
    expect(exec.steps[0]!.requiresApproval).toBe(true);
  });
});
