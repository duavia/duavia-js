FROM node:22-bookworm AS web
WORKDIR /app
COPY web/package*.json web/native.sh ./
RUN --mount=type=cache,target=/root/.npm sh native.sh
FROM native-engine AS native-js
COPY --from=web /usr/local/bin/node /usr/local/bin/node
COPY --from=web /app/node_modules duavia/web/node_modules
COPY web/ duavia/web/
USER 10001:10001
FROM engine
COPY --from=web /usr/local/bin/node /usr/local/bin/node
COPY --from=web /app/node_modules duavia/web/node_modules
COPY web/ duavia/web/
COPY web_runtime.py duavia/
USER 10001:10001
