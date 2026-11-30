import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { markInterruptedRuns } from "./db.js";
import { registerRoutes } from "./routes.js";
import { scan, scheduleScans } from "./scanner.js";
import { log } from "./log.js";

async function main() {
  markInterruptedRuns();
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  await registerRoutes(app);

  if (fs.existsSync(path.join(config.webDir, "index.html"))) {
    await app.register(fastifyStatic, { root: config.webDir, maxAge: "1h", immutable: false });
    // SPA fallback: any non-API GET serves index.html.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) return reply.sendFile("index.html");
      return reply.code(404).send({ error: "Not found" });
    });
  }

  await app.listen({ port: config.port, host: config.host });
  log.info(`PatchPilot listening on http://${config.host}:${config.port}`);
  if (!config.password) log.warn("PATCHPILOT_PASSWORD is not set: anyone who can reach this port controls your Docker host.");
  scheduleScans();
  scan().catch(() => {});
}

main().catch((e) => {
  log.error("Fatal", e);
  process.exit(1);
});
