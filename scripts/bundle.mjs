// Bundles the server and the agent into two self-contained files (dist/bundle/*.mjs) so the runtime
// image needs no node_modules at all. `tsc` still type-checks and builds dist/server for development.
import { build } from "esbuild";

const shared = {
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: true,
  legalComments: "eof",
  logLevel: "warning",
  // Some dependencies still call require() for Node built-ins; give ESM bundles a require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};

await Promise.all([
  build({ ...shared, entryPoints: ["src/server/index.ts"], outfile: "dist/bundle/server.mjs" }),
  build({ ...shared, entryPoints: ["src/server/agent/agent-main.ts"], outfile: "dist/bundle/agent.mjs" }),
  build({ ...shared, entryPoints: ["src/server/cli.ts"], outfile: "dist/bundle/cli.mjs" }),
]);
console.log("bundled dist/bundle/{server,agent,cli}.mjs");
