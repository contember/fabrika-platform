# Local Zerops-targeted stack

The local stack runs Fabrika's real runtime components in Docker before a
credentialed Zerops deployment. It validates Fabrika behavior and network
boundaries. It does not validate Zerops infrastructure behavior.

## Prerequisites

- Bun with the repository dependencies installed
- Docker with Compose v2
- `cpu-lease`, used to build the unified console

## Commands

Run these commands from the repository root:

```bash
bun run local:up
bun run local:status
bun run local:smoke
bun run local:down
```

`local:up` generates stable local credentials, builds the unified console, starts the
composition, runs database migrations, waits for health checks, and provisions the
machine API key described below.

`local:smoke` is intentionally disruptive. It:

1. creates or reuses the cheap `apps-prod` namespace with shared PostgreSQL;
2. registers the notes app from its compiled cheap-tier Zerops manifest as the private
   repository `local-alpha/fabrika-example-zerops`, bound to the keyed fixture
   connection `local-keyed-alpha`;
3. sends a push signed with that connection's webhook secret to its scoped route
   `/webhooks/github/local-keyed-alpha`, expects `200` with exactly one triggered
   run, and waits for that run's external app-version id;
4. hard-kills control while the emulated pipeline is `BUILDING`;
5. starts control after the pipeline becomes `ACTIVE` and verifies startup
   reconciliation, terminal release projection, and that the run completed on
   the fixture commit;
6. verifies the explicit notes `publicOrigin`, stable managed ingest
   configuration, and deploy-scoped release values on the app service;
7. checks the reconciled IAM schema, public and authenticated proxy routes, and
   a real notes write to PostgreSQL;
8. verifies that an anonymous console `/api/*` call is refused by the PROXY, that
   the public Operations hostname refuses health, catalog and release
   reconciliation and every operator route outright — with and without a machine
   credential, because it declares no rule for them — and that it rejects an
   ingest envelope without a source credential;
9. sends a credentialed Sentry envelope and observes one source-scoped issue
   after asynchronous Postgres queue consumption;
10. stops Operations, persists duplicate queued deliveries, restarts the real
    consumer, and proves stable issue identity, exactly-once counting, and queue
    drain;
11. proves the notes container cannot reach the private control or Operations
    networks.

To discard all local databases, object data, emulator state, and generated
credentials, use:

```bash
bun run local:reset
```

This command removes only the `fabrika-local` Compose volumes and
`packages/local-stack/.state/`. It then creates and starts a fresh stack.

## GitHub double

`source` needs GitHub for every keyed deploy: an installation token, the commit
for a ref, the root `zerops.yaml`, and the tarball. The composition has no route
to GitHub, so a small double answers those calls as `github-double` on the
`platform` network (`packages/local-stack/src/github-double/`). It serves:

| GitHub call                                      | Double behaviour                                                                                                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /app/installations/{id}/access_tokens`     | verifies the App JWT (RS256, `iss`, `iat`/`exp` window) against the App's public key; mints a token scoped to the requested repositories of that installation's owner, `contents: read` only |
| `GET /repos/{owner}/{repo}/commits/{ref}`        | resolves the default branch, `refs/heads/<branch>` or the sha to one fixed commit                                                                                                            |
| `GET /repos/{owner}/{repo}/contents/{path}?ref=` | serves the file raw (`application/vnd.github.raw+json` only)                                                                                                                                 |
| `GET /repos/{owner}/{repo}/tarball/{ref}`        | `302` to `https://codeload.github.com/…?token=<one-time>`                                                                                                                                    |
| codeload `…/legacy.tar.gz/{sha}?token=`          | serves a `git archive` tarball whose pax header names the commit; refuses a reused token and any `Authorization` header                                                                      |

Every repository is private: a request without a token that names the
repository answers `404`, as GitHub does. The one repository is
`local-alpha/fabrika-example-zerops`, built from `examples/zerops-app` minus what
its `.gitignore` excludes. It is the cheap-tier repository that the smoke registers,
so its root `zerops.yaml` holds the contents of `zerops.shared-postgres.yaml`. Its
commit is fixed:
`0123456789abcdef0123456789abcdef01234567`.

The double holds only public keys: the repository mount it shares with the
other services has `packages/local-stack/.state/` masked by an empty `tmpfs`.
Each fixture connection has its own App key, so a token requested through the
wrong connection is refused. `local:up` derives
`.state/github-double-apps.json` from the keyed credential bundles in
`.state/source.env` every time it prepares the stack.

`source` runs through `packages/local-stack/src/source-server.ts`. This file
builds the production runtime with `createSourceRuntime` and passes a transport
that maps `https://api.github.com` and `https://codeload.github.com` onto the
double. The transport refuses every other destination. The production entry
point, `packages/source-zerops/src/server.ts`, has no setting that moves those
origins (ADR-0029).

