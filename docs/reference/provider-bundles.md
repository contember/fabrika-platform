# Static provider bundles

fabrika has an open provider contract and two concrete provider packages. An
installation links exactly one concrete provider into its runtime composition
root. Shared code receives that provider explicitly.

## Package boundary

| Package                        | Owns                                                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@fabrika/provider-contract`   | JSON value/envelope types, typed codecs, the `ControlProvider` contract, the shared `runSteps` helper, authoring contracts; `/installation` command contract. |
| `@fabrika/provider-cloudflare` | Oblaka-based app authoring, codecs, plan, collaborators, control adapter; `/runner` runner job and protocol; `/installation` account bootstrap and deploy.    |
| `@fabrika/provider-zerops`     | Zerops app authoring, manifest compiler, schema/API client, codecs, plan, control adapter; `/installation` topology, plan validation, ordered deploy.         |
| `@fabrika/control`             | Provider-neutral registry, persistence, queue semantics, leases, run status, secret resolution, and HTTP API.                                                 |
| `@fabrika/installation-init`   | The operator-side `platform init` mechanics both `/installation` subpaths share: prompts, `gh`, and the sidecar scaffold.                                     |
| `@fabrika/platform-artifacts`  | Private. Zerops installation codegen: the rendered `zerops.yaml`, import YAMLs, proxy manifest, and console schema.                                           |

`@fabrika/platform` is a separate boundary. It describes host-runtime
capabilities such as SQL, queues, blobs, locks, assets, and background work. A
composition root supplies both the runtime adapters and the provider bundle.

## Deploy steps

Each provider's `deploy()` builds its own ordered step list and runs it through
`runSteps` (`packages/provider-contract/src/steps.ts`). `runSteps` records step
status and logs, stops at the first failure, and observes cancellation between
steps. It does not interpret the target, the artifact, or a step's kind. There
is no shared plan type, no runtime session, and no engine package.

A provider that drives its cloud's calls in-process (Zerops) runs its steps
through `runDeploy` (`packages/provider-contract/src/deploy-run.ts`) instead,
which wraps `runSteps` with the run checkpoint of
[ADR-0044](../decisions/0044-zerops-delivery-ownership-and-recovery.md): a step
records the checkpoint before the call that needs it, `awaitSettlement` polls the
submitted candidate, a failed run discards an unsubmitted one, and `cancelRun` and
`reconcileRun` settle a run from what it recorded. The provider supplies a
`RunAttempt`: its checkpoint's parse and encoding, the external id, whether the
activating call may have been sent, and discard, read and stop of the candidate.

## Control contract

The control plane receives one `ControlProvider`. Every provider implements
`id` and `deploy` (start or execute one run). A provider may also implement:

- `normalizeRegistration` to validate and canonicalize its target and artifact;
  absent means control stores the registration as submitted;
- `targetRefusal` to refuse a target that names what belongs to another application, asked at each save; absent means
  a target names nothing two applications could share;
- `resolveSource` to resolve a requested source revision before deployment;
- `source: { binding: 'connection' }` to accept a private-source binding — a `(connectionId,
  installationId)` pair — which Control then passes as `sourceBinding` to `resolveSource` and `deploy`;
- `cancel` for platform-owned work;
- `reconcile` for unfinished external operations;
- `secrets` for immediate writes to provider-managed secret storage.
- `namespaces` for provider-owned placement validation, resource claims and the
  read-back that releases them, provisioning, reconciliation, proxy republishing,
  and operator planning;
- `declaredVariables` to name the variables an artifact declares;
- `backups` to read the backups the provider takes on its own of the installation's and every namespace's
  databases, and to name the stores it does not back up. Control serves it as `providerBackups` under
  `namespace.manage`, read live on every call, and judges each database: `ok`, `overdue` (the newest backup is older
  than the provider's `expectedSince`), `none`, `pending` (scheduled, first run not come), `unscheduled`,
  `notBackedUp` or `unreadable`. The console shows it at Settings → Provider backups. Absent means the console says the
  provider reports none. Zerops implements it (`src/backups.ts`, [zerops-platform.md](zerops-platform.md)).

The bound-source inputs and credential-free `ProviderSourceBinding` are declared
once in `@fabrika/provider-contract`. Control loads the exact connection and
installation coordinates from persistence; a bound operation refuses a missing
capability or mismatched coordinates rather than using an unbound fallback.

Every deploy receives a provider-neutral `managedEnvironment` map assembled by
control: `FABRIKA_RELEASE`, `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID` (the IAM
application id `<app>@<env>` the proxy mints for), and the source-scoped
Operations keys (`FABRIKA_OPERATIONS_DSN`, `FABRIKA_APP_ID`,
`FABRIKA_ENVIRONMENT`, `FABRIKA_SERVICE_KEY`). `null` removes a previously
managed value. Providers merge these values at their native deployment seam and
reject app-authored collisions. The Cloudflare provider passes them through the
runner job. The Zerops provider writes `FABRIKA_RELEASE` into the execution
descriptor of the version it builds and every other key as a service variable
([ADR-0044](../decisions/0044-zerops-delivery-ownership-and-recovery.md)).

An optional `artifactUpload` contains the bounded, release-scoped Operations
source-map endpoint and bearer. The Cloudflare runner consumes it where the build
files exist. The Zerops provider hands it to the platform build, whose last command
uploads the SPA source maps; see
[operations errors](operations-errors.md#release-source-maps).

Shared lifecycle code calls these capabilities directly. It does not select from
a runtime registry and does not branch on `cloudflare` or `zerops`.

A `succeeded` outcome of `deploy`, `reconcile` or `cancel` means the version is live. Control
then writes the environment's approved IAM schema and return origins itself, before it marks
the run terminal ([ADR-0011](../decisions/0011-static-provider-bundles.md)); no provider calls
IAM for an application. An IAM that does not answer keeps a reconciled or cancelled run
unsettled for the next pass; a refusal fails it.

The namespace capability receives the provider-neutral
`ProviderDeploymentNamespace` coordinates and an opaque target envelope. Its
optional operator surface publishes provider-defined presets, produces a
mutation-free plan, and renders safe facts and instructions. The control plane
does not interpret provider preset ids or plan options. See
[`deployment-namespaces.md`](deployment-namespaces.md).

## Persistence boundary

Provider-owned data crosses the control boundary as:

```json
{
	"provider": "provider-id",
	"version": 1,
	"payload": {}
}
```

The registry stores the canonical target and artifact envelopes in
`app_envs.provider_target_json` and `app_envs.provider_artifact_json`. Runs store
the provider operation id in `runs.external_run_id`. Provider credentials do not
belong in these envelopes; each composition root supplies them only for live
operations.

Managed environment values and artifact-upload credentials are per-run inputs.
They are never persisted inside provider target or artifact envelopes.

Deployment namespaces have their own provider envelope in
`deployment_namespaces.provider_target_json`. `app_envs.namespace_id` assigns an
environment to a placement. Core stores provider resource keys in
`namespace_resource_claims`; the provider derives the keys, while shared
persistence owns their atomic and immutable assignment.

The selected provider rejects an envelope with a different provider id or an
unsupported codec version. A new provider can define a different payload without
adding provider-specific columns or fields to shared control code.

## Composition roots

The Cloudflare installation starts at `packages/control/src/index.ts`.
`platform-cf.ts` composes `@fabrika/provider-cloudflare` with native Worker
bindings and the separate runner service. `@fabrika/provider-cloudflare/runner`
owns `CloudflareRunnerJob` and the runner protocol, `@fabrika/runner-container`
executes the job, and `@fabrika/runner-cloudflare` hosts and relays the
container. Neither runner package owns provider plan semantics.

### Cloudflare source and runner admission

`createCloudflareControlProvider` requires three separate collaborators:

| Option                         | Contract                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `resolveSource(input)`         | Return the verified immutable `commitSha` through the neutral `ProviderSourceResolutionInput` / `ProviderSourceResolution` contract. |
| `prepareClone(source, signal)` | Return `CloudflareCloneSource`, containing only the ephemeral `repoUrl`. It cannot replace the selected ref.                         |

Custom compositions use `CloudflareCloneSource` for clone authorization. The
`resolveSource` option selects source identity; it does not return a clone URL.
`startRun`, cancellation and recovery retain their separate execution roles.

The GitHub composition resolves the requested ref, or a recorded commit, with one
`GET /commits/{ref}`; GitHub resolves branch-versus-tag names and peels annotated
tags.
Cloudflare reads no repository anonymously (its egress addresses share GitHub's anonymous limit with other tenants;
the provider declares `source.anonymous: 'refused'`). An application without a binding is read with a
repository-scoped token from the connection of the account that owns the repository, and registration refuses a
repository whose owner has no connection; private resolution
uses a repository-scoped read-only token minted from the app's bound GitHub
connection — its App key read from Control's vault (see
[GitHub source connections](#github-source-connections)). The clone URL handed to
the runner carries a second such token as `x-access-token`.

Control persists the selected commit under its ownership fence before creating
the release context. The original requested ref remains in run history. Non-dry
`CloudflareRunnerJob.ref` must contain a complete lowercase 40-hex GitHub commit.
The runner fetches that object, detaches HEAD and compares the observed commit
before installing dependencies or running repository commands. It logs the
expected/actual commit witness. Git authorization stays in the Git child's
environment, outside argv, persisted Git configuration and repository children.
Runtime release and source-map upload scope use Control's frozen release for
that same commit. Missing or mismatched objects fail without a branch fallback.

There is no source-protocol handshake: the runner Worker and image are rolled
forward before Control (ADR-0048). Errors after submission retain recovery
semantics because work may already have started.

Dry mutable-ref previews retain branch/tag cloning and release-unavailable
semantics. A dry full-SHA preview uses exact checkout verification. Dry previews
do not upload source maps.

The contract decision is [ADR-0048](../decisions/0048-bind-cloudflare-delivery-to-the-recorded-commit.md).
The detached runner/image precedes Control in an operator-owned rollout; see
[`release-process.md`](release-process.md#deployment-boundary).

### Zerops composition

The Zerops installation starts at `packages/control/src/zerops/server.ts`, which runs the
provider-neutral Bun host (`src/bun/`) with `zeropsComposition`. `zerops/provider.ts` composes `@fabrika/provider-zerops` with the Zerops access
token, control's in-process GitHub source (`packages/control/src/github/source/`, App
keys from the vault), and the namespace inputs. Deploy execution stays in the
Bun process. Recorded app-version ids are reconciled through the provider
capability after restarts: polled when the build was requested, deleted when it
was not. Control then records the terminal run and projects its terminal release
state to Operations before releasing the run lease.

### Zerops source transport

No Zerops deploy uses `buildFromGit`: Zerops builds a revision-suffixed Git source from the default
branch ([platform facts](zerops-platform.md)). Public and private GitHub repositories share one
upload path, run in-process by control (`packages/control/src/github/source/`, ADR-0029): resolve the exact
commit and the registered root `zerops.yaml` digest (a contract application's run first registers a changed one,
below); create and record an application version; stream
the repository tarball for that commit into the version's upload; call `build-and-deploy` with the
validated, canonically rendered descriptor and selected setup. Namespace proxies use the same path
with the commit pinned in the namespace
([ADR-0045](../decisions/0045-upload-immutable-platform-and-namespace-proxy-sources.md)).

The registered descriptor retains its original text and SHA-256. Validation accepts one mapping
document with uniquely named setups. Multiple setups require an explicit selector. The selected setup
and every setup it `extends` are checked for foreign service references, and only they are sent to
Zerops, so a sibling setup for another placement never reaches this app's service. Tags, anchors/aliases, merge or
duplicate keys, non-string keys, ambiguous plain scalars and unsupported raw Unicode are rejected;
quoted equivalents of ambiguous scalars remain supported. The same canonicalization runs on recovered
builds. See [ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md).

The transport needs no `git` binary and no `run.prepareCommands`, which matters because package
installation on a Zerops runtime requires `sudo`. App ids and private keys of every GitHub connection
live in control's vault; a request that names no connection resolves no credential, and there is no
credential search.

Each connection has an independent webhook secret encrypted in Control's platform vault. Every
connection's App receives `/webhooks/github/:connectionId`; Control resolves that exact connection and
secret before reading and authenticating the bounded body, then requires the payload installation,
repository and registered application pair to match it. There is no generic `/webhooks/github` route
(it answers 404) and no fallback to another connection.

Production origins are fixed to `api.github.com` and `codeload.github.com`. There is no operator-facing
GitHub Enterprise or GitHub API-base setting; alternate origins are dependency-injected test seams only.
Resolve is one pass over the archive of the requested ref, uploaded nowhere: GitHub resolves the ref in
the tarball request, the pax global header names the commit, and the root `zerops.yaml` must hash to the
digest registered in the provider artifact. A ref that is already the exact commit, as a namespace proxy pin
is, resolves once per Control process. A run's access snapshot (ADR-0050) is a second pass over the archive of
the resolved commit, which keeps the files the snapshot may read in memory (at most 1 MiB each and 32 MiB
together); a file it did not keep is read alone through `/contents`.

GitHub answers an anonymous caller 60 REST requests an hour per IP address, and every tenant behind a
cloud's egress address shares that budget. The tarball endpoint does not count against it (measured
2026-10-15: `x-ratelimit-used` stayed `0` across tarball requests while `/commits` and `/contents` each
spent one), so a Zerops deploy of a public repository spends none of it. The platform tree check below
spends two, once per Control process and commit. A 403 or 429 that GitHub sends for its limit fails the
operation as `rate_limited`, with a message that names the reset time.

Archive and upload are one streamed operation. Control requests
[`/repos/{owner}/{repo}/tarball/{sha}`](https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar)
with `redirect: 'manual'`, requires the `Location` origin to be exactly `https://codeload.github.com`,
and fetches that URL without the installation Authorization header — the codeload URL carries its own
short-lived token in its query and is treated as a credential in transit. The response is piped
`gunzip → tar rewrite → gzip → PUT`, so no repository byte is staged on disk or buffered whole.

