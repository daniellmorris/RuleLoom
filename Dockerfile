# syntax=docker/dockerfile:1

FROM node:20-bookworm-slim AS build
WORKDIR /app
ENV CI=true

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

COPY . .
RUN npm ci
RUN npx --no-install prisma generate --schema prisma/schema.prisma
RUN npm run build
RUN npm prune --omit=dev

FROM node:20-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=4100 \
    RULE_LOOM_STORAGE_DRIVER="file" \
    RULE_LOOM_STORAGE_DIR="/app/workspace"

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /app /app
COPY docker/entrypoint.sh /usr/local/bin/ruleloom-entrypoint
COPY docker/orchestrator.yaml /app/config/orchestrator.yaml
COPY docker/runner.yaml /app/config/runner.yaml

RUN chmod +x /usr/local/bin/ruleloom-entrypoint \
  && mkdir -p /app/workspace

EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4100/__ruleloom/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["ruleloom-entrypoint"]
CMD ["node", "packages/rule-loom-orchestrator/dist/cli.js", "--config", "/app/config/orchestrator.yaml", "--port", "4100"]
