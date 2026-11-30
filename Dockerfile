# syntax=docker/dockerfile:1

# ---- build ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- docker CLI + compose plugin ----
FROM docker:29-cli AS dockercli

# ---- runtime ----
FROM node:24-alpine
LABEL org.opencontainers.image.title="PatchPilot" \
      org.opencontainers.image.description="Finds outdated Docker containers, plans safe upgrades with Gemini, and runs them with backups and automatic rollback." \
      org.opencontainers.image.licenses="MIT" \
      patchpilot.ignore="true"
RUN apk add --no-cache tini openssh-client ca-certificates tar
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
ENV NODE_ENV=production \
    PORT=8787 \
    PATCHPILOT_DATA_DIR=/data \
    PATCHPILOT_WEB_DIR=/app/dist/web \
    NODE_OPTIONS="--max-old-space-size=192"
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
# Happy-eyeballs address racing times out on some Docker networks (seen on Docker Desktop); plain
# OS-ordered connects are reliable and registries are fine with it.
CMD ["node", "--no-warnings=ExperimentalWarning", "--no-network-family-autoselection", "dist/server/index.js"]