The application tar rewrite reads GitHub's `git archive` output 512 bytes at a time. It confirms the commit from
the pax global header's `comment`, strips the single archive prefix, keeps regular files only and
rewrites each header with mode `0755` or `0644`, uid and gid `0` and a fixed mtime. The tarball's own
directory entries are dropped; instead each parent directory is written once, outermost first, before
the first file beneath it, because the platform's unpacker creates no directory it was not told about
([platform facts](zerops-platform.md)). It rejects symlinks, hard links, devices, GNU long-name entries, every other special typeflag, a
root `.gitmodules`, paths outside the prefix or containing `.`/`..`, duplicate paths, a pax `linkpath`
record, a pax record over 64 KiB, and a truncated stream. It admits at most 50,000 files and 512 MiB of
file content, counted incrementally. It hashes the root `zerops.yaml` as it passes: a missing or
drifted descriptor fails the operation. A composition whose provider renders its whole build from the contract
(`contractRecipe`) binds no such file: `createUnboundGitHubSource` hashes nothing, takes no digest (one handed to it
is `descriptor_mismatch`) and answers none, and a `zerops.yaml` in such a commit is an ordinary file. Because the
tarball is `git archive` output, `.gitattributes`
`export-ignore` and `export-subst` apply. Archives are not byte-deterministic across runs and nothing
depends on that.

A public archive may be uploaded as kind `platform`, which takes no credential. Before downloading it,
control checks the exact commit's Git tree, once per process: the commit and root tree identities must match, the tree
must explicitly be complete, and gitlinks are refused even without `.gitmodules`. Metadata is bounded
to 7 MiB and 50,000 entries; truncated or malformed trees fail before download or upload.

Platform mode preserves relative symbolic links after validating the full archive namespace. It
refuses escapes, cycles, dangling targets, path-type collisions, entries beneath symlinks in either
order, and symlink descriptors. Hard links and special entries remain refused. Contents stay streamed;
bounded path/link metadata supports the final verdict. A PUT response alone is not upload success:
the archive's validation verdict must succeed too. The `application` kind keeps the strict behaviour,
including rejection of symbolic links and PAX `linkpath` records.

**Public platform archive witness, 2026-10-02.** Exact commit
`9917992ad1a0a462e060064255d9a90a3a2ed968` passed live GitHub tree checks and streamed archive validation:
1,394 entries, 9,202,153 expanded file bytes, descriptor SHA-256
`12ea505cc6fe782871b350d5ac2e58d7bd1b2874ec7ee4da152b814f6a8c68b0`. Native tar inspection preserved
both `packages/auth-core/AGENTS.md` and `packages/installation-init/AGENTS.md` as relative links to
`CLAUDE.md`. The production-style gzip/native-fetch pipeline completed against a local HTTP sink.

For local stream witnesses on Bun 1.3.14, consume the archive through a reader and incremental
`FileSink`. `Bun.write(path, new Response(customStream))` stalled even for a network-free 2 KiB
stream; an upstream HTTP abort did not unblock that consumer after download had completed.
A native fetch consumer did not exhibit that failure. Bun's compression streams also ignore
backpressure, so the pipe pulls through explicitly (`packages/control/src/github/source/streams.ts`).

The transport accepts only the measured `prg1` upload destination: HTTPS host
`proxy.app-prg1.zerops.io`, exact path `/api/rest/object-storage/upload`, empty userinfo, no explicit
port or fragment, and a non-empty signed query. It refuses redirects. The credential-bearing upload URL
exists only in memory for the live PUT; it is never persisted or logged.

The PUT carries no `Content-Length`, which a destination that needs the length up front refuses (an S3 object, an
Azure blob). An upload may therefore name a provider's part writer (`SourcePartWriter`, `types.ts`) instead of a URL:
the transport cuts the gzip archive into the writer's parts (a multiple of 256 KiB up to 64 MiB each; it fills one at a
time and the writer keeps what it was handed), hands every part but the last over in order, and hands the last part to
the writer's completion only after the archive's validation verdict passed. So a rejected repository never becomes an
object, also on a destination whose last chunk finalizes it (a Cloud Storage resumable session). A failure after the
writer was first called asks it to drop what may be stored, an object a failed completion may have made included. The
writer holds its own credentials and makes its own requests; its errors, and the pipe's bound, are reported as
`upload_failed`, and their words are never forwarded. No composition hands one yet: Zerops and the dev sandboxes upload with one PUT.

Resolve is bounded to four minutes and upload to 15 minutes; the PUT itself is bounded to ten minutes,
and that bound covers the whole download-rewrite-upload pipe
(`packages/control/src/github/source/transport.ts`). Caller cancellation is propagated through GitHub REST,
the tarball download, the rewrite and the upload.

Validation happens while the PUT is in flight, so a rejected repository aborts the upload. The
transport settles the archive verdict before it blames the network: the run sees `archive_rejected`,
`descriptor_missing`, `descriptor_mismatch` or `commit_mismatch` rather than `upload_failed`. Every
such failure is pre-trigger, and the provider deletes the app version on every pre-trigger failure.
A `descriptor_mismatch` from the archive pass names the descriptor's path, the commit and both digests
(`SourceDescriptorMismatch`), neutrally, since the namespace proxy's source pin reads through the same
pass. A deploy run of a contract application does not fail on it at resolve: it deploys with the commit's
`zerops.yaml`, through the parse a registration runs, resolves again at that commit and stores it once its
publication passed
(`reregisterSourceDescriptor`, `packages/control/src/run-lifecycle.ts`;
[ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md)). Any other run, and a dev bootstrap
or a run of a workspace branch, fails, and its log adds that the expectation was the environment's manifest and both
remedies: push the commit the manifest was built from, or rebuild the manifest from the deployed commit and `put` it
with the stored domain and trigger ref (`descriptorMismatchRemedy`).

The same example commit reached `ACTIVE` through application-version upload while the repository was
public and again after it became private. A later private push also completed the scoped webhook path
end to end: verified event, webhook-triggered run, private source resolve and upload, Zerops build,
active version and healthy app. The inspected application version used source `CLI` and carried no
GitHub, GitLab or public-Git source.

### GitHub source connections

GitHub App setup runs in the authenticated Control console at **Settings → Source**
([ADR-0029](../decisions/0029-github-app-sources.md)), the same way on Cloudflare and Zerops. Fresh
Zerops installations boot with anonymous source access, and fresh Cloudflare installations deploy nothing until a
connection exists; neither `platform init` creates an App. The page lists stable connections in bounded pages and presents the
one global setup or repair workflow separately. A human principal holding `source.connection.manage`
can add another private App, owned by an organization or by a personal account, while stable rows remain.
Only one nonterminal workflow may exist, and the same owner cannot be connected twice, but Fabrika imposes no total
connection-count limit. Setup accepts an optional same-owner repository set. Control returns only a
same-origin continuation path; no private key, webhook secret, manifest code or opaque state enters a
browser DTO, URL log or error.

