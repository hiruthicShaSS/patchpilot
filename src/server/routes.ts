import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { config } from "./config.js";
import { sign } from "./crypto.js";
import {
  accountClaimed, addMemory, claimAccount, countAccounts, createAccount, createHost, deleteHost, deleteMemory, ensureSelfHostedAccount, findAccountByEmail,
  getAccount, getHostRecord, getPlan, getRun, getRunLogs, lastScanError, latestPlanFor, latestScan, listHosts, listMemories,
  listPlans, listRuns, updateHost, updateMemory, updatePlan, type HostRecord,
} from "./db.js";
import { isScanning, scan } from "./scanner.js";
import { answerPlan, findContainer, isPlanning, planChanges, planPhase, rejectPlan, resolvePlanContainers, runPlanning, startPlan, startStackPlan } from "./plan/planner.js";
import { activeRunId, approveAndRun, decide, rollbackRun, runEvents } from "./runs.js";
import { listModels } from "./llm/gemini.js";
import { getApiKey, getHostById, publicSettings, saveSettings, storeApiKey } from "./settings.js";
import { previewPlan } from "./exec/preview.js";
import { availableVersions } from "./versions/available.js";
import { getRates } from "./currency.js";
import { PRICING_SOURCE, SEARCH_FREE_PER_MONTH } from "./llm/pricing.js";
import { accountUsageSince, planCosts, planUsage, runCosts, runUsage } from "./db.js";
import { acceptAgent, hashToken, isAgentOnline, newAgentToken } from "./agent/hub.js";
import type { HostInfo, MeResponse, RunEvent } from "./shared/types.js";

const COOKIE = "pp_session";
const SESSION_DAYS = 14;

declare module "fastify" {
  interface FastifyRequest {
    accountId: number | null;
  }
}

