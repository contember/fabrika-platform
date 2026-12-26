# Account-owned fabrika deploy runner image.
#
# Bakes in the Cloudflare provider CLI and the runner server alongside git, node, bun and wrangler,
# so a spawned container can clone a target app, build it in the build sandbox and deploy the result (ADR-0086).
#
# The runner runs as root. Every step that runs checkout code runs as the build user `fabrika-build` (uid 10001,
# `setpriv`, no new privileges, no capabilities, an environment of its own), and without network after the install
# when the container allows a network namespace (`unshare --net`, `ip` for the loopback). Bun, wrangler and the
# executor live outside /root, so the build user can run them and cannot change them.
#
# BUILD CONTEXT = the fabrika-platform repo ROOT (so we can copy the workspace packages). Run via
# `bun run docker:build` (from packages/runner-container):
# docker build -f packages/runner-container/Dockerfile -t fabrika-runner <repo-root>
#
# Only oblaka-iac and wrangler resolve from npm. oblaka-iac is pinned in docker/package.json to the
# version that ships the programmatic `deploy()` the Cloudflare provider calls.

FROM ubuntu:24.04

# A failed curl in a pipe fails its step instead of feeding an empty script to bash.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Toolchain: git (clone), ca-certificates (HTTPS), curl + unzip (bun installer), bash, iproute2 (the loopback of the
# build's network namespace), tini (collects the build's killed processes, which the runner as PID 1 would not).
# util-linux (setpriv, unshare) is part of the base image.
# Plain `apt-get update` can exit 0 after a failed fetch; `--error-on=any` fails the step instead.
RUN { apt-get update --error-on=any || { echo "apt-get update failed: an Ubuntu archive is unreachable or mid-sync" >&2; exit 1; }; } \
	&& apt-get install -y --no-install-recommends \
		git \
		ca-certificates \
		curl \
		unzip \
		bash \
		iproute2 \
		tini \
	&& rm -rf /var/lib/apt/lists/*

# The build user. It owns nothing outside the directories the runner hands it for one run.
RUN groupadd --gid 10001 fabrika-build \
	&& useradd --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin fabrika-build
ENV FABRIKA_BUILD_UID=10001 FABRIKA_BUILD_GID=10001
# `auto` builds with network when the container refuses a network namespace (the build holds no secret);
# `isolated` refuses every run instead.
ENV FABRIKA_RUNNER_BUILD_NETWORK=auto

# Node 24, the active LTS line (supported to April 2028), the major the sidecar workflows already run wrangler on.
# wrangler's CLI shebang is `#!/usr/bin/env node`; wrangler itself needs Node 20 or later. (Ubuntu 24.04's apt nodejs
# is v18, too old.) An application's `pipeline.build` runs here too (`isolated-build.ts`), so a tool it starts with
# `#!/usr/bin/env node` runs on this Node.
#
# The Cloudflare API token leaves this image on two TLS clients. wrangler's connections use Node's OpenSSL, which offers
# the hybrid post-quantum key exchange `X25519MLKEM768` by default from OpenSSL 3.5; official Node builds bundle 3.5
# from 24.5.0 (and 22.20.0). The check below refuses an image whose Node is linked to an older OpenSSL (Ubuntu
# 24.04's own is 3.0), which would offer classical groups only. The executor's own calls to Cloudflare's API run on
# Bun, whose TLS is BoringSSL, not this OpenSSL: the check does not cover them.
#
# The NodeSource repository is configured here, not by its setup script: that script exits 0 when its own apt update
# fails, leaving only Ubuntu's Node 18 to install. `nodejs=24.*` refuses any other major.
RUN curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /usr/share/keyrings/nodesource.asc \
	&& printf 'Types: deb\nURIs: https://deb.nodesource.com/node_24.x\nSuites: nodistro\nComponents: main\nSigned-By: /usr/share/keyrings/nodesource.asc\n' \
		> /etc/apt/sources.list.d/nodesource.sources \
	&& { apt-get update --error-on=any || { echo "apt-get update failed: the Ubuntu or NodeSource archive is unreachable or mid-sync" >&2; exit 1; }; } \
	&& apt-get install -y --no-install-recommends 'nodejs=24.*' \
	&& rm -rf /var/lib/apt/lists/*
RUN node -p 'process.versions.openssl' | grep -Eq '^(3\.([5-9]|[1-9][0-9])|[4-9]|[1-9][0-9])\.' \
	|| { echo "node is linked to OpenSSL $(node -p 'process.versions.openssl'); the runner needs 3.5 or later" >&2; exit 1; }

# PostgreSQL 18's server binaries: the build of an application on Postgres checks its schema on a throwaway cluster it
# creates in the build user's own directory (`throwaway-postgres.ts` of @fabrika/provider-cloudflare, ADR-0065 §10). The
# major is the package's name; Ubuntu 24.04's own is 16. The binaries stay off PATH, in /usr/lib/postgresql/18/bin, where
# the build looks for them. The repository is configured here like NodeSource's. Installing the package creates a cluster,
# which nothing here uses.
RUN curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/keyrings/pgdg.asc \
	&& printf 'Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: noble-pgdg\nComponents: main\nSigned-By: /usr/share/keyrings/pgdg.asc\n' \
		> /etc/apt/sources.list.d/pgdg.sources \
	&& { apt-get update --error-on=any || { echo "apt-get update failed: an Ubuntu, NodeSource or PostgreSQL archive is unreachable or mid-sync" >&2; exit 1; }; } \
	&& apt-get install -y --no-install-recommends postgresql-18 \
	&& pg_dropcluster 18 main \
	&& rm -rf /var/lib/apt/lists/*

# bun — both the runner's own runtime and the tool that installs target apps. The exact release of
# `.bun-version`, never the installer's default of the newest one: a newer Bun rewrites the lockfile.
# Installed under /opt/bun, not /root/.bun: the build user runs it and must not be able to change it.
COPY .bun-version /tmp/.bun-version
ENV BUN_INSTALL=/opt/bun
RUN curl -fsSL https://bun.com/install | bash -s "bun-v$(tr -d '[:space:]' < /tmp/.bun-version)"
ENV PATH="/opt/bun/bin:${PATH}"

# wrangler on PATH globally: the build bundles with it (`deploy --dry-run --outdir`) and the deploy uploads with it
# (`deploy --no-bundle`, d1 migrations, secret put), so it must resolve regardless of cwd and never from a checkout.
# Pinned to match the version the Cloudflare provider builds against.
RUN bun install -g wrangler@4.170.0

WORKDIR /opt/fabrika

# A self-contained workspace containing every local package the runner and deploy CLI resolve.
# oblaka-iac comes from npm; wrangler is installed globally above.
COPY packages/runner-container/docker/package.json ./package.json
COPY packages/app ./packages/app
COPY packages/auth-core ./packages/auth-core
COPY packages/aws-signing ./packages/aws-signing
COPY packages/check ./packages/check
COPY packages/email ./packages/email
COPY packages/jwks ./packages/jwks
COPY packages/db ./packages/db
COPY packages/auth ./packages/auth
COPY packages/provider-contract ./packages/provider-contract
COPY packages/proxy-core ./packages/proxy-core
COPY packages/github-app ./packages/github-app
COPY packages/iam-contract ./packages/iam-contract
COPY packages/installation-init ./packages/installation-init
COPY packages/provider-cloudflare ./packages/provider-cloudflare
COPY packages/platform ./packages/platform
COPY packages/platform-node ./packages/platform-node
COPY packages/control-contract ./packages/control-contract
COPY packages/operations-contract ./packages/operations-contract
COPY packages/runner-container/src ./packages/runner-container/src
COPY packages/runner-container/docker/smoke ./packages/runner-container/docker/smoke
COPY packages/runner-container/package.json ./packages/runner-container/package.json

RUN bun install

# Expose the provider-specific CLI on PATH.
RUN printf '#!/usr/bin/env bash\nexec /opt/bun/bin/bun /opt/fabrika/packages/provider-cloudflare/src/cli.ts "$@"\n' > /usr/local/bin/fabrika-cloudflare-executor \
	&& chmod +x /usr/local/bin/fabrika-cloudflare-executor

# Where target repos are cloned. The runner server creates one sub-dir per run, and hands the build user only the
# checkout and its build directory; the workspace itself and every file beside them stay root's.
ENV FABRIKA_RUNNER_WORKSPACE=/workspace
RUN mkdir -p /workspace && chmod 0755 /workspace

EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/bun/bin/bun", "/opt/fabrika/packages/runner-container/src/serve.ts"]
