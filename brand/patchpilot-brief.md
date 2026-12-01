# PatchPilot: product brief

**One line:** PatchPilot keeps your self-hosted Docker apps up to date safely. It finds updates, researches what changed, plans the upgrade with AI, and runs it with backups and automatic rollback.

**Pronunciation:** "Patch-Pilot" (PATCH-pie-lut). Two words run together, both stressed.

## The problem
People who self-host (homelabbers, small teams, indie devs) run dozens of containers: Postgres, Redis, Nextcloud, Immich, Jellyfin, and more. Updating them is scary:
- You don't know which containers are out of date.
- Release notes are scattered across GitHub, Docker Hub and blogs.
- Major versions break things. A Postgres 16 → 17 upgrade needs a dump and restore, and getting it wrong loses data.
- Watchtower-style auto-updaters pull blindly and can break your stack at 3 a.m.

## What PatchPilot does
1. **Discovers** every container on your Docker hosts (local socket, SSH, or a lightweight agent).
2. **Detects updates** using digests and semantic versions, and keeps two kinds apart. An **update** stays on the same version line (new build, patch, minor) and is low risk. An **upgrade** moves to a new major version: a deliberate choice, never applied silently.
3. **Researches** the official release notes and changelogs, and lists every source with its URL.
4. **Plans with AI** (Google Gemini, bring your own key). The plan is step by step, includes a risk rating and a reviewer pass, and passes hard safety guards: backups are added automatically before anything touches data.
5. **Asks only what it needs to**, in plain words.
6. **Runs the upgrade** with live logs and health checks. If a step fails, it **pauses, diagnoses the problem and asks you**: apply a fix, retry, skip or roll back. It never just quits.
7. **Rolls back automatically**, including for floating tags like `:latest`.
8. **Shows the AI cost** of every plan and run in your own currency. A typical plan costs about 3 cents.

## Stack-level plans
PatchPilot plans a whole Docker Compose project together (for example app, database and cache), so ordering and dependencies are handled for you.

## Two ways to use it
- **Self-hosted (free, open):** one `docker compose up`. You create an admin account in the browser on first run and add your Gemini key in Settings. Nothing is stored in `.env`.
- **Managed (cloud):** sign up, install a tiny outbound-only agent on each server, and manage everything from one dashboard.

## Audience
Homelabbers, self-hosters, small DevOps teams, and developers running Docker Compose stacks on a VPS or home server.

## Tone and voice
Calm, confident, a bit nerdy. Plain words over jargon. Reassuring about safety, never hype. Short sentences.
Taglines:
- "Update your containers without the fear."
- "Your AI co-pilot for Docker upgrades."
- "Backups first. Rollback always."

## Visual identity
- Logo: a white "P" with a green check mark on an indigo rounded square (patch applied, safely).
- Colours: Indigo #5B5BD6 (primary), #7C7CF2 (light accent), Night #0B0D13 (dark background), Mint #3CCF8E (success), Amber #F2B14C (warning), Red #F2666F (danger).
- Fonts: Inter (UI and headlines), JetBrains Mono (code and versions).
- Look: a dark, clean dashboard UI; version tags in monospace; green checks for success.

## Call to action
"Try PatchPilot: self-host it free in one command, or join the managed beta."
