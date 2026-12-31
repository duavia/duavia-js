FROM node:22-bookworm AS web
WORKDIR /app
COPY web/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --prefer-offline --no-fund --no-audit
FROM engine
COPY --from=web /usr/local/bin/node /usr/local/bin/node
COPY --from=web /app/node_modules duavia/web/node_modules
COPY web/ duavia/web/
COPY web_runtime.py duavia/
USER 10001:10001
