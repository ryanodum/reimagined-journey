# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json services/api/package.json ./
RUN corepack pnpm --filter @fsm/api... --filter @fsm/connectors... install --prod --frozen-lockfile
# ESM imports in tools/migrate.ts resolve pg from the workspace root.
RUN ln -s ../services/api/node_modules/pg node_modules/pg
COPY db/*.sql ./db/
# Migration history hashes the SQL bytes. Package the repository's LF form on every build host.
RUN sed -i 's/\r$//' db/*.sql

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates poppler-utils ffmpeg tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app ./
COPY tools/migrate.ts ./tools/
COPY parity-manifest.json ./
COPY architecture/authorization.json architecture/entitlements.json ./architecture/
COPY --exclude=**/node_modules --exclude=**/test packages/ ./packages/
COPY services/api/src/ ./services/api/src/
EXPOSE 4000
USER node
CMD ["node", "services/api/src/main.ts"]
