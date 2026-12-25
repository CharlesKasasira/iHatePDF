FROM node:22-alpine

RUN apk add --no-cache openssl qpdf poppler-utils libc6-compat

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY apps/worker/package.json apps/worker/package.json
COPY apps/api/package.json apps/api/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN corepack enable && pnpm install --no-frozen-lockfile

COPY apps/worker/src apps/worker/src/
COPY apps/worker/tsconfig.json apps/worker/tsconfig.json
COPY apps/api/prisma apps/api/prisma/
COPY packages/shared/src packages/shared/src/

RUN pnpm --filter @ihatepdf/api prisma:generate && pnpm --filter @ihatepdf/worker build

CMD ["pnpm", "--filter", "@ihatepdf/worker", "start"]
