# Deployment namespaces

A deployment namespace is a provider-owned placement boundary for zero or more
application environments. It has stable provider-neutral coordinates:

```ts
interface ProviderDeploymentNamespace {
	id: string
	env: string
	exclusiveAppId?: string
	target: ProviderEnvelope
}
```

The control plane stores the namespace lifecycle separately from application
registrations. An `app_envs.namespace_id` assigns one application environment to
one namespace. The provider-specific namespace target remains an opaque,
versioned JSON envelope.

## Provider contract

`ControlProvider.namespaces` is optional. Providers that implement it supply:

- `normalize`, which validates and canonicalizes the namespace target;
- `namespaceResourceClaims`, which declares provider-owned resource keys;
- `registrationResourceClaims`, which derives app-owned keys from a normalized
  application registration;
- idempotent `provision` and `reconcile` operations;
- an optional read-only `claimedResources` check, which answers whether each
  claimed resource still exists and throws when it cannot tell (see
  [Releasing a claim](#releasing-a-claim));
- an optional operator surface with presets, the ways of public access a new
  namespace may have (`publicAccess`), mutation-free planning, and a
  credential-free presentation.

The operator surface accepts provider-neutral coordinates plus an opaque JSON
`options` value. A plan returns the complete namespace envelope that can be
submitted unchanged for creation, together with safe display facts and operator
instructions. A presentation may also name the public `hosts` the namespace
serves, each with the listener port that publishes it. Only the provider knows
how a host comes to exist, and only shared control knows which application
environment claims one, so the provider names them and control marks them. Shared control validates that planning and normalization preserve
the namespace id, environment, exclusive owner, and provider id.

The namespace lifecycle reports durable provider checkpoints through
`ProviderNamespaceEvents.checkpoint`. Shared control persists each checkpoint
before the provider continues to its next external mutation.

The provider mutation does not run inside the request. `create`, `adopt`, and
`reconcile` persist the row, enqueue a namespace job on the control queue, audit,
and answer `pending`; a worker then claims `pending` to `provisioning`, runs the
provider mutation with its own signal, and records `ready` or `failed`. A caller
polls the `namespaces.get` RPC procedure and may disconnect without affecting the outcome.
A namespace left `provisioning` by a crashed worker is resumed from its
checkpoints, and a job for a namespace that already settled is a no-op.
`reconcile` on a namespace that is still settling only enqueues: it never rewrites
the provider target, because a job in flight may be checkpointing it.

## Persistence and assignment

`deployment_namespaces` stores:

- id, environment, provider, and optional exclusive app id;
- the provider target envelope;
- lifecycle state: `pending`, `provisioning`, `ready`, or `failed`;
- the last bounded lifecycle error, as a stable code and a redacted message.

A failed lifecycle records both halves of what the provider reported. Providers
raise a `ProviderNamespaceError` carrying a stable `code` — a platform error code
such as `insufficientPermissions`, or a provider-defined identifier for a
lifecycle invariant — a short summary, and the upstream's own words as `detail`.
Control stores `code` and a redacted, bounded message in one column as
`<code>: <message>` and projects them as `lastErrorCode` and `lastError`. A
failure that is not a typed provider error is recorded as `internal` with a
generic message. The full cause is logged, redacted the same way: userinfo,
signed query strings, API keys, and signed tokens never reach the row or the log.
A row written before the codes existed carries a message and no code.

A failure the provider marks retryable leaves the namespace `provisioning` with
its error recorded, and every maintenance pass queues a `reconcile` for it, so
it settles on its own once the cause clears. A GitHub rate limit on the proxy
source is one (`githubRateLimited`, whose message names the reset time). A
deploy or republish that finds the namespace not `ready` is refused with its
state and last error: a `failed` one names the
`fabrika control namespaces reconcile --namespace=<id>` repair, a settling one
asks for a later deploy.

An application environment may be assigned only to a namespace with the same
provider and environment. An exclusive namespace accepts only its named app. A
new assignment requires a `ready` namespace. The assignment cannot change while
a deploy is in flight or after the environment has a successful deploy. An
environment created again after its deletion has no assignment yet: runs keep
their coordinates, but the deleted environment's finished runs do not fix the new
one's namespace. A run under its name that may still deploy (pending, running, or
parked for approval) refuses the creation, because it would deploy into the new
environment. A `cheap` namespace's shared `postgres` keeps the deleted
environment's schema: an environment created again in another namespace starts
on an empty database, and the operator carries data over with a dump and a
restore.

Registration passes the application, environment, namespace, app target, and
artifact through `normalizeRegistration`. The resulting provider coordinates are
stored together. Namespace assignment through the dashboard or API sends the
existing app target and artifact envelopes unchanged.

An application environment stores provider routing `domain` separately from its
optional `public_origin`. The latter is an explicit, canonical HTTP(S) origin
for user-facing runtime observation; control never derives it from the provider
domain. Registration omission stores `null`. Environment PUT omission preserves
the existing value, while explicit `null` clears it. Control projects the value
to Operations, where active HTTP checks use it as their origin. A missing origin
leaves active health unavailable rather than inventing an endpoint.

An environment also lists the origins whose pages may call its cross-origin
endpoints (ADR-0022 "Cross-origin endpoints"), kept in `app_envs.cross_origins_json`
beside its domain. Whoever holds `app.manage` on the application sets them (an operator, or the builder key of a
local agent) with a repeated `--cross-origin=<origin>` on
`fabrika control register` and `fabrika control apps environments put`
(`crossOrigins` on the RPC). Each is an exact origin with a literal host, listed once,
never the environment's own domain, at most 16; Control refuses anything else with a
400 naming the origin, judged by `@fabrika/proxy-core/headers` `isCrossOrigin`. Unlike
`domain`, a PUT that omits the list keeps it, and an empty list (`--cross-origin=`
alone) clears it. Control hands the list to the provider (`ProviderEnvironment` and
`ProviderNamespaceMember.crossOrigins`), which writes it into the application's proxy
manifest entry as `crossOrigins`, omitted when empty. A change republishes the
namespace proxy at once, like a changed domain; on Cloudflare, where there is no
namespace proxy, the next deploy of the environment builds the proxy Worker with it.

A suspended environment (`apps.environments.suspend`, kept in `app_envs.suspended_at`) stays a member: Control hands
it to the provider with `suspended: true`, and its manifest entry carries the flag. The proxy answers every request on
its hosts 503 itself, under the entry's header policy and with the 503 page to a navigation, and dials neither the auth
service nor the application. `resume` clears the row and republishes, so the entry is again exactly what it was. Only
a proxy source whose generated setup declares `FABRIKA_PROXY_MANIFEST_SUSPEND` reads the flag; Control refuses a
suspension in a namespace pinned to any other (`assertSuspendable`), naming the re-pin, and the provider refuses a
republish that would carry one there.

An environment that serves its application's MCP tools
([ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md), `app_envs.mcp`) reaches the provider
as `mcp: 'cli'`, and its manifest entry carries the tools of the approved contract. Where the contract declares a tool and
the environment serves none, the entry carries an empty list, so the proxy answers 404 at `/mcp` instead of passing the
path on. An entry of an application without a tool never changes. Only a proxy source whose generated setup declares
`FABRIKA_PROXY_MANIFEST_MCP` reads the field: a namespace pinned to any other keeps its manifest as it was, and Control
refuses to turn the tools on there (`assertServesTools`), naming the re-pin. Turning them off works everywhere.

A namespace proxy parses its manifest strictly, and `fabrika platform upgrade` does
not move a namespace's proxy source pin. A proxy built from a pin older than the
release that added a row field or a row kind refuses a manifest that carries it: the rebuild would fail, the previous
proxy version would keep serving, and every deploy that republishes the namespace would fail until the pin moved.

Control refuses such a deploy itself, before any effect, while the namespace's proxy source is another than the one
this control plane deploys new placements from (`assertNamespaceProxyReads`,
`packages/provider-zerops/src/namespace/proxy-reads.ts`). It refuses a row that no older release's proxy parses,
judged by the strict row parser of the newest patch of each minor before 0.7 in the window (`@fabrika/proxy-core`
0.4.8, 0.5.5 and 0.6.0, which Control bundles as npm aliases, `packages/control/src/zerops/older-proxies.ts`). It
refuses the entry's CSP the same way, by the CSP field of each of those releases' entry parsers. The refusal names the
rows, `csp`, and the re-pin: `fabrika control namespaces update --namespace=<id> --proxy-source=current`. Today that
covers the forms newer than 0.6:

- 0.7: a public procedure, also with `http.cache` (the row kind `public` and its `cache`);
- 0.7: a procedure with a file output (the row's `response: 'file'`);
- 0.7: an endpoint of several capabilities (the requirement kind `capabilities`);
- 0.7: a webhook that forwards its own `Authorization` (the row's `authorization: 'forward'`);
- 0.8: an ALTCHA challenge's `blob:` workers (the CSP's `workerSrc`);
- 0.9: a procedure that answers a file of an inline kind (the row's `response: 'inline-file'`);
- 0.9: a declared camera or WebAssembly (the CSP's `camera` and `wasm`, ADR-0022);
- 0.9: a contract that declares a terminal (`terminal`, ADR-0067), named as `terminal`: its sessions end at the proxy's
  `/__fabrika/auth/signout`, which no older release's proxy serves.

A later form is covered without a change here. No parser of a minor newer than 0.6 is a judge, although the window
serves 0.7: Control does not record a pin's release, so a form only 0.7 reads would reach a namespace pinned to
0.4–0.6, and that proxy would refuse the whole manifest. Every `fabrika platform upgrade`, a patch or a hotfix
included, moves the source this control plane deploys from, and no namespace's pin moves with it. After each upgrade,
an application deploys one of these forms to a namespace only once that namespace is re-pinned, also when its proxy
reads the form (a pin to 0.7 or 0.8). Recording a pin's release removes this step (backlog 189 item 3). A row one of those parsers reads deploys as before: every row of a 0.4, 0.5 or 0.6
application, and every row of a newer one that uses none of these forms. A GET mutation is such a row:
an older proxy parses it and applies the same rules to it.

One case still needs the operator, because Control does not record the release a pin was built from. A pin older than
0.5.3 refuses a cross-origin endpoint (`admission.origins: 'listed'` or `'any'`, the row's `crossOrigin`) and an
environment that lists an origin (the entry's `crossOrigins`), which the 0.5.5 parser reads. Re-pin such a namespace
before an application declares one or its environment lists an origin.

A form of a 0.5 or 0.6 application that takes files
([ADR-0061](../decisions/0061-a-file-is-a-value-in-a-table-column.md)) fails open on an old pin instead: its row only
admits `multipart/form-data`, which an older proxy parses, and that proxy forwards such a form's request from any
origin, because the refusal of an origin the row does not admit is newer than the pin (the form's challenge still stops
a foreign page, whose widget cannot verify for the application's host). Control does not detect this. Before such an
application deploys into an upgraded namespace, re-pin the namespace the same way. A public procedure with a file field
is covered by the refusal above.

A namespace proxy built before the proxy replaced the caller's `Authorization` with the minted token
([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md) rule 6) forwards a caller's `px_` key to a
contract application on a credentialed row, and the application could act as that key's principal elsewhere. After
upgrading to the release that ships the replacement, re-pin every namespace. On Cloudflare, an environment's proxy
Worker changes only on that environment's next deploy: redeploy every environment.

Deployment then adds control-owned managed environment values independently of
the namespace and provider artifact. Providers reject an app-authored
`FABRIKA_OPERATIONS_DSN` or `FABRIKA_RELEASE`, inject current values at their
native service boundary, and remove stale values when control sends `null`.
These reserved values do not become resource claims or fields in an opaque
provider envelope.

## Resource claims

`namespace_resource_claims` prevents two owners from declaring the same
provider resource inside one namespace. Its key is
`(namespace_id, resource_key)`.

- A namespace-owned claim has no app or environment owner.
- An app-owned claim names an existing `(app_id, env)` pair.
- Claim ownership is immutable.
- Registration acquires the app-environment row and its claims atomically.
- Namespace creation acquires its reserved claims before provider provisioning.
- Reconcile acquires missing reserved namespace claims before provider mutation.
- Every write that records a provider target acquires the claims that target
  names in the same fenced write: a namespace job's checkpoint or result, a proxy
  republish's checkpoint or result, and the stored write of `namespaces.update`.
  A Zerops sandbox host adds `service:zbox` this way. A key an application
  environment already holds keeps the stored target as it was: a job lands
  `failed` with `resourceClaimConflict`, a republish throws it and queues a
  reconcile, and an update answers **409** and keeps its unconfirmed mark.
- The way out of a `resourceClaimConflict` is to free the key, then run
  `fabrika control namespaces reconcile --namespace=<id>` (an update instead
  retries `namespaces.update`). A reconcile before that fails again for as long
  as the provider keeps naming the key. Either remove what makes the namespace
  name it: for a Zerops sandbox host, the dev sandboxes the namespace hosts
  (only a `creating` or `ready` one asks for a sandbox host; `delete_workspace`
  removes a workspace's sandbox, see [mcp-authoring.md](./mcp-authoring.md)). Or
  move the application's service off the name, as
  [Renaming a reserved service](#renaming-a-reserved-service) describes; Zerops
  refuses `zbox` to every newly registered service for this reason.
- A namespace that recorded a target before its claims were acquired with it
  refuses every member deploy (`deployment namespace resource claim "<key>" is
  missing or has another owner`). The next namespace job or proxy republish that
  completes acquires the missing claims; until one runs,
  `fabrika control namespaces reconcile --namespace=<id>` does.
- Omitted claims are retained. A pre-deploy namespace move therefore leaves a
  historical reservation in the old namespace.
- A claim outlives the resource it names, and is released only once the
  provider confirms that resource gone: fabrika deletes no provider resource
  ([ADR-0034](../decisions/0034-the-control-plane-creates-the-projects-it-owns.md)),
  so freeing the name over a live service would make that service adoptable by
  the next application, carrying its old secrets.

### Releasing a claim

An operator removes an application environment from a namespace in this order:

1. Delete its resources at the provider (for Zerops, the services, or the whole
   project of an exclusive namespace). Fabrika deletes none, with one exception:
   on Cloudflare the delete removes a Postgres environment's Hyperdrive config
   once its Workers are gone, and refuses with **409** while one exists
   ([cloudflare-platform.md](./cloudflare-platform.md)).
2. Delete the environment (`apps.environments.delete`: the console's Delete
   environment, or `fabrika control apps environments delete --app=<id> --env=<name>`,
   which prints each released name) or its application (`apps.delete`, in the
   console). A delete whose environment holds claims reads them back as the
   release below does, under the run leases of the environment (of every
   environment, for an application) and the namespace leases, and then releases
   them and deletes in ONE transaction. That transaction applies only while
   every lease is still held, each environment is at the generation whose
   protection was checked, no dev sandbox is bound, and no other claim was
   taken; otherwise it changes nothing and the delete is **409** (retry). A
   claimed resource that still exists refuses the delete with **409** naming it
   and the namespace, and a read-back that fails is **502**; neither releases
   or deletes anything. Every other refusal of the delete (a dev sandbox, a
   protected environment without a person, an application's exclusive
   namespace) comes before the read-back. A protected environment is deleted
   only by a person in the console: a key or a device grant is refused, and may
   ask for the delete as an approval request, which a person confirms with a
   passkey (`--request`). An application that an exclusive
   (`full`) namespace names is refused until the namespace is removed: delete
   its environments, remove the namespace, then delete the application.
3. When the namespace is empty and no longer wanted,
   `fabrika control namespaces remove --namespace=<id>`.

The release on its own is
`fabrika control namespaces release-claims --namespace=<id> --app=<id> --env=<name>`
(`namespaces.releaseClaims`, behind `namespace.manage`; the console's namespace
page lists each environment's reserved names with a Release action). It frees
the names of an environment that stays. Control takes the environment's run
lease, refuses with **409** while another operation holds it or a run of the
environment is pending, running or awaiting approval, and then, under the
namespace lease, asks the provider's `claimedResources` whether each claimed
resource still exists. A deploy releases the namespace lease before its
provider deploy, so the run lease is what keeps a service from being recreated
meanwhile. It releases the owner's claims only when every one is confirmed
gone; one that exists is refused with **409** naming it, and a read-back that
fails (a forbidden project, an unknown key, an outage) is **502** and releases
nothing. The namespace's own claims are never touched. The release is audited
as `namespace.claims.release` with the released keys, once committed; a delete
that releases audits the same row, with `via` naming the delete, before its own.
Each entry is attempted on its own: one that fails is logged under a reference
and the answer carries a `warning` quoting it, since what committed stays.

A delete releases under the delete's own permission (`app.manage` at the
application), not `namespace.manage`: it frees only names whose resources the
provider confirmed gone, so it makes nothing adoptable, and it frees only the
deleted environment's own names. An environment whose names are released and
that stays registered has its next deploy refused (`application resource claim
"<key>" is missing`) until a put acquires them again.

A provider without `claimedResources` releases no claim, so on it a delete of a
claimed environment is refused with **409** naming the claims. Cloudflare has no
deployment namespaces, so it holds no claim to release. On Zerops a claimed
`service:<hostname>` is gone when the namespace's project reads
`projectNotFound` (a deleted project), or when the project exists and the
hostname reads `400 serviceStackNotFound`. Any other answer, a 404 included
(the platform never answers one there, so it is some gateway's), is no
answer and releases nothing. A project the token holds no grant on answers
`403 insufficientPermissions` and is never read as gone; a namespace that
recorded no `projectId` cannot be checked
([zerops-platform.md](./zerops-platform.md)).

Before a deploy calls the provider, shared lifecycle code rehydrates the stored
namespace and verifies provider, environment, readiness, exclusivity, normalized
coordinates, and every expected claim. A missing or differently owned claim
stops the deploy before any provider effect.

## Zerops mapping

One Zerops deployment namespace maps to one Zerops project. Its namespace target
envelope uses Zerops namespace codec version 1 and stores both policy and durable
progress:

- project name, core package, and public-access mode;
- the proxy's pinned source: public repository, exact commit, and verified `zerops.yaml` descriptor (ADR-0045);
- optional namespace-owned PostgreSQL type and profile;
- managed/adopted ownership and the Zerops project id;
- resolved proxy and PostgreSQL service ids;
- proxy configuration and app-version checkpoints;
- the hosts the published proxy serves, one per HTTP port;
- provider readiness.

The application environment uses a separate Zerops app target envelope, version
2, containing only the app service id. The project id and proxy service id come
from the assigned namespace. Credentials are never stored in either target.

The Zerops artifact envelope is version 2 and contains manifest version 2. Its
`target.importDocument` is the canonical structured import document. Resource
claims and the YAML sent to the Zerops import API are both derived from that same
document. The manifest parser enforces legal and unique service hostnames,
service-level `envIsolation: service`, `override: true`, the absence of embedded
secret fields, and ownership of the proxy upstream.

### Presets

| Preset  | Project ownership                 | Proxy           | PostgreSQL                             |
| ------- | --------------------------------- | --------------- | -------------------------------------- |
| `cheap` | Shared by apps in one environment | Namespace-owned | One namespace-owned `postgres` service |
| `mid`   | Shared by apps in one environment | Namespace-owned | App-owned, prefixed services           |
| `full`  | Exclusive to one app              | Namespace-owned | App-owned services                     |

Every Zerops namespace reserves `service:proxy`. A cheap namespace also reserves
`service:postgres`, and a namespace with a sandbox host `service:zbox`. Application claims are the service hostnames
in the canonical manifest. No application service may take `proxy` or `zbox`, even before the namespace records the
service, because any namespace may add a sandbox host later. In a shared namespace `postgres` is refused too, because
adopting the namespace's project refuses an undeclared `postgres` service; a `full` namespace never gets a namespace
PostgreSQL, so its one application may name a database `postgres`. Cheap defaults to `postgresql:single@18` at `oltp-hobby` on every
environment ([ADR-0038](../decisions/0038-size-namespaces-cheaply-by-default.md));
its plan options (`--postgres-type` with `--postgres-profile`, always together) may
select a supported type and profile explicitly. `postgresql:ha@18` is the one that keeps its data
through a node loss, and the type is fixed once the namespace exists.

Apps in shared `cheap` and `mid` namespaces must use the deterministic app prefix
from `zeropsSharedServicePrefix`. A direct lowercase alphanumeric app id up to 12
characters is its own prefix; other ids use a normalized fragment plus a stable
hash. The final service hostname must remain lowercase alphanumeric and at most
25 characters. A full namespace does not require the shared prefix because its
exclusive app owns the entire project.

An application that owns its database ([ADR-0098](../decisions/0098-an-application-on-a-foreign-runtime-owns-its-database.md)
rule 8) runs only in a `mid` or `full` namespace: a `cheap` one refuses its registration and its deploy, because its
bootstrap creates cluster-level roles the shared `postgres` must not hold
([zerops-platform.md](./zerops-platform.md#an-application-that-owns-its-database-adr-0098-rule-8)).

Cheap-mode consumers declare `useSharedPostgres()`. The manifest records a
requirement for `service:postgres` and the cross-service reference
`${postgres_connectionString}/${postgres_dbName}?sslmode=disable` instead of
declaring a database service. Service-level environment isolation does not block
explicit cross-service references, so a cheap namespace is one shared
PostgreSQL credential trust domain for code. A contract application connects
with neither: its `FABRIKA_APP_DATABASE_URL` is the shared service's superuser,
the provisioning credential that creates its role family, and its migrations and
queries run as that family, which owns or reaches only its `app_<id>` schema
([ADR-0017](../decisions/0017-service-owned-postgres-migrations.md)), so one
application's SQL cannot reach another's tables. No application may reference
the superuser's password.

### Renaming a reserved service

An environment registered before the reservation may already declare a reserved hostname (`zbox`, or `postgres` in a
shared namespace); its next environment put
or deploy is refused, naming the hostname. Zerops cannot rename a service, so a new name is a new service, and the old
one keeps both its place in the project and the environment's claim on it: a put keeps every claim it omits, and
`release-claims` releases an environment's claims only when every one of its services is gone. The steps that converge:

1. Dump the data the environment's services hold, then delete all of them in Zerops. Fabrika deletes none.
2. `apps.environments.delete`, which releases the claims once Zerops confirms the services gone (see
   [Releasing a claim](#releasing-a-claim)). Its keys, proxy secret, backup records and workspaces go with it; a
   protected environment needs a human, and its protection is kept for the next one of the same name.
3. `fabrika control apps environments put` with a manifest that names the services anew, then deploy and restore the
   data.

## Zerops lifecycle and routing

Provisioning creates or recovers a marked Fabrika project, imports the
namespace-owned services with `startWithoutCode`, resolves their ids, writes the
proxy's service-level IAM configuration, deploys the proxy, and checkpoints the
ready target. Adoption validates the supplied project before the first import.
Every reconcile refuses the installation's own project, which Control knows from
`FABRIKA_ZEROPS_PLATFORM_PROJECT_ID` (written by `platform deploy`): its `proxy`
is the platform's enforcement point, and a namespace reconcile would rebuild it
with only application members.
Reconcile repeats the same idempotent lifecycle from the stored checkpoint.

The service import explicitly applies `envIsolation: service` on every
namespace-owned service. Zerops project read responses do not expose the
project-level isolation value, so reconcile cannot observe it; the service-level
setting is reimported as the enforceable control.

Only the namespace proxy is public. Application services remain private. The
proxy manifest contains every public app assigned to that namespace whose
contract Control approved (ADR-0050), keyed by its configured domain and private
upstream, with the endpoint table of that approved contract
(`contractProxyTable`). A member without approved access gets no route, and its
artifact is not read. Before an app deploy, the control plane:

1. verifies namespace coordinates and claims;
2. compiles the proxy manifest from every assigned app with approved access;
3. writes each contract application's proxy secret to the proxy service under
   `proxySecretVariable('<app>@<env>')` (a dev sandbox's under its entry id, below);
4. rolls the proxy with the manifest as the data file of its build archive
   ([ADR-0045](../decisions/0045-upload-immutable-platform-and-namespace-proxy-sources.md)), and waits for its
   app version. A namespace pinned to a release whose proxy build lifts `FABRIKA_PROXY_MANIFEST_JSON` gets the
   variable instead, bound by the ~32 KB Zerops value limit, until
   `fabrika control namespaces update --proxy-source=current` re-pins it;
5. applies and deploys the application import, with the same secret as its
   `FABRIKA_PROXY_SECRET`.

The proxy secret authenticates the hop from the proxy to the application, because
every service of a namespace shares one private network (ADR-0022 rule 5). Control
generates it once per application environment, the first time it hands the
environment to its namespace, seals it in the vault, and records only the vault ref
(`app_env_proxy_secrets`). Caddy sends it as `X-Fabrika-Proxy-Secret` through an
`{env.…}` placeholder, so it is in no generated file. Without a vault Control refuses a
non-dry deploy behind a namespace proxy rather than deploy an application that would
refuse every request. There is no rotation verb; [`key-rotation.md`](key-rotation.md#the-proxy-secret-of-an-application-environment)
is the procedure by hand.

Custom domains are bound to the namespace's `proxy` service manually in Zerops.
App services do not receive public domains. Zerops subdomain access is available
as the non-production `zerops-subdomain` namespace option.

A `zerops-subdomain` namespace publishes one generated host per listening proxy
port. The platform names them in the proxy service's READ_ONLY `zeropsSubdomain`
variable as newline-separated URLs; provisioning and reconcile read that variable
after the subdomain is published and record `{ host, port }` in the namespace
target, so reading a namespace costs no platform call. A placement provisioned
before the hosts were recorded lists none until its next reconcile. A
`custom-domain` namespace records none either: its domains are bound out of band
and the provider cannot see them. A listing that fails leaves the namespace ready
with no hosts and one warning line — the proxy is already built, deployed and
published, and a host listing is not worth failing a working placement over.

Because the proxy routes by HOST, an application environment whose manifest
carries a `target.proxy` must have a domain. Registration and
`apps.environments.put` refuse one that does not, naming `--domain`, from
the provider's synchronous claims hook — before any provider mutation, so nothing
is created. Previously such a registration succeeded and its first deploy failed
at proxy composition.

A domain serves one application environment of the whole installation, in any namespace and on every provider,
compared without case: registration and `apps.environments.put` refuse a domain another environment holds (**409**,
before the provider prepares anything, naming no other environment), published or not, routed or not. The installation's
own hosts, Control's (which serves the console), IAM's issuer and Operations' public origin, and every name under them
are refused the same way.
A `dev` environment's domain is a wildcard base, so it holds every name under it against a standard environment, in
either direction; the dev environments of several applications may share one base, each routed only on its own
workspaces' `<workspace>.<domain>` hosts. The unique index `idx_app_envs_domain` (over every environment but the `dev`
ones) decides two concurrent writes of one domain: the one that lost answers the same 409 and writes nothing.

Control's migration `0044_unique_app_env_domain.sql` creates that index and fails, stopping Control's upgrade, on an
installation where two environments other than `dev` ones already share a domain. Before the upgrade, list them in
Control's database and give all but one another domain (or none):

```sql
SELECT lower(domain) AS domain, count(*) AS environments FROM app_envs
WHERE domain IS NOT NULL AND domain <> '' AND kind <> 'dev' GROUP BY lower(domain) HAVING count(*) > 1;
```

An environment whose domain is, or lies under, Control's or IAM's host passes the migration, but every later put of it
is refused until it names another domain; list those with `lower(domain)` equal to the host or ending in `.<host>`.
The rule under a dev base holds in code only, so a dev put and a standard put racing over one subtree can both pass;
their hosts still cannot collide, because each workspace id is unique across the installation.

The proxy also routes each host to one member, so Control refuses a member that would be routed on a host another
member of the namespace is routed on, naming the sibling: at a put of a published member and at a deploy about to
publish. The provider decides which hosts a member is routed on (`memberHosts`; on Zerops the function the manifest
compiler routes by): a member with an approved contract and a proxy target on its domain, a `dev` member only on its
workspaces' hosts, and any other member on none.

The proxy source pin is persisted in the namespace target when the namespace is
planned and every proxy build uploads exactly that source (ADR-0045). A target
without a pin does not decode.

### The dev sandbox host

A namespace whose `dev` environment has a workspace sandbox record gets one more
service: a Zerops Box Workspace, type `zbox@1`, hostname `zbox`, which runs one sandbox per
MCP workspace ([MCP authoring](mcp-authoring.md#the-dev-environment),
[ADR-0049](../decisions/0049-author-applications-through-mcp-in-control.md) rule 10).
The namespace job imports it alone, after the proxy has converged, then writes
the key Control generated as its sensitive `ZBOX_WORKSPACE_API_KEY`, restarts it
and publishes its subdomain. Its router routes a sandbox's port by the bare
`Host` `3000-<sandbox id>`, so the host needs no domain. Each step decides by reading back, so a
reconcile converges a host an earlier attempt left half done. Control keeps the
key's vault ref in `deployment_namespaces.sandbox_key_ref` and reaches the Box
API (port 8080) over the service's public subdomain with it; the step refuses a
host whose API answers without the key. A namespace with no sandbox record gets
no Box host, and a `zerops-subdomain` namespace is refused one. A `dev`
environment claims no Zerops service of its own.

The proxy routes each workspace sandbox as its own entry,
`dev:<app>:<workspace>` on the host `<workspace>.<domain>`, upstream `zbox:8081`
with the sandbox's `upstreamHost` and the environment's `audience`. A `dev`
member with sandboxes is routed only through those entries, never through its
own domain; one without any is handed like any other member. Each
entry's proxy secret is generated per workspace and written under
`proxySecretVariable('dev:<app>:<workspace>')`. The entries reach only a proxy
whose pinned source declares `FABRIKA_PROXY_MANIFEST_SANDBOXES: "2"`; a pin without it, or with
`"1"` (a source whose sandbox hop still sends the `X-Forwarded-For` the Box router
refuses), is refused before any platform write, naming `--proxy-source=current`.

## Operator interfaces

All namespace RPC procedures at `/api/rpc` require the global `namespace.manage` action:

| RPC procedure          | Operation                                          |
| ---------------------- | -------------------------------------------------- |
| `namespaces.list`      | List namespaces, presets and public-access choices |
| `namespaces.plan`      | Produce a mutation-free provider plan              |
| `namespaces.create`    | Persist claims and queue provisioning              |
| `namespaces.get`       | Read state, presentation, and served hosts         |
| `namespaces.adopt`     | Adopt and reconcile an existing placement          |
| `namespaces.reconcile` | Queue a reconcile of stored provider state         |
| `namespaces.update`    | Change a ready placement's target in place         |
| `namespaces.remove`    | Remove an unused placement and free its id         |

Creating, adopting and updating can also be asked for by an agent that holds only
`access.request` at an application: `fabrika control access request-namespace`
and `request-namespace-update` store a request, and a person with
`access.approve` and `namespace.manage` confirms it (ADR-0083 §8). It carries the plan's options,
never a target.

One provider resource serves one namespace. A provisioning job that finds its
resource (on Zerops the project) held by another namespace fails with
`resourceClaimConflict` before it touches it, and of two that both recorded it
the later one stops: a creation under the id of a
removed namespace finds that namespace's project again, and another namespace
may have adopted it since.

Update is synchronous and accepts only what the provider can change in place. Its
payload may name only what changes; the provider merges it over the stored
target and refuses a field the target does not have — a misspelt `corePakage`
or a `postgres.maxContainers` — with 400 before any provider call. On Zerops the
one field that changes in place is the PostgreSQL profile: the provider moves
the live service through `PUT /service-stack/{id}/autoscaling`, because a
re-import ignores a changed profile, and confirms the new profile by reading the
service back, within about 90 s. A provider without an update capability
refuses every update by name.

Any other change — the PostgreSQL type included — is refused with 409. Removing
the namespace and creating the same id again does not help: removal keeps the
provider project and its database
([ADR-0034](../decisions/0034-the-control-plane-creates-the-projects-it-owns.md)),
and creation finds that project by its ownership marker, adopts the existing
PostgreSQL service and fails on its type. The supported path is a new namespace:
`namespaces.create` under a new id with the new target, move each application
environment and its data to it by hand, then `namespaces.remove` the old one.

Under the namespace lease, the row is first marked: state `failed`, the code
`namespaceUpdateUnconfirmed`, and the planned target, which `namespaces.get`
returns as `unconfirmedTarget`. While the lease is held, a second update answers
409. Success stores the new target and `ready` in one fenced write; a definite
failure restores the row as it was. An outcome the provider cannot confirm — the
platform accepted the change and the read-back did not settle, the request was
cut off, or Control stopped — leaves the mark in place. The way out is to retry
`namespaces.update`: with `unconfirmedTarget` it finishes the update, and with
the previous target it moves the service back. A live service on either the
stored or the planned profile is read as the change in progress, so the retry
converges whether or not the live change applied. The console's editor starts
from `unconfirmedTarget`.

While the mark stands, the namespace refuses every operation that would write
its row, each with an error that names the retry:

- Reconcile and removal answer 409, in their SQL as well as in the request.
- A deploy into the namespace fails before the provider deploys.
- A proxy republish is refused. A republish writes the row `provisioning` and
  then `ready`, which would erase the mark and with it the only record that the
  live service may disagree with the stored target. Refusing is the simpler of
  the two safe options; the other, keeping the mark through every proxy
  checkpoint, is not built.

A repair requested meanwhile is not lost. A republish or reconcile that meets
the mark records the request on the row (`repair_requested`), and the write that
clears the mark lands `pending` instead of `ready` and queues a `reconcile` job,
which rebuilds the proxy from the current members.

Removal is the narrow case only. It is refused while any application environment
is registered in the namespace, naming the applications, and while a worker is
still settling it; `pending`, `failed`, and `ready` namespaces without registered
environments are removable. It deletes the row and releases its resource claims
in one transaction, which frees the id for reuse — the same id the provider's own
marker-based recovery is keyed to, so a failed first attempt is retried under its
original name rather than stranding what it created. It deletes no provider
resource: the control plane holds `OWNER` on the projects it creates
([ADR-0034](../decisions/0034-the-control-plane-creates-the-projects-it-owns.md)),
so the response returns the removed row whole. A provider marks the presentation
facts that name a live resource rather than a policy choice; the console and the
CLI report exactly those as retained, and report nothing when none is marked.

Reading one namespace also answers its `hosts`: for every host the provider
names, the port that publishes it and, when a registered environment's domain
already equals it, the `appId` and `environment` that took it. The match is on the
domain the proxy manifest routes on, so a host reported free is exactly one the
next `--domain` may claim. The field is absent where the provider names no host.

Application onboarding and `apps.environments.put` accept `namespaceId`.
The response exposes that assignment alongside opaque provider target and
artifact envelopes.

The public `fabrika` CLI dispatches these commands to the Zerops provider:

```text
fabrika namespace plan --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full>
fabrika namespace create --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full>
fabrika namespace adopt --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full> --project-id=<id>
fabrika namespace reconcile --provider=zerops --id=<id>
```

The CLI plan is local and uses the same provider operator implementation. Create
and adopt submit the resulting envelope to the control API; reconcile invokes
the stored lifecycle. CLI options cover project name, core package, public
access, PostgreSQL type/profile, exclusive app, and proxy source. Output follows
`fabrika control namespaces`: `plan` prints one `<path>\t<value>` row per field,
the other commands one namespace row, and `--json` prints the result as JSON.

The dashboard exposes namespace list, plan/review/create, detail, reconcile, and
removal flows. Where the provider offers a choice of public access, the create form
asks for it, because it cannot change later, and preselects the installation's own.
On Zerops that is `zerops-subdomain` when Control's address (`FABRIKA_CONTROL_DOMAIN`)
is a generated `.zerops.app` host, else `custom-domain`. When Control has no usable
address, the form warns and preselects nothing. The CLI keeps its default,
`custom-domain`; pass `--public-access=zerops-subdomain` there.

A failed placement renders its failure code beside the message.
Removal confirms against the provider facts it will leave behind. Its namespace signature renders only provider-authored safe facts and
instructions. The app detail screen lists compatible `ready` namespaces and
allows a pre-deploy assignment change without interpreting the app's provider
envelopes.
