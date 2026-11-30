import path from "node:path";
import fs from "node:fs";

/** Runtime configuration read once from the environment. */
export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "0.0.0.0",
  dataDir: path.resolve(process.env.PATCHPILOT_DATA_DIR ?? "data"),
  secret: process.env.PATCHPILOT_SECRET ?? "",
  password: process.env.PATCHPILOT_PASSWORD ?? "",
  geminiKeyEnv: process.env.GEMINI_API_KEY ?? "",
  githubToken: process.env.GITHUB_TOKEN ?? "",
  /** Host path prefix -> local path prefix, e.g. "/home/me/services=/services". */
  pathMap: parsePathMap(process.env.PATCHPILOT_PATH_MAP ?? ""),
  helperImage: process.env.PATCHPILOT_HELPER_IMAGE ?? "",
  webDir: path.resolve(process.env.PATCHPILOT_WEB_DIR ?? "dist/web"),
  siteDir: path.resolve(process.env.PATCHPILOT_SITE_DIR ?? "site"),
  /** selfhosted: one implicit account + the local Docker socket. managed: sign-up accounts, agents only. */
  mode: (process.env.PATCHPILOT_MODE === "managed" ? "managed" : "selfhosted") as "selfhosted" | "managed",
  /** Managed mode: "open" lets anyone sign up, "closed" only allows existing accounts. */
  signup: (process.env.PATCHPILOT_SIGNUP ?? "open") as "open" | "closed",
  /** Public URL agents connect to (shown in install commands). */
  publicUrl: (process.env.PATCHPILOT_PUBLIC_URL ?? "").replace(/\/+$/, ""),
  /** Image name shown in agent install commands. */
  agentImage: process.env.PATCHPILOT_AGENT_IMAGE ?? "patchpilot:latest",
};

fs.mkdirSync(config.dataDir, { recursive: true });

function parsePathMap(raw: string): Array<[string, string]> {
  return raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i), p.slice(i + 1)] as [string, string];
    })
    .filter(([a, b]) => a && b);
}

/** Translate a path as seen by the Docker host into a path PatchPilot can open. */
export function mapHostPath(p: string): string {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const np = norm(p);
  for (const [from, to] of config.pathMap) {
    const nf = norm(from);
    if (np.toLowerCase() === nf.toLowerCase() || np.toLowerCase().startsWith(nf.toLowerCase() + "/")) {
      return norm(to) + np.slice(nf.length);
    }
  }
  return p;
}
