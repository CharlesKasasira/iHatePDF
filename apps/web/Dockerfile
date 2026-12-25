FROM node:22-alpine

RUN apk add --no-cache libc6-compat

WORKDIR /app

ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:4000/api
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL}

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json

RUN corepack enable && pnpm install --no-frozen-lockfile

COPY apps/web/app apps/web/app/
COPY apps/web/public apps/web/public/
COPY apps/web/tsconfig.json apps/web/tsconfig.json
COPY apps/web/next-env.d.ts apps/web/next-env.d.ts
COPY apps/web/next.config.mjs apps/web/next.config.mjs

RUN pnpm --filter @ihatepdf/web build

CMD ["pnpm", "--filter", "@ihatepdf/web", "start"]
