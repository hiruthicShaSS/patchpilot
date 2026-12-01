/**
 * Admin CLI for operators (run inside the server container):
 *   docker exec patchpilot node dist/server/cli.js accounts
 *   docker exec patchpilot node dist/server/cli.js add-agent --name homeserver [--email you@example.com]
 * add-agent prints ONLY the new token on stdout, so it can be piped straight into a .env file.
 */
import { createHost, findAccountByEmail, listHosts, db } from "./db.js";
import { hashToken, newAgentToken } from "./agent/hub.js";

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

function firstAccountId(): number | null {
  const r = db.prepare("SELECT id FROM accounts ORDER BY id LIMIT 1").get() as { id: number } | undefined;
  return r?.id ?? null;
}

if (cmd === "accounts") {
  for (const a of db.prepare("SELECT id, email, created_at FROM accounts ORDER BY id").all() as any[]) {
    console.log(`${a.id}\t${a.email}\t${a.created_at}\t${listHosts(a.id).length} hosts`);
  }
} else if (cmd === "add-agent") {
  const name = opt("name");
  if (!name) {
    console.error("--name is required");
    process.exit(2);
  }
  const email = opt("email");
  const accountId = email ? findAccountByEmail(email)?.id ?? null : firstAccountId();
  if (!accountId) {
    console.error(email ? `No account ${email}` : "No accounts yet: sign up first.");
    process.exit(1);
  }
  const existing = listHosts(accountId).find((h) => h.kind === "agent" && h.name === name);
  if (existing) {
    console.error(`Host "${name}" already exists (id ${existing.id}); use "New token" in the UI to rotate it.`);
    process.exit(1);
  }
  const token = newAgentToken();
  const id = createHost(accountId, { name, kind: "agent", tokenHash: hashToken(token) });
  console.error(`Created agent host #${id} "${name}" for account ${accountId}.`);
  process.stdout.write(token + "\n");
} else {
  console.error("usage: cli.js accounts | add-agent --name <name> [--email <email>]");
  process.exit(2);
}
