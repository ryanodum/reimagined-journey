# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json services/api/package.json services/worker/package.json ./
RUN corepack pnpm --filter @fsm/api... --filter @fsm/connectors... --filter @fsm/worker... install --prod --frozen-lockfile
RUN ln -s ../services/api/node_modules/pg node_modules/pg
COPY db/*.sql ./db/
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
COPY services/worker/src/ ./services/worker/src/
USER node
CMD ["node", "services/worker/src/main.ts"]
