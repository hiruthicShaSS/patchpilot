<p align="center">
  <img src="brand/patchpilot-logo-light.svg#gh-light-mode-only" alt="PatchPilot" height="64">
  <img src="brand/patchpilot-logo-dark.svg#gh-dark-mode-only" alt="PatchPilot" height="64">
</p>

<p align="center"><strong>Update your Docker containers without the fear.</strong></p>

<p align="center">
  <a href="https://github.com/hiruthicShaSS/patchpilot/actions/workflows/docker.yml"><img src="https://github.com/hiruthicShaSS/patchpilot/actions/workflows/docker.yml/badge.svg" alt="Build"></a>
  <a href="https://github.com/hiruthicShaSS/patchpilot/pkgs/container/patchpilot"><img src="https://img.shields.io/badge/image-ghcr.io%2Fhiruthicshass%2Fpatchpilot-5B5BD6?logo=docker&logoColor=white" alt="Image"></a>
  <img src="https://img.shields.io/badge/arch-amd64%20%7C%20arm64-3CCF8E" alt="amd64 | arm64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT"></a>
</p>

**PatchPilot finds outdated Docker containers, reads their release notes, plans a safe upgrade for *your* setup with Gemini, and then runs it: backups first, live logs, automatic rollback. If a step fails, it stops, works out why, and asks you what to do.**

Once a home server has dozens of containers, updating them one by one takes forever, and blind auto-updaters break things. PatchPilot sits in between: you approve every plan, it does the careful work.

| Dashboard | Plan | Run |
| --- | --- | --- |
| ![Dashboard: 68 containers, updates and upgrades kept apart](docs/screenshots/dashboard.png) | ![Plan: summary, breaking changes, sources and steps](docs/screenshots/plan.png) | ![Run: what changed, AI cost, steps and live logs](docs/screenshots/run.png) |

Tools like Diun, What's Up Docker, dockcheck and Renovate tell you *that* an update exists. PatchPilot also works out *how* to apply it to your compose stack without losing data:

- **Discover**: every container on the host, grouped by compose project, with its image, tag, running digest, volumes, bind mounts, env var *names*, networks and `depends_on`. Databases and anything with a data volume are flagged as stateful.
- **Detect updates**: digest comparison for floating tags (`latest`, `17-alpine`, `2`), and proper version ordering for pinned tags (patch / minor / major, keeping the same suffix such as `-alpine`). Works with Docker Hub, GHCR, Quay and any OCI registry. Local and private images show as *untracked*, not as errors.
- **Research**: release notes between the running and target versions from the image's OCI source label, GitHub releases, CHANGELOG files, `UPGRADING.md`/migration guides, the project's official site, PostgreSQL's release notes and the Docker Hub description, plus a Gemini web search (Google Search grounding) that finds the official upgrade notes. PatchPilot fetches those pages itself, and only their content counts as evidence. Results are cached per image and version pair.
- **Plan**: Gemini turns that evidence plus your container's real setup into a structured runbook. A second Gemini pass reviews the plan, and deterministic guards in code have the final say.
- **Ask only when needed**: if the upgrade needs something PatchPilot can't find (an email address, a domain, an API key, a new required env var, a choice between options), you get a short form. Everything else is automatic.
- **Execute**: after you approve, PatchPilot dumps databases, archives volumes, edits the compose file (keeping a `.bak`), pulls, recreates, waits for health and verifies. If anything fails, it rolls back the files, the data and the container on its own. Every run is kept in the history with full logs.
- **Plan a whole stack**: one plan for several services of a compose project, with shared backups, dependencies upgraded first, a health check per service and one rollback for everything (**Plan whole stack** on the stack header).
- **Cached plans, with sources**: plans are kept until you refresh them. The plan page shows when it was generated and when its sources were fetched, and lists every source (release notes, upgrade guides, official docs, web results) with the ones a breaking change cites. **Re-plan** reuses the sources; **Refresh sources & plan** fetches everything again.
- **AI cost you can see and control**: every Gemini call is metered (input, cached, output and thinking tokens, web searches) and priced at Google's list prices in your own currency. Plans show their cost, runs show *plan + this run = total*, and Settings shows the month. Three cost modes: **Economy** (Flash everywhere, about 90% cheaper), **Balanced** (default: Pro plans with medium thinking, Flash reviews only risky plans, about 70% cheaper than full Pro), **Thorough** (Pro with full thinking for everything). Prompts put the large shared context first so Gemini's implicit cache can discount repeats, release notes are condensed, the Docker Hub description and web search are only used when real notes are thin, and successful runs don't call the AI at all.
- **Updates vs. upgrades**: an *update* stays on your tag's version line (new build, patch, minor); an *upgrade* moves to a new major. They're counted and offered separately, never chosen for you, and every plan states in plain words what it changes and what it leaves out.
- **Pick any version**: the suggested target is the smallest safe step, but you can open **Versions** on any container (or **Change version** on a plan) to see every newer release with the same tag format and plan exactly that one.
- **Restore points**: every service (or upgrade stage) that passes its health check becomes a restore point. If a later step fails you can keep what already worked and undo only the rest, or roll back everything.
- **Upgrades that can't skip versions**: Nextcloud (one major at a time), MongoDB (each release series), MySQL (5.7 → 8.0 → 8.4) and GitLab (its required stops) are upgraded in stages, each backed up and health-checked, using tags that really exist in the registry.
- **Data checked after a restore**: before a PostgreSQL or MySQL/MariaDB dump, every table's row count is recorded; after restoring into the new version, a missing table or a different count stops the run.
- **Security advisories and release age**: each update shows the published advisories affecting your running version and whether the update fixes them, plus how old the new release is.
- **Release groups**: services from the same publisher on the same version (an app and its worker or ML service) are flagged and planned together.
- **Automatic routine updates (opt-in)**: new builds, patches and optionally minors can apply on their own, inside a time window, after a minimum release age (security fixes skip the wait). New builds and patches use a deterministic plan with no AI cost; majors are never automatic; a failed automatic update rolls back at once. Per container: `patchpilot.auto=off|digest|patch|minor`.
- **Learns how you work**: tell it your preferences once (*About you & your setup*), and it keeps an editable memory of lessons from answers, rejected plans, failed runs and rollbacks. Relevant lessons go into every future plan.
- **Self-hosted or managed**: run it yourself as one container, or run a multi-account instance where each machine only needs a small **agent** that connects out over WebSocket. No ports to open, backups stay on the machine.

