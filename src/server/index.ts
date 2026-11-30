import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { accountClaimed, ensureSelfHostedAccount, markInterruptedRuns } from "./db.js";
import { registerRoutes } from "./routes.js";
import { scan, scheduleScans } from "./scanner.js";
import { log } from "./log.js";

async function main() {
  markInterruptedRuns();
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, trustProxy: true });
  await app.register(fastifyWebsocket, {
    options: {
      maxPayload: 64 * 1024 * 1024,
      // Agents send ["patchpilot-agent", "token.…"]; answer with the first so the handshake completes.
      handleProtocols: (protocols: Set<string>) => (protocols.has("patchpilot-agent") ? "patchpilot-agent" : false),
    },
  });
  await registerRoutes(app);

  const hasWeb = fs.existsSync(path.join(config.webDir, "index.html"));
  const hasSite = fs.existsSync(path.join(config.siteDir, "index.html"));
  // index.html must never be cached (it points at the current hashed bundles); bundles can be cached forever.
  const setHeaders = (res: { setHeader(k: string, v: string): void }, filePath: string) =>
    res.setHeader("Cache-Control", /\.html$/.test(filePath) ? "no-cache" : /[\\/]assets[\\/]/.test(filePath) ? "public, max-age=31536000, immutable" : "public, max-age=3600");
  if (hasWeb) await app.register(fastifyStatic, { root: config.webDir, prefix: "/app/", cacheControl: false, setHeaders });
  if (hasSite) await app.register(fastifyStatic, { root: config.siteDir, prefix: "/", decorateReply: false, extensions: ["html"], cacheControl: false, setHeaders });

  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split("?")[0]!;
    if (req.method === "GET" && hasWeb && (url === "/app" || url.startsWith("/app/"))) return reply.sendFile("index.html", config.webDir);
    // Self-hosted installs open straight into the app; the landing page is for managed instances.
    if (req.method === "GET" && url === "/" && (!hasSite || config.mode === "selfhosted")) return reply.redirect("/app/");
    return reply.code(404).send({ error: "Not found" });
  });
  if (hasSite && config.mode === "selfhosted") app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" && req.url === "/") return reply.redirect("/app/");
  });

  await app.listen({ port: config.port, host: config.host });
  log.info(`PatchPilot (${config.mode}) listening on http://${config.host}:${config.port}`);
  if (config.mode === "selfhosted" && !accountClaimed(ensureSelfHostedAccount().accountId))
    log.warn("First run: open PatchPilot in your browser to create the admin account. Until then, anyone who can reach this port can claim it.");
  scheduleScans();
  if (config.mode === "selfhosted") scan(ensureSelfHostedAccount().hostId).catch(() => {});
}

main().catch((e) => {
  log.error("Fatal", e);
  process.exit(1);
});
