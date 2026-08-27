# The worker is a single always-on container that scales horizontally on queue
# depth (manifest 3.1). It is not serverless-shaped: backfill is thousands of
# Graph calls and style profiling is a multi-minute job.
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable

FROM base AS deps
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/config/package.json packages/config/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile --filter @mailtriage/worker...

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/apps/worker/node_modules ./apps/worker/node_modules
COPY packages/contracts ./packages/contracts
COPY packages/config ./packages/config
COPY apps/worker ./apps/worker
COPY package.json pnpm-workspace.yaml ./

USER node
EXPOSE 8080
# The webhook handler must answer Graph's validation POST within 10 seconds, so
# the process is started directly rather than behind a package-manager wrapper.
CMD ["node", "--experimental-strip-types", "apps/worker/src/index.ts"]
