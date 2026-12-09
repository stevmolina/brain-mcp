# Dokploy lane 1: a git rebuild recreates this correctly. The one piece of state is the
# hosted brains folder, /data/hosted, which must be a mounted volume (see AGENTS.md).
# No wrangler, no .env on the box. Doppler supplies the environment at deploy time.
FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN pnpm build
# The chat-search embedding model (src/sessions/embed.ts), baked in so the
# server never downloads it at runtime. About 120 MB.
RUN node -e "import('@huggingface/transformers').then(async ({ pipeline, env }) => { env.cacheDir = '/app/models'; await pipeline('feature-extraction', 'Xenova/multilingual-e5-small', { dtype: 'q8' }); })"

FROM node:24-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/models ./models
COPY package.json ./
COPY db ./db
COPY site ./site
# Hosted brains live here. Mount a persistent volume at /data/hosted: a named volume
# copies this folder's owner on first use, so the unprivileged user can write to it.
RUN mkdir -p /data/hosted && chown node:node /data/hosted
USER node
EXPOSE 8080
ENV PORT=8080 BIND_HOST=0.0.0.0 MODEL_DIR=/app/models MODEL_OFFLINE=1
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/index.js"]
