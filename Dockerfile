# Silica as a container: the MCP service (`silica mcp --http`), with no LLM in it.
#
#   docker build -t silica .
#   docker run --read-only --tmpfs /tmp -v silica-state:/state \
#     -v "$PWD/silica.config.yaml:/config/silica.config.yaml:ro" -e SILICA_TOKEN_TEAM_A=... \
#     -p 127.0.0.1:8787:8787 silica
#
# See docs/deployment.md.

# --- build: the CLI bundle (one file with everything it needs) -------------------------------
FROM node:26-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig*.json ./
COPY packages ./packages
RUN npm ci --ignore-scripts \
 && npm run bundle -w @castellotti/cli

# --- run: Node, git (stores and sources are git repositories), and the one file ------------------
FROM node:26-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/packages/cli/dist/silica.mjs /usr/local/bin/silica

# The state directory holds clones, caches and counters; it is the only place that is written
# (besides /tmp, which a read-only root file system gives as a tmpfs). A store mounted from the
# host is read; one owned by another user is still trusted.
ENV SILICA_STATE_DIR=/state \
    SILICA_CONFIG=/config/silica.config.yaml \
    HOME=/tmp \
    GIT_TERMINAL_PROMPT=0
# Silica removes GIT_* variables (GIT_CONFIG_* included) before it runs git, so trust for a mounted
# store owned by another user is set in the system git configuration instead.
RUN git config --system safe.directory '*' \
 && mkdir -p /state /config && chown node:node /state
VOLUME ["/state"]
USER node
EXPOSE 8787

# The port is 8787 here and in the health check; publish a different host port rather than changing it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["silica"]
CMD ["mcp", "--http", "--bind", "0.0.0.0"]