What the double does **not** cover:

- real GitHub: App registration, the manifest flow, webhook configuration,
  installation lookup, rate limits, and GitHub's error bodies;
- the connection-status and verification calls (`GET /app`, installation
  lookups), which the console uses but a deploy does not;
- a repository whose contents change: the commit never moves;
- a public repository: the anonymous source path has nothing to read, so an app
  registered without a connection cannot deploy locally.

A green `local:smoke` is therefore evidence for Fabrika's keyed path — credential
selection by connection, token minting, private resolve and archive, and a scoped
delivery that reaches a bound app. It is not evidence about GitHub itself. Only a
live installation shows that.

## Local object storage

SeaweedFS `chrislusf/seaweedfs:4.42` runs in `mini` mode as `object-storage`.
It creates `run-logs` and `operations-payloads` on startup. Health checks wait
for both buckets in the filer, not just the S3 port. Telemetry and implicit
bucket creation on upload are disabled.

Preparation writes `.state/object-storage-identities.json` from the matching
storage credentials in `control.env` and `operations.env`. Both buckets require
signed requests; there is no anonymous identity. Existing credentials, including
IAM keys, remain unchanged when this file is first generated or regenerated.
Fresh stacks do not need or generate `minio.env`.

SeaweedFS uses a new `object-storage` volume. The previous `minio` volume and
`minio.env` file are retained but unused. Existing MinIO objects are **not
migrated**: old run logs and Operations payloads are unavailable in the new store.
`local:up` and `local:down` preserve both stores. Only an explicit `local:reset`
discards all local data, including the retained MinIO volume and credentials.

## Endpoints

| Component                | URL                                      |
| ------------------------ | ---------------------------------------- |
| Unified Fabrika console  | `http://control.fabrika.localhost:18080` |
| IAM auth and public JWKS | `http://iam.fabrika.localhost:18080`     |
| Operations public ingest | `http://errors.fabrika.localhost:18080`  |
| Notes example app        | `http://notes.fabrika.localhost:18081`   |

## Signing in

The proxy is the only front door locally, exactly as it is in a deployed
installation. It fronts each host with the SAME gate declarations a
deployed proxy carries — `CONTROL_PROXY_GATES` (`packages/control/fabrika.gates.ts`)
for the console, `OPERATIONS_PROXY_GATES` (`packages/operations/src/gates.ts`) for the
public Operations host, imported rather than copied — and IAM is `public` because it
authenticates itself.
Nothing reaches an application until a gate passes, and the application only ever
verifies the token the proxy injected. There is no second way in: `@fabrika/auth`
has one code path and no local mode, so no synthetic persona exists anywhere.

Opening the console therefore runs the real round trip:

1. the proxy matches a `human` gate and answers `302` to
   `iam.fabrika.localhost:18080/auth/login?app=vozka&redirect=<original URL>&state=…&code_challenge=…`,
   after storing the verifier in a short-lived cookie on the console host;
2. IAM authenticates. `LOCAL_DEV_LOGIN=true` makes that step non-interactive: IAM
   creates a **real** session row for the `admin@local.test` bootstrap admin
   instead of calling an external IdP. It is IAM's own mechanism and is refused at
   use the moment the flag is off;
3. IAM issues a single-use code bound to `(session, vozka, return URL, challenge)` and 302s to
   `control.fabrika.localhost:18080/__fabrika/auth/callback?code=…&state=…`;
4. the proxy there redeems the code with the browser-held verifier, sets `__Host-px_session` **on the console's own
   host**, and 302s to the original URL. Every later request mints a per-app token
   from that cookie.

That session is a **global admin** — `LOCAL_DEV_LOGIN` resolves the fixed
`admin@local.test` bootstrap admin and nothing else. Everything else about an
identity is done in IAM, through the console's Access plane: `principals.invite`
creates one, and `passwords.issueEnrollment` answers with the enrolment URL
directly (`FABRIKA_EMAIL_PROVIDER` is `none`, so delivery is `manual`) — that
principal can then sign in with a password.

That is the production round trip verbatim, including the handoff, because since
[ADR-0023](../decisions/0023-one-session-per-host.md) there is no other way for a
session to reach an application's host — no cookie is shared between hosts, and
`__Host-` makes the browser enforce it. What makes it work locally is that `local:up`
**registers the local apps with IAM** once the composition is healthy: `vozka` with
`http://control.fabrika.localhost:18080` and `notes` with
`http://notes.fabrika.localhost:18081`, through the same `reconcileSchema` call a
deploy makes. Locally nothing deploys fabrika into its own composition, so the stack
stands in for the deploy — the same way it already provisions the machine key. An app
IAM has no return origin for answers `400` naming the address rather than trying
something else.