The continuation is a page that submits a least-authority manifest directly to `github.com`: by itself to
the organization's App settings, or for a personal account to `github.com/settings/apps/new` only on a
click, because GitHub creates that App on whichever account is signed in and the page first asks the person
to sign in as that account; its CSP admits only that page's nonce'd style and script, and form posts only to `https://github.com`.
The manifest names the App's setup URL, `/api/source/github/setup/:connectionId`, with redirect on
update. The callback requires the same authenticated human principal, exact Control origin and one-use
encrypted state. It rejects unknown or duplicate query fields, bounds the GitHub response and, once the
App is configured, redirects to the App's installation page on GitHub (to a clean `/settings/source`
URL when the setup needs repair).

When the administrator is not an owner of the organization, the setup page's **Create a link for an owner**
(`sourceConnection.handoff`) mints a link, shown once and valid for an hour (up to 24 hours on request) or until the App
is created; the setup page says while one is out. Minting replaces the setup's manifest state, so a new link revokes an
older one and any page opened with it. **Cancel setup** (`sourceConnection.cancel`) ends a setup that still waits for
GitHub, with its link, so a mistyped organization does not hold the one setup slot until it expires. The same procedure
discards a setup stuck in `repair_required` (**Discard setup**, `discardRepairAttempt`): one batch fails it as
`cancelled` at the version read, unless a connection was published under its id, and deletes its vault secrets and its
`github_user_authorizations` row. The App it created stays on GitHub. The owner opens
the link in their own browser without a console account. Its token is in the fragment, which reaches no request log;
the page posts it back, and the answer is a manifest whose callback and setup URLs are the session-free `protocol` rows
`/api/source/github/handoff-callback` and `/api/source/github/handoff-setup/:connectionId`. Those pages, and every
refusal on the handoff routes, tell the owner the outcome instead of sending them to the console. The administrator's
page follows the setup as usual ([ADR-0029](../decisions/0029-github-app-sources.md)).

**The access check on pull requests.** An App created from the console asks for Checks write and the events
`pull_request` and `check_run` besides `push`; the connection reports its check state (`checkRuns`: `on`, `off`,
`awaiting_acceptance`) beside the App's verified permissions and events. An App created before that subscribes to
`push` alone and stays `off`. To turn the check on for such a connection:

1. Upgrade the installation first. A Control release before this one refuses an App subscribed to any event but
   `push`, so a reconcile would answer 409 once the App is edited.
2. In the App's settings on GitHub, add Checks: read and write, and subscribe to the Pull request and Check run events.
3. GitHub asks the owner of each installation (the organization owner, or the personal account itself) to accept the
   new permissions; the App keeps its old ones until they do.
4. Reconcile the connection (`sourceConnection.reconcile`, the console's reconcile action): it records `on`, or
   `awaiting_acceptance` while the owner has not accepted.

To opt a connection out, remove Checks write from its App and reconcile; deploys never depend on it.

While the state is not `off`, a signed `pull_request` delivery (opened, synchronize, reopened, or edited with a new
base) queues one `pull_request_access` job per app the connection binds to the repository, and the route answers 202.
The job reads the head once, as a deploy reads its commit, and compares it with each non-`dev` environment the merge
deploys to (its trigger ref matches the base branch) and each protected one. It posts one completed check run per
environment, `fabrika access (<env>)`: `success` for no change or a narrowing, `neutral` for a widening (information,
not the gate) or a head it could not read, and `failure` for a commit the deploy would refuse. The token has Checks
write only. A refused token means the owner has not accepted Checks yet: it records `awaiting_acceptance` and posts
nothing. `pull_request_access_checks` keeps one row per head, environment and baseline, so a repeated delivery posts
nothing. A new baseline replaces the head's earlier check run.

A connection runs one check at a time. A check that has something to post takes its connection's slot, the lease
`pull-request-check:<connection>` in `deploy_locks`, before it reads the head, and keeps it for 45 s after it ends,
however long it took (`CHECK_SLOT_COOLDOWN_MS`). A check that finds the slot taken reads nothing and is queued again 30 s
later, behind whatever was queued meanwhile; one deferred for a day (2880 times) is dropped with a log line, and the next
delivery of its pull request checks the head. Two queued copies of one check (a redelivery, a double re-run) share its
slot and may run side by side. The slot's holder is the check itself, so a retry after a throw takes back the slot its
failed attempt left cooling and spends the queue's retry budget as before. On Bun, where Control's consumer runs one job
at a time, this keeps a burst of checks from holding back a deploy: a deploy queued behind twenty checks of one
connection waits for one of them, and the rest run after it. A process that dies mid-check frees the slot after ten
minutes.

A publication refreshes the checks it made stale. Control remembers each open pull request of a connection's
repositories from its deliveries (`open_pull_requests`: the head and the base). opened, synchronize, reopened and a
base edit write the row, and closed deletes it. When an environment publishes, the check is queued again for the open
pull requests whose compared set holds that environment, the most recently moved first, at most 20
(`queuePullRequestRefresh`, `REFRESHED_PULL_REQUESTS`):

- for an environment the merge deploys, those into its branch;
- for a protected one, all of them, so a production that deploys on a version tag refreshes a pull request into `main`.

The App needs no pull request permission for this. A pull request opened before an installation upgraded to this
release, or while the connection's check was `off`, is not remembered until its next delivery, so a publication
refreshes it only after that. The 20 are chosen from the 200 most recently moved, so an older pull request into the
branch is not refreshed while 200 newer ones are open. The last delivery wins. So a lost `closed` delivery, or one
GitHub sends before a late `synchronize`, leaves a row behind. A publication can then post a check on that commit, which
the closed pull request no longer shows. Remembering is best-effort: a failed write costs the refresh, never the check
of the delivery. A refresh that cannot be queued is one line in the run's log, and never fails the deploy.

Each row also keeps the result it posted: the classification in the approval page's shape, or the refusal. On the
Worker it is an object under `access/` in `RUN_LOGS`, as a run's classification is. A check run's details link opens
`/access-checks/<app>/<env>/<head sha>` in the console, which reads it through `apps.environments.pullRequestAccess.get`.
That procedure needs `deploy.read` at the coordinates, and anything else is the same 404 as a head with no posted
check. The page shows the lines with the approval page's components. The head's surface is not kept, so the page does
not say what stands in front of an endpoint. A check posted before the result was kept links to the environment's
Access tab, and its page asks for a re-run.

"Re-run" on one of these checks in GitHub (a `check_run` `rerequested` delivery for a run the connection's own App
created, named `fabrika access (<env>)`) queues the head again as a re-run: it computes the head against the current
baselines even where a row exists, and replaces the posted runs and what their rows record; a head it cannot read now
keeps the runs it has, and an environment whose claim is still in flight stays its job's. GitHub lists no pull request for a check run on a
fork's head, so a re-run there is acknowledged and does nothing; the next push to the pull request checks it. An
`installation` `new_permissions_accepted` delivery records the check state from what the signed delivery says the
installation holds, so a connection `awaiting_acceptance` turns `on` without a reconcile; it writes only while the
connection still records the App it was computed from. The console's Source
connections page shows the state on each connected account.

An `installation` `suspend` or `deleted` delivery for the connection's own installation records
`installation_state` `suspended` or `deleted`, and Settings → Source shows the connection as repair required instead
of letting its deploys fail later at GitHub; the onboarding repository list names the same repair without asking
GitHub. An `unsuspend` lifts only a suspension, and a reconcile records what it reads (active, suspended, or missing,
which is `deleted`), only over the state it read before asking GitHub, so a delivery that lands meanwhile stands. A
deleted installation is final for the connection: reinstalling the App creates another installation, which this
connection never adopts, so its only repair is removing the connection and connecting the account again; a new
connection for the same account is refused while the old one exists.

`sourceConnection.remove` (Settings → Source, Remove, behind a confirmation naming the account) removes a connection in
one batch: its row (its open pull requests and account link states still in progress go with it by cascade), its App's
client id and secret row (`github_user_authorizations`), its App private key, webhook secret and client secret in the
vault, and the completed setup attempt that published it. Accounts people already linked live in IAM and stay linked.
It is refused (409) while an application builds from the connection: one bound to it (`apps.github_connection_id`), or
one without a binding whose repository the account owns, which a provider that refuses anonymous reads reads through it.
The batch refuses a connection an application row binds when it runs; `apps.github_connection_id` has no foreign key,
so an application bound in the moment after the removal commits is not refused. It fails closed: its source binding no
longer resolves and no credential is left to read through. An application cannot be moved to another connection, so an
application bound to an uninstalled App keeps the connection until that application is deleted. The App and its
installation stay on GitHub: the account's owner deletes them there. It reads only the connection's owner, so a
connection whose stored record no longer decodes (listed `repair-required`) is removable too. An installation upgraded to this release reads every connection `active` until a delivery or a reconcile
records otherwise: reconcile each connection once after the upgrade.

**Linking a person's GitHub account** ([ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)).
A person links their GitHub account on the console's **Account → GitHub account** page, so that their approving review
of a pull request can count as plan evidence on an environment that accepts GitHub reviews. The link goes through a
connection's App user authorization (GitHub's web application flow), which takes the App's client id and client secret
and names the console's callback URL, `<console origin>/account/github/callback` (`GITHUB_ACCOUNT_CALLBACK_PATH`):

- Control starts it from the person's console session: a one-use state (only its SHA-256 is kept, 10 minutes,
  `github_account_link_states`) bound to that person, and a PKCE pair whose verifier stays in Control. The earliest
  connection whose client secret is stored is the one used.
- GitHub returns the browser to the callback page, which posts the code and state back to `githubAccount.complete`
  from the same session. Control consumes the state first, refuses another person's, exchanges the code with the client
  secret and the verifier, reads `GET /user` for the numeric id and login, and revokes the token. A bot or organization
  account is refused.
- Control writes the link to IAM with the provisioning key (`githubAccounts.link`); IAM refuses a GitHub account
  another person holds. A person's own credential cannot name a GitHub account, and nothing but a person in the console
  starts, completes or removes a link.

An App created from the console names the callback URL in its manifest, and the manifest exchange hands over the client
secret, which Control keeps in its vault (`platform:github-source:<connection>:user-authorization`) with the client id
(`github_user_authorizations`). An App created before this release has neither. The operator step, once per App, on an
installation upgraded to this release:

1. In the App's settings on GitHub (General), add the callback URL that the console's **Settings → Source** page shows
   under "GitHub account linking", and generate a client secret.
