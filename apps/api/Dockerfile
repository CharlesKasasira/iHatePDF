FROM node:22-alpine

RUN apk add --no-cache openssl qpdf poppler-utils libc6-compat

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN corepack enable && pnpm install --no-frozen-lockfile

COPY apps/api/src apps/api/src/
COPY apps/api/prisma apps/api/prisma/
COPY apps/api/nest-cli.json apps/api/nest-cli.json
COPY apps/api/tsconfig.json apps/api/tsconfig.json
COPY apps/api/tsconfig.build.json apps/api/tsconfig.build.json
COPY packages/shared/src packages/shared/src/

RUN pnpm --filter @ihatepdf/api prisma:generate && pnpm --filter @ihatepdf/api build

CMD ["pnpm", "--filter", "@ihatepdf/api", "start"]
