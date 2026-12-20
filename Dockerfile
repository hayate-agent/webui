FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts
COPY scripts ./scripts
COPY dashboard ./dashboard
COPY pi-adapter/project-pricing.mjs ./pi-adapter/project-pricing.mjs
ARG HAYATE_WEBUI_REVISION=
ARG HAYATE_WEBUI_COMMITS=
ENV HAYATE_WEBUI_REVISION=$HAYATE_WEBUI_REVISION HAYATE_WEBUI_COMMITS=$HAYATE_WEBUI_COMMITS
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json LICENSE ./
EXPOSE 3210

FROM runtime AS frontend
COPY --from=build --chown=node:node /build/dist/public ./dist/public
COPY --chown=node:node server/frontend-main.mjs server/frontend.mjs server/lifecycle.mjs server/listener.mjs server/web-assets.mjs server/bounded-http.mjs ./server/
USER node
CMD ["node", "server/frontend-main.mjs"]

FROM runtime AS gateway
ENV HAYATE_WEBUI_MODE=api-only
# Voice sockets are imported at startup, even when voice is disabled.
COPY --from=build --chown=node:node /build/node_modules/ws ./node_modules/ws
COPY --chown=node:node server ./server
# Backend data directory (Work Items SQLite, instance ID); compose.yaml mounts a volume here.
RUN mkdir -p /home/node/.local/state/hayate-webui && chown -R node:node /home/node/.local
USER node
# Check the actual runtime dependency graph before publishing gateway or combined.
RUN node --input-type=module -e "await import('./server/server.mjs')"
CMD ["node", "server/main.mjs"]

# Keep the existing default image and invocation compatible.
FROM gateway AS combined
ENV HAYATE_WEBUI_MODE=combined
COPY --from=build --chown=node:node /build/dist ./dist
