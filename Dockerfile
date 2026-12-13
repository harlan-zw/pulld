# syntax=docker/dockerfile:1

FROM node:24-slim AS builder

WORKDIR /build

RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.build.json tsconfig.consumer.json build.config.ts ./
COPY bin ./bin
COPY src ./src
COPY scripts ./scripts
COPY test/fixtures/public-consumer.js ./test/fixtures/public-consumer.js

RUN pnpm build && pnpm prune --prod

FROM node:24-slim AS runtime

ARG PULLD_UID=10001
ARG PULLD_GID=10001

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid "${PULLD_GID}" pulld \
  && useradd --uid "${PULLD_UID}" --gid "${PULLD_GID}" --create-home --home-dir /home/pulld --shell /bin/sh pulld \
  && mkdir -p /app \
    /home/pulld/.config/pulld \
    /home/pulld/.local/state \
    /home/pulld/.claude \
    /home/pulld/.codex \
  && chown -R "${PULLD_UID}:${PULLD_GID}" /home/pulld

WORKDIR /app

COPY --from=builder /build/package.json ./package.json
COPY --from=builder /build/bin ./bin
COPY --from=builder /build/dist ./dist
COPY --from=builder /build/node_modules ./node_modules

RUN chmod 755 /app/bin/pulld.mjs \
  && ln -sf /app/bin/pulld.mjs /usr/local/bin/pulld

ENV HOME=/home/pulld
ENV NODE_ENV=production
ENV PULLD_OUTER_SANDBOX=1

USER pulld
WORKDIR /home/pulld

ENTRYPOINT ["pulld"]
CMD ["start", "--profile", "/home/pulld/.config/pulld/profile.yaml"]
