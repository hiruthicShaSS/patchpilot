# syntax=docker/dockerfile:1

# ---- build ----
# Build once on the runner's platform: the output is plain JS (no native modules), so it is
# identical for every target architecture.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
COPY site ./site
COPY scripts ./scripts
RUN npm run build

# ---- docker CLI + compose plugin ----
FROM docker:29-cli AS dockercli

# ---- runtime (one image: `server` by default, `agent` for the agent) ----
# Plain Alpine plus the node binary only: the app is a single bundled file, so npm, corepack and yarn
# from the Node image would be dead weight.
FROM node:24-alpine AS node
FROM alpine:3.22
LABEL org.opencontainers.image.title="PatchPilot" \
      org.opencontainers.image.description="Finds outdated Docker containers, plans safe upgrades with Gemini, and runs them with backups and automatic rollback." \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/hiruthicShaSS/patchpilot" \
      patchpilot.ignore="true"
RUN apk add --no-cache libstdc++ libgcc tini openssh-client ca-certificates tar
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
WORKDIR /app
COPY --from=build /app/dist/bundle ./bundle
COPY --from=build /app/dist/web ./web
COPY --from=build /app/site ./site
COPY docker-entrypoint.sh /usr/local/bin/patchpilot
RUN chmod +x /usr/local/bin/patchpilot
ENV NODE_ENV=production \
    PORT=8787 \
    PATCHPILOT_DATA_DIR=/data \
    PATCHPILOT_WEB_DIR=/app/web \
    PATCHPILOT_SITE_DIR=/app/site \
    NODE_OPTIONS="--max-old-space-size=128" \
    UV_THREADPOOL_SIZE=2
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD [ "$(cat /proc/1/cmdline | tr '\0' ' ' | grep -c agent)" = "1" ] || wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1
# Happy-eyeballs address racing times out on some Docker networks (seen on Docker Desktop), so the
# entrypoint runs node with --no-network-family-autoselection.
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/patchpilot"]
CMD ["server"]