Because the console is now a registered app, a **non-admin role is grantable
locally**: `vozka`'s `operator` role and its action catalog are in IAM from the first
`local:up`, so an inline `deploy.read` grant or a role assignment resolves. There is
no persona switch to fall back on, and adding one back would be a second
authentication model.

The **browser** composition (`browser:up`, `test:browser`) runs the same services
with `LOCAL_DEV_LOGIN` off. Its scenarios seed a real principal, grant and `sessions`
row directly in IAM, plant that login on **IAM's host**, and then drive the real
handoff once per application host to obtain each host's own session. Nothing there is
a shortcut past the proxy, and every request the suite makes is still gated and
answered with an IAM-minted token. With the bypass off, the suite can also drive an
unauthenticated browser and observe the proxy's `302` to IAM.

## Calling the API from a script

`/api/*` admits either a logged-in human or a `px_` **service key**, so a script
needs one. `local:up` provisions one through IAM's admin surface and writes it to
`packages/local-stack/.state/machine.env` as `FABRIKA_LOCAL_MACHINE_KEY`; the smoke
test uses it. `FABRIKA_IAM_PROVISIONING_KEY` does not work here: IAM resolves it
for its own `/admin/*` surface and it has no credential row, so the proxy refuses
it before control sees the bearer.

```bash
KEY=$(grep FABRIKA_LOCAL_MACHINE_KEY packages/local-stack/.state/machine.env | cut -d= -f2-)
curl -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data '{"method":"namespaces.list","input":null}' http://control.fabrika.localhost:18080/api/rpc
```

The generated credentials, the machine key and the proxy manifests live under the
ignored `packages/local-stack/.state/` directory. They remain stable across
`local:down`/`local:up` and rotate on `local:reset`. Do not copy them into
tracked files.

## Runtime boundary

The composition runs these real components:

- IAM, Operations, control, source, and notes Bun servers;
- their real PostgreSQL migrations and data stores;
- SeaweedFS through the production S3-compatible run-log and Operations blob-store
  adapters;
- the Operations Postgres job consumer and scheduled health/notification
  maintenance;
- the proxy authorization service and Caddy in shared network namespaces;
- separate private `platform` and `apps-prod` networks.

The unified console is reached through the proxy and authenticated by IAM; there
is no synthetic persona anywhere in the composition, and no code that could
produce one. Access requests cross the
real control-to-IAM gateway. Operations requests cross the transport-only control
gateway to the private Operations operator API. Machine bootstrap, app API keys,
access-token minting, JWKS verification, schema reconciliation, Operations
catalog/release projection, and managed app environment assembly use the real
services.

Notes can reach the public IAM address through the narrow `iam-public` network
to fetch JWKS. It cannot resolve or reach the private control, platform
PostgreSQL, SeaweedFS, IAM RPC, or Operations services.

The stateful Zerops emulator implements only the REST calls used by
`@fabrika/provider-zerops`: projects, services, service variables, imports, and
the app-version lifecycle. That lifecycle is create (`UPLOADING`, with a signed
upload URL on the real `proxy.app-prg1.zerops.io` shape), upload, build-and-deploy,
cancel, and delete. `source` uploads through its local composition root
(`packages/local-stack/src/source-server.ts`), which maps only that upload
endpoint onto the emulator. The emulator refuses what a provider regression
would send:

- an upload with a forged signature, or an archive that is not a non-empty gzip
  tar;
- a build-and-deploy of a version with no uploaded archive, or with a
  `zeropsYaml` that does not parse or does not declare the selected setup.

Two refusals are stricter than any recorded platform behaviour, not platform
facts: a second upload to the same version (`409`) and deleting the active
version. They exist so a provider that repeats an upload or deletes what it just
activated fails locally. App-version sequences are monotonic per service and are
never reused after a delete.

A delayed `BUILDING` to `ACTIVE` transition provides a restart-reconciliation
witness. The emulator does not build code, run containers, bind domains,
autoscale, provide HA, or reproduce Zerops logs.

## Cloudflare Worker proxy witness

The local stack above exercises the Zerops-shaped Caddy boundary. The Cloudflare
thin Worker is exercised separately with Lopata:

```bash
cd packages/iam && bun run oblaka
cd ../../examples/app && bun run oblaka && bun run dev
curl -i http://127.0.0.1:18190/public/hello
curl -i http://127.0.0.1:18190/private
```

The first request reaches the private example app through the proxy and returns
`200 public`. The second stops at the proxy and returns a login redirect. Lopata
must show `APP -> propustka-example-app` and `IAM -> propustka-worker`; the app
Worker config has no public route and sets `workers_dev: false`.
