# AegisFi keeper (testnet): one container, one process, restarts on failure.
#   docker build -f deploy/keeper/Dockerfile -t aegisfi-keeper .
# Only the keeper's workspace packages are installed (no web app, no Rust).
FROM node:24-slim
ENV CI=true
RUN corepack enable
WORKDIR /app
COPY . .
# The lockfile pins everything; a filtered install keeps the image small.
RUN pnpm install --frozen-lockfile --filter @aegisfi/testnet-scripts... \
 && pnpm --filter '@aegisfi/testnet-scripts^...' --if-present run build \
 && cp .env.example .env
COPY deploy/keeper/entrypoint.sh /usr/local/bin/aegis-keeper
RUN chmod +x /usr/local/bin/aegis-keeper
USER node
# The keeper writes a heartbeat after every round: unhealthy when it is older than 15 min.
HEALTHCHECK --interval=60s --timeout=10s --start-period=90s --retries=3 \
  CMD node -e "const f=require('fs').readFileSync('scripts/testnet/deployments/keeper-heartbeat.local.json','utf8');const b=JSON.parse(f);if(Date.now()-Date.parse(b.at)>900000)process.exit(1)"
ENTRYPOINT ["aegis-keeper"]
