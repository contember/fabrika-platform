# Verification and release process

This repository verifies every pull request and `main` push. Version tags reuse the same verification workflow before publishing one co-versioned set of public packages.

## Repository CI

`.github/workflows/ci.yml` has six independent gates:

1. **Quality** installs the frozen Bun lockfile, checks formatting and lint, typechecks every workspace package and the release tool, and verifies generated Zerops artifacts.
2. **Backend tests** run the complete Bun suite against PostgreSQL 18, the major Zerops runs; the nightly scheduled run of `main` runs it once per supported major (17, the local stack's, and 18). A release tag runs only 18, so a red nightly run does not stop it: check the latest nightly run before tagging. Each run has an authenticated SeaweedFS 4.42 `mini` instance. Startup creates `fabrika-test`; readiness checks its filer directory. Telemetry and implicit bucket creation are disabled. `FABRIKA_TEST_POSTGRES_URL` and every required `FABRIKA_TEST_S3_*` value are present, so opt-in integration suites cannot become skips.
3. **Deployable builds** build the unified dashboard and the Bun proxy executable. The proxy build uses a committed empty manifest, proving the binary and a fail-closed generated Caddy configuration without relying on local deployment state.
4. **Release artifacts** stage, pack, install, import, and dry-run-publish every public package at a disposable prerelease version.
5. **Images** build the proxy's, the platform services' and the Cloudflare runner's image from the commit and check what each holds.
6. **OpenTofu** checks the AWS and Google Cloud modules against what the providers render. The ruleset of `main` does not require this one, so look at it before a merge.

Two more jobs run only in the nightly run of `main`, or in one started by hand with `gh workflow run ci.yml`, so they hold no pull request and no tag:

- **ClamAV** runs the file scan's suites against a real `clamscan` with refreshed signatures (`bun run test:clamscan`), and fails when one of their tests skips.
- **The local stack** runs `local:up` and `local:smoke`. A failure prints the end of each container's log.

### A tree that its pull request already passed

A merge into `main` usually has exactly the tree its pull request's run tested, so the push run does not test it again. Its **Tree gate** job (`scripts/tested-tree.ts`) looks for a pull request's run that passed the whole CI on the same tree and, with one, skips the gates above. Every condition below must hold; without a proof, or when GitHub does not answer, every job runs:

- The run is of `ci.yml`, for a pull request from a branch of this repository, not a fork, and it succeeded at its first attempt.
- GitHub records the pushed tree as the tree of the run's head commit.
- The run recorded the same tree, in the artifact `ci-tree-<tree>`, for the merge commit its jobs checked out.
- Each job in `WHOLE_CI_JOBS` succeeded in it. `scripts/__tests__/tested-tree.test.ts` fails when the list and `ci.yml` drift apart.

Only a push to `main` asks. A push to `channel/**` or `hotfix/**` and a release tag run everything, and so does "Re-run all jobs" on a push run of `main`. With a proof, jobs of the same names report the four test shards, because a skipped matrix reports none of them and the `v*` tag ruleset requires each.

### What waits for CI

The workflow is also callable by `.github/workflows/release.yml`. A tag cannot reach its publish job until all of them pass.

Nothing is published before the full CI of its commit is green:

- **npm, the example mirror and the canvas-share worker** are jobs of `release.yml` behind its `verify` job, which runs `ci.yml` against the tagged commit. `canvas-share-deploy-prod.yml`, the worker's deploy by hand, runs `ci.yml` first too. `scripts/__tests__/publish-gate.test.ts` fails when a job of any other workflow does not wait for `ci.yml`.
- **The release tag** is what an installation's upgrade checks out, so it is made by `bun run release:tag` ([Cutting a release](#cutting-a-release)), which refuses a commit whose source has another version, or whose newest push run of `ci.yml` did not succeed, or skipped jobs without the proof above, which the command looks up again. For a plain `git push` of a tag, the repository's ruleset on `v*` tags, which nobody bypasses, requires the CI jobs only, not the source version: GitHub refuses the tag while a job the ruleset names is missing, running or red on its commit. A skipped job satisfies the ruleset, but the shards are reported only with a proof, so a run that skipped everything without one does not. The ruleset lists the jobs by name, so adding or renaming a job of `ci.yml` means updating it.
- **Images** are not published here: each installation builds its own from the tag.

### Before a push

`bun run check:local` (`scripts/check-local.ts`) runs the frozen install, then two lanes at once: `ci.yml`'s quality job followed by its build job, and the release pack. Each lane stops at its first failing step and prints that step's output. The pack needs npm on `PATH`. `scripts/__tests__/check-local.test.ts` fails when its steps drift from `ci.yml`.

Everything else runs only in CI: the test matrix, the isolated suites, the image jobs, the release smoke and publish dry run, and the OpenTofu checks. Locally, run the test files a change touches. A failure of the rest shows on the pull request, or on `main` after a push that had none, about 8 minutes later.

- **Test matrix.** CI's test job runs once per PostgreSQL major of the gate (18) and shard: `bun run test:unit --shard=<n>/4 --timings=test-timings.json`, and in each shard one part of `bun run test:isolated` (builder in 1, Lopata in 2, agent interfaces and DOM in 3, the postgres.js run and examples in 4); shard 3 also runs `bun run test:pooler`, the lease and Hyperdrive suites through PgBouncer in transaction mode, which is not part of `bun run test` because it needs docker. `bun run test` runs both parts unsharded.
- **Shard balance.** `--timings` makes bun split the main suite's files by their measured duration instead of their count. `test-timings.json` is committed and nothing regenerates it on its own: `bun run test:timings` runs the main suite in the four shards, one per CPU the process may use, each against throwaway PostgreSQL and SeaweedFS containers (`scripts/test-backends.ts`), and rewrites it from what each shard measured (about 5 minutes on 4 vCPU). Run it when a shard runs much longer than the others, and commit the result. A file it does not list still runs; bun places it without a measured time. The isolated suites are placed by hand in `ci.yml`, the longest in a shard of its own; `scripts/__tests__/test-backends.test.ts` fails when a part of `test:isolated`, or `test:pooler`, runs in no shard of the matrix, in every shard or in two steps.
- **PostgreSQL 17.** To run one suite as the nightly run does, point `FABRIKA_TEST_POSTGRES_URL` at a `postgres:17-alpine` container started with `-c fsync=off -c full_page_writes=off -c synchronous_commit=off`.
- **A known failure under load.** `packages/builder/daemon/test/canvas-custody.test.ts` can fail locally with `Canvas compilation failed` while other work keeps the CPU busy. The cause is a race in Bun's bundler, not in the change under test: `Bun.build`, called again in a long-lived process, can resolve against a stale cached listing of a directory and report a file written there since as `Could not resolve`. Until the guarded canvas compilation works around the race, rerun `bun run test:builder` alone to confirm such a failure.

## Public package contract

The release set is derived from workspace manifests and checked against an explicit inventory, so adding or removing a public package requires a deliberate release-tool update. A package ships when it is not private and declares `publishConfig.access: public`. Every public package must:

- use the `@fabrika/*` scope, except `agent-canvas`, which keeps its established unscoped npm name (`UNSCOPED_PUBLIC_PACKAGES`);
- have the same source version as every other public package, and as the release tag (see [The source version](#the-source-version));
- use `workspace:*` for every dependency on another workspace package;
- depend only on public workspace packages at its published boundary; and
- participate in an acyclic dependency graph.

`scripts/release.ts` validates these rules and computes the dependency-first order. A package without a library entry, such as the `agent-canvas` command, is smoked by running its command instead of importing it (`COMMAND_ONLY_PACKAGES`). `release:validate` prints the set and its size; the inventory itself lives in the script.

## The source version

The source tree carries the version of its next release. An installation does not install the tarballs: it runs the git checkout of its pinned tag, so code that reads its own `package.json` there reads the source version. Control reads an application of its own minor with its own reader and records that version as the snapshot's checker (`CHECKER_VERSION`), and `platform install` asks npm for `@fabrika/check` at that version (`FABRIKA_CHECK_VERSION`). Both are right only when the tag's commit carries the tag's version.

When the development of a minor that breaks the framework starts, the source version moves to that minor first (`release:bump --tag=v0.7.0`, before the first breaking change). Otherwise the source still carries the previous minor's newest release, and bun links the bundled reader of that minor to the working tree instead of installing it from npm ([The framework window](#the-framework-window)).

`release:validate` therefore refuses a tag whose version differs from the source version, and the release workflow stops before anything is packed. It also refuses a tag that sorts below a publish floor of its source (`PUBLISH_FLOORS`, `packages/control/src/approval/floors.ts`): a floor names the first release that enforces its fields, and a release ships every enforcement its source carries. It refuses a release at or above the migration bookmark gate (`MIGRATION_BOOKMARK_SINCE`, `packages/provider-cloudflare/src/migration-bookmark-gate.ts`) whose framework source lacks the migrating boot (`MIGRATING_BOOT_MARKERS`), and a gate that names a release already tagged without it: Control migrates a candidate at or above the gate without a read-only window, trusting its object to record a bookmark first ([ADR-0069](../decisions/0069-control-reaches-an-application-environments-object.md) Rollout). It refuses, in the same way, a release at or above the Postgres gate (`POSTGRES_DATABASE_SINCE`, `packages/provider-cloudflare/src/postgres-gate.ts`) whose framework source lacks the `@fabrika/app/cloudflare-postgres` runtime, a release below that gate whose source already holds it, and a gate that names a release already tagged without it: Control and the deploy let an application at or above the gate run on Postgres through Hyperdrive, trusting its entry to read `FABRIKA_DATABASE` ([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §10). To read that tag it asks `origin` and fetches the tag when the checkout lacks it. Set the version before tagging:

```bash
bun run release:bump --tag=v1.2.3
```

`bump` refuses a version that is not newer than the source. It writes the version into every workspace package that declares one, pins the `@fabrika/*` dependencies of `examples/*` to exactly `1.2.3`, which keeps bun linking the workspace, and stamps the application skill: `SKILL.md`'s version and the example pins of its references. It runs `bun install` for the lockfile and commits nothing. The template's `AGENTS.md` is not committed in this repository: `example-pin` renders it from the skill when it exports the example.

Between the bump commit and the publish of its tag, the source names a version npm does not have yet. On Zerops `fabrika platform install` and `deploy` refuse such a checkout ([`zerops-platform.md`](zerops-platform.md#the-checker-version)), so a source install from `main` works again once the tag is published.

## The framework window

A platform release deploys applications on every framework minor of its window ([ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md)): the six months before it, never fewer than the two minors before its own. Control reads an application's `@fabrika/app` release from the `bun.lock` at its root and reads the contract with the reader of that minor (`packages/control/src/approval/readers.ts`). It refuses a release outside the window, or newer than the platform, at deploy with one line; the running version keeps running. The first release under this rule is 0.7: its window is 0.4, 0.5, 0.6 and 0.7, and it bundles the readers 0.4.8, 0.5.5 and 0.6.0. 0.8's window is 0.4, 0.5, 0.6, 0.7 and 0.8, every minor of the six months before it, and it bundles the readers 0.4.8, 0.5.5, 0.6.0 and 0.7.0. 0.9's window adds 0.9, and it bundles the readers 0.4.8, 0.5.5, 0.6.0, 0.7.0 and 0.8.2.

- **Readers.** This release's own `@fabrika/check` reads its own minor. Each older minor's newest patch is bundled in `packages/control/package.json` as exact npm aliases: `@fabrika/check-0.<minor>`, with `@fabrika/app-0.<minor>` and `@fabrika/auth-core-0.<minor>` for its artifact schema and digest, and `@fabrika/proxy-core-0.<minor>` (0.4.8, 0.5.5, 0.6.0, 0.7.0 and 0.8.2 today). The proxy-core aliases of 0.4.8, 0.5.5 and 0.6.0 are the row and CSP parsers that judge a deploy to a Zerops namespace whose proxy is pinned to an older source (`src/zerops/older-proxies.ts`); the 0.7.0 and 0.8.2 ones only feed `framework-compat.test.ts`. No minor newer than 0.6 becomes such a judge while Control does not record a pin's release: the provider deploys what any judge parses, so a newer judge lets that minor's forms reach a namespace pinned below it, whose strict parser refuses the whole manifest ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)). Raise an alias when that minor gets a newer patch. When a minor leaves the window, delete its aliases, its reader and its upcast rule in the release that names what it retired.
- **Artifact formats.** The artifact names its `format`; the 0.4, 0.5 and 0.6 artifacts have none, and 0.6.0's is 0.5.5's unchanged. 0.7's is format 2, which 0.8 and 0.9 only extended with optional forms (0.9: a cron job's `egress: 'public'`), so a 0.7 or 0.8 artifact is kept and read as it is. A release that changes the artifact raises `CONTRACT_FORMAT` and adds an upcast rule from every older format of the window to the new model (`packages/control/src/approval/formats.ts`). A snapshot stores and digests the artifact as its release read it, and the application's contract digest is the one its own release computes.
- **The build step.** A Zerops build runs `fabrika-check` and `fabrika-source-maps` of `@fabrika/check` at the release of the reader that read the application, the newest patch of its minor, not the installation's.
- **The compatibility test.** `packages/control/src/__tests__/framework-compat.test.ts` reads one application of every older minor of the window through Control's read path (`fixtures/`: the CRM at v0.4.8, v0.5.4, v0.6.0, v0.7.0, v0.8.1 and v0.8.2, an application with form files at v0.5.5, and a webhook application at v0.5.5) and compares it with that release's npm packages and with what that release's own Control recorded. When the window gains or loses a minor, record or delete its fixture from that release's tag. `provider-zerops`'s `released-manifest.test.ts` parses the manifests the 0.4.8 and 0.7.0 CLIs wrote (0.8.1's are 0.7.0's bytes).

An application pins an exact release inside its installation's window. The MCP authoring rules describe the installation's own release; an application on an older one follows the skill in its own `node_modules`.

## The Bun version

`.bun-version` at the repository root names the one exact Bun release this repository is built, tested and released with. Bun itself ignores the file. Every place that installs Bun follows it:

- Every `setup-bun` step of `ci.yml` and `release.yml` reads it with `bun-version-file`.
- The runner image copies it and passes it to the Bun installer.
- Both generated sidecar workflows read it from the checkout of the pinned `fabrika.ref`, so an installation installs the Bun its tag was released with. A newer Bun can rewrite the lockfile, which `bun install --frozen-lockfile` refuses. A tag up to v0.4.3 has no `.bun-version`; the workflow then installs 1.3.14, the release all of those tags were built with. The workflows never install `latest`.
- The local stack's `oven/bun:<version>-alpine` images (`packages/local-stack/compose.yaml` and `app-image/Dockerfile`) repeat it, because an image tag cannot read a file.
- The dev sandbox base (`packages/provider-zerops/sandbox/Dockerfile`) repeats it as `oven/bun:<version>-alpine@sha256:<digest>`, pinned to the linux/amd64 image digest Docker Hub lists for that tag (not the multi-platform index digest). A new digest changes the hash in the base's name, so the sandbox host builds a new base.
- The platform services' images (`platform.Dockerfile` in `packages/provider-aws`, `packages/provider-azure` and `packages/provider-gcp`) and the proxy's (`packages/proxy/Dockerfile`), all built for linux/amd64 only, repeat it in the same form with the same digest. CI compares the Bun inside each services' image with the file. An application's image on AWS does not follow it: it builds from the operator's `FABRIKA_AWS_BASE_IMAGE`, which an upgrade of the platform leaves as it is.

To move to another Bun, change `.bun-version`, the two local-stack image tags, and the sandbox base, the services' and the proxy's images with their digest, run `bun install` so the lockfile is the one that Bun writes, and land it before the release it should ship with. `scripts/__tests__/bun-version.test.ts` fails when a CI step or one of these images does not follow the file, or when the pinned digests differ.

The Zerops platform services build and run on the `alpine/bun@1.3` base. Zerops resolves that alias to the newest concrete 1.3 release in its catalog ([`zerops-platform.md`](zerops-platform.md)), and offers no way to name `.bun-version` there.

## The type checker

`bun run typecheck` runs `tsrs`, pinned exactly in the root `package.json`. Its version names the TypeScript release it
ports (`0.22.0-ts7.1.0-beta` ports `7.1.0-beta`). A tsrs bump must report the same diagnostics as that release
([ADR-0068](../decisions/0068-public-packages-ship-declarations-beside-their-sources.md) rule 5). Before landing one,
install the ported `typescript` outside the repository and compare:

- **The solution:** `tsrs --build --force --pretty false` against that release's `tsc --build --force --pretty false`.
  Both must print the same diagnostics.
- **The type-mistake fixtures:** each `*-mistakes` directory under `packages/app/src/__tests__/` and
  `packages/db/src/__tests__/`, compiled by both as one program with `-p <config> --pretty false`. The config extends
  the package's `tsconfig.json` with `noEmit: true`, `composite: false`, `include: ["<directory>/**/*"]` and
  `exclude: []`. The outputs must be byte-identical.

A diagnostic that the ported release reports is fixed at its cause in the same change, never suppressed.

## Cutting a release

1. On an up-to-date `main`, run `bun run release:bump --tag=v1.2.3`, review the diff, and run `bun run format` and `bun run check:local`.
2. Commit the result as `chore: release v1.2.3` and land it on `main`.
3. Wait until the CI run of that push is green, then run `bun run release:tag --tag=v1.2.3 <commit>`. After a pull request, `<commit>` is its merge commit: the push run of `main` is that commit's, and the release commit itself has none. The command refuses a commit whose CI is running, red, cancelled or missing, or skipped jobs [without a proof](#a-tree-that-its-pull-request-already-passed), tags it and pushes the tag. `.github/workflows/release.yml` verifies, validates, packs, smokes, publishes and runs the registry smoke.
4. Upgrade an installation only once that run is green, so the release is on npm. Do not upgrade an installation to a tag whose publish failed ([Deployment boundary](#deployment-boundary)).
5. Roll it out to a staging installation first, and to production only once the staging smoke test passes ([Rolling a release out](#rolling-a-release-out)).

## Rolling a release out

Every release, dev prereleases included, is rolled out to a staging installation before production. Production is upgraded only once the smoke test below has passed on staging on that release. If a check fails, production stays on its release, and the next release goes through staging again.

The steps and checks below are those of a Cloudflare installation. A Zerops installation follows the same order, and upgrades with `fabrika platform upgrade --provider=zerops --to=<tag> <installation>` (or `--sidecar=<path>|<owner>/<name>`).

**The staging installation** is an installation of its own: its own IAM, Control, Operations, sidecar repository and GitHub Environment. It takes its own account label in `init`, because the label keys the installer's env file. It shares the Cloudflare account with production through a resource-name prefix (`init --name-prefix=<prefix>`). The prefix protects the installation that carries it; what it leaves uncovered for an installation without one is listed in [Installation commands](provider-bundles.md#installation-commands). Its applications' repositories live under a GitHub owner of their own, so its GitHub App reaches no repository of production's.

**The smoke application** is a copy of `examples/app` in a repository of its own, with the example's tests. The example's `test` script (`bun test --isolate`) fails when it finds no test file, and a deploy's `check` step runs it. Its environment is not named `prod`: an environment of that name starts protected, and on a protected environment only a person sets the domain or the trigger ref. It is registered once with `--trigger-ref=<branch>` (`fabrika control register`), so a push to that branch deploys it. Registering takes `app.manage` across every application: a person in the console, or a grant of preset `create`.

**The checks read two sources.** Control is read under a device grant of preset `read` for the smoke application (`fabrika control auth device --preset=read --app=<id>`, [`cli-device-grant.md`](cli-device-grant.md)), which reads its runs; the push deploys. Cloudflare's API is read with access to the account's Workers and resources.

1. **Snapshot** every Worker of the account with its `modified_on`.
2. **Bump staging.**
   - When the release leaves the sidecar workflow alone: set `fabrika.ref` in the staging sidecar repository to the tag, commit and push, and wait until the platform workflow run of that push is green.
   - When the release changes the sidecar workflow, do this instead. Pull the sidecar checkout `init` works in (`--checkout`, by default `./fabrika-platform-<account>`), set `fabrika.ref` there to the tag, and re-run `init` with the release's CLI. A re-run keeps the `fabrika.ref` it finds, commits it with the refreshed workflow (`[skip ci]`), and dispatches the platform workflow ([Deployment boundary](#deployment-boundary)). Wait until that dispatched run is green.
3. **Pin the smoke application** to the release. From a checkout of the tag, run `bun scripts/release.ts example-pin <smoke checkout> --tag=<tag>` ([Pinning the standalone example](#pinning-the-standalone-example)). Then run `bun install` in the smoke checkout, commit, and push to its trigger branch.
4. **Smoke test.** Each check must hold:
   - The run of that push succeeds (`fabrika control runs list --app=<id>`). A push that starts no run fails the check.
   - The application Worker's `FABRIKA_RELEASE` (`fabrika/<app>/<env>/default/<commit>`) names the pushed commit. A later push to the same repository would start a deploy of its own commit.
   - The application Worker and its proxy carry staging's IAM issuer as `FABRIKA_IAM_ISSUER`, and every resource of the environment carries staging's prefix.
   - An unauthenticated request to the environment's domain answers a redirect to staging's IAM login.
   - No Worker outside staging's prefix changed since the snapshot of step 1. Another deployer in a shared account changes its own Workers meanwhile, so match each change against the times of staging's runs.
5. **Upgrade production** as in step 2.

### Postgres through Hyperdrive

The road ships in two releases. The first only teaches Control and the runner to read the access snapshot's
`storage: 'postgres'` and `provisioningSecret` without writing them; roll it out to every installation first, so a Control rolled back from the
second still parses the snapshots the second wrote. The second ships the runtime, the deploy and Control's writing of
the field, and `POSTGRES_DATABASE_SINCE` names it: set the gate to that release's version before tagging it, and
`release:validate` refuses the tag otherwise.

`STORAGE_FIELD_SINCE` (beside it in `packages/provider-cloudflare/src/postgres-gate.ts`) names the first release, and
`release:validate` holds the order like the other gates. It refuses `STORAGE_FIELD_SINCE` unless it sorts strictly below
`POSTGRES_DATABASE_SINCE`, a release at or above it whose source lacks the reading (`STORAGE_FIELD_MARKERS`: both
parsers of the field and Control's `assertStorageKept`), the gate naming a release already tagged without it, and a
release above the gate while no release is tagged at it. So a
platform rolled back from the Postgres release lands on a release that reads the field. Tag the first release before
the second; if its tag lacks the field, move both gates up. Releases
tagged between the two before this check existed came from `main` with the field merged; the check covers every
release from the second on.

A platform rolled back to the first release keeps a Postgres environment as it runs and deploys nothing new to it: it
does not serve Postgres, and moving the environment onto its object's SQLite would start it on an empty database. Its
Control refuses every new commit of such an environment before publishing, because it cannot read the commit's
storage and that release never changes the storage of a published environment; its Cloudflare provider refuses approved access on
Postgres in `validateAccess` and in every deploy, dry runs included; its runner refuses such a job before the clone. It
sends the environment no ops request and takes no backup of it. Its proxy table and IAM reconcile still read the
published snapshot, so the running Worker keeps serving. Upgrading again resumes deploys.

**Resume every suspended Postgres environment before you roll back.** The first release does not know the switch that
takes such an environment offline (`FABRIKA_SUSPENDED` on its Worker). There `resume` answers success and clears
Control's record, but the Worker keeps the binding and answers 503, and no deploy removes it, since that release
deploys nothing to a Postgres environment. It fails closed: the environment stays offline while Control shows it
online. During the rollback the variable is removed only by hand, in the Worker's settings in the Cloudflare dashboard.
After the upgrade back run `fabrika control apps environments resume --app=<app> --env=<env>`: without a record,
`resume` reads the switch on the Worker and clears it.

An application that chooses Postgres on a platform that cannot read the choice yet publishes without a storage, and its
build then fails. The upgrade repairs it: Control lets an environment's storage change until a run of it may have served
([Cloudflare platform](cloudflare-platform.md#hyperdrive)), so deploy the same commit again.

An installation whose applications choose Postgres adds **Hyperdrive Edit** to its account token
([Cloudflare platform](cloudflare-platform.md#hyperdrive)); the upgrade changes no generated file or variable of
an environment on SQLite.

The upgrade reserves two names, and the release's notes must say so: `FABRIKA_SUSPENDED` on every provider, and
`FABRIKA_DATABASE` on Cloudflare. An application that has a variable, a secret or a Cloudflare binding of its own under
one of them keeps running, and its next deploy is refused until that name is changed. Nothing else that deployed
before is refused: an application on SQLite keeps its plan, its Worker and its declarations (ADR-0062). On Postgres a contract may not declare `database: 'owned'`, which the checker, Control and the
deploy refuse there only. A local deploy, which runs the release the application itself pins, also refuses
`CLOUDFLARE_API_TOKEN` in `pipeline.secrets` or `pipeline.vars`.

### Requests with an `Upgrade` header

From the release after `v0.9.0-dev.113`, the proxy answers 400 `upgrade_not_allowed` to a request with an `Upgrade`
header anywhere but at an application's live connection
([ADR-0105](../decisions/0105-an-open-page-learns-of-a-change-over-a-live-connection.md)). Whatever release an application
pins, it starts when the proxy in front of it is replaced. The installation services get it with the platform upgrade, an
application on Zerops when its namespace is re-pinned, and one on Cloudflare at the next deploy of its environment
([Deployment namespaces](deployment-namespaces.md)). A browser sends the header only to open a WebSocket, so pages are
not affected. An HTTP client that offers `h2c` over plain HTTP is: switch the offer off.

### A large contract stored packed

From the release after `v0.9.0-dev.116`, Control stores a contract that does not fit its row (1.5 MB with the rest of the
snapshot) even in the shared encoding compressed, under the encoding `shared-shapes-gzip`
([ADR-0050](../decisions/0050-approved-access.md)). Earlier releases refused such a contract as `contract-too-large`. The
upgrade changes nothing stored, and a contract that fits plain or in the shared encoding is stored as before.

**A Control rolled back to `v0.9.0-dev.116` or older does not read a packed contract.** It refuses it with a validation
error that expects the encoding `shared-shapes`; it never reads another contract out of it, and never takes the
environment for one that published nothing. Until the platform is upgraded again:

- every deploy, backup and registry change of that environment fails;
- so does every deploy of another application in an environment of the same name, because Control reads the approved
  contracts there for their connectors, and every republish of a deployment namespace the environment is in;
- the running versions keep serving, and nothing stored is lost: upgrading again reads it.

Before a rollback, find such environments in Control's database:

```sql
SELECT app_id, env FROM app_envs WHERE published_snapshot_json LIKE '%"encoding":"shared-shapes-gzip"%';
```

Without a row, every stored contract is in a form the older release reads. With one, roll back only to a release that reads the form.

## Cutting a hotfix

A hotfix is the last release plus some commits, not `main`. One command builds it:

```bash
bun run release:hotfix --from=v1.2.3 --tag=v1.2.4 <commit>... [--push]
```

It works in a temporary git worktree of the same repository, so the caller's checkout, branch and uncommitted files do not change, and a red or dirty `main` does not matter. In that worktree it:

1. creates the branch `hotfix/v1.2.4` from the tag `v1.2.3`;
2. cherry-picks each commit with `-x`, in the given order;
3. runs `bun install --frozen-lockfile` and the `release:bump` of the `--from` source, not of the caller's checkout;
4. commits the result as `chore: release v1.2.4`;
5. runs `release:validate` of that source, then removes the worktree.

Without `--push` it prints the push command, `git push origin hotfix/v1.2.4`; with `--push` it runs it. CI runs on every push to a `hotfix/**` branch. Once that run is green, `bun run release:tag --tag=v1.2.4 hotfix/v1.2.4` tags the commit and pushes the tag, which starts `release.yml`. When the run is red, commit the fix on that branch, push it and tag the new head. The command runs no tests of its own.

A `--from` older than this rule has a `ci.yml` that does not run on `hotfix/**` and a worker deploy that does not wait for CI. Pass the commit that introduced both, `ci: publish nothing before the full CI of its commit is green`, as the first `<commit>`. It applies from v0.9.0-dev.99 on; on an older base, 0.8 included, it conflicts, so back-port its workflow changes first and pass that commit. A base whose `ci.yml` lacks a job the tag ruleset requires needs that job as well.

It refuses a `--from` that is not a local tag, a `--tag` that does not move past it, a `--tag` that reaches a publish floor of the caller's checkout that `--from` is below (the hotfix lacks that floor's enforcement, so Control would publish its fields to an application that ignores them; take a version below the floor, such as `0.9.0-dev.12.1`), and a tag or branch that already exists. When a commit does not apply, the bump leaves an untracked file, or the validation fails, it removes the worktree and the branch, so a re-run starts clean. A commit that conflicts needs a back-port: make it on a branch off the `--from` tag and pass that commit instead.

The release commit stays on the hotfix branch. `main` keeps its source version, so the next release from `main` must take a version past the hotfix.

## Local artifact verification

All commands except `pack --local` (below) require a `v<semver>` release tag. Outside a tag checkout, pass `--tag` explicitly. `validate` also requires the tag to equal the source version; `pack`, `smoke` and `publish` do not, so CI packs its disposable `v0.0.0-ci.0`:

```bash
bun run release:validate --tag=v1.2.3
bun run release:pack --tag=v1.2.3
bun run release:smoke --tag=v1.2.3
bun run release:publish --tag=v1.2.3 --dry-run
```

Packing copies each package into a temporary staging directory. It stamps the tag version, removes development dependencies and test files, and rewrites internal `workspace:*` ranges to the common released version. For a release tag the stamped version is the source version already; the stamp matters for the CI and local packs. Source manifests remain unchanged.

### Declarations

A public package ships its TypeScript sources, which Bun runs, and a declaration file for each of them, which an application's type check reads ([ADR-0068](../decisions/0068-public-packages-ship-declarations-beside-their-sources.md)). `skipLibCheck` skips declarations but not a `.ts` file, so without them an application's type check would check the framework's sources too.

- **Pack.** Packing emits the declarations of every shipped module into `types/` of the staged copy, which mirrors the package (`./src/index.ts` → `./types/src/index.d.ts`). It uses the compiler options of the package's own `tsconfig.json`. In the staged manifest every `types` condition names the declaration, a bare TypeScript target of `exports` or `imports` gains a `types` condition, and `files` gains `types`. `bun` and `default` keep the source. Any diagnostic of the emit fails the pack. So does an import in a declaration that is not a declared public dependency. The workspace manifests are not changed: in this repository `types` names the source, and the tests need no build.
- **Smoke.** Both `smoke` and `registry-smoke` type-check every typed entry of every package in the isolated consumer. They use the compiler options of the platform build's type check with `skipLibCheck` off, and `compilerOptions.types` of the package's own `tsconfig.json`. The consumer also installs the ambient type packages (`@types/*`, `@cloudflare/workers-types`) that the public packages develop against, at the versions this checkout installed. The smoke fails when an entry does not resolve, when a declaration has an error, or when the check reads a `@fabrika/*` source instead of a declaration.
- **Compiler.** The platform compiler, installed in the workspace as `typescript-platform`, writes the declarations. It must be the release that the Zerops build runs (`PLATFORM_TYPESCRIPT_VERSION`). `scripts/__tests__/declarations.test.ts` fails when the two differ, so bump them together. The repository's check (`tsrs`, a port of TypeScript 7.1) and the editors' `typescript` (TypeScript 7) never emit what ships.

The smoke command installs all tarballs into a temporary project with npm. It imports `@fabrika/app` and both providers, executes `fabrika --help`, and type-checks the declarations ([Declarations](#declarations)). The publish dry-run checks npm's final package inputs without registry mutation.

Artifacts live under ignored `.release/`. Delete that directory or run `release:pack` again before evaluating a different tag.

Every pack records each tarball's sha512 integrity in `release-manifest.json`.

## A local pack for an application outside the repository

`bun run release:pack --local --artifacts=<dir>` needs no tag. It versions the set `<source version>-local.g<short sha>`, a prerelease npm never has: packed from 0.7.0 source it is `0.7.0-local.g<sha>`, and from a prerelease source such as 0.9.0-dev.33 it is `0.9.0-dev.33.local.g<sha>`, which sorts after its source and before 0.9.0-dev.34 (so it reads as dev.33 against a publish floor or a gate set at dev.34), so `fabrika-check` and the skill name the minor the code is. The skill's example pins keep the published version, so an application copied from them still installs. Beside the tarballs and `release-manifest.json` it writes `install.json`: a `dependencies` and an `overrides` block that name every tarball as `file:vendor/<tarball>`. Each packed manifest names its `@fabrika/*` dependencies by the local range, so only the overrides keep the whole graph local.

The application copies the tarballs into `vendor/`, takes the block in place of its `@fabrika/*` entries and runs `bun install`. `fabrika-check` refuses that form unless it is run with `--packed <dir>/release-manifest.json`, and then accepts only tarballs whose bytes match the recorded integrity ([ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md)). The platform build never passes the flag, so such an application does not deploy. `FABRIKA_TEST_RELEASE_PACK=1 bun test scripts/__tests__/release.test.ts` runs that whole path against npm.

## Release channels

The version decides the npm dist-tag a release publishes under. One function, `releaseDistTag` in `scripts/release.ts`, derives it for both `publish` and `registry-smoke`. A prerelease whose first identifier is a channel of `RELEASE_CHANNELS` publishes under that channel:

| Version                                                 | Dist-tag     | Cut from             |
| ------------------------------------------------------- | ------------ | -------------------- |
| a release (`0.9.0`)                                     | `latest`     | `main`               |
| `<version>-cloudflare.<n>` (`0.9.0-cloudflare.1`)       | `cloudflare` | `channel/cloudflare` |
| `<version>-alpha.<n>` (`0.9.0-alpha.1`)                 | `alpha`      | `channel/alpha`      |
| any other prerelease (`0.9.0-dev.4`, CI's `0.0.0-ci.0`) | `next`       | any branch           |

A prerelease never moves `latest`, and the `example-mirror` job of `release.yml` skips every prerelease, so the standalone example keeps following `latest` ([Pinning the standalone example](#pinning-the-standalone-example)). Adding a channel is a deliberate edit of `RELEASE_CHANNELS`.

The Cloudflare provider's release gates (`packages/provider-cloudflare/src/contract-support.ts`) read the application's pin in two ways, and only one of them ignores the channel:

- **Minor gates** (`releaseAtLeast`: the object runtime, the pinned entry, the ops channel) read a prerelease as its minor, so every 0.9.0 prerelease is a 0.9 application to them, whatever its channel.
- **Release floors** (`releaseFrom`) compare SemVer precedence, prerelease included. The alarm, the job segment cap, the data operations and raw SQL start at `0.9.0-dev.5`. Every `0.9.0-cloudflare.<n>` and `0.9.0-alpha.<n>` sorts below it ([Ordering](#ordering)), so an application pinned to one gets none of them, even when its channel release was cut from a `main` that has them. The one exception is `0.9.0-cloudflare.3`, cut from `main` at `0.9.0-dev.8`: the alarm, the segment cap and the data operations read it as `dev.8` (`CHANNEL_OBJECT_RELEASES`); raw SQL and the SQLite schema check still treat it as older. The same order puts a channel tag below Control's publish floors (`0.9.0-dev.13`), so `release:validate` refuses it. Before the next channel release, see [backlog 240](../backlog/240-channel-prereleases-sort-below-the-release-floors.md).

### A channel branch

A channel ships what `main` has before `main` releases it, without moving `main`'s source version. Its releases are cut from a long-lived branch `channel/<name>`, which follows `main` and carries only the release commits of its own versions on top. `main` keeps its source version; the channel branch carries the channel's version. CI runs on every push to a `channel/**` branch and on every pull request into one, as it does for `main`.

A channel branch must contain the release tooling that knows channels (`RELEASE_CHANNELS` in `scripts/release.ts`). A tag runs the `release.ts` of its own commit, so a channel tag cut from a commit without it refuses the bump or publishes under `next`. For the same reason a hotfix into a channel starts only from a tag of that channel (`release:hotfix --from=v0.9.0-cloudflare.1 --tag=v0.9.0-cloudflare.2`), never from an older tag cut before the channel existed.

To cut the next release of a channel:

1. Merge `main` into `channel/<name>` (a merge, so the branch keeps the tags it published).
2. Run `bun run release:bump --tag=v0.9.0-cloudflare.2`, then `bun run format` and `bun run check:local`. A merge of `main` brings `main`'s source version back into the conflicting manifests; the bump overwrites them.
3. Commit the result as `chore: release v0.9.0-cloudflare.2`, push the branch, and once its CI run is green run `bun run release:tag --tag=v0.9.0-cloudflare.2 <commit>`.

A channel hotfix ([Cutting a hotfix](#cutting-a-hotfix)) leaves its release commit and tag on `hotfix/<tag>`, not on `channel/<name>`. The channel branch keeps its source version, so its next release must take a version past the hotfix.

`release.yml` starts on a `v*` tag whatever branch the commit is on. Its `verify` job runs `ci.yml` against the tagged commit, `release:validate` refuses a tag that differs from the source version, and npm trusted publishing names the repository and `release.yml`, not a branch.

### Ordering

`release:bump` refuses a version that is not newer than the source, within one dist-tag. A prerelease source may switch to another channel's prerelease of the same release or a later one, although SemVer may order it lower: SemVer orders prerelease identifiers by ASCII, so `0.9.0-cloudflare.1` sorts below `0.9.0-dev.4`, and the bump from `dev.4` to `cloudflare.1` passes. Going back within a channel (`cloudflare.2` to `cloudflare.1`), between two prereleases that share `next` (`dev.4` to `beta.1`), to an older release, or from a release to a prerelease of it, is refused.

The bump compares with the source only, not with the target channel's dist-tag on npm. A switch to a version below what that dist-tag already names, such as `cloudflare.2` to `0.9.0-dev.1` when `next` is at `dev.4`, passes the bump; `release:publish` then refuses it before it publishes anything, because it refuses a version older than its dist-tag. Pick the next version of the target channel.

A caret range such as `^0.9.0-cloudflare.1` therefore resolves `0.9.0-dev.4`. That does not reach an application that follows the rule: every `@fabrika/*` pin is an exact version ([Pinning the standalone example](#pinning-the-standalone-example)), and the application skill's example pins are exact.

## Tagged publication

A `v<semver>` tag starts `.github/workflows/release.yml` on a GitHub-hosted runner. The publish job receives `id-token: write`; no npm token is present. npm trusted publishing authenticates the exact workflow and generates provenance for each public package.

Packages publish in dependency order, under the dist-tag of their channel ([Release channels](#release-channels)). On retry, the tool compares the registry's `dist.integrity` with the local tarball's SHA-512 integrity. It accepts an existing version only when the contents match and fails closed on a mismatch.

After publication, `release:registry-smoke` waits for the channel's dist-tag on every public package, installs every exact version from npm into a clean project, verifies the installed manifests, imports the representative application/provider surfaces, and executes the installed CLI.

The wait is for npm's replication, not for the publish. A package has been observed reaching its dist-tag about five minutes after `npm publish` answered, so the smoke polls with backoff — 5 s, 10 s, 20 s, then 30 s steps — for up to ten minutes, printing the packages still missing between rounds and asking only about those. Past the deadline it fails with one line per package, naming what the registry answered. A release should no longer need a manual re-run of this step.

The workflow refuses to start publication while any package name is absent from npm. npm trusted publishing cannot create a package name, so a new public package needs one interactive first publish and an `npm trust` binding to `release.yml` by an npm owner before CI can publish it.

## Pinning the standalone example

The standalone example repository described in [`examples/zerops-app/README.md`](../../examples/zerops-app/README.md) is a real consumer: it installs `@fabrika/*` from npm rather than from the workspace. An application pins an exact release inside its installation's window ([The framework window](#the-framework-window)), so every `@fabrika/*` pin is an exact version, never a range. A range such as `^0.4.5` resolves a later patch, and the co-versioned set then mixes releases. The packed packages pin their `@fabrika/*` dependencies exactly for the same reason.

`example-pin` writes those pins in a checkout of another repository:

```bash
bun scripts/release.ts example-pin /path/to/example-checkout --tag=v0.0.26
```

It pins every `@fabrika/*` dependency in every `package.json` under the given path to exactly `<released version>`, prints a unified diff of exactly the lines it changed, and commits and pushes nothing. It also writes the example's `AGENTS.md`, which this repository does not commit, rendered from the skill of the checkout it runs from; run it from a checkout of the released tag, as the `example-mirror` job does. It refuses a skill whose version is not `<released version>`, before it changes anything.

The command **refuses a path inside this repository**, and leaves a `workspace:` range alone wherever it finds one. Both guards exist for the same reason: `examples/*` are workspace members whose pins match the workspace's own version so that bun links the local packages. Stamping a released version on them is silent: the next install fetches those packages from npm and the example stops exercising the working tree.

The `example-mirror` job of `release.yml` refreshes the mirror after every release that is not a prerelease, once `publish` and its registry smoke have passed. It runs the procedure of the example's README: it exports `examples/zerops-app` at the tag, runs `example-pin` and `bun install`, checks a frozen install, the type check and `fabrika-check`, and pushes one commit to the mirror's `main`. It pushes with a write deploy key of the mirror repository, held in the `EXAMPLE_MIRROR_DEPLOY_KEY` secret of this repository. Without that secret the job prints a notice and changes nothing; then run the README procedure by hand.

## Deployment boundary

The upstream repository verifies and distributes Fabrika. It does not deploy customer accounts.

Publish first, then upgrade. An installation runs the git checkout of its tag, but its application deploys need the release on npm too.

- The `check` step of a Cloudflare deploy installs `@fabrika/check` from npm, at the release of the reader that read the application.
- For an application on the installation's own minor, that release is the installation's own ([The framework window](#the-framework-window)). An application on an older minor uses its bundled reader's release, which is already on npm.
- On a tag whose checker is missing from npm, the platform deploys cleanly. Every deploy of an application on its minor then fails at `check` before anything deploys, until the release is published.

Zerops refuses such a checkout ([`zerops-platform.md`](zerops-platform.md#the-checker-version)). The Cloudflare installation's `platform.yml` refuses it too, before it deploys anything: its `Refuse a release that is not on npm yet` step asks `npm view @fabrika/check@<version>` for the checkout's `packages/check` version. A workflow generated before that step has none until its operator re-runs `init`, as described below. A run that failed at `check` is not retried: deploy it again once the release is on npm.

Cloudflare installation creates a per-account repository whose workflow checks out the exact `fabrika.ref`. That workflow builds the runner image into the target account's own registry, then deploys IAM, Operations, the runner, and control. Active runner containers receive a 20-minute rollout grace before they become eligible for replacement.

Cloudflare replaces the runner's containers gradually, after the Workers already run the new release, so an application deployed right after an upgrade can meet a container of the earlier release. That container refuses the job before it changes anything, because it could leave out what it does not know. The run then waits: it asks for a new container every 30 seconds, for 10 minutes, and its log says why. If the runner is still older by then, the run fails with that reason and nothing is deployed; deploy the application again once the upgrade has ended. An application whose migration takes a backup first stays read-only while its deploy waits. The check compares release versions, so it does not see two commits of one version. A runner newer than Control takes the job, because the runner deploys first. A preview that has no approved access yet names no release and is not checked; it deploys nothing.

The detached runner Worker and its image must be rolled forward before Control
when introducing the exact-source protocol
([ADR-0048](../decisions/0048-bind-cloudflare-delivery-to-the-recorded-commit.md)).
Both come from the operator's pinned checkout. Custom Control compositions must
supply immutable `resolveSource` and URL-only `prepareClone` collaborators. The clone result type is
`CloudflareCloneSource`; non-dry runner refs are complete lowercase 40-hex commits.

Roll the runner Worker and image forward before Control. In the reverse order the
outdated runner refuses every deploy.
With matching components, a non-dry job fetches the exact commit, compares the
detached HEAD, and only then installs dependencies.

The runner addresses each run's container by a name keyed with `FABRIKA_RUNNER_KEY`. A runner upgrade
from a version that named containers by the run id, or a key rotation, no longer reaches a run already
in flight: deploy it with no Cloudflare run in flight. The transition is described in
[backlog 89](../backlog/89-another-worker-can-still-start-its-own-runner-containers.md).

Local Git and package checks verify offline source identity and consumer contracts.
Live GitHub authorization, Cloudflare RPC/image exchange and account rollout
require separate operator-owned acceptance evidence.

A Zerops installation rolls forward with one command: `fabrika platform upgrade --provider=zerops --to=<tag>` verifies the tag exists on this repository, writes `fabrika.ref` in the sidecar checkout, rewrites the sidecar workflow when it differs from the one the running CLI generates, commits and pushes both, prints the workflow run URL and watches the run to its end. The sidecar builds `iam` and `operations` concurrently, then `proxy`, then `control`.

A Cloudflare installation has no `platform upgrade`: the operator bumps `fabrika.ref` in the per-account repository and pushes it. That push does not rewrite the sidecar workflow. Re-running `fabrika platform init --provider=cloudflare <account>` with the same flags does: it rewrites the CLI-owned `platform.yml`, `README.md` and `.gitignore` to the ones the running CLI generates, keeps `fabrika.ref`, and dispatches the workflow. Run it with the CLI of the release the pin names, and mind two things, because it writes every secret and variable it takes to the GitHub Environment again:

- **Run it where the installer env file is** (`init` prints its path when it starts). `init` stops with nothing written when the Environment holds a key that neither this file nor the run's own environment names: a new key would replace the one in use, and what the old one encrypted could not be read again ([Static provider bundles](provider-bundles.md#installation-commands), [Rotating keys](key-rotation.md)).
- **Pass each value as it is now, not as it was at the install.** `--admins` in particular writes both lists of bootstrap administrators, also when they were emptied since.

The command-line client's device grant ([`cli-device-grant.md`](cli-device-grant.md)) reaches an existing Cloudflare
installation in two steps:

1. The `fabrika.ref` bump redeploys IAM and the console. The console's proxy then publishes the grant's resources,
   and IAM computes its OAuth config from the console's origin its stage is handed (`FABRIKA_CONTROL_URL`, in every
   `platform.yml` written by `init` since v0.9.0-dev.8; an older one hands none, and IAM then serves no OAuth, which
   the CLI reports at discovery).
2. The re-run of `init` regenerates `platform.yml`, which also hands the Operations stage the console's origin. Until
   then Operations refuses the grant's tokens: `fabrika operations` under a grant fails, every other command works.

Scaffold commits skip push CI because the GitHub Environment does not exist yet. `fabrika platform init` writes the account secrets and variables first, then explicitly dispatches the platform workflow.
