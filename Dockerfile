FROM node:24.18.0-bookworm-slim AS workspace
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/ ./apps/
COPY packages/ ./packages/
RUN chmod -R a+rX apps packages && pnpm install --frozen-lockfile

FROM workspace AS api
RUN pnpm --filter @bv/server build
WORKDIR /repo/apps/server
USER node
RUN test -r dist/main.js && test -r db/migrate.cjs && test -r db/seed-dev-owner.cjs
CMD ["node", "dist/main.js"]

# 네이버 실행기(M9). 브라우저는 데비안 chromium. 자동화 흔적을 숨기지 않는다(3-5-R2). API와 따로 띄운다.
FROM workspace AS naver-runner
RUN pnpm --filter @bv/server build
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /repo/apps/server
USER node
ENV BV_CHROME_PATH=/usr/bin/chromium
RUN test -r dist/naver/naver-runner.main.js
CMD ["node", "dist/naver/naver-runner.main.js"]

FROM workspace AS web-build
RUN pnpm --filter @bv/web build

FROM caddy:2-alpine AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web-build /repo/apps/web/dist/ /srv/
