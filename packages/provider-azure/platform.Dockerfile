# The platform's services' container image on Azure: IAM, Control (with the console it serves) and Operations, one image
# that each service's container app starts with its own command, and the database setup's job with its own.
#
# BUILD CONTEXT = the repository root of the installation's release commit. A run of the installation's registry builds
# it on x86 (`packages/provider-azure/src/installation/images.ts`):
#
# docker build --platform linux/amd64 --file packages/provider-azure/platform.Dockerfile --tag <tag> <context>
#
# It is `packages/provider-aws/platform.Dockerfile` with one file more: the certificates of the authorities behind
# Azure's database servers, which every connection checks the server against (`installation/platform-database.ts`).
#
# This recipe lives in the commit, not in a provider: an installation builds the release it runs with that release's
# own recipe. No migration runs at build time: the build holds no database URL.
#
# The base image is pinned by digest (the tag beside it is a label only), the exact release of `.bun-version`.

FROM oven/bun:1.5.0-alpine@sha256:bea4cd5490fe87a19d533a163a6aa58f94c99c62362df050bed12b6503e1e4d1 AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --filter './packages/*'
RUN bun run --filter @fabrika/dashboard build

FROM oven/bun:1.5.0-alpine@sha256:bea4cd5490fe87a19d533a163a6aa58f94c99c62362df050bed12b6503e1e4d1
WORKDIR /app
COPY --from=build /app/package.json /app/bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
# Readable by the unprivileged user whatever mode the uploaded archive gave it. The directory first: a COPY that makes
# it gives it the file's mode, and a directory without the execute bit cannot be entered.
RUN mkdir -p /etc/fabrika
COPY --chmod=0444 packages/provider-azure/database-ca.pem /etc/fabrika/database-ca.pem
# No service needs root: each listens above 1024.
USER bun
