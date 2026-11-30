#!/usr/bin/env python3
"""Deploy a managed PatchPilot instance to a Docker host over SSH.

Builds the image locally, streams it (docker save | gzip | ssh docker load) so the server never
builds anything, uploads deploy/docker-compose.managed.yml, writes .env only if it doesn't exist
(the server's .env is the source of truth afterwards), and starts it with whichever compose the
server has (docker compose or docker-compose).

  python scripts/deploy.py user@host --dir '~/services/patchpilot' --port 1055 \
      --public-url https://patchpilot.example.com --stacks /home/user/services [--agent] [--exclude 'vaultwarden*']

Options --port/--public-url/--stacks/--exclude only seed a NEW .env; use --set KEY=VALUE to change an existing one.
"""
import argparse
import gzip
import os
import secrets
import shlex
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(cmd, **kw):
    print("+", cmd if isinstance(cmd, str) else " ".join(shlex.quote(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kw)


def ssh(target, remote, capture=False, input_bytes=None):
    args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", target, remote]
    if capture:
        return subprocess.run(args, check=True, capture_output=True, text=True).stdout
    return run(args, input=input_bytes)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("target")
    ap.add_argument("--mode", choices=["selfhosted", "managed"], default="selfhosted")
    ap.add_argument("--dir", default="~/services/patchpilot")
    ap.add_argument("--port", default="8787")
    ap.add_argument("--public-url", default="")
    ap.add_argument("--stacks", default="")
    ap.add_argument("--exclude", default="")
    ap.add_argument("--agent", action="store_true", help="also start the agent service (needs PATCHPILOT_AGENT_TOKEN in .env)")
    ap.add_argument("--set", action="append", default=[], help="KEY=VALUE to upsert into the remote .env")
    ap.add_argument("--skip-build", action="store_true")
    args = ap.parse_args()

    tag = time.strftime("%Y%m%d-%H%M%S")
    image = f"patchpilot:{tag}"
    if not args.skip_build:
        run(["docker", "build", "-t", image, "-t", "patchpilot:latest", ROOT])
        print("Streaming image to", args.target, flush=True)
        save = subprocess.Popen(["docker", "save", image], stdout=subprocess.PIPE)
        load = subprocess.Popen(["ssh", "-o", "BatchMode=yes", args.target, "gunzip | docker load"], stdin=subprocess.PIPE)
        with gzip.GzipFile(fileobj=load.stdin, mode="wb", compresslevel=1) as gz:
            while chunk := save.stdout.read(1 << 20):
                gz.write(chunk)
        load.stdin.close()
        if save.wait() or load.wait():
            sys.exit("image transfer failed")
        ssh(args.target, f"docker tag {image} patchpilot:latest")

    d = args.dir
    ssh(args.target, f"mkdir -p {d}/backups")
    with open(os.path.join(ROOT, "deploy", f"docker-compose.{args.mode}.yml"), "rb") as f:
        ssh(args.target, f"cat > {d}/docker-compose.yml", input_bytes=f.read())

    has_env = ssh(args.target, f"test -f {d}/.env && echo yes || echo no", capture=True).strip() == "yes"
    if not has_env:
        env = {
            "PATCHPILOT_SECRET": secrets.token_hex(32),
            "PATCHPILOT_PORT": args.port,
            "PATCHPILOT_PUBLIC_URL": args.public_url,
            "PATCHPILOT_STACKS_DIR": args.stacks,
            "PATCHPILOT_EXCLUDE": args.exclude,
        }
        if args.mode == "managed":
            env.update({"PATCHPILOT_SIGNUP": "closed", "PATCHPILOT_AGENT_READONLY": "true", "PATCHPILOT_AGENT_TOKEN": ""})
        else:
            # A UI password is generated once; read it on the server with: grep PATCHPILOT_PASSWORD .env
            env["PATCHPILOT_PASSWORD"] = secrets.token_urlsafe(18)
        body = "".join(f"{k}={v}\n" for k, v in env.items())
        ssh(args.target, f"umask 077 && cat > {d}/.env", input_bytes=body.encode())
        print("Wrote a new .env (secret and password generated on the server's copy only; never printed).")
    for kv in args.set:
        k, _, v = kv.partition("=")
        script = f"cd {d} && touch .env && (grep -v '^{k}=' .env > .env.tmp || true) && printf '%s=%s\\n' {shlex.quote(k)} {shlex.quote(v)} >> .env.tmp && mv .env.tmp .env && chmod 600 .env"
        ssh(args.target, script)
    ssh(args.target, f"cd {d} && sed -i 's/^PATCHPILOT_TAG=.*//' .env && echo PATCHPILOT_TAG={tag} >> .env" if not args.skip_build else "true")

    compose = "docker compose" if ssh(args.target, "docker compose version >/dev/null 2>&1 && echo v2 || echo v1", capture=True).strip() == "v2" else "docker-compose"
    profile = "--profile agent " if args.agent else ""
    ssh(args.target, f"cd {d} && {compose} {profile}up -d")
    ssh(args.target, f"cd {d} && {compose} ps")


if __name__ == "__main__":
    main()