2. Paste the client secret into that page's form (`sourceConnection.setUserAuthorization`, a person with
   `source.connection.manage`). Control reads the App's client id from GitHub with the App's own key and seals the
   secret; storing it again replaces it.

Without both, nobody links an account, a GitHub review counts for nothing, and console approvals work as before.

A linked person's review counts on an environment whose settings say `planEvidence: console+github` (Approvals →
Plans). A deploy there whose lines no plan covers reads the merged pull requests of its range and their reviews with a
token the connection's App mints for the one repository, `contents: read` and `pull_requests: read`, which the App's
existing permissions cover (`vaultPullRequestReviews`, `approval/plans/github.ts`). A review counts only for the plan
the `fabrika access (<env>)` check run showed on the reviewed commit, so the connection's check runs must be on (the
App's Checks permission, accepted on the installation). Only a repository behind a GitHub App connection has reviews to
read.

Before the browser can observe success, Control stores GitHub's one-time App id
and private key in its encrypted platform vault, in the same transaction as the setup checkpoint. The
setup state stores only nonsecret phases, hashes, verified identities and vault references.

For every new connection, Control then (`packages/control/src/github/connections/`):

1. verifies the App identity (the owner and owner type the setup asked for), visibility, permissions and
   sole `push` event with the vault key. Contents and Pull requests may be read or write; any other permission except Metadata read
   refuses the App. The manifest asks for both as write, for MCP authoring
   ([ADR-0029](../decisions/0029-github-app-sources.md)); a deploy token is still minted with Contents read
   only;
2. creates a new webhook secret in the Control vault, configures the exact scoped HTTPS callback and
   verifies the returned URL, JSON content type and TLS setting;
3. verifies the owner's installation or every requested repository through App-JWT endpoints before
   publishing the connection, when GitHub returns the installer to the setup URL.

The setup URL takes `installation_id` and `setup_action` as hints only. It needs a human principal with
`source.connection.manage`, verifies the installation with the App's vault key exactly as the console's
verify action does, refuses a query id that names another installation, and publishes only the
connection its path names. It lands on `/settings/source?github-setup=<outcome>`: `connected`,
`unverified` (nothing published) or `approval-requested` (`setup_action=request`: an organization
owner still has to approve; GitHub sends no id). The console shows that notice only when the
connection state it reads agrees with it. When the browser does not come back (another tab, an owner's
approval, an App created before the setup URL existed), the console shows two steps: open the
installation on GitHub, then verify it. It polls while the App waits for its installation.

GitHub masks the webhook secret, so the structural readback cannot compare that value. Control starts
using the new vault-backed secret after structural webhook verification, including while installation
is still pending.

A stable connection can be reconciled from the same page. Reconciliation re-verifies the App identity
with the vault key and reapplies the connection's exact stored webhook URL, content type, TLS setting
and secret. It never changes the App, webhook secret, connection id or application binding.

A private application is registered against the connection whose canonical owner (an organization or a
personal account) owns its repository. Control persists both the connection id and GitHub installation id or neither. Deploy
resolution and scoped webhooks require that exact pair. Changing the repository owner of an already
bound application is refused; re-registration is required. Public repositories need no pair; on Cloudflare their
owner still needs a connection, which reads them.

Verified live on 2026-08-20: after a webhook repair, the next private repository push reached that
connection's scoped webhook route, passed HMAC verification and created run
`01a01f7c-037b-702e-8ec8-b3f186144b22` for exact commit
`0d608e0071119c85ac144f78c1ad1509f7a22ab7`. The run succeeded, Zerops version
`haveZKs7So2jjGl00vhxGQ` reached `ACTIVE`, and the deployed `/healthz` answered `200`.

`platform init` does not touch GitHub credentials: a private source is connected only through Control's
**Settings → Source**, and source credentials never enter the sidecar checkout, repository or GitHub
Environment. A `source` service left by an earlier layout is reported with one warning by
`platform deploy` and never deleted (`packages/provider-zerops/src/installation/deploy.ts`); it may
still hold App keys, so delete it by hand.

One unavoidable orphan window remains after GitHub accepts manifest conversion but before the callback
durably stores the response; such an App must be deleted and recreated. Multi-connection acceptance
evidence is recorded by the archived
[multi-connection sprint](../archive/sprint-2026-08-14-multiple-private-github-source-connections.md).
The single-connection public/private deployment gate is recorded by the archived
[application deploy sprint](../archive/sprint-2026-08-11-fabrika-deploys-an-app-on-zerops.md).

### Shared lifecycle ownership

`@fabrika/platform` supplies the shared SQL lease implementation. Acquisition is non-reentrant;
release matches the holder. `renew(key, holder, ttlMs)` extends only a still-live lease owned by that
holder, using one conditional update. Control wraps it in one primitive (`packages/control/src/lease.ts`):
a 90 s TTL renewed every 30 s, with a local deadline one renew period before the stored expiry. Runs,
namespace jobs, terminal repair and the Operations catalog sync all use it. Failed renewal or a missed
local deadline aborts the lease's signal. Lease loss stops the invocation; it does not request external
cancellation. On SIGTERM the Zerops Control process takes no new catalog lease and, after a 10 s grace,
interrupts the catalog flush it still runs and releases that lease. The catalog's reconcile write is
holder-fenced like a run write, so an interrupted flush's late write cannot land over the next holder's.

Every run lifecycle write is holder-checked: `RunRepository` locks the run's `<app>:<env>` lease row
and writes only while that holder's lease is live, in the same database transaction. There is no
checkpoint compare-and-swap. A cancellation request changes no lifecycle state; the lease holder reads
it at its next step boundary.

An unresolved provider result keeps the run running after the invocation releases its lease. That row
blocks a later deployment until recovery establishes settlement. Cancellation similarly remains
requested until the provider returns `settled`; acknowledgement alone is insufficient. Cloudflare
runner recovery fences delayed startup before settling a never-dispatched run, while dispatched work
retains its detached completion backstop. Past the run's 18-minute deadline, whichever of the two settles
the run first fences the container and destroys it before it persists the failure, so a hung build does not
outlive its run by more than about two minutes (a 45 s backstop interval, and up to three 10 s container reads in each
of two ticks). A provider deploy step still running then is killed too; the failure carries no `untouched`, so Control
treats the run as possibly applied.

`packages/control/src/__tests__/entrypoint-isolation.test.ts` walks both import
graphs. It verifies that each root reaches only its selected provider and runtime,
while shared control modules reach neither concrete provider.

## Authoring and commands

Cloudflare apps import their config surface from
`@fabrika/provider-cloudflare`. A contract application's whole config is:

```ts
import { defineApp } from '@fabrika/provider-cloudflare'

export default defineApp({ id: 'tasks' })
```

