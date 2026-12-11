# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
ARG APP_NAME=web
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json apps/web/package.json apps/sites/package.json apps/portal/package.json ./
RUN case "$APP_NAME" in web|sites|portal) ;; *) exit 1 ;; esac \
    && corepack pnpm --filter . --filter "@fsm/$APP_NAME..." --filter @fsm/sites... install --frozen-lockfile
COPY parity-manifest.json ./
COPY architecture/authorization.json architecture/entitlements.json ./architecture/
COPY --exclude=**/node_modules packages/ ./packages/
COPY apps/security-headers.mjs ./apps/
# Staff website previews import components and styles from the sites app.
COPY --exclude=node_modules --exclude=.next --exclude=.env* --exclude=*.tsbuildinfo apps/sites/ ./apps/sites/
COPY --exclude=node_modules --exclude=.next --exclude=.env* --exclude=*.tsbuildinfo apps/${APP_NAME}/ ./apps/${APP_NAME}/
ARG NEXT_PUBLIC_FSM_ENABLE_LEGACY_MODULES=false
ARG NEXT_PUBLIC_FSM_MAP_TILE_URL
ARG NEXT_PUBLIC_FSM_MAP_ATTRIBUTION
ARG NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY
ENV NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY=$NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY
ENV NEXT_TELEMETRY_DISABLED=1
# Limit Next's static generation to two workers on high-core-count build hosts.
RUN CIRCLE_NODE_TOTAL=3 NEXT_PRIVATE_STANDALONE=true corepack pnpm --filter "@fsm/$APP_NAME" run build \
    && mkdir -p "apps/$APP_NAME/public"

FROM node:24-bookworm-slim
ARG APP_NAME=web
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /app/apps/${APP_NAME}/.next/standalone/ ./
WORKDIR /app/apps/${APP_NAME}
COPY --from=build /app/apps/${APP_NAME}/public/ ./public/
COPY --from=build /app/apps/${APP_NAME}/.next/static/ ./.next/static/
RUN mkdir -p .next/cache && chown -R node:node .next
USER node
EXPOSE 3000
CMD ["node", "server.js"]
