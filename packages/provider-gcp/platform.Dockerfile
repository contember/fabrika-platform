# The platform's services' container image on Google Cloud: IAM, Control (with the console it serves) and Operations, one
# image that each service's Deployment starts with its own command, and the database setup's Job with its own.
#
# BUILD CONTEXT = the repository root of the installation's release commit with one file beside it, `database-ca.pem`: the
# authorities Google publishes for the databases' certificates in the installation's region, which every connection checks
# the server against (`installation/platform-database.ts`). A build of the installation's project builds it on x86
# (`packages/provider-gcp/src/installation/images.ts`):
#
# docker build --platform linux/amd64 --file packages/provider-gcp/platform.Dockerfile --tag <tag> <context>
#
# It is `packages/provider-azure/platform.Dockerfile` but for where the certificates come from: Azure's are two for every
# region and are in the commit.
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
COPY --chmod=0444 database-ca.pem /etc/fabrika/database-ca.pem
# No service needs root: each listens above 1024.
USER bun