// ---------- passwords & sessions ----------
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${crypto.scryptSync(pw, salt, 32).toString("base64")}`;
}
function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, "base64"), 32);
  const want = Buffer.from(hash, "base64");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function parseCookies(h?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionAccount(req: FastifyRequest): number | null {
  const v = parseCookies(req.headers.cookie)[COOKIE];
  if (!v) return null;
  const [acc, exp, sig] = v.split(".");
  if (!acc || !exp || !sig || Number(exp) < Date.now()) return null;
  const want = sign(`session:${acc}:${exp}`);
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  return getAccount(Number(acc)) ? Number(acc) : null;
}
function setSession(req: FastifyRequest, reply: FastifyReply, accountId: number) {
  const exp = String(Date.now() + SESSION_DAYS * 86400_000);
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  reply.header("Set-Cookie", `${COOKIE}=${accountId}.${exp}.${sign(`session:${accountId}:${exp}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

const fail = (reply: FastifyReply, code: number, message: string) => reply.code(code).send({ error: message });
const httpError = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });

function publicHost(h: HostRecord): HostInfo {
  const { accountId: _a, ...rest } = h;
  return { ...rest, online: h.kind === "agent" ? isAgentOnline(h.id) : true };
}

function baseUrl(req: FastifyRequest): string {
  if (config.publicUrl) return config.publicUrl;
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
  return `${proto}://${req.headers["x-forwarded-host"] ?? req.headers.host}`;
}

function installCommands(url: string, token: string, name: string) {
  const env = `-e PATCHPILOT_URL=${url} -e PATCHPILOT_AGENT_TOKEN=${token}`;
  return {
    docker: [
      "docker run -d --name patchpilot-agent --restart unless-stopped \\",
      "  -v /var/run/docker.sock:/var/run/docker.sock \\",
      "  -v /srv:/srv -v /home:/home \\",
      "  -v /var/backups/patchpilot:/backups \\",
      `  ${env} \\`,
      `  -e PATCHPILOT_AGENT_NAME=${JSON.stringify(name)} \\`,
      `  ${config.agentImage} agent`,
    ].join("\n"),
    compose: [
      "services:",
      "  patchpilot-agent:",
      `    image: ${config.agentImage}`,
      "    command: agent",
      "    restart: unless-stopped",
      "    labels: { patchpilot.ignore: \"true\" }",
      "    environment:",
      `      PATCHPILOT_URL: ${url}`,
      `      PATCHPILOT_AGENT_TOKEN: ${token}`,
      `      PATCHPILOT_AGENT_NAME: ${JSON.stringify(name)}`,
      "    volumes:",
      "      - /var/run/docker.sock:/var/run/docker.sock",
      "      # your compose projects, mounted at the SAME path as on the host:",
      "      - /srv:/srv",
      "      - /var/backups/patchpilot:/backups",
    ].join("\n"),
  };
}

export async function registerRoutes(app: FastifyInstance) {
  const selfHosted = config.mode === "selfhosted" ? ensureSelfHostedAccount() : null;
  app.decorateRequest("accountId", null);

  app.addHook("preHandler", async (req, reply) => {
    req.accountId = sessionAccount(req);
    const url = req.url.split("?")[0]!;
    if (!url.startsWith("/api/") || url.startsWith("/api/auth/") || url === "/api/me" || url === "/api/health" || url.startsWith("/api/agent/")) return;
    if (req.accountId === null) return fail(reply, 401, "Login required");
  });
  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof z.ZodError) return fail(reply, 400, err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const status = (err as { statusCode?: number }).statusCode;
    return fail(reply, status && status >= 400 && status < 500 ? status : 400, err.message);
  });

  const acct = (req: FastifyRequest) => req.accountId!;
  const ownHost = (req: FastifyRequest, id: number) => {
    const h = getHostRecord(id);
    if (!h || h.accountId !== acct(req)) throw httpError(404, "Host not found");
    return h;
  };
  const ownPlan = (req: FastifyRequest, id: number) => {
    const p = getPlan(id);
    if (!p || getHostRecord(p.hostId)?.accountId !== acct(req)) throw httpError(404, "Plan not found");
    return p;
  };
  const ownRun = (req: FastifyRequest, id: number) => {
    const r = getRun(id);
    if (!r || getHostRecord(r.hostId)?.accountId !== acct(req)) throw httpError(404, "Run not found");
    return r;
  };
  const idParam = (req: FastifyRequest) => Number((req.params as { id: string }).id);
  const myHostIds = (req: FastifyRequest) => listHosts(acct(req)).map((h) => h.id);

  app.get("/api/health", async () => ({ ok: true }));

  // ---------- auth ----------
  app.get("/api/me", async (req): Promise<MeResponse> => {
    const account = req.accountId !== null ? getAccount(req.accountId) : null;
    return {
      mode: config.mode,
      account,
      authRequired: true,
      // Self-hosted: the admin account is created once, from the first-run screen.
      signupOpen: selfHosted ? !accountClaimed(selfHosted.accountId) : config.signup === "open" || countAccounts() === 0,
      hosts: account ? listHosts(account.id).map(publicHost) : [],
    };
  });
  app.post("/api/auth/login", async (req, reply) => {
    const body = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    const acc = findAccountByEmail(body.email);
    if (!acc || !verifyPassword(body.password, acc.passwordHash)) return fail(reply, 401, "Wrong email or password");
    setSession(req, reply, acc.id);
    return { ok: true };
  });
  app.post("/api/auth/signup", async (req, reply) => {
    const body = z.object({ email: z.string().email().max(200), password: z.string().min(10).max(200), name: z.string().max(100).optional() }).parse(req.body);
    if (selfHosted) {
      // First run: whoever opens PatchPilot first sets the admin login. After that, sign-up is gone.
      if (accountClaimed(selfHosted.accountId)) return fail(reply, 403, "This PatchPilot is already set up. Sign in instead.");
      claimAccount(selfHosted.accountId, body.email, hashPassword(body.password), body.name);
      setSession(req, reply, selfHosted.accountId);
      return { ok: true };
    }
    if (config.signup !== "open" && countAccounts() > 0) return fail(reply, 403, "Sign-up is closed on this instance");
    if (findAccountByEmail(body.email)) return fail(reply, 409, "An account with this email already exists");
    const id = createAccount(body.email, hashPassword(body.password), body.name);
    setSession(req, reply, id);
    return { ok: true };
  });
  app.post("/api/auth/logout", async (_req, reply) => {
    reply.header("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });

  // ---------- hosts ----------
  app.get("/api/hosts", async (req) => listHosts(acct(req)).map(publicHost));
  app.post("/api/hosts", async (req) => {
    const body = z.object({
      name: z.string().min(1).max(80),
      kind: z.enum(["agent", "ssh"]),
      sshTarget: z.string().regex(/^[\w.@-]+(:\d+)?$/, "SSH target must look like user@host").optional(),
    }).parse(req.body);
    if (body.kind === "ssh") {
      if (config.mode === "managed") throw httpError(400, "Managed instances connect through agents only.");
      if (!body.sshTarget) throw httpError(400, "SSH target is required");
      const id = createHost(acct(req), { name: body.name, kind: "ssh", sshTarget: body.sshTarget });
      return { host: publicHost(getHostRecord(id)!) };
    }
    const token = newAgentToken();
    const id = createHost(acct(req), { name: body.name, kind: "agent", tokenHash: hashToken(token) });
    return { host: publicHost(getHostRecord(id)!), token, install: installCommands(baseUrl(req), token, body.name) };
  });
  app.patch("/api/hosts/:id", async (req) => {
    const h = ownHost(req, idParam(req));
    const body = z.object({ name: z.string().min(1).max(80) }).parse(req.body);
    updateHost(h.id, { name: body.name });
    return publicHost(getHostRecord(h.id)!);
  });
  app.post("/api/hosts/:id/token", async (req) => {
    const h = ownHost(req, idParam(req));
    if (h.kind !== "agent") throw httpError(400, "Only agent hosts have tokens");
    const token = newAgentToken();
    updateHost(h.id, { tokenHash: hashToken(token) });
    return { host: publicHost(getHostRecord(h.id)!), token, install: installCommands(baseUrl(req), token, h.name) };
  });
  app.delete("/api/hosts/:id", async (req) => {
    const h = ownHost(req, idParam(req));
    if (h.kind === "local") throw httpError(400, "The local host can't be removed");
    deleteHost(h.id);
    return { ok: true };
  });

  // ---------- scan (per host) ----------
  app.get("/api/hosts/:id/scan", async (req) => {
    const h = ownHost(req, idParam(req));
    const s = latestScan(h.id);
    const plans = listPlans([h.id], 300);
    const planFor = (name: string, to?: string) => plans.find((p) => p.scope !== "stack" && p.containerName === name && (!to || p.toTag === to) && p.status !== "rejected");
    const stackPlans: Record<string, { id: number; status: string; risk?: string; plannedAt?: string; targets: number }> = {};
    for (const p of plans) {
      if (p.scope === "stack" && p.project && !stackPlans[p.project] && !["rejected", "approved"].includes(p.status))
        stackPlans[p.project] = { id: p.id, status: p.status, risk: p.plan?.risk, plannedAt: p.plannedAt, targets: p.targets?.length ?? 0 };
    }
    return {
      host: publicHost(h),
      scanning: isScanning(h.id),
      lastError: lastScanError(h.id),
      activeRun: activeRunId(h.id),
      stackPlans,
      scan: s && {
        ...s,
        containers: s.containers.map((c) => {
          const brief = (p?: (typeof plans)[number]) => (p ? { id: p.id, status: p.status, risk: p.plan?.risk, toTag: p.toTag, plannedAt: p.plannedAt } : undefined);
          const p = c.update.targetTag ? planFor(c.name, c.update.targetTag) : undefined;
          const up = c.update.majorAvailable ? planFor(c.name, c.update.majorAvailable) : undefined;
          return { ...c, plan: brief(p), upgradePlan: brief(up) };
        }),
      },
    };
  });
  app.post("/api/hosts/:id/scan", async (req, reply) => {
    const h = ownHost(req, idParam(req));
    getHostById(h.id); // 409 if the agent is offline
    scan(h.id).catch(() => {});
    return reply.code(202).send({ scanning: true });
  });

  app.get("/api/hosts/:id/containers/:name/versions", async (req) => {
    const h = ownHost(req, idParam(req));
    const { name } = req.params as { name: string };
    const { pre } = req.query as { pre?: string };
    const found = findContainer(h.id, name);
    if (!found) throw httpError(404, "Container not in the latest scan");
    const v = await availableVersions(found.container, pre === "1");
    const plans = listPlans([h.id], 300).filter((p) => p.containerName === name && p.fromTag === found.container.tag && p.status !== "rejected");
    return { ...v, plans: plans.map((p) => ({ id: p.id, toTag: p.toTag, status: p.status, risk: p.plan?.risk })) };
  });

  // ---------- plans ----------
  app.get("/api/plans", async (req) => {
    const plans = listPlans(myHostIds(req), 200);
    const pc = planCosts(plans.map((p) => p.id));
    return plans.map(({ evidence, plan, ...p }) => ({ ...p, risk: plan?.risk, aiCostUsd: pc[p.id] ?? 0 }));
  });

  // ---------- AI usage & cost ----------
  app.get("/api/usage", async (req) => {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    return { month: accountUsageSince(acct(req), monthStart), monthStart, pricing: PRICING_SOURCE, searchFreePerMonth: SEARCH_FREE_PER_MONTH };
  });
  app.get("/api/rates", async () => getRates());
  app.post("/api/plans", async (req) => {
    const body = z.object({
      hostId: z.number().int(),
      container: z.string().optional(),
      toTag: z.string().optional(),
      /** Stack plan: every (or the selected) service of a compose project in one plan. */
      project: z.string().optional(),
      targets: z.array(z.object({ container: z.string(), toTag: z.string().optional() })).max(30).optional(),
      force: z.boolean().optional(),
    }).parse(req.body);
    const h = ownHost(req, body.hostId);
    if (!getApiKey(acct(req))) throw httpError(412, "Add a Gemini API key in Settings first.");
    if (body.project) return startStackPlan(h.id, body.project, body.targets, body.force);
    if (!body.container) throw httpError(400, "container or project is required");
    return startPlan(h.id, body.container, body.toTag, body.force);
  });
  app.get("/api/plans/:id", async (req) => {
    const id = idParam(req);
    const p = ownPlan(req, id);
    const found = resolvePlanContainers(p);
    const run = listRuns([p.hostId], 500).find((r) => r.planId === id);
    return { ...p, planning: isPlanning(id) || p.status === "draft", phase: planPhase(id), container: found?.container, runId: run?.id, aiUsage: planUsage(id), changes: planChanges(p) };
  });
  app.get("/api/plans/:id/preview", async (req, reply) => {
    const p = ownPlan(req, idParam(req));
    if (!p.plan) return fail(reply, 404, "Plan not ready");
    const found = resolvePlanContainers(p);
    if (!found) return fail(reply, 404, "Container not in latest scan");
    const { host } = getHostById(p.hostId);
    return previewPlan(host, p.plan, found.container, found.stack, host.helperImage);
  });
  app.post("/api/plans/:id/answers", async (req) => {
    const p = ownPlan(req, idParam(req));
    const { answers } = z.object({ answers: z.record(z.string(), z.string().max(4000)) }).parse(req.body);
    return answerPlan(p.id, answers);
  });
  // Refresh: re-fetch every source (bypassing the research cache) and plan again.
  app.post("/api/plans/:id/refresh", async (req) => {
    const p = ownPlan(req, idParam(req));
    if (p.status === "approved") throw httpError(409, "This plan already ran; start a new plan instead.");
    updatePlan(p.id, { status: "draft", error: null });
    void runPlanning(p.id, { refresh: true });
    return getPlan(p.id);
  });
  app.post("/api/plans/:id/retry", async (req) => {
    const p = ownPlan(req, idParam(req));
    updatePlan(p.id, { status: "draft", error: null });
    void runPlanning(p.id);
    return getPlan(p.id);
  });
  app.post("/api/plans/:id/reject", async (req) => {
    const p = ownPlan(req, idParam(req));
    const { reason } = z.object({ reason: z.string().max(2000).optional() }).parse(req.body ?? {});
    rejectPlan(p.id, reason);
    return getPlan(p.id);
  });
  app.post("/api/plans/:id/approve", async (req) => {
    const p = ownPlan(req, idParam(req));
    const body = z.object({ acknowledgeExec: z.boolean().optional(), acknowledgeManual: z.boolean().optional() }).parse(req.body ?? {});
    return approveAndRun(p.id, body);
  });

  // ---------- runs ----------
  app.get("/api/runs", async (req) => {
    const runs = listRuns(myHostIds(req), 200);
    const rc = runCosts(runs.map((r) => r.id));
    const pc = planCosts([...new Set(runs.map((r) => r.planId))]);
    // Total AI cost of a run = the plan it ran + what the run itself used (diagnosis, learning).
    return runs.map(({ steps, ...r }) => ({ ...r, stepCount: steps.length, aiCostUsd: (pc[r.planId] ?? 0) + (rc[r.id] ?? 0) }));
  });
  app.get("/api/runs/:id", async (req) => {
    const r = ownRun(req, idParam(req));
    const plan = getPlan(r.planId);
    return {
      ...r, plan: plan && { id: plan.id, fromTag: plan.fromTag, toTag: plan.toTag, risk: plan.plan?.risk, summary: plan.plan?.summary }, logs: getRunLogs(r.id),
      aiUsage: { plan: planUsage(r.planId), run: runUsage(r.id) },
      changes: plan ? planChanges(plan) : [],
    };
  });
  app.post("/api/runs/:id/rollback", async (req) => rollbackRun(ownRun(req, idParam(req)).id));
  // A paused run: apply the proposed fix, retry the step, skip a check, or roll back.
  app.post("/api/runs/:id/decision", async (req) => {
    const r = ownRun(req, idParam(req));
    const body = z.object({ action: z.enum(["fix", "retry", "skip", "rollback", "keep"]), acknowledgeExec: z.boolean().optional() }).parse(req.body);
    return decide(r.id, body.action, { acknowledgeExec: body.acknowledgeExec });
  });
  app.get("/api/runs/:id/events", (req, reply) => {
    const r = ownRun(req, idParam(req));
    const after = Number((req.query as { after?: string }).after ?? -1);
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const send = (ev: RunEvent) => reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    for (const line of getRunLogs(r.id, after)) send({ type: "log", line });
    const listener = (ev: RunEvent) => send(ev);
    runEvents.on(`run:${r.id}`, listener);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 15000);
    req.raw.on("close", () => {
      clearInterval(ping);
      runEvents.off(`run:${r.id}`, listener);
    });
  });

  // ---------- settings ----------
  app.get("/api/settings", async (req) => publicSettings(acct(req)));
  app.put("/api/settings", async (req) => {
    const body = z.object({
      planModel: z.string().min(3).max(80).optional(),
      fastModel: z.string().min(3).max(80).optional(),
      scanIntervalHours: z.number().min(0).max(168).optional(),
      notifyEmail: z.union([z.literal(""), z.string().email()]).optional(),
      notifyWebhook: z.union([z.literal(""), z.string().url()]).optional(),
      smtpUrl: z.string().max(500).nullable().optional(),
      backupDir: z.string().min(1).max(500).optional(),
      composeCommand: z.enum(["auto", "docker compose", "docker-compose"]).optional(),
      exclude: z.array(z.string().max(200)).max(100).optional(),
      aboutYou: z.string().max(4000).optional(),
      learning: z.boolean().optional(),
      onFailure: z.enum(["ask", "rollback"]).optional(),
      failureTimeoutMinutes: z.number().int().min(0).max(1440).optional(),
      aiMode: z.enum(["economy", "balanced", "thorough"]).optional(),
      maturityDays: z.number().int().min(0).max(60).optional(),
      autoUpdate: z.enum(["off", "digest", "patch", "minor"]).optional(),
      autoWindow: z.string().max(20).optional(),
      currency: z.string().regex(/^([A-Z]{3})?$/).optional(),
    }).parse(req.body);
    saveSettings(acct(req), body);
    return publicSettings(acct(req));
  });
  app.put("/api/settings/gemini-key", async (req) => {
    const { key } = z.object({ key: z.string().min(10).max(200).nullable() }).parse(req.body);
    storeApiKey(acct(req), key);
    return publicSettings(acct(req));
  });
  app.post("/api/settings/test-key", async (req) => {
    const { key } = z.object({ key: z.string().min(10).max(200).optional() }).parse(req.body ?? {});
    const k = key ?? getApiKey(acct(req))?.key;
    if (!k) throw httpError(400, "No key to test");
    return { ok: true, models: await listModels(k) };
  });

  // ---------- memory ----------
  app.get("/api/memory", async (req) => listMemories(acct(req)));
  app.post("/api/memory", async (req) => {
    const body = z.object({ scope: z.string().regex(/^(global|image:.+|project:.+)$/).default("global"), text: z.string().min(3).max(1000) }).parse(req.body);
    const id = addMemory(acct(req), { scope: body.scope, text: body.text, source: "user" });
    return listMemories(acct(req)).find((m) => m.id === id);
  });
  app.put("/api/memory/:id", async (req) => {
    const body = z.object({ text: z.string().min(3).max(1000), scope: z.string().regex(/^(global|image:.+|project:.+)$/).optional() }).parse(req.body);
    updateMemory(acct(req), idParam(req), body.text, body.scope);
    return { ok: true };
  });
  app.delete("/api/memory/:id", async (req) => {
    deleteMemory(acct(req), idParam(req));
    return { ok: true };
  });

  // ---------- agents ----------
  app.get("/api/agent/connect", { websocket: true }, (socket, req) => {
    const proto = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim()).find((s) => s.startsWith("token."));
    const auth = String(req.headers.authorization ?? "");
    const token = proto?.slice(6) ?? (auth.startsWith("Bearer ") ? auth.slice(7) : undefined);
    acceptAgent(socket as any, token);
  });
}
