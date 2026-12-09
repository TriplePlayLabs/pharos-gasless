# The hosted gasless demo (pnpm demo) for Cloud Run. Keys come only from environment variables (Secret
# Manager); the image holds none, and the server refuses to start without them. See docs/deploy.md.
FROM node:24-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.10.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:24-slim
ENV NODE_ENV=production \
    DEMO_HOST=0.0.0.0 \
    DEMO_POLICY=v2 \
    DEMO_TRUSTED_PROXY_HOPS=1
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY cli ./cli
COPY demo ./demo
COPY deployments ./deployments
USER node
EXPOSE 8080
CMD ["node", "demo/server.ts"]