Without `resources`, `defineApp` builds the application Worker from the values
the bounds below require of it: the Worker name `<app>` (remote `<env>-<app>`,
the deployment's own prefix), `main` `./fabrika/entry.generated.ts`, no route,
`workers_dev` and `preview_urls` off, and IAM at its application entrypoint. The
author may add bindings and change `compatibility_date` and `compatibility_flags`
(`worker: { … }`); `IAM` stays the platform's, and so do `process.env` and the
importable `env`: the deployer adds `nodejs_compat_do_not_populate_process_env` and
`disallow_importable_env` to the flags and refuses `nodejs_compat_populate_process_env`
and `allow_importable_env`. The returned config still carries
a `resources` function, so `isCloudflareAppConfig` reads it as before. A contract
application declares no `schema`: Control writes the approved contract's
(ADR-0050), and the deployer refuses only a declared one that does not say
`contract: true`. A platform deploy (`allow`) that serves a contract still declares
one, because it registers the schema itself. An executor older than this release
refuses a schema-less config; it never meets one, because Control refuses a
framework release newer than the platform, and an installation deploys its runner
with its Control from one `fabrika.ref`. A local run (`oblaka.ts`, Lopata) takes the
proxy and application Workers from `composeLocalApplication({ config, contract,
assets, iamOrigin, env })`, the deploy's own composition, with the framework values and a
fresh proxy secret written as variables. `assets` is what `await stageLocalAssets(contract,
root)` staged at the top of `oblaka.ts`: the deploy's own staging of the SPA and link
mounts into `fabrika/assets` beside the generated config, bound as `ASSETS`.

Cloudflare app resources are composed as a public proxy Worker with a private
application Worker child (ADR-0048). The config's `resources` returns only the
application Worker; the deployer builds the proxy Worker `<app>-proxy` from this
package's own entrypoint and directory, never from the checkout, and refuses a
config Worker that binds `APP`. The proxy enforces the application's endpoint
table from the contract Control approved (outside Control, `fabrika.contract.ts`
in the checkout, read statically) and the deployer writes `FABRIKA_CONTRACT_DIGEST`
into the application Worker, and on Postgres, for a contract with `realtime`, which live triggers it put in place
(`FABRIKA_LIVE_TRIGGERS`, ADR-0106). A checkout without a contract, and a config that
declares `gates`, are refused. The checkout's Worker graph is rebuilt from the runner's own `Worker`
class, because the checkout installs its own `oblaka-iac`.

The checks read the wrangler configs oblaka generates, whatever object emitted
them: once from a dry generation run before provisioning, and again on the
configs oblaka wrote before the first `wrangler deploy`. An application config has
no routes and sets `workers_dev` and `preview_urls` to `false`; only the platform
proxy is routed, on the run's own domain. Config keys are an allowlist. No name a
config binds, and no name a resource adopts, may be a platform resource or a name
of another deployment of the installation — the deployment in Control's registry
whose `<env>-<app>` is the longest prefix of the remote name. Another environment
of the same application is another deployment: a stage Worker bound to production's
application Worker would be production's authenticated proxy hop. A D1 or KV binding
must carry an id the generation run handed out. Every Worker in the graph, the
proxy included, binds IAM at its `PropustkaApplication` entrypoint
(`iamServiceReference()`); a binding to IAM's default entrypoint, which also issues
keys and approves devices, is refused. The binding's `props` are exactly what the
deployer writes (`iamBindingProps`): `{ app }` on the proxy, and
`{ app, worker: 'application' }` on the application Worker, to which IAM refuses a
delegation grant (ADR-0022 rule 6). The refusal holds from an environment's first
deploy on a release that writes the mark, and only against code without the account
credential: a runner deploy runs none of the repository's code beside `CLOUDFLARE_API_TOKEN`
(ADR-0086), and a local deploy runs the operator's own (ADR-0048). An unmarked
binding is served, so a proxy deployed by an older release keeps working. **Operator
step after an upgrade to that release:** once IAM and the runner run it, redeploy every
Cloudflare application environment. Until its next deploy, an environment's application
Worker keeps its unmarked binding and can still obtain a delegation grant. The provider preserves the generated Wrangler config for every
Worker in that graph, deploys each config, and targets application migrations,
managed variables, and secrets at the child Worker. The proxy embeds only its
manifest and service bindings; application secrets stay on the child.

The proxy's manifest is baked into its bundle: the generated config's wrangler
`define` replaces `__FABRIKA_PROXY_MANIFEST__` (`PROXY_MANIFEST_DEFINE`,
`src/proxy.ts`) with the manifest as a string literal, because a Worker variable
holds at most 5,120 bytes ([Cloudflare platform](cloudflare-platform.md)). The
checks refuse a proxy config whose `define` is anything but that one manifest.

An application may instead keep its data in Postgres through Hyperdrive
(`database: { kind: 'postgres', provisioningSecret: '<SECRET>' }` in `defineApp`,
[ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §10;
the operator's side is in [Cloudflare platform](cloudflare-platform.md#hyperdrive)). Control records
`storage: 'postgres'` from the root `fabrika.config.ts` and the runner job carries it; the deploy refuses a loaded
config whose `database` disagrees with it in either direction. The build asks the application's CLI for the
`cloudflare-postgres` entry (`appBuildDatabaseArgument('postgres')`) and copies `db/migrations/*.sql` and the
framework's migrations into the bundle as data. The step `provision-database`, after `provision-resources` and
before `deploy-worker`, migrates the environment's schema from the runner's own code over the URL in the named
secret and writes the Hyperdrive config `<prefix><env>-<app>-database` with caching disabled. The deployer then binds
it to the application Worker as `FABRIKA_DATABASE` with `placement: { mode: 'smart' }`, writes no object variable and
no ops row, and refuses an authored `hyperdrive` or `placement`, a private service, the secret's name in
`pipeline.secrets`, `pipeline.vars`, a Worker variable or binding, and its value or password under any other name.

A local deploy refuses `CLOUDFLARE_API_TOKEN` in `pipeline.secrets` or `pipeline.vars`: it reads declared values from
its own environment, where that name holds the operator's account token. A deploy Control approved reads them from the
run's own values and takes the name.

A contract application runs in one Durable Object per environment
([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)).
The deployer writes into its Worker, and the application may author none of:
`FABRIKA_APPLICATION`, bound to its own `FabrikaApplication` class under the fixed
migration `v0001` (`new_sqlite_classes`); `FABRIKA_FILES`, bound to the R2 bucket
`<env>-<app>-files`; and a cron trigger when the contract declares a job, a file
collection or a file kind: the hourly repair tick for a release that serves the
object's alarm, `* * * * *` otherwise. A config that binds either name or sets
`triggers` is refused, and so is a contract with a `scan: true` file kind or
collection or a site that declares `sql`. The public managed values are vars;
every other managed value is a Worker secret, uploaded with the version
(`wrangler deploy --secrets-file`), and after the deploy the provider deletes the
framework secrets the deploy no longer writes.

The public command exposes:

```text
fabrika app deploy --env=<env> [--config=<path>] [--dry-run]
```

The provider is inferred from the provider-authored config. The
`fabrika-cloudflare-executor` binary is internal to the runner container; it is
not an operator surface. In the runner it runs twice: `build` in the build sandbox, as a user of its own with no
credential, no secret and no network after the install, and `deploy --bundle` on the runner's copy of that build's
output, which holds the account token and runs none of the repository's code
([ADR-0086](../decisions/0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)).
`fabrika app deploy` on a laptop keeps the single process.

Zerops apps import their config surface from `@fabrika/provider-zerops`:

```ts
import { defineApp } from '@fabrika/provider-zerops'
```

Its build command evaluates app-owned TypeScript before registration:

```text
fabrika app build --env=<env> [--config=<path>] [--output=<path>]
```

The resulting `fabrika.manifest.json` is the provider-owned artifact. The control
plane validates and stores it, then performs deployments without importing the
app's TypeScript.

The manifest boundary (`parseFabrikaManifest`, on build and on every decode)
refuses the import fields that would expose an application service past the
namespace proxy or change what it builds (ADR-0043): an `objectStoragePolicy`
other than `private`, any `objectStorageRawPolicy`, `buildFromGit`, `zeropsYaml`
or `mount`, and an `enableSubdomainAccess` or `enableCdn` other than `false`. An object-storage
service that omits its policy gets an explicit `private`. The
installation and the namespace proxy compile their own documents and keep these
fields.

`fabrika app register --env=<env> --app=<id> --repo=<url> [control register options]`
builds the same artifact in memory and immediately sends the create-only
`control register` request for it. It writes no file, and Control still never
runs application code. When the environment starts protected (a new `prod`) and the
caller is an agent or a key, the registration is stored as an approval request: the
command prints its link and exits 75, or follows it with `--wait`. An agent needs only
`access.request` at the new application's id (`fabrika login --scope=request:<app>`); it
then names `--public-origin` itself, since it cannot read the namespace.

With `--variable=<name>=<value>` (repeatable), `--secrets-stdin` (a JSON object of names and values on stdin) or
`--deploy=<commit sha>` the command asks for the whole new application at once: one link, one page with the
registration, the values and the access the commit publishes, one decision (ADR-0083 §8). The page shows a secret's
name, length and fingerprint, and the command prints the same fingerprints:

```bash
jq -n '{ SESSION_KEY: env.SESSION_KEY }' | fabrika app register --env=prod --app=notes \
  --repo=https://github.com/acme/notes --domain=notes.example --public-origin=https://notes.example \
  --variable=REGION=eu --secrets-stdin --deploy="$(git rev-parse HEAD)" --wait
```

`--grant=<email>:<role>[:<dimension>=<value>]` (repeatable, with `--deploy`) also gives a person a role the commit's
contract declares. The page lists who gains what. Only a person who administers the application in IAM can approve such
a request, and the person who gains the role must already be known to IAM.

The same public command exposes the provider-owned namespace operator:

```text
fabrika namespace plan --id=<id> --env=<env> --preset=<cheap|mid|full>
fabrika namespace create --id=<id> --env=<env> --preset=<cheap|mid|full>
fabrika namespace adopt --id=<id> --env=<env> --preset=<cheap|mid|full> --project-id=<id>
fabrika namespace reconcile --id=<id>
```

`plan` runs without mutation. `create` and `adopt` submit the provider-generated
namespace envelope to the control API. `reconcile` resumes the stored,
checkpointed lifecycle.

## Installation commands

`@fabrika/cli` is the only public executable. Platform commands select an
`InstallationCli` from `@fabrika/provider-contract/installation`:

```text
fabrika platform init --provider=cloudflare <account> --console-host=<host> --operations-host=<host> --iam-host=<host> --auth-methods=<oidc|password|oidc,password[,email]> --email-provider=<none|ahasend|brevo|cloudflare|lettermint|postmark|resend|ses|smartemailing> [--email-from=<address>] [--email-from-name=<name>] [--yes]
fabrika platform plan --provider=cloudflare (--runner-config=<path> --worker-config=<path> | --component-config=<path>)
fabrika platform deploy --provider=cloudflare (--runner-config=<path> --worker-config=<path> | --component-config=<path>)
fabrika platform init --provider=zerops <installation> --repo=<owner>/<name> --tag=<tag> --project-id=<id> [--checkout=<dir>] [--yes]
fabrika platform plan --provider=zerops
fabrika platform install --provider=zerops --client-id=<id> --env=<name> [--project-id=<id> | --create-project [--project-name=<name>]] [--email-provider=<none|ahasend|brevo|cloudflare|lettermint|postmark|resend|ses|smartemailing> --email-from=<address> [--email-from-name=<name>]]
fabrika platform deploy --provider=zerops [options]
fabrika platform upgrade --provider=zerops --to=<tag> [<installation>] [--sidecar=<path>|<owner>/<name>]
```

Both providers support all three operations, and **how wide each one is, is the
provider's own answer** ([ADR-0027](../decisions/0027-platform-deploy-is-as-wide-as-the-provider-needs.md)).
Zerops' `plan` is mutation-free and validates the generated installation
artifacts. Its `deploy` owns the whole ordered sequence, while Cloudflare's
composes the runner/control pair and the scaffolded workflow keeps the order. Its
`init` creates and maintains the operator's sidecar repository for an installation
that already exists; on Zerops the first bring-up is `platform install`, which can
also create the project it installs into; it is two passes, because a proxy that
has never been deployed publishes no hostname for the manifest to carry.
`fabrika platform <command> --provider=<name> --help` prints the installation's own
surface.

A Cloudflare installation names its own Workers, databases, buckets, queues and oblaka state namespaces by one scheme,
the `FABRIKA_CLOUDFLARE_NAMES` variable of its GitHub Environment: `fabrika` (`prod-fabrika-control`,
`prod-fabrika-iam`, `fabrika-iam-state`, …), which `init` records for a new installation, or `legacy`
(`prod-vozka`, `prod-propustka-worker`, `propustka-state`, …), which an installation without the variable keeps. A
re-run of `init` keeps the scheme an existing Environment already uses and refuses an installer env file that names
another, because oblaka adopts resources by name and a renamed resource starts empty. Control passes IAM's Worker name to every application deploy, so an application binds
the IAM of its own installation whatever the scheme
([ADR-0024](../decisions/0024-canonical-environment-names.md); moving an existing installation is backlog 291).

Before anything else, a Cloudflare `init` lists the names of the secrets the installation's GitHub Environment holds. It
stops, with nothing written, when the Environment holds a key `init` would generate (the vault key, IAM's signing, data
and provisioning keys, the Operations catalog key, the runner key) and neither the installer env file nor the run's own
environment names it: run it where that file is, or name the key in the run's environment. A list that cannot be read
stops it too. A missing repository or Environment is a new installation. The generated keys are saved to the env file
once the repository is scaffolded, before the Environment is written.

A second installation shares a Cloudflare account with another by a resource-name prefix,
`FABRIKA_CLOUDFLARE_NAME_PREFIX`, another variable of the GitHub Environment that `init --name-prefix=<prefix>` records
for a new installation: a lowercase letter, at most seven lowercase letters or digits, and `-` (`stg-`). Every remote
name the installation creates then starts with it, its own and its applications' alike: oblaka's env becomes
`<prefix><env>`, so `stg-prod-fabrika-control`, `stg-stage-crm`, `stg-stage-crm-proxy`, `stg-stage-crm-files`, and every
state namespace `stg-fabrika-iam-state`. The application id and environment stay as they are: IAM's application is
still `crm@stage`, and the hosts are the operator's. Control carries the prefix as a Worker var and sends it with every
application deploy and its own Cloudflare calls (secret writes, a rollback's code update, a files relocation); an
application deploy refuses any name it binds or adopts that lacks it. Unset or empty is no prefix, so an installation
created without one keeps its names, and a re-run of `init` refuses to change the prefix of an existing Environment,
because oblaka adopts resources by name and a renamed resource starts empty. A malformed value fails every stage. The
installation's `fabrika.ref` must name a release that reads the variable: an older one ignores it and deploys under
unprefixed names, and its runner, which does not know the prefix, refuses every job of a Control that sends one (a dry
run without approved access is the exception: such a runner plans it under unprefixed names, changing nothing). A
second installation in an account takes its own account label in `init` (such as `<account>-stg`), because the label
keys the installer's env file, which holds the first installation's keys.

The prefix protects the installation that carries it: no name it binds lacks the prefix. An installation without one
passes every name through that bound. Against another installation in the account it then has three checks that read
that installation's mark (its `FABRIKA_IAM_ISSUER`, the same one the Worker check below reads), and two that need none:

- **Workers referenced by name.** Before any resource, and again on the configs it is about to upload, an application
  deploy reads each Worker its configs name without deploying it (a service binding, a Durable Object's or a workflow's
  `script_name`, a migration's `transferred_classes[].from_script`) and refuses one that carries an issuer that is not
  its installation's.
- **Queues.** It refuses a queue it produces to, consumes or dead-letters into when a Worker carrying another
  installation's issuer consumes it, produces to it, or names it as its own dead-letter queue. It reads every page of
  the account's queue list; a list that does not say where it ends fails the deploy.
- **Adoption.** It adopts no existing D1 database, KV namespace, R2 bucket or queue the installation does not own (below).
- **A Worker that does not exist yet.** Without a prefix, a Worker the account does not hold is refused, whatever its
  name: names alone do not tell which installation will create it, and the reference would then bind that Worker. Two
  references may be missing. One is a connector's service binding to its producer's proxy, which the platform writes for
  a connection Control admitted, and which may be deployed after its consumer. The other is a migration's transfer
  source, which binds nothing, and which names a removed Worker once the transfer has applied. A missing Worker is read
  again before the upload.
- **A raw R2 binding.** Cloudflare answers no question of which Workers bind a bucket, so there is no mark to read. A
  bucket a Worker binds must therefore be an R2 resource of the deployment's own generation (its declared buckets and the
  files bucket), which the adoption check covers. Any other `r2_buckets[].bucket_name` is refused, on the generation and
  again on the configs oblaka wrote, as a literal D1 or KV id is. oblaka names a bucket `<env>-<name>`, so an application
  that binds a bucket created outside it moves the data to a declared bucket first.

A Worker outside fabrika (no such variable), a queue that only such Workers or nobody bind, the run's own Workers and
its installation's IAM stay bindable. A Worker the API cannot read for any reason but a 404 fails the deploy. A dry run
and a platform deploy skip these checks. Two things are not covered:

- **An unmarked Worker of another installation.** oblaka creates a Worker without the mark while provisioning, and
  `wrangler deploy` adds the mark. A first deploy that fails between the two leaves the other installation's Worker
  unmarked, and it reads as a Worker outside fabrika.
- **A connector's producer proxy, while it is missing.** Another installation could create a Worker of that name
  between this deploy's upload and the producer's first deploy.

Two installations that must not reach each other therefore still both carry a prefix.

An application deploy takes over no Worker of the account that another installation, or nothing of fabrika, deployed.
Before any resource, the deploy reads the settings of the application Worker and its proxy (`<env>-<app>`,
`<env>-<app>-proxy`, with the prefix): a Worker that exists and does not carry this installation's IAM issuer as its
plain `FABRIKA_IAM_ISSUER` variable is refused, naming it, unless it carries no such variable at all and the
installation's oblaka state records it under that name and id. A Worker that does not exist is free. The issuer is the
installation's own record of ownership, written by every deploy it ran; the state records a Worker oblaka created for a
first deploy that failed before it uploaded the application, which carries no variable yet. A Worker that carries
another issuer is refused whatever the state says, because two installations without a prefix share one state
namespace, so an installation whose IAM issuer changes cannot redeploy its existing environments.

Within the installation, an application Worker belongs to the environment whose IAM id (`<app>@<env>`) it carries as its
plain `FABRIKA_IAM_APP_ID` variable, which every deploy writes. The same read refuses a Worker that carries the id of
another application, registered or deleted, or of another registered environment of the same application, and names that
id. A proxy carries no id: it belongs to the application whose Worker it fronts. The way out is another Worker name in
`resources`, or deleting that Worker once nothing uses it or its data. Two environments that shared one Worker before this
rule meet the refusal in the one that deployed it earlier; under a new name it starts empty, so first decide whose data
the shared Worker holds. A Worker that a deleted environment of the same application left is taken over, and one that
carries no id deploys as before and carries it from then on, so an existing environment needs no step.

The deploy also keeps an environment on the Worker that holds its data. A Durable Object namespace belongs to its Worker,
so an application Worker under a new name would start with an empty object. The environment's proxy names the Worker it
fronts (its `APP` binding): when that Worker still exists, belongs to this environment, and binds the application's object
(`FABRIKA_APPLICATION`) without a Hyperdrive database (`FABRIKA_DATABASE`), a deploy under another name is refused before
any resource, naming both. Keep the old name in `resources`, or delete the old Worker first when its data is not needed.
The deploy reads the old name from the environment's proxy, so do not delete the proxy Worker before a rename: without it
nothing is refused. An environment that was renamed before this rule runs in the new Worker, with its earlier data still
in the old one: to return to the old name, first make sure that the new Worker holds nothing to keep, then delete it and
deploy. A stateless Worker, one on Postgres and one that no longer exists may be renamed.

oblaka adopts an existing D1 database, R2 bucket or queue by its name when the deployment's own state has no record of
it, so before provisioning an application deploy also refuses each D1 database, KV namespace, R2 bucket or queue it
declares that the account already holds and the installation does not own. It owns one its own oblaka state (the
application's state namespace, under the environment) records, which oblaka then uses without looking the name up, and
one the environment's own application Worker or proxy, carrying the installation's issuer, already binds (a queue: whose
consumer or producer it is). The second keeps an environment whose state was lost deployable, and an installation
upgraded onto this check converges without a step: what its applications bind is theirs. A KV namespace is the
exception: oblaka never adopts one and creates it instead, which fails on a taken title, so an environment that lost its
state cannot redeploy a KV namespace until the state is restored. A resource the account does not hold is created. The
files bucket the platform gives a contract application is the platform's: Control's pointer names it, and a relocated
one Control created itself. No application may create or bind a resource named like another application's state
namespace: `<prefix><app>-state` of any application of the installation, or a custom state namespace Control records for
any of its Cloudflare deployments (sent with each job as `stateNamespaces`, under the installation's prefix). An
application id registered later has a default state namespace no registry lists yet, so no application declares a KV
namespace whose title ends in `-state`: that application's first deploy would read what the earlier one wrote there as
its own records. One gap remains: a custom state namespace is the operator's choice and may have any title, so it can
name a KV namespace another application already created and binds. The new application's first deploy then reads the
records planted there, and the check above refuses the other application only once Control records the namespace. Pick
a custom state namespace that no KV namespace of the account has yet.

An environment keeps its state only in a namespace of its own application. Control refuses to save an environment, and
to deploy it before its source is cloned, when the state namespace it uses is the default `<app>-state` of another
registered application, one that an environment of another application names, or one of the platform's own. An
application with an environment keeps its default, and one that names it is refused; so an application without an
environment gets none while another one names its default, whatever it names itself. The environments of one application
may name the same namespace, because oblaka keeps the state in it by environment. The refusal does not say which
application it is. The deploy counts only applications that have a Cloudflare environment, and neither counts a deleted
application, whose state remains in the account: do not name the default of one.

An installation in which an environment already names the default of another registered application, or a namespace that
another application names, keeps running it, and its next deploy or save is refused. The operator step: when an
environment names another application's default, that environment moves, even if the state in it is its own; otherwise
decide which one moves. Create a KV namespace, copy the state of the moving environment to it (the key is the
environment's name, with the installation's prefix), and save its title without the prefix as the environment's
`stateNamespace`. When both applications deployed an environment of that name, the key holds the entries of both: keep
only those of the moving application under `resources`. Without the copy the environment starts there without a record:
its next deploy keeps the Workers and the resources that its own Workers bind, as after a lost state (above), and cannot
redeploy a KV namespace.

An application that declares a KV namespace whose title ends in `-state` stops deploying once its installation runs a release with this check; the refusal
names the title. The operator step: rename the resource in its `fabrika.config.ts` (for example `session-state` to
`session-store`) and deploy. oblaka creates the new namespace on that deploy and refuses a title that already exists,
so the copy runs right after it, and the application reads an empty namespace until the copy finishes; stop writes to
it for that window if they matter. Find both ids with `wrangler kv namespace list`, then copy every key:

```sh
wrangler kv key list --remote --namespace-id=<old id> | jq -r '.[].name' | while IFS= read -r key; do
	wrangler kv key get "$key" --remote --namespace-id=<old id> > value.bin
	wrangler kv key put "$key" --remote --namespace-id=<new id> --path=value.bin
done
```

This drops each key's expiration and metadata; pass `--expiration` and `--metadata` from the listing to keep them.
Delete the old namespace once the application runs on the new one.

A Cloudflare installation turns on Workers traces with `FABRIKA_CLOUDFLARE_TRACE_SAMPLING`, a variable of its GitHub
Environment: a head sampling rate from 0 to 1 with at most six decimal places (`0` turns traces off). The platform's
own Workers write it into their `observability.traces`: IAM, Operations and its proxy, Control and its proxy, and the
runner. Control also carries it as a Worker var and sends it with every application deploy, which writes it on the
application Worker (and so its Durable Object) and on its proxy, over anything the application authored. Unset, the
platform writes no `traces`: the platform's Workers and every proxy stay off, and an application Worker keeps whatever
`traces` it authored (off unless it authored them); `0` turns them off on every Worker. Logs are unchanged either way.
A malformed value fails the IAM, Operations and Control stages. What a trace stores is Cloudflare's, kept seven
days and counted as observability usage
([span attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/)): the
request's full URL (the proxy's sign-in callback with its single-use code included), each D1 statement's text, each
object SQL statement with its bound values (`cloudflare.durable_object.query.bindings`), so the application's data, and
every outbound request's URL with its query, storage keys (KV, the object's key-value API, the Cache API), R2 object keys
and metadata, and the caller's location and user agent. On Control that includes the GitHub App manifest code, in the
callback's URL and in the conversion request's: until Control redeems it, the code converts into the App's private key
and webhook secret. An existing installation picks the variable up after `init` is re-run (the workflow passes it)
and an application deploy after the Control stage that follows.

One request makes two traces: the proxy's service binding `fetch` to the application Worker carries no trace context,
while the Worker's stub `fetch` to its Durable Object does, so the object's invocation shares the application Worker's
trace id. Both root spans carry the proxy's request id as the attribute `fabrika.request_id` (`recordRequestId` of
`@fabrika/auth-core`), the same `X-Request-Id` IAM's audit rows and the framework's failure reports carry, so a query on
that attribute finds both halves. The proxy records it only for a request it forwards to the application (not a
refusal, nor an admitted preflight it answers itself), and the application Worker only from a framework release that
records it. Each invocation is sampled on its own, the object's too: at a rate `r`, the proxy's and the application's
halves of one request are both kept about `r²` of the time.

Without traces, the Cloudflare proxy says where one request's time went in `Server-Timing`, which a browser's developer
tools show on the request (Network, Timing). It carries at most three durations in whole milliseconds, under fixed names:
`fabrika-auth`, the whole decision at the proxy; `fabrika-db`, the part of it IAM spent reading its database, only when
IAM was asked for a token (a cached one asks nothing); and `fabrika-app`, the wait for the application's response headers,
its own start and database included. A Worker's clock moves only across a wait, so CPU time inside one Worker is not
counted there. Only an answer to a person whose session admitted the request carries them (ADR-0022, "Response headers").

An application Worker's Workers logs are sampled at 0.1 (`DEFAULT_LOG_SAMPLING`) unless its config names a rate of its
own in `observability.head_sampling_rate` or `observability.logs.head_sampling_rate`; a Worker that authors no
`observability` gets none. Sampling keeps one invocation in ten whole, its `console.error` lines included; errors reach
Operations through the framework regardless. The platform's own Workers are not sampled: the proxy and IAM write no
invocation logs instead, and IAM keeps every line it logs itself, its warnings, errors and period summaries included. An
existing application picks the rate up on its next deploy after the runner is upgraded.

`FABRIKA_CLOUDFLARE_LOCATION_HINT`, another variable of the GitHub Environment, names where an application's files
bucket is created: one of R2's location hints, `wnam`, `enam`, `weur`, `eeur`, `apac` or `oc`. Control carries it as a
Worker var and sends it with every application deploy, whose oblaka `R2Bucket` passes it when it creates
`<env>-<app>-files`. Set it to the region the installation's Workers and Durable Objects run in: an object that boots
reads its maintenance state and migration record from that bucket (ADR-0069 §3), and a bucket on another continent
costs each read a cross-continent round trip. It is a hint, which R2 follows on a best-effort basis, and it applies
only when a bucket is created: oblaka adopts an existing bucket by its name wherever it is, and R2 cannot move one, so
an environment created before the variable was set keeps its bucket where it is (moving one is below). Unset, R2
places a new bucket itself, as before. A bucket that a runner container of the older release, still running right after an upgrade,
creates gets no hint, and nothing records which buckets got one: the location R2 reports for a bucket (`GET` on the
bucket in Cloudflare's API) shows it. The deploy also writes the bucket's location (a relocated bucket's, else the
hint) on the application Worker as the plain var `FABRIKA_APPLICATION_LOCATION_HINT`, and the framework passes it whenever it asks for one of the environment's Durable
Objects (`get(id, { locationHint })`). Cloudflare applies it only when it creates an object, so it places a new
environment's object, a rehearsal object and a side restore's clone, and never moves an existing one; a framework
release that does not read the var ignores it. An unknown value fails the Control stage. An existing installation picks the
variable up after `init` is re-run (the workflow passes it); new environments get the hint on their first deploy after
the Control stage that follows.

**An installation with a data jurisdiction** ([ADR-0113](../decisions/0113-an-installation-holds-every-application-to-its-data-jurisdiction.md))
holds every application deploy to it. Control sends the jurisdiction, the exceptions that may name the deployment, and
the jurisdiction its objects were created in, inside the approved access, so an older runner refuses the job. The deployer
then asks for every D1 database, R2 bucket, queue, workflow and container inside, writes
`FABRIKA_APPLICATION_JURISDICTION` instead of the location hint, and turns traces off, and logs too without the
exception `workers-logs`. It refuses the deploy, before anything is created:

- when a store it binds, or a queue it only names, lies elsewhere without an exception in force, or cannot be read;
- when an exception names a store that does not exist (it would be created outside), that already lies inside, or that lies
  in another jurisdiction;
- when the exception for the service's container ended: delete it to keep the container inside;
- when the Worker it replaces keeps its objects in another place than Control records;
- when a KV namespace or a Postgres database has no exception, since neither has a jurisdiction Fabrika can read;
- when the environment's objects are recorded in no jurisdiction and have no exception;
- when the objects are in a jurisdiction and the application's framework is older than `OBJECT_JURISDICTION_SINCE`. This
  one holds for a rollback too, and after the setting ended: that release would open other, empty objects.

A jurisdiction is part of a Durable Object's id, so Control records it per environment
(`app_env_application_objects.jurisdiction`) before the deploy that first creates the objects, and hands every later
deploy the same one, also after the setting ended. An environment deployed before the setting has none recorded: its
objects are outside, and it needs an exception. Control cannot tell when a Worker of the environment holds objects and no
proxy names it (a first deploy that failed halfway); the deploy then fails and names the Worker.

Control's own requests follow the stores: a files bucket inside is reached at the jurisdiction's R2 host, and a backup
exports the object from its jurisdiction. While a jurisdiction is in force no files bucket is relocated, since a location
hint lies outside one.

**Moving an environment into the jurisdiction** is a data operation a person starts, one environment at a time
(ADR-0113 §5). It needs `data.manage`, an environment that is open, serves the data operations and has a domain, a framework
from `OBJECT_JURISDICTION_SINCE`, and exceptions in force for `durable_object:<app>@<env>` and `r2_bucket:<its files bucket>`:

1. `fabrika env move-into-jurisdiction <app> <env> --wait`. The environment refuses writes, and calls with a rate limit
   (backlog 349), while its database is dumped and its files are copied and compared, then every request through two
   deploys and the import.
2. `fabrika env operations <app> <env>` follows it. A move that stops before the new object may hold writes ends with the
   environment open where it was, and its error code says why; delete the bucket `<env>-<app>-files-eu` before the next try.
   `fabrika env recover` resumes or opens past one that is stuck. A deploy back that ended before it
   changed anything, as one the runner had no container for or a build that failed, is tried again by the next passes,
   twelve times at most, and then once more by a recovery; its runs' logs say why. After that, or when it fails
   otherwise (`revert_failed`), only a person's recovery opens the environment; maintenance is refused with
   `move_unsettled`. Exceptions need a day left.
3. The old object and bucket stay outside, serving nothing. The environment has left them, not erased them: the erasure
   below does that.
4. Remove both exceptions from the file with a commit once nothing of the environment is left outside.

**Erasing what the move left outside** deletes the old object's rows and the old bucket with every file. **Nothing brings them back**, in Fabrika or in R2. It needs the application deployed on a
framework that serves the operation, `data.read` for the dry run and `data.manage` for the rest:

1. `fabrika env erase-originals <app> <env>` is the dry run: each old object with its tables and rows, the old bucket with
   its files, what stays and serves, and a digest; or `refused <code>` and the reason. `no_backup_since_move` ends with
   the next daily backup, `originals_unanswered` usually with a deploy on a newer framework.
   Compare the rows and files with what you expect of the day of the move.
2. `fabrika env erase-originals <app> <env> --confirm=<digest>` asks for it and prints a link. The page there
   shows the same plan as Control reads it at that moment. A person with `access.approve` and `data.manage` decides it in
   the console, always with a passkey, so register one on IAM's account page first. Approve it only when no old copy is
   wanted for anything. By default the person who asked may approve, so one administrator is enough. Where the environment
   wants two approvers for `data`, or someone other than the requester, either a second such person decides, or the
   administrator changes that setting of the environment first, approves, and sets it back. Where the requester may not
   approve, ask with your own sign-in or key, not a service key: nobody can approve a service key's request there.
   Where `data` is `refuse`, the command answers 403, since it never calls as a person in the console, and the console has no button for
   the erasure: set `data` to `person` in the environment's approvals, run the command, decide, and set it back.
3. The maintenance pass deletes, the objects first. The dry run now prints `erasure <id> running …` with the files deleted
   and, when a check does not hold, the code it waits for: it deletes nothing meanwhile and goes on by itself once the
   check passes. `pass_failed` means that Control's log says what went wrong.
   `--stop` ends it before the next step; an object or up to 100 files under way still go. `contents_changed` and
   `bucket_changed` end it: somebody changed the old copy after the approval. Look at why, then start again from the dry
   run. `files_missing` ends it too: the new bucket lacks a file that it held at the approval. Usually the application
   deleted it meanwhile; run the dry run again, which names such files, and ask anew. If the application did not, put
   those files back from the old bucket first.
4. Once `succeeded`, check by hand with Cloudflare's own tools: the bucket is gone from the list of buckets in no
   jurisdiction, and the old object holds no stored data. Cloudflare keeps an object's history for 30 days, and whether
   emptying the object ends that is not documented, so count the data as gone 30 days later.

**The setting is a file**, `data-jurisdiction.json` in the root of the installation's own repository.
`fabrika platform init` writes it into a new repository with `eu`, unless `--data-jurisdiction=none` declines it, and into
an existing one only with `--data-jurisdiction=eu`. A push of it runs the workflow, and every stage reads it from the
workflow's checkout. A run elsewhere names it, as an absolute path, in `FABRIKA_DATA_JURISDICTION_FILE`. The stages hold
Fabrika's own D1 databases, R2 buckets, queues and runner container by the same rules, open every run's object inside,
and turn logs and traces off as above. A configured mail provider needs the exception `email:<provider>`: that is where
mail is handed over, while the copy Control keeps is held like any bucket. Control's stage bakes the file into Control's
bundle, so an exception added or ended there reaches applications with the next platform deploy.

Every platform Worker carries the value as `FABRIKA_DATA_JURISDICTION`. A stage that finds no file and such a Worker
refuses to replace it, so deleting the file does not end the setting; `"jurisdiction": null` does. The file then stays, and
the Workers carry `none`: without it Control would look for buckets outside only, and take an environment whose bucket lies
inside for an empty one. End the setting only after a run of the workflow succeeded with it. When Control's stage never ran,
it would create a second, empty run log bucket outside while the runner writes to the one inside. A provider that cannot
hold the setting yet (every one but Cloudflare) refuses its platform commands beside the file.

**On an existing installation** nothing changes until the file is there: a stage only reads each Worker it replaces once
more. A workflow generated by an older `init` finds the file too, but a push of the file alone starts no run until `init`
is re-run. Turning the setting on moves nothing, so the first stage that binds an older store refuses, naming every one
that needs an exception. Push a change of the jurisdiction while no application deploy or database export runs: the runner looks
for a run in the jurisdiction it holds now, so Control would record one in flight as failed although it may still finish.

**Never take the platform of such an installation back below 0.9.0-dev.114**, the first release that knows the setting,
also after the setting ended. An older one ignores the file and its workflow still passes: it creates new, empty buckets
outside for the run logs, the copies of mail and the Operations payloads, and writes there from then on. Backups of
applications in `eu` fail until the platform is back. Deploy no application on it. Where the run log bucket lies in `eu`,
most deploys fail, but an environment without a succeeded deploy gets through. Where that bucket lies outside under an
exception, every deploy may get through, and an application whose data is in `eu` then runs on a new, empty database
outside.

If it happened, these steps follow from the code and were not tried on an account:

1. Start no deploy. Set `fabrika.ref` to 0.9.0-dev.114 or later again, with `data-jurisdiction.json` still in the
   repository. The run refuses each bucket the older release created, one stage at a time.
2. Look for a bucket of the same name in `eu` (`wrangler r2 bucket list --jurisdiction eu`; without the flag it lists the
   ones outside). Only a bucket that exists in both places was created by the older release. One without a twin is the
   original: never delete it. Copy every object of the one outside, under its key, into the one in `eu`, and check the
   copy. Control's database already names these objects, and later deploys read some of them.
3. Copy once more what is new, delete the bucket outside and run the workflow again at once: until it passes, the older
   release may still write there, and what it writes after the copy is lost. An exception does not help, because the
   deploy state records the bucket in `eu`.
4. An application first deployed on the older release has only what lies outside. Keep its stores, and write exceptions for
   its files bucket, for the environment's objects (`durable_object:<app>@<env>`) and for whatever else the refusal names.
5. An application whose data was in `eu` and that was deployed on the older release anyway is refused, whatever the
   exceptions say. No supported step brings it back yet: delete nothing of it.

After the setting ended (`"jurisdiction": null`) the run refuses no bucket: it passes and binds the ones in `eu` again,
and what the older release wrote stays outside. Run it first, then copy each bucket as in step 2 and delete the one
outside. Step 4 then needs no exceptions, and step 5 holds.

**Where the data lies** is shown in the console under **Settings → Data jurisdiction** and by
`fabrika platform jurisdiction`: the setting, each exception with its reason, author and last day, and every D1 database,
R2 bucket, queue and KV namespace under the installation's names, with what each application's Worker binds besides and
where its objects are. Both read Cloudflare live, need `namespace.manage` and change nothing. They answer without the
setting too, so an operator sees what an exception is needed for before stating one. A store Cloudflare did not answer for
is unknown, never outside. Two things are not listed: what an application left behind once it is no longer registered,
since nothing says whose it is, and the deploy state in KV, which holds names and ids. An application's Overview shows the
exceptions its environments rely on.

The setting says where data is **stored**. It does not cover processing (requests are served from the data centre nearest
the visitor), the ids of Durable Objects, which Cloudflare logs outside, code, secrets and static files, what an
application sends elsewhere itself, or who may be compelled to hand data over. An application whose code goes around the
framework can open a Durable Object outside, and Fabrika does not notice.

With the file `init` writes the exceptions a default installation needs: `workers-logs`, which keeps Workers logs on
although Cloudflare may store them outside the EU, and `email:<provider>` with a mail provider. They end a year later, or
on `--jurisdiction-exceptions-until=<day>`; the reason and the author are proposed too, and a commit changes them.
Applications may need more: `postgres:<app>@<env>` on Postgres, `kv_namespace:<name>` for a KV namespace. One on a
framework older than 0.9.0-dev.114 is refused, since it cannot open its objects in a jurisdiction.

An exception ends with its `until` day (UTC), and from 30 days before it every deploy that needs it ends with a
notice (for `email:<provider>` the platform's own deploys only). After it the
deploys that need it are refused, except for `workers-logs`: there every deploy, the applications' included, goes on, keeps
the logs on and ends with the notice, and the console shows that the exception ended. A commit then either gives a later day, or
deletes the exception, and only then does each Worker's next deploy turn its logs off. The refusal names the
resource as the exception has to: `r2_bucket:prod-notes-files`. An installation without the setting asks for nothing and
reads nothing more.

`FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`, another variable of the GitHub Environment, is how many days a deleted
application file's bytes outlive its row: a whole number from 30 to 365, 60 when unset. Control carries it as a Worker
var and sends it with every application deploy, which writes it on the application Worker as the plain var
`FABRIKA_FILE_RETENTION_DAYS`; the environment's object sweeps by it (ADR-0070 §5). The floor is Cloudflare's 30-day
point-in-time recovery window: an in-place rewind reaches that far back and must find its files. The default is that
window plus a backup's 30-day retention, so the `rewound` backup of a side restore to a point up to 30 days back keeps
its files until it expires. A value below 60 loses those files earlier than the backup expires, once the shorter window
from their deletion has passed; a value above 60 bills deleted bytes longer. An invalid value fails the Control stage,
and an object that finds one it cannot read does not boot. An existing installation picks the variable up after `init`
is re-run (the workflow passes it); without it Control sends 60. Applications get it at their next deploy after the
Control stage; an application pinned to a framework release that does not read it ignores it and keeps 30 days.

**Moving an existing files bucket** to the location hint is a data operation a person starts, one environment at a
time (ADR-0070 §12). It needs `data.manage`, an environment at a release that serves the data operations, with a
domain, and the hint set on Control:

1. `fabrika env inspect <app> <env>` shows the environment open and its migrations applied.
2. `fabrika env relocate-files <app> <env> --wait` creates `<env>-<app>-files-<hint>` near the hint, closes the
   environment, copies and verifies every object, deploys the application again bound to the new bucket, seals the old
   one and opens the environment. It stays closed from the freeze until the open: the copy and verification of every
   object, the deploy, and up to six minutes after it while the old version drains.
3. `fabrika env operations <app> <env>` follows it; a stuck one is resumed or opened with `fabrika env recover`, which
   keeps the pointer on the bucket the application Worker binds.
4. Once the application has served from the new bucket for as long as a person wants a way back, that person deletes
   the old bucket with Cloudflare's own tools (it must be emptied first). Nothing deletes it otherwise.

An object above 5 GiB less 5 MiB is refused before anything closes: `CopyObject`'s own limit is undocumented, and the
live probe (`packages/provider-cloudflare/src/__tests__/files-relocation.live.test.ts`, run on 2026-12-02) did not
reach it. A token R2 refuses fails the operation before anything closes: one that cannot create the bucket at
`create`, one that cannot copy over S3 at the single real copy the scan ends with. A request R2 refuses for good later (a 4xx other than 408 and 429) reopens the environment on the old bucket and
fails `files_refused`; `fabrika env operations <app> <env> --json` shows its status and S3 code (`filesRefusal`). A
`seal_refused` opened on the new bucket with the old one unsealed: delete the old bucket soon. A
`files_refused_closed` or `unexpected_bucket` leaves the environment closed for a person: read the binding, then
`fabrika env recover`.

**Importing a prepared data set** into an environment nobody has used yet, such as a demonstration or staging one, is
a data operation a person approves ([ADR-0099](../decisions/0099-an-environment-imports-a-dump-it-did-not-take.md)).
It needs a non-protected environment at a release that serves the data operations, an application pinned to framework
`0.9.0-dev.96` or later (an older pin is refused at the start), and `data.manage`:

1. Run the application locally at the commit the environment runs and write the data set into it. The local object's
   SQLite file must hold exactly the migrations the environment has applied.
2. `fabrika env import <app> <env> <file.sqlite>` dumps the file, uploads it to the environment's files bucket through
   links Control issues (valid for 10 minutes), and starts the import. Its approval link goes to stdout. The person
   who approves it needs `data.content.write` granted globally.
3. Once the links have expired and the import is approved, Control freezes the serving object read-only, backs it up,
   loads the dump into a new clone with every key kept and each table's count and hash checked, and points traffic at
   the clone. `fabrika env operations <app> <env>` follows it.

It fails `holds_rows` when the serving object holds rows its migrations did not write (another count or hash in any
table), and `import_mismatch` when the uploaded manifest is not the approved one or another ledger than the
environment's. Either reopens the original. A column whose declared `DEFAULT` reads the clock or a random value does
not count, so a seed row that leaves its `created_at` to the default imports. A migration or a trigger that writes such a
value itself writes different rows on every run and fails every import `holds_rows`: put such rows in the data set
instead.
`fabrika env operations` names the first table that differs. Stored file objects are not imported, unless
`--files-from=<env>` names another environment of the same application whose files bucket holds them: then the import
copies each object the file's `fabrika_files` rows name from there first, counts one that bucket lacks as missing,
refuses an environment never deployed, and never writes over another object in the target's bucket. Asking for it
needs `data.read` at that environment; the approver who runs it also needs `data.content.read` granted globally
([runbook](returning-rows-from-a-past-time.md#copy-the-environment-as-it-was-at-the-time)).

The CLI maps the official `cloudflare` and `zerops` ids to
`@fabrika/provider-<cloud>/installation` and treats any other provider value as an importable package
specifier.

For app commands, provider selection comes from the default-exported
provider-authored config. An explicit `--provider` is required only when no app
config is available.

The architectural constraints and rejected dynamic-registry alternative are in
[ADR-0011](../decisions/0011-static-provider-bundles.md).
