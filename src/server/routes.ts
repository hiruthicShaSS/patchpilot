import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { config } from "./config.js";
import { sign } from "./crypto.js";
import { getPlan, getRun, getRunLogs, lastScanError, latestPlanFor, latestScan, listPlans, listRuns, updatePlan } from "./db.js";
import { isScanning, scan, scheduleScans } from "./scanner.js";
import { answerPlan, findContainer, isPlanning, planPhase, runPlanning, startPlan } from "./plan/planner.js";
import { activeRunId, approveAndRun, rollbackRun, runEvents } from "./runs.js";
import { getApiKey, listModels, storeApiKey } from "./llm/gemini.js";
import { getHost, publicSettings, saveSettings } from "./settings.js";
import { previewPlan } from "./exec/preview.js";
import type { RunEvent } from "./shared/types.js";

const COOKIE = "pp_session";
const SESSION_DAYS = 14;

function parseCookies(h?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionValid(req: FastifyRequest): boolean {
  if (!config.password) return true;
  const v = parseCookies(req.headers.cookie)[COOKIE];
  if (!v) return false;
  const [exp, sig] = v.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = sign(`session:${exp}`);
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

const fail = (reply: FastifyReply, code: number, message: string) => reply.code(code).send({ error: message });

export async function registerRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/auth") || req.url === "/api/health") return;
    if (!sessionValid(req)) return fail(reply, 401, "Login required");
  });
  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof z.ZodError) return fail(reply, 400, err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const status = (err as { statusCode?: number }).statusCode;
    return fail(reply, status && status >= 400 && status < 500 ? status : 400, err.message);
  });

  app.get("/api/health", async () => ({ ok: true }));

  // ---------- auth ----------
  app.get("/api/auth", async (req) => ({ required: Boolean(config.password), authenticated: sessionValid(req) }));
  app.post("/api/auth/login", async (req, reply) => {
    const { password } = z.object({ password: z.string() }).parse(req.body);
    const a = crypto.createHash("sha256").update(password).digest();
    const b = crypto.createHash("sha256").update(config.password).digest();
    if (!config.password || !crypto.timingSafeEqual(a, b)) return fail(reply, 401, "Wrong password");
    const exp = String(Date.now() + SESSION_DAYS * 86400_000);
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    reply.header("Set-Cookie", `${COOKIE}=${exp}.${sign(`session:${exp}`)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure}`);
    return { ok: true };
  });
  app.post("/api/auth/logout", async (_req, reply) => {
    reply.header("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  // ---------- scan ----------
  app.get("/api/scan", async () => {
    const s = latestScan();
    const plans = listPlans(300);
    // Attach the latest plan per container so the dashboard can show plan-based risk.
    const planFor = (name: string, to?: string) => plans.find((p) => p.containerName === name && (!to || p.toTag === to) && p.status !== "rejected");
    return {
      scanning: isScanning(),
      lastError: lastScanError(),
      activeRun: activeRunId(),
      scan: s && {
        ...s,
        containers: s.containers.map((c) => {
          const p = planFor(c.name, c.update.targetTag);
          return { ...c, plan: p ? { id: p.id, status: p.status, risk: p.plan?.risk, toTag: p.toTag } : undefined };
        }),
      },
    };
  });
  app.post("/api/scan", async (_req, reply) => {
    scan().catch(() => {});
    return reply.code(202).send({ scanning: true });
  });

  // ---------- plans ----------
  app.get("/api/plans", async () => listPlans(200).map(({ evidence, plan, ...p }) => ({ ...p, risk: plan?.risk })));
  app.post("/api/plans", async (req) => {
    const body = z.object({ container: z.string(), toTag: z.string().optional(), force: z.boolean().optional() }).parse(req.body);
    const found = findContainer(body.container);
    const to = body.toTag ?? found?.container.update?.targetTag;
    if (!body.force && to) {
      const existing = latestPlanFor(body.container, to);
      if (existing && existing.fromTag === found?.container.tag && existing.status !== "approved") return existing;
    }
    if (!getApiKey()) throw Object.assign(new Error("Add a Gemini API key in Settings first."), { statusCode: 412 });
    return startPlan(body.container, body.toTag);
  });
  app.get("/api/plans/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = getPlan(id);
    if (!p) return fail(reply, 404, "Plan not found");
    const found = findContainer(p.containerName);
    return { ...p, planning: isPlanning(id) || p.status === "draft", phase: planPhase(id), container: found?.container };
  });
  app.get("/api/plans/:id/preview", async (req, reply) => {
    const p = getPlan(Number((req.params as { id: string }).id));
    if (!p?.plan) return fail(reply, 404, "Plan not ready");
    const found = findContainer(p.containerName);
    if (!found) return fail(reply, 404, "Container not in latest scan");
    return previewPlan(getHost(), p.plan, found.container, found.stack);
  });
  app.post("/api/plans/:id/answers", async (req) => {
    const id = Number((req.params as { id: string }).id);
    const { answers } = z.object({ answers: z.record(z.string(), z.string().max(4000)) }).parse(req.body);
    return answerPlan(id, answers);
  });
  app.post("/api/plans/:id/retry", async (req) => {
    const id = Number((req.params as { id: string }).id);
    updatePlan(id, { status: "draft", error: null });
    void runPlanning(id);
    return getPlan(id);
  });
  app.post("/api/plans/:id/reject", async (req) => {
    const id = Number((req.params as { id: string }).id);
    updatePlan(id, { status: "rejected" });
    return getPlan(id);
  });
  app.post("/api/plans/:id/approve", async (req) => {
    const id = Number((req.params as { id: string }).id);
    const body = z.object({ acknowledgeExec: z.boolean().optional(), acknowledgeManual: z.boolean().optional() }).parse(req.body ?? {});
    return approveAndRun(id, body);
  });

  // ---------- runs ----------
  app.get("/api/runs", async () => listRuns(200).map(({ steps, ...r }) => ({ ...r, stepCount: steps.length })));
  app.get("/api/runs/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const r = getRun(id);
    if (!r) return fail(reply, 404, "Run not found");
    const plan = getPlan(r.planId);
    return { ...r, plan: plan && { id: plan.id, fromTag: plan.fromTag, toTag: plan.toTag, risk: plan.plan?.risk, summary: plan.plan?.summary }, logs: getRunLogs(id) };
  });
  app.post("/api/runs/:id/rollback", async (req) => rollbackRun(Number((req.params as { id: string }).id)));
  app.get("/api/runs/:id/events", (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const after = Number((req.query as { after?: string }).after ?? -1);
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const send = (ev: RunEvent) => reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    for (const line of getRunLogs(id, after)) send({ type: "log", line });
    const listener = (ev: RunEvent) => send(ev);
    runEvents.on(`run:${id}`, listener);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 15000);
    req.raw.on("close", () => {
      clearInterval(ping);
      runEvents.off(`run:${id}`, listener);
    });
  });

  // ---------- settings ----------
  app.get("/api/settings", async () => publicSettings());
  app.put("/api/settings", async (req) => {
    const body = z.object({
      planModel: z.string().min(3).max(80).optional(),
      fastModel: z.string().min(3).max(80).optional(),
      scanIntervalHours: z.number().min(0).max(168).optional(),
      notifyEmail: z.union([z.literal(""), z.string().email()]).optional(),
      notifyWebhook: z.union([z.literal(""), z.string().url()]).optional(),
      smtpUrl: z.string().max(500).nullable().optional(),
      backupDir: z.string().min(1).max(500).optional(),
      hostMode: z.enum(["local", "ssh"]).optional(),
      sshTarget: z.string().max(200).optional(),
      composeCommand: z.enum(["auto", "docker compose", "docker-compose"]).optional(),
      exclude: z.array(z.string().max(200)).max(100).optional(),
    }).parse(req.body);
    saveSettings(body);
    scheduleScans();
    return publicSettings();
  });
  app.put("/api/settings/gemini-key", async (req) => {
    const { key } = z.object({ key: z.string().min(10).max(200).nullable() }).parse(req.body);
    storeApiKey(key);
    return publicSettings();
  });
  app.post("/api/settings/test-key", async (req) => {
    const { key } = z.object({ key: z.string().min(10).max(200).optional() }).parse(req.body ?? {});
    const k = key ?? getApiKey()?.key;
    if (!k) throw new Error("No key to test");
    const models = await listModels(k);
    return { ok: true, models };
  });
}