Website and docs live in `site/` (served at `/` and `/docs/`); the app is at `/app/`.

<p align="center"><em>Containers → Plan (cited breaking changes, exact diffs and commands) → Approve → Live run → Done or rolled back.</em></p>

---

## Quick start

You need Docker with Compose and a free [Gemini API key](https://aistudio.google.com/apikey). The image is published for `linux/amd64` and `linux/arm64` (Raspberry Pi 4/5 included).

```bash
mkdir patchpilot && cd patchpilot
curl -fsSLO https://raw.githubusercontent.com/hiruthicShaSS/patchpilot/main/docker-compose.yml
echo "PATCHPILOT_STACKS_DIR=/home/me/services" > .env   # the folder that holds your compose projects
docker compose up -d                                    # or: docker-compose up -d
```

Open <http://localhost:8787>. The first screen creates your admin account (email and password; there are no passwords in env files). Then go to **Settings**, paste a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) and click **Test key**. The first scan runs on startup; after that use **Scan now** or the schedule (12 hours by default).

### What the compose file mounts, and why

| Mount | Why |
| --- | --- |
| `/var/run/docker.sock` | Discovery and execution use the Docker CLI against your engine. |
| `patchpilot-data:/data` | SQLite database (settings, scans, plans, run history) and the generated secret if you didn't set one. |
| `./backups:/backups` | Database dumps and volume archives. Mount somewhere with space. |
| `${PATCHPILOT_STACKS_DIR}` → same path | Your compose projects, **at the same path as on the host**. Compose labels record host paths; mounting them 1:1 lets PatchPilot read and edit the files, and lets relative bind mounts keep working when it runs `compose up`. |

If you can't mount at the same path (for example Docker Desktop on Windows), set `PATCHPILOT_PATH_MAP=<host prefix>=<container prefix>`. This works for stacks that only use named volumes. See `e2e/docker-compose.e2e.yml`.

### Configuration

| Variable | Default | |
| --- | --- | --- |
| `PATCHPILOT_SECRET` | generated into `/data` | Encrypts the stored Gemini key, SMTP URL and your answers (AES-256-GCM, key derived with scrypt). |
| *(first run)* | | The UI asks you to create the admin account. Do that right after starting: until then, anyone who can reach the port could claim it. |
| `GEMINI_API_KEY` | | Optional; a key saved in Settings takes precedence. |
| `PATCHPILOT_PLAN_MODEL` / `PATCHPILOT_FAST_MODEL` | `gemini-3.1-pro-preview` / `gemini-3.8-flash` | Also selectable in Settings from the models your key can use. If the planning model is unavailable, PatchPilot falls back to the next one. |
| `PATCHPILOT_EXCLUDE` | | Comma-separated container or project names (`*` wildcards) that PatchPilot never inspects or touches. Containers labelled `patchpilot.ignore=true` are skipped too, PatchPilot itself included. |
| *(label)* `patchpilot.auto` | | Per-container automatic updates: `off`, `digest`, `patch` or `minor`; overrides the account setting. |
| `GITHUB_TOKEN` | | Raises the GitHub API rate limit for release-note research (no scopes needed). |
| `PATCHPILOT_SCAN_INTERVAL_HOURS` | `12` | `0` turns off scheduled scans. |
| `PATCHPILOT_HOST_MODE` / `PATCHPILOT_SSH_TARGET` | `local` | `ssh` + `user@host` to manage a remote engine over SSH (mount your key and `known_hosts` into `/root/.ssh`). |
| `PATCHPILOT_COMPOSE` | `auto` | `docker compose` (v2 plugin), `docker-compose` (standalone), or auto-detect. |
| `PATCHPILOT_SMTP_URL`, `PATCHPILOT_MAIL_FROM` | | Email notifications (can also be set in Settings). |

Notifications (new updates, finished upgrades, rollbacks) go to a webhook (Discord, Slack, ntfy, Gotify and similar) and/or email.

---

## The safety model

PatchPilot treats the LLM as a helpful but untrusted planner. Safety comes from layers, and the deterministic ones decide.

### 1. What Gemini sees

Only container metadata (image, tag, mounts, env var **names**, networks, dependencies) and the gathered release notes. Environment variable **values are never read**. Secret answers you type into a question form are encrypted at rest and **never sent to Gemini**: the plan refers to them as `{{answer:q1}}` and they are substituted only at execution time and masked in logs. The API key is never returned to the browser and is scrubbed from logs.

### 2. Prompt rules

The planner prompt requires a strict JSON schema (`responseJsonSchema`) and:

- uses only facts from the supplied evidence, and cites the release-note URL plus a **verbatim excerpt** for every breaking change;
- puts unknowns in `questions` instead of guessing;
- treats every database major version jump (Postgres, MySQL/MariaDB, Mongo) as `manual_steps`, done as dump → **new volume** → restore, with the old volume left untouched;
- never deletes, prunes or recreates volumes;
- gives every step a verification and every plan a health check and a rollback.

### 3. Independent review

A second Gemini call, with a reviewer prompt, checks the plan against a checklist: is there a backup before each destructive step, is a database major version handled, does every env var exist or come from an answer, is there a health check, would the rollback work, are the commands valid for compose v1 and v2, and are any values guessed. Serious findings trigger one revision. Any verdict other than "ok" raises the risk level.

### 4. Deterministic guards (in code, not prompts)

`src/server/plan/guards.ts` runs on every plan and wins over anything the model says:

- **Allowed step types only**: `backup`, `edit_compose`, `pull`, `recreate`, `exec`, `wait_healthy`, `verify_http`, `restore`, `ask_user`. There is no free-form shell.
- **Destructive commands are rejected**: `docker volume rm`, `rm -rf`, `compose down -v`, any `prune`, `DROP DATABASE`, `FLUSHALL` and similar. The executor checks again before running anything.
- **Backups come first**: any step that can change data (`recreate`, `exec`, `restore` or a volume swap on a stateful container) must have a backup of that container before it. If it doesn't, the guard inserts a logical dump plus a volume archive.
- **Database majors**: the risk is forced to `manual_steps`, a logical dump is required, and a Postgres major upgrade without a new volume and a restore step is blocked.
- **No image swaps**: `edit_compose` may only change the tag of the same repository, and only to the target version.
- **Stack boundary**: steps may only touch containers in the same compose project.
- **Citations are checked**: each quoted excerpt must actually appear in the gathered evidence. Unverified claims are flagged, and if they apply to your setup the risk goes up.
- **No placeholder secrets**: values like `changeme` or `<your-key>` are rejected; they must come from a question.
- `exec` steps are shown verbatim and need an explicit checkbox before approval, as do `manual_steps` plans. `blocked` plans can't run.

### 5. Execution and rollback

- One run at a time. Every command and its output is streamed to the UI (SSE) and stored.
- Backups: `pg_dumpall`, `mysqldump`/`mariadb-dump`, `mongodump`, Redis `BGSAVE` plus a copy of `dump.rdb`, and `tar` of named volumes (the container is stopped briefly for a consistent copy). Backups are checked to be non-empty.
- Compose edits keep formatting and comments, write `<file>.patchpilot-run<N>.bak`, and are validated with `compose config -q`. Images set through `${VAR}` are updated in `.env` instead.
- **Automatic rollback** on any failure after the first change: original compose files and `.env` are restored, volumes of stateful containers the new version ran against are restored from their archives (after a *safety archive* of the current contents, so nothing is lost), and the previous version is recreated and health-checked. Successful runs keep a **Roll back** button.
- PatchPilot never deletes old images, volumes or backups.

---

## Managed mode and agents

Set `PATCHPILOT_MODE=managed` to run a multi-account instance: email/password sign-up (`PATCHPILOT_SIGNUP=open|closed`; the first account can always sign up), per-account Gemini keys, settings and memory, and **agents only** (don't mount the Docker socket into a managed server).

Each managed machine runs the same image with the `agent` command:

```bash
docker run -d --name patchpilot-agent --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /home/me/services:/home/me/services \
  -v /var/backups/patchpilot:/backups \
  -e PATCHPILOT_URL=https://patchpilot.example.com \
  -e PATCHPILOT_AGENT_TOKEN=ppa_… \
  ghcr.io/hiruthicshass/patchpilot:latest agent
```

The agent connects out and enforces its own allow-list, whatever the server asks: `docker`/`docker compose` only, no prune/volume removal/`down -v`/`rm`, helper containers only from its own image with volume mounts only, file access only to compose, `.env` and backup files (optionally limited with `PATCHPILOT_AGENT_ROOTS`), and backups only into its own backup directory. `PATCHPILOT_AGENT_READONLY=true` limits it to discovery. Self-hosted instances can use agents (and SSH hosts) too, to manage several machines from one UI.

`scripts/deploy.py user@host --port … --public-url … --stacks …` builds the image locally, streams it to a server, and starts `deploy/docker-compose.managed.yml` there (add `--agent` once `PATCHPILOT_AGENT_TOKEN` is in the server's `.env`).

## Images and releases

Every push to `main` runs the tests and publishes `ghcr.io/hiruthicshass/patchpilot:latest` (plus a `sha-<commit>` tag) for amd64 and arm64 through GitHub Actions ([`.github/workflows/docker.yml`](.github/workflows/docker.yml)). Tagging a release `vX.Y.Z` also publishes `X.Y.Z` and `X.Y`. Pin one of those in production instead of `latest`, and let PatchPilot tell you when a new one is out.

To build the image yourself: `docker build -t patchpilot .`, or uncomment `build: .` in `docker-compose.yml`.

## Development

```bash
git clone https://github.com/hiruthicShaSS/patchpilot && cd patchpilot
npm install
cp .env.example .env
npm run dev          # API on :8787 (tsx watch) + Vite on :5173
npm test             # vitest: versions, registry clients, guards, executor (Docker mocked), compose edits
npm run typecheck
npm run build && npm start
```

Stack: TypeScript, Fastify, SQLite (`node:sqlite`, no native modules), React 19 + Vite + Tailwind v4, lucide icons. The runtime image is plain Alpine with the Node binary, the Docker CLI and compose, and one bundled server file (no `node_modules`): about 75 MB to download and about 30 MB of RAM at idle, capped at 192 MB and one CPU by the compose file. Backup helpers run with a low CPU weight so they never starve your apps.

### End-to-end test stack

`e2e/stacks/demo` is a throwaway compose project (`postgres:16.2-alpine`, `redis:7.2.4-alpine`, `traefik/whoami:v1.10.0`) for local Docker. Its Redis health check pins the exact version, so **any** Redis upgrade fails its health check, which is a reliable way to watch PatchPilot roll back automatically. `e2e/inject-plan.ts` injects a hand-written plan (still validated by the guards) so the executor can be exercised without an API key.

```bash
cd e2e/stacks/demo && docker compose up -d
```

### Layout

```
src/server/
  docker/discovery.ts     container + compose discovery
  registry/               image refs, OCI registry client (bearer challenge, pagination)
  versions/semver.ts      tag parsing and comparison
  updates.ts              digest / semver update detection
  research/research.ts    GitHub releases, CHANGELOG, PostgreSQL notes, Docker Hub
  llm/                    Gemini REST client, JSON schemas, prompts
  plan/guards.ts          deterministic plan validator
  plan/planner.ts         research → plan → review → revise → guard
  exec/                   compose editing, dry-run previews, executor + rollback
  runs.ts                 run lifecycle, SSE events, notifications
src/web/                  React UI
```

## Limitations

- Containers not managed by Docker Compose are shown but can't be upgraded.
- Release-note quality limits plan quality. When PatchPilot finds no notes, it says so and raises the risk rather than guessing.
- Redis and Mongo restores go through their volume archive. Postgres and MySQL can also be restored from their logical dump.

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck && npm test` before opening a PR; CI runs the same checks. For anything that touches planning or execution, add a test next to the existing ones in `test/` (the guards and the executor are covered with Docker mocked).

## License

[MIT](LICENSE)
