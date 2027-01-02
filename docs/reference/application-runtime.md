# Application runtime

`@fabrika/app` is the first-party server framework for applications deployed by
Fabrika. An application declares one contract with the staged kit and serves it through `serve`
([ADR-0012](../decisions/0012-fabrika-app-runtime.md)).
The package also holds typed RPC, structural error handling, object-level
authorization, a typed browser client, and the dispatcher of the installation's own
services.

## An application in the staged kit

Every application is built in the same six steps, each typed by the ones before it. Where each file lives and what
it may import is the [application architecture](application-architecture.md).

```ts
// src/vocabulary.ts — the authorization vocabulary
export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: {
		'notes.read': 'Read notes',
		'notes.write': 'Write notes',
		'notes.delete': 'Delete notes',
	},
	roles: { editor: { grants: ['notes.read', 'notes.write', 'notes.delete'] } },
})

// src/db/tables.ts — the table policies; containment is derived from the vocabulary
export const tables = defineTables(vocabulary, columns)({
	notes: {
		scope: { dimension: 'note' },
		actions: {
			read: 'notes.read',
			insert: 'notes.write',
			update: 'notes.write',
			delete: 'notes.delete',
		},
		insert: ['title', 'trashed'],
		update: ['title', 'trashed'],
		version: 'version',
	},
})

// src/app-kit.ts — the kit
export const app = defineApp(vocabulary, tables)

// src/notes/endpoints.ts — endpoints with their handlers beside them
export const notes = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({
		output: NoteList,
		access: { action: 'notes.read', over: 'workspace' },
	})
		.handle(async ({ ctx }) => ({
			items: (await ctx.db.within.notes.list()).items.map((row) =>
				fromRow(Note, row)
			),
		})),
	remove: r.mutation({
		input: Versioned,
		output: Done,
		access: { action: 'notes.delete', on: 'note', from: 'id' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.remove({ expectVersion: input.expectVersion })
			return { id: ctx.target.value }
		}),
}))

// fabrika.contract.ts — the mounts that compose the groups
export const contract = app.contract((c) => ({
	api: c.rpc('/api', { notes }),
	health: c.health('/healthz'),
}))

// src/app.ts — the composition entry the generated entrypoint and `fabrika job run` load
export default serve(contract, { database: scoped(tables) })
```

- `defineVocabulary`, `defineApp` (`@fabrika/app/contract`) and `defineTables` (`@fabrika/db/tables`) build the
  shell; `fromRow` comes from `@fabrika/app`, `serve` from `@fabrika/app/implement`, `scoped` from `@fabrika/db`, and
  `columns` from the generated `src/db/schema.generated.ts`.
- `ctx.target` is the capability (a `Ref`) the access form minted; its id is `ctx.target.value`. `ctx.db.target` is
  the data handle bound to it ([The staged kit's data handles](#the-staged-kits-data-handles-ctxdb)).
- A handler that needs more than the handles give declares it on its endpoint — `sql`, `unscoped`, `connect`,
  `issues`, `binds`, `signs`, `kicks` or `egress` — and the approver sees the declaration. Jobs (`app.cron`), webhooks
  (`app.webhook`), share links (`app.link`) and exports (`app.export`) take their handlers the same way.
- A declaration states where a request enters, who may send it, how it is admitted, what it carries and what reach the
  code behind it holds. It never performs an application operation: every request that touches application data runs
  a handler ([ADR-0012](../decisions/0012-fabrika-app-runtime.md)). A procedure that anyone may call declares
  `access: { public: true }` and the `actions` its handler holds ([Public procedures](#public-procedures)).
- The shell is literal: the reader and Control read each module as its slice, without the `.handle(…)` bodies.
- `defineVocabulary` also takes `locale` (`'en'`, `'cs'` or `'uk'`) and `displayName`: the language and the name of the
  application on IAM's sign-in, password and invitation pages and e-mails. The artifact carries each only when it is
  declared, so a contract without them keeps its digest; `schemaFromContract` hands them to IAM, and a change is a line
  the approver reads.
- A dimension may list its values for the people who grant there: `organization: { values: [{ value: 'acme', label:
  'Acme' }, …] }` (at most 500, each listed once, a label of at most 120 characters). The artifact carries the list
  only when declared, sorted by value; IAM stores it with the dimension, and the console offers each value as a checkbox
  when an administrator grants in that dimension, one grant holding several values
  ([ADR-0085](../decisions/0085-a-grant-holds-a-set-of-scope-values.md)). It is information, not authorization: IAM
  grants a value the list does not name, the approval shows a change of it as a neutral line, and a dimension without
  a list takes free text in the console.
- A dimension whose values are created at run time names a procedure instead, or beside the list:
  `organization: { valuesFrom: 'api.organizationValues' }`. The procedure is a query that admits `human`, requires an
  action `over` that dimension other than its `members.manage`, takes no input and answers `{ values: [{ value, label? }] }`; the build refuses any
  other. When an administrator grants in the dimension, IAM calls it through the application's proxy as that person,
  with a 60-second key carrying only that action, and the handler answers what `ctx.within.values` allows. When that
  action is the read action of the dimension's own table, `ctx.db.within.<table>` lists the table's rows the caller
  reaches (its values and the rows its container grants hold), so the labels come from there. When the
  application does not answer within 3 s, the console falls back to the declared list or free text
  ([ADR-0085](../decisions/0085-a-grant-holds-a-set-of-scope-values.md) §4).

## Serving surfaces

Two surfaces serve requests. Both dispatch through `planEndpoint` from
`@fabrika/auth-core`, the matcher the proxy selects with, so a request reaches the
endpoint whose rules the proxy applied:

- **A contract application** declares `fabrika.contract.ts` from groups whose endpoints carry their handlers, and
  serves it with `serve` (`@fabrika/app/implement`). The generated entrypoint that
  `fabrika app build` writes boots it: `serveContract()` from `@fabrika/app/bun` on
  Zerops, `createContractWorker()` from `@fabrika/app/cloudflare` on Cloudflare. See
  [Contracts](#contracts) and [Serving a contract](#serving-a-contract).
- **An installation service** (IAM, Delivery, Operations) declares a service contract
  with `defineServiceContract` and serves it with `serveService` (`@fabrika/app/service`).
  Per request `serveService` answers 400 for a non-canonical raw path, 404 when no row
  is selected, and 503 for a `service` row that arrives without the proxy's
  `X-Fabrika-Endpoint` for that row and its digest. It then calls the row's handler. An
  application may not import `@fabrika/app/service`; `@fabrika/check` refuses it.

A non-canonical raw path is `isCanonicalPath` from `@fabrika/auth-core` refusing it:
an empty segment, `.` or `..`, an encoded `/` or `\`, a malformed percent escape.

Endpoint paths support `:name` parameters and one terminal `*` wildcard. A trailing
`/` is significant and matched literally: `/a/` and `/a` are different paths, and a
`:name` never matches the empty segment after a trailing `/`. A wildcard below the
root needs the `/` before it: `/x/*` matches `/x/`, not `/x`; `/*` still matches `/`.
The most specific row wins: a literal segment beats a parameter, and a parameter beats
a wildcard. There is no fall-through to another row.

IAM, Delivery, and Operations are first-party reference services. They dispatch
through the same `serveService` on Cloudflare and Bun while retaining the protocol
surfaces required by their platform roles. See
[`core-application-composition.md`](core-application-composition.md) for their
RPC, authorization, persistence, protocol, and environment boundaries.

`@fabrika/auth` reads application identity from `FABRIKA_IAM_APP_ID` — the IAM
application id `<app>@<env>` ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)
rule 6) — and the IAM origin from `FABRIKA_IAM_ISSUER`, straight off the `Env` it is
handed. Those are the only names it accepts; the predecessor names were retired by
[ADR-0024](../decisions/0024-canonical-environment-names.md), and
there is no compatibility reader left to consult.

## Authorization boundary

The proxy is the only enforcement point
([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)): one
enforcement decision, in `@fabrika/proxy-core` over `@fabrika/auth-core`'s
`planEndpoint`, and the proxy is the only thing that runs it. Zerops uses Caddy plus
the shared TypeScript auth service. Cloudflare authoring creates a public proxy
Worker with a private application Worker child and the same authorizer. No
application makes the enforcement decision: `@fabrika/auth` exports nothing that can.

Enforcement is one of three layers that refuse a request; [`overview.md`](overview.md)
names all three. This section covers the first two — the endpoint decision and
object-level authorization. The third, admission, belongs to the services that accept
browser sessions and is described in
[`core-application-composition.md`](core-application-composition.md).

The proxy's endpoint decision and procedure requirements are complementary:

- The proxy selects one endpoint from the endpoint table, checks its caller kind,
  requirement and admission, and prevents unauthorized requests from reaching the
  private app service on both providers.
- The service verifies the proxy-injected `X-Fabrika-Token` locally against IAM's
  JWKS and builds the canonical `AuthContext` from `@fabrika/auth`: `boot` does it for
  a contract application, and an installation service's row handler calls
  `iam.authenticate(request)`.
- `.require(action, scopeResolver?)` calls `ctx.auth.can()` before the procedure
  handler. The optional resolver maps validated input and context to an
  application-owned `{ type, value }` coordinate.

A `.require()` check does not replace the proxy's decision. The proxy's decision
cannot replace an object-level check whose scope depends on application data.

`ctx.holds('<action>')` of a group procedure (callers `human` or `machine`) answers whether the verified token holds an
action of the vocabulary as a global grant, the `app` form's rule: a scoped grant, a relation's included, is not held.
It is information for the handler's own authorization, such as a flag the output carries. It grants no reach (`ctx.db`
stays the access form's) and asks IAM nothing. A public, link or export procedure has none.

### The caller's row

An application that keeps one row per person declares it once, in `defineApp`'s options
([ADR-0079](../decisions/0079-the-framework-reads-the-caller-s-row-before-the-handler.md)):

```ts
export const app = defineApp(vocabulary, tables, {
	caller: {
		table: 'people',
		principal: 'principal_id',
		missing: 'No staff card belongs to this account.',
		refuse: [{
			column: 'archived_at',
			not: null,
			message: 'The staff card of this account is archived.',
		}],
	},
})
```

Every procedure of a group that names callers then reads the person's row before the handler. It reads in the request's
transaction, as an unscoped read of `table` where `principal` is the token's principal id, with the columns of the
table's read action. The access form is decided before that, while no transaction is open, so deciding access never holds
one connection while it waits for another. The row's refusal answers first all the same: a refused person gets its 403
whether the object exists or not. Only a `creates` form waits for the row, so a refused person never makes IAM create a
scope. No row is a 403 with `missing`; a row that meets a `refuse` rule (`equals` or `not` a value; the first that
matches) is a 403 with its message; two rows are a 500. A person archived after the read is still served that request,
and refused at the next. The handler reads the row as `ctx.caller`; a file column of it is a reference the request may
serve and open, as one read through `ctx.db` is. A `machine` caller of a group that admits one gets
`ctx.caller === null`. A procedure that must run without a row, such as the one that binds an account to its row,
declares `caller: false`; a public, link or export procedure, a job and a webhook read none. Nothing of it reaches the
contract artifact or the proxy: it is the application's own authorization, like `.require()`.

The token a contract application receives is at most `MAX_APPLICATION_TOKEN_BYTES` (24 KiB). On a bearer request it
arrives twice, in `X-Fabrika-Token` and in `Authorization`. On Zerops the platform's start script runs the application's
Bun with `--max-http-header-size=65536`, which leaves 16 KiB for the request's own headers and cookies. A token any
client sends itself, and every token at an installation service, stays at `MAX_ACCESS_TOKEN_BYTES` (8 KiB): it crosses
the proxy's auth service and reaches installation services, which keep Bun's default limit of 16 KiB. A token whose
permission entries would exceed its bound carries its global grants as action names in `gperms` instead, which
`parseAccessClaims` reads back into `perms`: an administrator of an application with 300 actions gets about 8.5 KiB.

**Rollout.** The start script is generated at each application deploy, so a platform upgrade alone does not change a
running application. Until a Zerops application is deployed again, its Bun keeps the 16 KiB default, and a user whose
token is between about 8 and 24 KiB gets a 431 from it instead of the proxy's 403 `token_too_large`. Anyone who got a
token before the upgrade still gets it. Redeploying the application converges it.

## Typed RPC

`initRpc<Ctx>()` creates immutable procedure builders and nested routers. A
procedure may declare:

- an input Standard Schema;
- an optional output Standard Schema;
- one or more authorization requirements;
- a query, mutation, or neutral handler.

The wire protocol uses one POST endpoint:

- request: `{ method, input }`, one call per request (`{ batch }` is removed and
  answers 400);
- response: `{ result }` or `{ error }`.

Browser-safe contract packages describe the named procedure surface without
importing a server runtime. `RpcRouterFor<Context, Contract>` checks the server
implementation against that contract, and `createRpcClient<Contract>()` derives
the browser call surface from it. No code generation is required.

## Contracts

`@fabrika/app/contract` is the browser-safe declaration of an application's whole
access surface ([ADR-0012](../decisions/0012-fabrika-app-runtime.md)).
`app.contract((c) => surface)` of the kit types it: actions come from the
vocabulary, roles list exact actions, every procedure declares `access`, RPC mounts
have no link caller (anyone reaches a procedure only through `access: { public: true }`), `from` names a string field
of the input, and loose
objects do not type-check. The kit's builders produce the same plain declarations as
`defineContract(vocabulary, (c) => surface)`, which stays the framework's own form:
`serve` refuses a contract no kit built. `compileContract(contract, tables)` validates what the
types cannot, applies every default, generates the endpoint rows and returns the
normalized `ContractArtifact` of `@fabrika/auth-core`; `parseContractArtifact` reads
one back from JSON. Both refuse a `*` in an action and a role named after one of IAM's
own roles (`admin`); `creates` takes only a dimension that lies in no other. `tables` is
what `defineTables` returned, or the artifact form of each policy; `@fabrika/db/tables`
(browser-safe) converts one into the other. Schemas are the zod 4 subset that
`@fabrika/check` accepts, written with `z` from `zod/v4` or from `@fabrika/app/schema`. The second holds each schema as
data, the factory and method calls with their arguments, and the framework builds the zod when it validates. A
runtime then holds the zod only of the schemas it used lately, a bounded number, not of every endpoint. Both compile
to the same artifact and digest.

The runtime validates with the application's own schemas. Boot checks only the bundled artifact's digest, so the first
time an endpoint takes an input or answers JSON, the runtime compares the canonical shape of the schema the
application evaluated with the endpoint's row. A schema of another shape answers 500 and logs
`framework_fault: schema_unapproved` for that endpoint only. A redirect, an attachment and a file output are not
compared. The rest of what the runtime takes from the evaluated contract is compared at boot: a procedure's kind and
whether it has an input and an output, an SPA's and a link's prefix and directory, a webhook's actions and a token
purpose's claims. On any difference the application does not start.

The artifact compiles to what the proxy and IAM consume. On Zerops, `fabrika.config.ts`
hands both to its provider: `target.proxy` (`{ upstream, ...contractProxyTable(artifact) }`)
and `schema`. On Cloudflare the config returns only the application Worker and `schema`; the
deployer reads `fabrika.contract.ts` from the checkout with `@fabrika/check/contract` and
builds the proxy Worker from `contractProxyTable(artifact)` itself (ADR-0048), refusing a
config Worker that binds `APP`. An application is protected by this table only: the proxy
manifest's strict parser refuses any other form, and both providers refuse a config or a
manifest that still declares `gates`.

- `contractProxyTable(artifact)` (`@fabrika/proxy-core/manifest`) emits every endpoint row's
  rules — kind, method, path, callers, requirement, admission and, only where declared, its cross-origin form
  (`crossOrigin`), its file-response profile (`response: 'file'`, or `'inline-file'` for an inline kind), its
  `cache` and the live session it needs (`session: 'live'`) — with its delegation and
  `requirementDigest`, the reserved prefixes, and the contract digest as `snapshot`. A field absent unless declared
  keeps the digest of every row without it, and an older proxy's strict parser refuses a row that carries one. The
  proxy selects one endpoint per request with `planEndpoint` and decides there
  (ADR-0022 rule 3); there is no fall-through to a broader path.
- `schemaFromContract(artifact)` emits the dimensions as scopes (with `in`, `creator` and
  `members`), the actions, the roles (a membership role with its scope, `assignableBy` and
  `external`, which lets an external principal hold it, ADR-0051),
  the link mounts by name, the delegations, and `contract: true`, which makes IAM refuse
  every wildcard written for the application. A delegation is an endpoint that spends
  membership authority: a `creates` endpoint, or one whose action is the `members.manage`
  action of the dimension its access form names. `links` and `delegations` are always
  present, so a reconcile drops a mount or an endpoint the contract no longer declares.

## Serving a contract

`@fabrika/app/implement` serves a contract with `serve(contract, { database, deps })`. Its handlers sit beside
their endpoints ([An application in the staged kit](#an-application-in-the-staged-kit)), so `src/app.ts` only
composes. The kit types each handler by its endpoint: a missing or mistyped output field, a handle its access form does not give
and a write in a query are type errors; a returned field the output does not declare is dropped from the answer. `serve` refuses an endpoint, job or webhook without `.handle(…)`.
`defineDeps(build)` declares dependencies, which `build` makes at each boot from the application's own variables; a
handler reads them with `get()`. `scoped(tables)` of `@fabrika/db` has no connection, no locator and no handle of its
own; nothing reaches the database until `boot` binds it. An application without tables writes `defineApp(vocabulary)` and `serve(contract, { database: null })`; its handlers have no
`ctx.db`, and its `sql` declaration is a type error. `serve` takes only the object `app.contract` returned: a copy
loses what the kit keeps beside it (the handlers, whether it has tables) and is refused. The mirrored handler tree of `implement` is the framework's own test entry, not on the application surface.

`fabrika app build` writes `fabrika/entry.generated.ts` for an application with a
`fabrika.contract.ts`: `serveContract(() => import('../src/app'), process.env)` on
Zerops; on Cloudflare `createContractWorker(() => import('../src/app'), { migrations, approvedContract })` and
`export { FabrikaApplication }`, with `fabrika/migrations.generated.ts`, which holds every `.sql`
file of `db/migrations` by name and text ([On Cloudflare](#on-cloudflare)), and `fabrika/contract.generated.ts`, the
compiled contract in the shared encoding of `@fabrika/auth-core`'s `encodeArtifact`: the canonical artifact with each
composite schema shape that occurs more than once written once and referenced by index, and no null constraint. The
build compiles it in a child process that loads `src/app.ts` with no variable but `PATH` and `HOME`; a contract that
does not compile fails the build. The Bun build (Zerops, AWS) compiles it in the same child and keeps nothing of it,
because a process has no isolate cap and its boot compiles again: a contract `serve` refuses (one no kit built, an
endpoint without `.handle(…)`) fails the build there too, instead of every boot. The adapter
first takes every `FABRIKA_*` variable out of `process.env` and `Bun.env`, then imports
the application, so no module of it can copy one through `process.env`. The process's original environment
block (`/proc/self/environ` on Linux) still holds them. The adapter then calls
`boot(app, { environment, iam, assets, database, files, membership })`. For an application on `@fabrika/db`,
`serveContract` loads the data layer before the application and opens its connection as the runtime role
`run_<FABRIKA_APP_ID>`, derived from the provisioning credential `FABRIKA_APP_DATABASE_URL`, in the schema
`app_<FABRIKA_APP_ID>` its migrations created as the migration role `app_<FABRIKA_APP_ID>`
([ADR-0017](../decisions/0017-service-owned-postgres-migrations.md)). The runtime role has DML on the schema's tables,
only `SELECT` on its views, and no DDL, so no query of the application can create a trigger or write the migration ledger. The derivation happens
in a launcher: handed `FABRIKA_APP_DATABASE_URL`, `serveContract` and `runContractJob` load no application module and
run the same command again with `FABRIKA_APP_RUNTIME_DATABASE_URL` in its place, so the application's process never
holds the provisioning credential. Each process opens at most `FABRIKA_APP_DATABASE_CONNECTIONS` connections (10
without it), which a Zerops deploy sizes from the database's connection limit
([ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md)). With `realtime`, two of them are
the live line's, and a process with fewer than four has no hub
([ADR-0105](../decisions/0105-an-open-page-learns-of-a-change-over-a-live-connection.md));
`boot` binds the layer to it and to its runtime's capability authority, once, and keeps the locator the
bind answers; the application receives neither. Only an object `scoped` created is bound.
Without a connection,
with a copy or a wrapper of the layer, or with a layer bound before boot, `boot` refuses
to start. `boot` verifies tokens for the audience
`FABRIKA_IAM_APP_ID` (`<app>@<env>`, whose application must be the contract's), reads
`FABRIKA_IAM_ISSUER` and `FABRIKA_OPERATIONS_DSN`, and refuses to start when
`FABRIKA_CONTRACT_DIGEST` is missing or is not `contractDigest` of the compiled contract
(ADR-0022 rule 5; given `approvedContract`, the digest of the artifact it decodes to, which `boot` reads instead of
compiling the contract; the digest is taken as the artifact is serialized, so its text is never built), when a job cannot run (see Jobs), when an
import has no matching snapshot or no owner, when a file kind
cannot be served ([Stored files](#stored-files)), when an `on` dimension or a link mount's dimension has no
table, when an access form reaches a dimension that lies in a container no table can
locate it in, when a webhook or a procedure with a rate bucket has no `scoped(tables)` layer (both write the
framework's tables), when a challenge's secret or site key variable is not set, when the contract declares token
purposes and `FABRIKA_TOKEN_KEYS` is not set ([Signed tokens](#signed-tokens)), when `FABRIKA_APP_ORIGIN` is not an
origin, when a job, a webhook or a public procedure has no workload key or the adapter supplies no token exchange,
when an SPA or a link mount has no asset server,
when an endpoint asks IAM for a scope, a membership change or a share link, or a job declares `memberChanges`, and the
adapter supplies no membership transport, or when a handler is missing or undeclared.
The membership transport is IAM's application entrypoint on the `IAM` binding on
Cloudflare, and `HttpIamMembership` on Bun: `POST <FABRIKA_IAM_RPC_URL>/membership/<method>`
with `FABRIKA_IAM_RPC_KEY` as the bearer. On Zerops Control issues that key per
application environment while the approved contract has an endpoint with a delegation,
a share-link mount or a job that declares `memberChanges`, and the provider writes both variables (IAM's public origin and
the key); an application may not set either. The key pins the application id and adds
no authority: each operation still acts as the caller's token, and scope creation and
membership changes spend the proxy's delegation grant (a share link needs none, as on
Cloudflare). The surface serves no `requestDelegation`. On Cloudflare IAM answers
`not_allowed` to it over the application Worker's binding (ADR-0022 rule 6), so on
neither transport does an application obtain a delegation grant: only the proxy does.

Where the hop is not a service binding, `boot` also takes the proxy secret
`FABRIKA_PROXY_SECRET` (ADR-0022 rule 5). The Bun adapter, which serves Zerops, and the
Cloudflare object refuse to start without one or with one shorter than 32 characters.
Control generates the secret once per application environment and keeps it in its
vault; the Zerops provider writes it to the application service and, under
`proxySecretVariable('<app>@<env>')`, to the namespace proxy, whose Caddy sends it as
`X-Fabrika-Proxy-Secret`. The Cloudflare provider declares `applicationHopSecret`, so every
Cloudflare environment gets one, as a Worker secret of the application Worker, which sends it
on its hop to the environment's Durable Object.

Per request, in this order:

1. when the application has a proxy secret, a request without it, or with another, is
   403 before any other answer — also for a path no endpoint serves and a non-canonical
   one. Only a `health` endpoint is served without it, because the platform probe dials
   the application directly;
2. refuse a non-canonical path (400) and select the endpoint with `planEndpoint`; no
   endpoint is 404, never the SPA;
3. `X-Fabrika-Endpoint` must be `<id>@<digest>` of that endpoint, with this version's
   `requirementDigest` of its row: the proxy names what it selected and the rules it
   applied, and any other value — or none — is 503. Only a `health` endpoint may arrive
   without it;
4. verify the proxy-injected token with the shared verifier, for this application in
   this environment: none, invalid, or minted for another environment or application
   is 401, an unreachable IAM is 503;
5. the token's caller kind must be one of the mount's callers: a user token is
   `human`, a service token `machine`, an anonymous token (a share link) `link` (403);
6. the requirement: `member` is any permission, an action is that action in some
   scope, under the `app` form that action held as a global grant, and under `anyOf` any one of its actions held as a
   global grant (403);
7. admission: a request without `Authorization` that is not a `GET` needs
   `Sec-Fetch-Site: same-origin` (403). On a credentialed row the proxy sends a bearer request's
   `Authorization` as `Bearer <the minted token>`, never the caller's `px_` key, and sends a session request
   without one. Only its presence is read here. The body needs a `Content-Type` its row admits (400):
   `application/json` by default, `multipart/form-data` for an input with a file field (and JSON too while every file
   field is optional), `application/x-www-form-urlencoded` for `http.body: 'urlencoded'`. A `GET` has no body;
8. the rate buckets ([Admission and limits](#admission-and-limits)): each is charged before the body is read and stays
   charged whatever follows (429);
9. read the body within `limits.maxBytes` (413) and its deadline (408), parse it strictly (400), verify each
   signed token in it as it is parsed ([Signed tokens](#signed-tokens)), stage its file parts
   ([Stored files](#stored-files)), run the access form, read the caller's row (403 when it refuses the person, before
   any refusal of the access form; with `creates` the row comes first; [The caller's row](#the-callers-row)), remove the `from` field, call the handler, project the output
   through its schema (a union through its first branch that accepts the value), answer `{ result }`. The handler's
   `ctx.signal` aborts when the client leaves or `limits.timeoutMs` passed, counted from the last body byte. A
   `file('<kind>')` output answers the stored file the handler returned, and a `redirect()` output answers its target
   ([The HTTP shape](#the-http-shape)). An `attachment()` output answers
   a file instead: the rows the handler returned, encoded as CSV (`text/csv; charset=utf-8`,
   `Content-Disposition: attachment` with the declared name) or, for `format: 'xlsx'`, as one
   sheet of typed cells (`implement/xlsx.ts`), before the invocation's transaction commits; a
   file over its `maxBytes` or `maxRows` is a 500 with no file and no commit. The XLSX is the
   framework's own writer, without a dependency: a ZIP of stored entries (no compression)
   holding the six SpreadsheetML parts, about 3.5 KB before the cells. A number and a boolean
   are typed cells, a string column whose schema is `z.iso.date()` or `z.iso.datetime()` a
   date cell of the 1900 date system (a value before 1900-03-01 stays text), and every other
   value an inline string, which no reader evaluates as a formula, so XLSX needs no `'` escape.
   Characters XML cannot carry are written in SpreadsheetML's `_xHHHH_` escape.

| Form                                 | Hands the handler                                                     | Refuses with                                            |
| ------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------- |
| `{ member: true }`                   | nothing                                                               | —                                                       |
| `{ action, over }`                   | `ctx.within`, or `all` for a global grant                             | 403 when no value holds the action, or over 1000 values |
| `{ action, in, from }`               | `ctx.target` with its containment chain                               | 403 not held, 404 missing                               |
| `{ action, on, from }`               | `ctx.target` with its containment chain                               | 404 when missing or not held                            |
| `{ action, creates }`                | `ctx.created`, the value IAM generated                                | 503 without the proxy's delegation grant; IAM's refusal |
| `{ action, app: true }`              | `ctx.app`, the action application-wide                                | 403 (at the proxy) unless the action is a global grant  |
| `{ anyOf: [a, b, …], app: true }`    | `ctx.app`, the listed actions the caller holds, application-wide      | 403 (at the proxy) unless one is a global grant         |
| `{ capabilities: { <name>: … } }`    | `ctx.capabilities.<name>`, one `Ref` or `Within` per named capability | each capability's own refusal, in declared order        |
| `{ public: true }` (RPC mounts only) | no capability of a caller: the handler runs as its own workload       | — (admission only)                                      |

**Any of several actions.** `access: { anyOf: ['cash.read', 'cash.audit', 'cash.manage'], app: true }` on a group
procedure admits a caller that holds any of two to sixteen distinct actions of the vocabulary as a global grant; the row
lists them sorted, so their order in the source changes no digest. `ctx.app` holds H, the listed actions the verified
token holds globally (`ctx.app.actions`; never empty), and `ctx.db.app` reaches the union of what each action of H
reaches alone, never a row of one action with a column of another. An operation is allowed when its action list names
a held action, and a `when` keyed by an action is an OR over the held actions the table names for the operation, a
held action without one admitting every row. A column of its own read action X shows (in rows, files, filters, sorts
and aggregates) only when X is held and either the table has no `when` for X, so X reads every row the others read,
or X is the only held action reaching the operation; otherwise it is hidden. An update keeps the held update actions
whose columns (a column write action's included) cover every column it changes and ORs only their `when`; when none
covers, it is refused (`wrong_action`). An insert needs no such rule: every insert action writes the table's one
insert list. An insert with `onConflict: { do: 'update' }` needs a held action that both inserts and updates the table
(`wrong_action` otherwise), and updates the conflicting row only under those of them whose own `when` admits the
inserted row, so one action's insert never maps a unique value to a row only another action updates; `do: 'nothing'`
is unchanged. A file column without its own read action opens (serves, copies) wherever every action of the read's
reach is a table read action, as on a list, because each answered row was admitted by one that alone reads it; a get
whose reach includes a held action that does not read keeps the strict rule, one read action that reads every answered
row alone. A file column with its own read action follows the column rule above. Under an `anyOf` endpoint the data
layer's `wrong_action` refusal answers 403 when the caller holds only some of the listed actions, because a holder of
more might have been allowed; a caller holding every listed action gets a 500, since no caller could be allowed and the
fault is the handler's code, and so is it outside `anyOf`. An insert under several
held actions with a `when` that follows a foreign key is refused (`unenforceable`), `ctx.sql.scope` is refused on a
`sql: 'write'` site when a held action has a `when`, and a claim or a join needs a capability of one action. The types allow an operation one
listed action allows, and show a column with its own read actions only when every listed action is one of them and
none has a `when` (every set of them a caller may hold then reads it at run time); otherwise they hide it; `ctx.app.action` is unavailable (read
`ctx.app.actions` or `ctx.holds`), and at runtime it throws on a capability of several actions. An
`anyOf` endpoint has no `ctx.target`, `ctx.within`, `ctx.members`, links or delegation, and takes no `capabilities`,
`creates`, `issues`, link, export or public form; the scoped forms do not take `anyOf` (`any-of.test.ts`,
`any-of-sqlite.test.ts`, `any-of-access-kit.test.ts`).

**Several capabilities.** `access: { capabilities: { request: { action, on, from }, records: { action, over } } }`
names at least two capabilities, each an `on`, `in` or `over` form. The proxy checks every requirement, and the runtime
mints each capability as its single form mints it, in declared order; the first refusal answers. Every `from` field is
removed from the input. The handler binds each with `ctx.db.on`, `ctx.db.in` or `ctx.db.over`; `ctx.target`,
`ctx.within` and `ctx.db.app` are an `Unavailable` there. An export, a `creates` form and an `app` form take no
`capabilities`, and no delegation is derived for such an endpoint, so it has no `ctx.members` or `ctx.links`
(`capabilities.test.ts`).

A grant on a container reaches every value inside it. `on` and `in` read where the
object or scope lies from the database on every request, with a locator generated from
the table policies, and accept the action on any link of its chain. `over` reads
nothing: `ctx.within` carries the values of its dimension and, separately, the
containers where the caller holds the action (`notes.read` in `organization:o1`), and
the data layer matches each row's chain columns in the same statement, so a workspace
moved out of `o1` after the check is out. A `Within` carries at most 1000 values in
total. A missing
`in` scope is 404 only to a caller who holds the action on that value itself; to anyone
else it is the same 403 as a scope they may not act in. Because the chain is read per
request, a moved object's next `Ref` carries its new chain, and a `Ref` minted before
the move reaches nothing.

Errors share one envelope, `{ error: { type, message, issues? } }`: 400, 401, 403,
404, 409, 500 and 503. Every 5xx and every refused capability answers a fixed message
with no metadata; the server log gets one short line without the error object.
Every response carries the header policy of ADR-0022, and the proxy sets it again on the way out,
replacing whatever the application sent (`@fabrika/proxy-core/headers` is the one definition). Both drop a
report-only CSP, `Report-To`, `Reporting-Endpoints` and `NEL`; the proxy strips every header of a `1xx`,
except the handshake's own on the `101` of a live connection ([ADR-0105](../decisions/0105-an-open-page-learns-of-a-change-over-a-live-connection.md)).

### On Cloudflare

An application environment on Cloudflare runs in one Durable Object
([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)). The
Worker's `fetch` (`createContractWorker`, `packages/app/src/cloudflare.ts`) answers a static request (the SPA files
below) and a relay request ([Relays](#relays)) itself, and for every other one removes `X-Fabrika-Tick` and
`X-Fabrika-Relay-Step`, sets
`X-Fabrika-Proxy-Secret` from `FABRIKA_PROXY_SECRET` and forwards the request to the object that
`FABRIKA_APPLICATION_OBJECT` names in its `FABRIKA_APPLICATION` binding (`application` without the object variables, as
an older deploy has); its `scheduled` sends that object the repair tick with the controller's `scheduledTime`. An ops
request under `/__fabrika/ops/` goes to the object its body names
([ADR-0069](../decisions/0069-control-reaches-an-application-environments-object.md)); the Worker authenticates it
first and the object again, and it never boots the application.

- **`process.env` stays empty.** Under `nodejs_compat` from compatibility date 2025-04-01, workerd fills `process.env`
  at module evaluation with every text variable and secret of the Worker, the framework's included, before the object
  captures anything; `nodejs_compat_v2` alone does not. The deployer therefore adds
  `nodejs_compat_do_not_populate_process_env` to every application Worker and to the proxy Worker, the bounds check
  refuses a generated config without it, and an application Worker that sets `nodejs_compat_populate_process_env` is
  refused. For an application that reads `process.env`: there is nothing in it on Cloudflare, so a dependency that
  configures itself from `process.env` sees its defaults. An application whose config sets plain `nodejs_compat` had
  its variables and secrets there until now; they disappear at its next deploy, with no change of its code or pin.
  The checker already refuses `process.env` in application code
  (`env-read`); the application's own values reach it through the framework's environment. Measured in workerd
  1.20260312.1.
- **The importable `env` stays empty too.** Any module of a Worker can `import { env } from 'cloudflare:workers'`, and
  without `disallow_importable_env` (which has no enable date at workerd 1.20260312.1) that `env` is every binding and
  secret, at module evaluation and at request. The deployer adds `disallow_importable_env` beside the `process.env`
  opt-out, the bounds check refuses a generated config without it, and an application Worker that sets
  `allow_importable_env` is refused; `WorkerEntrypoint` and `DurableObject` still load. The checker's `env-read` refuses
  the import in application code. A dependency that reads it sees an empty object.
- **The object** (`FabrikaApplication`, `packages/app/src/cloudflare/application.ts`) answers an empty 404 to a request
  without the secret or with another, before anything else. On the first request or tick that needs the application,
  under `blockConcurrencyWhile`, it captures the environment,
  imports the application, applies the framework bundle `fabrika` (`@fabrika/db/migrations-sqlite`) and then the bundle
  `app` (the application's `db/migrations/*.sql`, written in SQLite) to its SQLite, each migration once, in the ledger
  `fabrika_migrations` of the same database with the Postgres runner's identity and checksum rule, and boots it. The
  data layer is `openSqlite` (`@fabrika/db/sqlite`) over `ctx.storage`; the file store is the R2 bucket `FABRIKA_FILES`
  (`cloudflare/r2-files.ts`). An object instance whose boot failed throws that failure on every request; the failed boot is
  not kept, so the next instance boots again.
- **A writing invocation's transaction is `ctx.storage.transaction`.** A request that may write (a mutation, a public
  procedure) and a webhook delivery run from the handler to the commit inside its callback (`Invocation.enclose`),
  because while it is open the input gate also holds back the answers to the object's own I/O made outside it. The
  object serves no other event meanwhile, so the SQLite compiler drops every row lock (`FOR UPDATE`, `FOR SHARE`,
  `SKIP LOCKED`). The enclosure measures how long it held the object: past 1 s it logs the endpoint and the ms, past
  5 s it also reports a `transaction_held` event (`FailureReports.held`). A read-only
  invocation (a query, an export) is not enclosed: each of its statements runs in a `storage.transactionSync` of its
  own, which holds nothing across an await and rolls back a statement whose cursor reports `rowsWritten`
  (`DatabaseError` `25006`). The object serves other events while a query awaits, so two of its reads may see different
  committed states, as under Postgres's READ COMMITTED, and none sees uncommitted data. Timestamps are UTC ISO text,
  booleans 0 or 1, and the scoped layer answers the same values as on Postgres.
- **The SPA files are Workers Assets.** The deploy binds `ASSETS` to `fabrika/assets/` beside the Worker's config and,
  after the application's build, copies each SPA and link mount's build directory there at the mount's prefix
  (`@fabrika/provider-cloudflare`'s `spa-assets.ts`); a Worker that declares its own `assets` keeps them. The Worker
  serves a GET or HEAD whose endpoint is an SPA mount, its bare prefix or a link mount's shell itself, without the
  object (`answerStatic`, `packages/app/src/implement/statics.ts`): it builds those endpoints once per environment from
  the bundled artifact and the environment (`bootStatics`), checks the proxy's endpoint decision, verifies a
  credentialed mount's token through the `IAM` binding and authorizes it, and applies the header policy, with the code
  the object's dispatch runs for them. A refused or failed check, and every other request, goes to the object
  unchanged, so an error answer is always the object's; in every maintenance mode the Worker serves them, and the
  object refuses each call ([ADR-0069](../decisions/0069-control-reaches-an-application-environments-object.md) §3).
  The binding is asked for the request path as it is, and for a page route it answers 404 (a GET or HEAD whose last
  segment has no extension, or that accepts `text/html`: `isPageRoute`) asks for `<prefix>/`, the mount's
  `index.html` (`bindingAssets`), so a deep link renders as under `diskAssets`; a missing asset stays 404 under both.
- **Jobs run on the object's alarm** (ADR-0065 §5). A job's pending work is a row of `fabrika_wakes`: a `cron` row at
  its next fire, a `kick`, `claim` or `retry` row. Every transaction that changes a wake or a lease arms the alarm at the
  earliest due wake of a job whose lease is free or expired, or at the earliest expiry of a held lease, and the alarm
  commits or rolls back with it. An alarm names no object, so each object records in its KV (`fabrika:object`) the name
  its first verified event reached it under; `alarm()` does nothing in an object that is not the one ordinary traffic
  reaches (a rehearsal, a former serving object), in one no verified event has named yet, or outside the `open` mode.
  Otherwise, for each job with a due wake, and for a removed job whose lease a crashed run still holds, it reaps an
  expired holder and takes the lease without waiting (or marks the job pending) in one transaction, and runs the job
  past its return; after the last job it arms the alarm once, at the next wake. A take, and the startup repair of a
  cold instance's first alarm, arm nothing: an alarm evicted
  before its arm is retried by the platform, and a failed arm re-arms 30 s later. A run owns the wakes due when it took its lease, marked in that
  transaction; a wake written or merged into afterwards is not its, except a cron wake scheduled again. Only that run's
  fenced finish consumes or retries what it owns, and a finish or a reap leaves none owned, so a crash leaves the wake
  or a held lease whose expiry is armed. A wake within 50 ms is waited for;
  an internal error in `open` re-arms the alarm 30 s later and is an `AlarmFailed` error event; a transition that
  restricted the object meanwhile is none. The file sweep is one of these jobs.
- **The repair tick** (the Worker's cron trigger, and the object's first event after it boots or reopens) reaps every
  expired holder, a removed job's too, deletes
  the wakes of an undeclared job and the cron wake of a changed expression, inserts each missing cron wake at the next
  fire, keeps an overdue one so missed fires coalesce into one run, and re-arms. It arms the first alarm of an
  environment nobody called and recovers an alarm whose retries ran out. It answers 204; a tick without an integer time
  is 400.
- **`ctx.sql` on SQLite** reads the template with SQLite's lexer and binds `?N`; the rules it adds and the read backstop
  are under the invocation's transaction below. The deploy admits a site that declares `sql` from `0.9.0-dev.5` on.
- **Refused on SQLite.** `boot` refuses a `scan: true` file kind, because no scanner runs on Cloudflare. The Cloudflare
  deploy refuses it before any effect.
- `cloudflare-runtime.test.ts` of `packages/app` runs the Worker, the object and the bucket in Lopata
  (`lopata/testing`); `@fabrika/db`'s `*-sqlite.test.ts` run the framework's statements on `bun:sqlite`
  (`bunSqliteStorage`, foreign keys on, transactions nested as savepoints, as workerd nests them).

#### On Postgres through Hyperdrive

An application whose config states `database: { kind: 'postgres', provisioningSecret }` runs in its Worker over
Postgres instead of in its object over SQLite
([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §10). The
deployer asks `fabrika app build --database=postgres` for the `cloudflare-postgres` entry
(`@fabrika/app/cloudflare-postgres`), which exports the Worker (`createPostgresContractWorker`) and the job object
`FabrikaJobObject` as `FabrikaApplication`; without the option the build refuses such a config, and with it a config on
SQLite.

- **The Worker serves every request itself.** Statics and relays as above; an ops request is refused (a Postgres
  environment has no ops channel). The application boots once per isolate, with a backoff after a failed boot. Each
  request opens a postgres.js client of its own over the `FABRIKA_DATABASE` binding's connection string (at most
  `HYPERDRIVE_CLIENT_MAX` connections, unprepared, `connectHyperdrive`), which ends after the request's `waitUntil` work
  settled. The data layer is `openHyperdrive` (`@fabrika/db/hyperdrive`): the schema `app_<id>` of the application that
  `FABRIKA_IAM_APP_ID` names is the runtime role's default `search_path`, checked by `current_schema()` until one
  connection of the isolate passed. Transactions, row locks and the guard are Postgres's, as on Bun.
- **The job object only schedules.** It stores nothing; its alarm is a projection of the wakes in Postgres. The
  Worker's first request per isolate sends it a wake due now when the contract has jobs, and a request whose writes left
  a wake tells it afterwards (`POST /__fabrika/wake`, `X-Fabrika-Wake-Delay`); the object lowers its alarm to it. Each
  alarm takes leases and runs due jobs over Postgres, as Bun's timer does (`kickRuns: 'scheduler'`), and re-arms at most
  `POSTGRES_ALARM_REFRESH_MS` (60 s) ahead while the contract has a job, 30 s after an error. The cron trigger's repair
  tick reaches it as on SQLite. The lease fence and the cancel of a lost lease are the Postgres ones: `pg_backend_pid()`
  and `transaction_timestamp()` inside the fenced transaction, and `pg_cancel_backend` from another connection. Each
  alarm starts one job run, whose attempts get a client of two connections of their own (a `ctx.db` read inside
  `ctx.transaction` needs the second); the take, renewals, cancels and finishes keep a third
  (`JOB_CONTROL_CONNECTIONS`), so a timed-out attempt is cancelled even while its statement still waits. Other due jobs
  stay due, and the alarm arms at once for the next (`JOB_ATTEMPTS_PER_ALARM`).
- **Refused on Postgres.** A private service (the boot fails with its own message, and the deploy refuses it first),
  and every data operation of the ops channel: Control answers data views, maintenance, backups, restore and import
  `OPERATOR_DATABASE`.
- `cloudflare-postgres-adapter.test.ts` and `cloudflare-postgres-runtime.test.ts` (Lopata) of `packages/app` run the
  Worker and the object against `FABRIKA_TEST_POSTGRES_URL`.

### The staged kit's data handles (`ctx.db`)

A handler of the staged kit (`app.group(…)` with `.handle(…)`, its cron jobs and webhooks) reaches data through
`ctx.db`, which `boot` builds for its site from the capability the access form minted, the site's kind and its
declaration. `serve` puts each site into the handler tree as a `siteHandler(handler, declared)` leaf. The declaration
a site runs with is the approved artifact's (`ContractArtifact.declared`, which the contract's digest covers); a leaf
whose own `declared` differs does not boot. The API matrix:

| Access form        | query                                                                                                                                                                                                                                                                                                                                                                | mutation (adds)                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on`               | `ctx.db.target.get()`; child tables `list`/`all`/`get`                                                                                                                                                                                                                                                                                                               | `getForUpdate()`, `update(v, { expectVersion })`, `remove({ expectVersion })`; child `insert`/`update`/`remove`                                         |
| `in`               | `ctx.db.target.get()` (the container); `.<table>.list`, `.all`                                                                                                                                                                                                                                                                                                       | `ctx.db.target.<table>.insert(v)` for a table whose list dimension is the target and whose insert action is the endpoint's                              |
| `over`             | `ctx.db.within.<table>.list({ where, orderBy, limit, after })` (keyset), `all({ where, orderBy })`, `count`, `aggregate`; the dimension's own table and every table whose chain holds the dimension                                                                                                                                                                  | — (a list write is not on the road: `unscoped` or `sql`)                                                                                                |
| `creates`          | —                                                                                                                                                                                                                                                                                                                                                                    | `ctx.db.created.<table>.insert(v)`: the new scope's own row, then `in`-style inserts into it                                                            |
| `app`, `anyOf`     | `ctx.db.app.<table>`: an application table's `list`, `all`, `count`, `aggregate` (read action) and `get(id)` (any action it names); every dimension and child table's `list`, `all`, `count`, `aggregate`, all rows, where the endpoint's action is its read action or one of its `appRead` (with that action's columns), and `count` only for one of its `appCount` | an application table's `getForUpdate(id)`, `insert(v)`, `update(id, v, { expectVersion })`, `remove(id, { expectVersion })` with the operation's action |
| `member`           | no application data                                                                                                                                                                                                                                                                                                                                                  | no application data                                                                                                                                     |
| any                | `ctx.db.reference.<table>` reads; `ctx.principal`; `ctx.members` on, in or below a dimension with members (management for `manage`)                                                                                                                                                                                                                                  | —                                                                                                                                                       |
| `on`, `in`, `over` | `ctx.db.app.<table>`: an application table's `list`, `all`, `count`, `aggregate` and `get(id)`, every row, where the endpoint's action is its read action                                                                                                                                                                                                            | — (no write: an `app` endpoint writes it)                                                                                                               |
| `capabilities`     | `ctx.db.on(ctx.capabilities.<name>)`, `.in(…)`, `.over(…)`: the handles of each capability's single form                                                                                                                                                                                                                                                             | the mutation handles of each capability's single form                                                                                                   |
| `public`           | `ctx.db.app('<action>').<table>` of an application table: `list` (no `all`), `count`, `aggregate` and `get(id)` under its read action                                                                                                                                                                                                                                | `insert(v)`, which answers only the new key; `update` and `remove` only of a row whose id a verified signed token carries                               |

"Target subtree" is the target's child tables and the dimension tables it contains. An `over` lists every table whose
containment chain holds its dimension, through the stamped chain column, and the dimension's own table by its key:
`over: 'org'` lists tasks two levels down by their `org_id`, `over: 'project'` the projects themselves, with the same keyset pages, projection and hidden columns as the nearest container's tables. A job and a webhook bind the same
handles to a capability they minted or received: `ctx.db.on(ref)`, `ctx.db.in(ref)`, `ctx.db.over(within)`. A
workload site (a job, a webhook bound to `'app'`, a public procedure) acts application-wide by its declared actions:
`ctx.app('<action>')` mints an `AppCapability` of an action the site declares and its IAM token carries (refused
otherwise, `undeclared_action`), and `ctx.db.app('<action>')` is the `app` form's handle over it. A job reads through it
outside its transaction and writes through `tx.db.app('<action>')` inside it. A webhook bound to a dimension acts on its
bound value only: there `ctx.app` and `ctx.db.app` are an `Unavailable`. On a credentialed `{ action, app: true }`
endpoint `ctx.app` stays the capability its access form minted. A member
a site may not use is a type error at its call (`Unavailable`) and, should the types be defeated, a refusal that
names the same fix at runtime.

- **A table action names one action or a list** (`actions: { read: ['crm.read', 'catalog.read'] }`); any one of them
  allows the operation. With several read actions, a column's own read actions hide it from the others, and a handle
  reads the columns of its own capability's action. A column's `read` takes one action or a list the same way
  (`columns: { email: { read: ['crm.contact', 'crm.ship'] } }`): each listed action reads, filters and sorts by it. The artifact keeps one action as its text and several as a sorted
  list, so a policy that names one action keeps its digest.
- **An application table's read may be `'any'`** (`actions: { read: 'any', insert: 'board.post' }`): every `app`
  endpoint, job and webhook reads it under its own action, every row, with the columns that action reads; a `when`
  narrows only writes there, and one keyed by an action that writes nothing is refused. Through `ctx.db`, a public
  procedure and an `on`, `in` or `over` endpoint are refused it, by the types and by the data layer, and a link
  procedure and an export, which read through a `Ref` or a `Within`, too; a declared `unscoped` read or raw `sql`
  reaches it as it reaches any table. The artifact
  carries `read: 'any'`; the platform release that reads it ships before the framework release that emits it.
- **A public procedure's reach is narrow.** Its `ctx.db.app('<action>')` reaches application tables only. A read needs
  the table's read action. An insert reads nothing back: it answers the new key, which the data layer generated, and
  takes `onConflict: { do: 'nothing' }` only. An update or a remove needs its action, a versioned table and a row id that
  a verified signed token of the request carries, under `expectVersion`; an update answers only the new version. It
  never locks or claims a row, and `sql`, `unscoped`, `issues`, `connect`, `egress`, `binds`, mail and members do not
  exist there.
- **`insert(values, { onConflict: { columns, do } })`** writes idempotently on every insert handle: `columns` name a
  unique index the migrations create (the checker's `on-conflict-index` verifies it), `'nothing'` needs the insert
  action and writes nothing on a conflict, and `'update'` also needs the update action and updates the table's update
  columns in the same transaction, within the insert's own containment and under the conditions of an update of that
  row, relations included. A stored row outside them is a 409. It answers whether the row was inserted (`{ inserted }`).

- **A capability reads its own target.** A `Ref` of any action the table names reads its row and the rows of its
  subtree; every column that declares a read action other than exactly the capability's is left out of the
  statement, as it is out of the row type. A `Within` lists by the table's read action. A `Ref` of an action the
  table does not name reads nothing of it.
- **Application-wide data is the `app` form's.** An application table (`scope: { app: '<why>' }`, key `id` unless
  `key` names another, generated on insert) belongs to no dimension: no chain, no container, every other policy field
  as a dimension table's. Only an `app` endpoint and a workload site write it on the road: the proxy admits an `app`
  endpoint only for a global grant of its action, and a workload holds only the actions IAM signs for its key.
  `ctx.app` is that capability, and `ctx.sql.scope(ctx.app, table)` is every row of
  a table `ctx.db.app` lists for that action, refused for any other.
  The same handle reads every dimension and child table whose read action is the endpoint's, or one its policy names
  in `actions.appRead` (an export, a bulk send), with the columns of that action as a `Ref` of it reads them (a column
  whose own read action is another is left out of the row, its filters and its aggregates), and only counts it
  (`count({ where })`, no aggregate, whose groups would be values), reading no row, under one it names in
  `actions.appCount` (an operations counter); any other action is refused (`checkRecordReach` in
  `packages/db/src/store.ts`). So an audited export of every record is one `app` mutation of its own action that lists
  the records and inserts its log row into an application table whose insert action is the export's, and a global
  holder of only the read action is refused it by the proxy. Each `appRead` and `appCount` action is in the artifact
  (`actions.appRead`, `actions.appCount`), so a new one widens. A reference table stays read-only and
  migration-managed.
- **A scoped site reads an application table by its read action.** On an `on`, `in` or `over` endpoint (a link
  procedure and an export procedure too) `ctx.db.app.<table>` holds every application table: one whose read action is
  the endpoint's reads every row, as a reference table is read (`list`, `count`, `aggregate`, `get(id)`, the columns
  of the read action), and writes nothing; any other is an `Unavailable` that names its read action, and a
  `CapabilityError` at run time (`scopedApplicationRead` in `packages/db/src/store.ts`). The table's read action
  decides who reads it, so a code list an administrator edits is validated by reading it, and a log nobody scoped
  reads keeps an action no scoped endpoint holds.
- **A view is a read-only table** ([ADR-0072](../decisions/0072-a-view-is-a-read-only-table.md)). `fabrika db codegen`
  reads every view (not a materialized one), every column `| null`, and marks it `view: true`. One without
  a policy is reached only by `ctx.sql`. With `scope: { child: '<parent>' }` every capability reads it through the
  parent row its parent column names: under the parent's `Ref`, and under a `Within` wherever it reaches the parent (a
  view of one row per parent states `key: '<parent column>'` and is read with `get(ctx.target.value)`); with
  `scope: { reference }` through `ctx.db.reference`. Its handles' writes are
  `Unavailable`, `unscoped: { <view>: 'write' }` is refused, and the data layer refuses a write of one before compiling.
  No foreign key ties its rows to the parent: its SQL is a migration deviation the approver reviews.
- **Writes answer `{ id, version }`** (`{ id }` for a table without a version), never row data. A versioned table's
  `update` and `remove` take `{ expectVersion }`: a row that changed since is 409, a missing one 404. `update` takes any
  subset of the columns its action updates; one that sets none writes nothing, not even the version, and answers the
  row's current `{ id, version }`, with the same 404 and 409.
- **A column write action** (`columns: { assignee: { write: 'tasks.assign' } }` in `src/db/tables.ts`) lets a capability
  of that action update exactly those columns through `ctx.db.target.update` (or a child table's `update`); the
  table's update action keeps the rest and does not update them. `write` takes a list too
  (`columns: { settled_on: { write: ['orders.settle', 'orders.writeoff', 'orders.write'] } }`): each listed action
  updates the column and no other column it is not granted, and a listed table update action updates it beside its
  update list. A list of exactly the table's update actions is refused: put the column in `update`. The action reads its
  own target like any action the table names. It is part of the access snapshot, so a new one, a column moved under
  one, or an action a list gains widens. The artifact keeps one action as its text and several as a sorted list.
- **A `date` column is `YYYY-MM-DD` text** in the generated types, every handle's rows, filters and writes; `fromRow`
  and `ctx.sql` read a `Date` as its day for a `z.iso.date()` field. A timestamp reads as a `Date` and a write takes a
  `Date` or strict ISO 8601 text with `Z` or an offset; `now`, a locale form or an impossible day is refused. `RowOf<typeof tables, 'tasks', 'tasks.read'>` (`@fabrika/db/tables`) is the row an action
  reads, for a mapper that takes rows.
- **`getForUpdate()`** is `SELECT … FOR UPDATE` on the target's whole chain, in a mutation `on` an object only: a
  precondition read that a concurrent write of the same row waits behind, so of two concurrent "reopen a won deal"
  requests one wins and the other sees the change and answers 409. The guard admits two other locks only: a
  destination's `FOR SHARE` and a claim's `FOR UPDATE SKIP LOCKED` ([Queues and claims](#queues-and-claims)).
- **A list is a keyset page**: at most `limit` rows (50 by default, 500 at most) in the order asked, the table's key
  last as the tiebreak, and `next`, the opaque cursor `after` takes, `null` on the last page. Filters and orderings
  name only the columns the capability reads. The cursor holds each order column as the database prints it, so a
  timestamp keeps its microseconds, and an HMAC over them and its list (table and order), with a key the framework
  migration writes into the application's own database (`fabrika_list_cursor_key`); it names no table or column. One
  that does not decode, is unsigned or edited, has another shape, or belongs to another table or order is refused
  (`list_cursor`), which a request answers 400. Every capability reads the key and the version; a column policy on
  either is refused.
- **An `in` with an empty list matches no row**: `list`, `all`, `count` and `claim` answer an empty page, `[]` or `0`,
  and `aggregate` (an `in` in its `where` callback) answers `[]`, as under an empty `Within`, with or without `groupBy`;
  none sends a statement, once every other condition and option has been checked (the column is still one the
  capability reads). `not in` still needs at least one value.
- **`all({ where, orderBy })` reads every row a list would**, in one statement, as an array, wherever `list` is but in
  a public procedure, which pages. More than `MAX_ALL_ROWS` (10 000) is a `QueryRefusedError` `too_many_rows`, never a
  truncated answer. It bounds rows, not bytes: 10 000 rows of about 1 KB, held two or three times over (the driver's
  rows, the answer, the response), is tens of MB of the 128 MB Durable Object isolate every concurrent invocation of
  the environment shares. A table of wide rows, or a set that grows, pages with `list`.
- **`ctx.db.unscoped.<table>`** exists only for the tables the site declares, in their mode: the scope predicate is
  `true`, every statement is still guarded and runs in the invocation's transaction, `'read'` refuses every write,
  an insert names the containment columns no capability stamps, and no declaration reaches a `fabrika_*` table. A
  reference table has no key, so its `get` is an `Unavailable` (read it with `list`).
  `boot` refuses a declaration of a table outside `src/db/tables.ts` and a query's `'write'`.
- **`fromRow(Schema, row)`** (`@fabrika/app`) turns a row into an output object: snake_case columns become the
  schema's camelCase fields, a `Date` its ISO text, an undeclared column is dropped, and the schema parses the rest,
  so a literal-string field the row types as text is checked.
- **A statement the database refuses** throws `DatabaseError` with its SQLSTATE: the Postgres driver's message and detail,
  which can quote the failing row and its hidden columns, never leave the data layer. On SQLite the error also carries
  SQLite's result code (`sqliteCode`) and, where it quotes no value, its message (`sqliteMessage`).
- **Errors come from `@fabrika/app`** (`ConflictError`, `NotFoundError`, `BadRequestError`). `@fabrika/db`'s own
  `ConflictError` and `NotFoundError` stay internal and answer 409 and 404 by name, and its `QueryRefusedError`
  `list_cursor` answers 400 `list_cursor`.

**The transaction is the invocation's.** An endpoint request, a webhook delivery and a job's `ctx.transaction` each
run every statement of their handles in one transaction, opened by the first statement; it sets
`idle_in_transaction_session_timeout` (30 s), so a handler that waits on something else while it holds row locks
loses them. It commits after the handler returned, its output passed validation and an attachment's file was
encoded; a throw, a refused output, a file over its limit, a cancelled request or a statement the database refused
rolls it back, and nothing the handler wrote is kept. A request handler's `ctx.signal` aborts when the client leaves
or the handler runs past its `limits.timeoutMs` (10 s by default, at most 60 s, counted from the last body byte); its
transaction then cannot commit (`request_cancelled`), except a webhook delivery's (below). An endpoint calls no
outside service: it records an outbox row in its transaction and a job makes the call, because a call does not roll
back. A call that is the request's whole purpose lives in a `{ member: true }` endpoint, which takes
`ctx.signal`. No endpoint sends
e-mail: it has no `ctx.mail`, so it records the message and kicks the job that sends it ([Kicks](#kicks)). A query
and an export refuse every write and lock before anything is sent, and read in a `READ ONLY` transaction on Postgres; on
a Durable Object's SQLite each statement runs in a transaction of its own, which rolls back one that wrote. IAM (a
created scope, a membership change, a share link), object storage and a connector call never roll back: do the data
work first and the external call after. `ctx.sql` (`sql: 'read' | 'write'`) runs in the same transaction.

- **`` ctx.sql(Row)`…` ``** runs only on a site that declares `sql` (a job: `tx.sql`, inside `ctx.transaction`). On any
  other site the types make it an `Unavailable`, and at run time the call is refused (`undeclared_reach`, naming the
  declaration) before anything is sent; so is a job's `ctx.sql` outside `ctx.transaction` (`sql_outside_transaction`).
  `ctx.sql` has no scope predicate of its own: `${ctx.sql.scope(capability, table, { alias, use })}` interpolates the
  capability's whole predicate on that table, as the handles apply it — a `Ref`'s object and every link of its chain,
  a `Within`'s values, its container grants on their own columns, every row for `all`, none when empty, an `app`
  capability's every row — with each value a bound parameter. A read held through more than the table's own columns (a
  relation, an access view, a member reveal, a secondary path, a view's parent row) or under an action's `when` renders
  the predicate `ctx.db` lists by: subqueries that name their tables with the schema, so no alias or CTE of the statement
  stands in for one. All fragments of one statement judge an expiry by one clock. Only a `sql: 'read'` site renders such
  a read; a `'write'` site is refused it (`unenforceable`), because its statement never names a table that hands out
  access. A `Within` whose node a `memberReveals` row also reveals is not refused there and leaves the revealed rows
  out. `use` states what the statement does with the table:
  `'read'` (the default), `'update'` or `'delete'`. `scope` checks it against the capability's action when the
  fragment is built, before anything is sent: a write use needs a `'write'` site and the operation's own action from
  the table's policy (for `'update'` a column's own write action too, as a handle's `update` takes one), and an `app`
  capability writes only application tables and a `Ref` or `Within` none; a read takes an action the handles read the
  table with (any action the table names for a `Ref`, its read action for a `Within`, what `ctx.db.app` lists it for
  with an `app` capability, a scoped site's application table by its read action). A fragment that reaches its table
  for no use is a type error at the table argument (`FragmentTable`); a fragment of another site is refused. The tag
  does not read the statement for where a fragment stands, which relation it filters or which columns a `SET`
  assigns: the author states the scope, and its placement, like an `INSERT` or a write without a fragment, is what the
  approver reviews. `sql: 'read' | 'write'` stays one declaration per site. Any interpolation inside a literal, a
  quoted name, a dollar body or a comment is refused, a fragment with no value included.
  Every `${…}` is a bound parameter: the tag reads the template's static text with a placeholder for each value (`$n`
  on Postgres, `?N` on SQLite), so a value never becomes SQL. Before anything is sent the text is refused, on both
  dialects, for more than one statement; any statement but `SELECT`, `WITH` and `VALUES` (and `TABLE` on Postgres),
  plus `INSERT`, `UPDATE` and `DELETE` on a `'write'` site (so DDL, transaction control, `SET`, `COPY`, `PRAGMA`,
  `ATTACH`, `LISTEN`/`NOTIFY`, `LOCK`, `CALL`, `DO`, `REPLACE` and `MERGE`); a write anywhere in a `'read'` site's
  statement; any `fabrika_*` name. On Postgres also a nested statement of another kind and `SELECT … INTO`, a
  qualified name outside the application's schema, any `pg_*` name, a `U&"…"` name and a call outside the reviewed
  built-ins of `@fabrika/platform-node/sql` (a function the migrations declare is not one: `ctx.sql` does not know
  them); a `'read'` site's locking clause too, and a query's transaction is `READ ONLY` under it. On SQLite also any
  `sqlite_*` name in any spelling (unquoted, `"…"`, `` `…` ``, `[…]`, or a string, which SQLite reads as a name in
  `FROM`), and a parameter the text writes itself (`?`, `?5`, `:x`, `@x`, `$x`, `#x`), which nothing would bind; there
  is no function list, as SQLite's built-ins reach nothing outside the database. A `'read'` statement on SQLite runs
  in a `transactionSync` of its own, inside a writing invocation too, and one whose cursor reports `rowsWritten` rolls
  back and fails the invocation (`DatabaseError` 25006). Values bind as scalars, a `Date` as ISO text, a list of
  strings or numbers as a Postgres array (`= any(${ids})`) or, on SQLite, as JSON (`in (select value from
  json_each(${ids}))`), a boolean on SQLite as 0 or 1. Each row is parsed like `fromRow` (snake_case → camelCase,
  `Date` → ISO) and then by `Row`; Postgres sends `bigint` and `numeric` as text, so `count(*)` needs `::int` (or
  `z.coerce.number()`), and the error says so. Those text rules are the hard refusals (ADR-0012). On Postgres the
  runtime role (`run_<id>`, DML on tables, no write on a view) also bounds what an admitted statement does, a foreign schema and DDL included
  ([ADR-0017](../decisions/0017-service-owned-postgres-migrations.md)), but it may write the framework's `fabrika_*`
  tables, so for them the name rule is the boundary; on SQLite, with no role, it is the boundary for everything
  workerd's authorizer does not refuse
  ([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) decision 7).

- **A webhook delivery is one transaction.** The delivery key is claimed first, outside it, under a lease (the
  handler's time limit plus 30 s); the handler's transaction completes the claim right before it commits. A handler
  that throws rolls its transaction back and gives the claim back, so the provider's redelivery runs it again from
  nothing. A claim whose lease passed without completion (a process that died before its commit) is taken over by the
  next redelivery, and one that arrives before gets 503 with `Retry-After`. A delivery commits also past its
  `limits.timeoutMs` or after the sender left: a rollback would only make the provider send the same slow work again. Its
  `ctx.signal` aborts on the time limit alone, and a handler that stops on it with work left throws. Two bounds stay: the
  idle limit of a transaction (30 s), and the claim's lease, since a completion that a takeover fenced out commits
  nothing (`webhook_claim_lost`).
- **A job reads outside its transaction and writes inside it.** `ctx.db` of a job attempt reads, each statement on its
  own; every write and `tx.sql` runs in `ctx.transaction((tx) => …)`, fenced by the attempt's lease. An attempt
  retries, so its writes are idempotent. There is no `ctx.jobs.enqueue`: work for later is a row a run claims
  ([Queues and claims](#queues-and-claims)). A site that declares `kicks` writes a durable wake in its transaction and
  starts a run once it committed, or later with `ctx.kick(job, { at })` ([Kicks](#kicks)). The kick carries no payload,
  so the row stays the only record of the work
  ([ADR-0060](../decisions/0060-a-handler-kicks-a-declared-job-after-its-commit.md)).
- **Every handle is bound to its invocation.** A handle kept past its handler, called from another live request, from
  a request of another `boot`, or from an ended job attempt is refused (500, one log line) before it reads its
  arguments.

### Stored files

A file is a value in a table column, and the table's policy is the file's authority
([ADR-0061](../decisions/0061-a-file-is-a-value-in-a-table-column.md)). There is no generated file endpoint: an
upload, a list and a download are procedures the application declares.

```ts
// fabrika.contract.ts — a file kind: allowed types, a size bound, the scan. No owner, no actions, no endpoint.
files: { attachments: c.files({ types: ['application/pdf', 'image/png'], maxBytes: 10485760, scan: true }) },

// src/db/tables.ts — the column that holds the file, and the actions that read and write it
deal_attachments: {
	scope: { child: 'deals' },
	actions: { read: 'crm.read', insert: 'deals.write', delete: 'crm.delete' },
	insert: ['file', 'name'],
	files: { file: 'attachments' },
},
```

- **The column.** The application's migration writes `file uuid not null references fabrika_files (id)` (or a nullable
  one) and an index the column leads; the checker's `file-column-migration` refuses a declared file column without
  both. Reading the column under the table's read action is what lets a request serve or open the file (so does a job's
  claim of the row while the job holds that action), and writing it needs the action that writes that column.
- **The storage.** One framework table, `fabrika_files` (`0008_files.sql` of `@fabrika/db`'s migrations): id, kind,
  status (`pending`, `quarantined`, `live`, `rejected`), size, SHA-256, the sniffed type, the name, the object key
  `<kind>/<id>`, the scanned object version and the scan state, the scope value of its first dimensional reference,
  the request that created it, and a `legacy` marker. The bytes live in the object store under the object key; no two
  rows share an object.
- **A file field** is `file('<kind>')`, `z.optional(file('<kind>'))` or `z.array(file('<kind>')).max(n)` at the top
  level of a mutation's input, of a kind not declared `inline: true`. Such a procedure reads `multipart/form-data`: the first part is named `input`, carries no
  file name and holds the other fields as JSON; each further part is named after its file field, with a file name and a
  `Content-Type` the kind admits. While every file field is optional, the row also admits JSON. A request carries at most
  20 files. The body limit defaults to 64 KiB plus each field's files at its kind's `maxBytes`, at most 48 MiB, and
  must arrive within `max(30 s, maxBytes at 16 KiB/s)`. The `input` part takes up to the whole body limit; it is read,
  parsed and checked (strict input, honeypot, challenge) before any file byte. The whole body, each part's headers and
  delimiter included, holds at most the body limit plus 8 KiB and 128 bytes per part: a declared `Content-Length` past
  that is refused unread, and a body streamed without one is cut off once it passes it (413 `too_large` either way). A broken body is 400 `multipart`, a connection closed before
  its end 400 `aborted` (the sender's, never a reported failure), a body not complete in time 408. In the handler a
  file field is a file reference; on the typed client it is a `Blob`.
- **Staging.** An incoming file and `ctx.files.put('<kind>', bytes, { type, name })` are staged the same way. A
  `pending` row is committed first, on a connection of its own, never the handler's transaction; it is the cleanup
  intent. Then the object is written: its first bytes must be the declared type (415), it is bounded by the kind's
  `maxBytes` (413), and its size and SHA-256 are recorded. A text type (`text/plain`, `text/csv`, `text/markdown`,
  `application/json`, `image/svg+xml`) must be UTF-8 without NUL bytes or a binary signature; an XML type
  (`application/xml`, `text/xml`, `application/rss+xml`, `application/atom+xml`) also starts with `<` after a byte
  order mark and white space, so a feed in another encoding is refused. The name is cut at 255
  code points and loses its control characters. A `scan: true` kind refuses an empty file (400 `empty`). `put` exists
  in a mutation, a job, a public mutation and a webhook, never in a query; it works inside a transaction too, and its
  connection counts against the pool: a handler that puts after its first statement, or under a declared `caller`, whose
  row opened the transaction, holds two connections while the file's rows are written. A job puts a large file before
  its transaction, so the upload holds no row lock.
  After a known rollback the request deletes what it staged and nothing claimed; after an uncertain outcome (a lost
  commit answer, a crash) it deletes nothing, and the sweep decides.
- **Writing a column.** A file column takes exactly four values: an incoming file of this request's input, a file a
  `put` of this request created, a file reference this request read from another file column under that table's read
  action (or claimed with its queue row while the job holds that action), or `null`. A string id is refused. The file must be of the column's kind, and its row is locked `FOR SHARE`
  while the write checks its status, so a file being deleted gains no reference. The first write claims a staged file:
  still `pending`, of this request and kind, within the pending grace (one hour). It becomes `quarantined` for a
  scanning kind, else `live`. The first reference from a table scoped by a dimension stamps the file's top-level scope
  value; a later reference from another top-level scope is refused. A reference from an application table stamps
  none. A handover writes the new reference before it deletes the old row, in one transaction.
- **Reading.** A row read through the data layer carries a file reference in each file column: `{ id, name, type,
  size, status, sha256 }`, loaded for every row of the read in one statement. `sha256` is the lowercase hex SHA-256
  of the bytes, recorded when the object was written, as an input file and a put carry it too; it is `null` for a file
  migrated from a collection that recorded none. A reference read under an action that does not read the file (a
  `getForUpdate` under `update`) carries the metadata only, with `sha256` `null`: it can be neither served, opened nor
  written into another column. A file list is a query of the table that holds the column.
- **Serving.** `ctx.files.open(ref, { maxBytes? })` reads a file whole (`{ id, name, type, size, bytes }`), at most the
  kind's `maxBytes` unless the site asks for less (413 `too_large`). A procedure whose output is `file('<kind>')`
  answers the file its handler returned: a query is a `GET` by default, its input read from flat URL parameters, and a
  mutation is a `POST` that answers the file after its commit (a download that writes an audit row). The handler
  returns the reference, never a `Response`, and a file of another kind is a 500. Every byte consumer (a file answer,
  `open`, a mail attachment) reads only a reference the request holds and may read, and only a `live` file, by its
  scanned object version: a `pending` or `quarantined` file is 409 `file_not_ready`, a `rejected` one 409
  `file_rejected`, and one the sweep deleted since the read 404. The state is read in the transaction the request holds,
  or in a job's `ctx.transaction` through `tx.files`, so a file it just wrote into a column is `live` to it already,
  unless its kind scans. A job's `ctx.files` and the attachments of its `ctx.mail` read on a connection of their own,
  like its `ctx.db`: inside `ctx.transaction` that is a second one.
  Downloads always go through the application: there
  are no presigned URLs.
- **The file treatment** is on every answer of a row with the file-response profile (`response: 'file'` or
  `'inline-file'`), its denials
  and errors included: `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`,
  `Cache-Control: private, no-store` (or the row's `cache`, [The HTTP shape](#the-http-shape)), and a
  `Content-Disposition` whose type follows the exact `Content-Type` (`attachment` unless an inert image). The proxy
  applies the same treatment to the answer of the row it selected. The file itself gets `Content-Type` from the
  recorded type, `Content-Disposition: inline` only for PNG, JPEG, GIF and WebP, and on the row of a kind declared
  `inline: true` (`response: 'inline-file'`) also for the four XML types, the file name as RFC 8187 `filename*`,
  and `Accept-Ranges: none`: a `Range` request gets the whole file.
- **Removing.** Clearing the column or deleting the row removes the reference. The framework's sweep job
  (`fabrika-file-sweep`, `FILE_SWEEP_JOB`, a reserved name, hourly at minute 41) first finishes the deletions a crash
  interrupted, then adopts the legacy files a declared column references, then deletes, in batches, every file past the
  pending grace that no declared column references. One transaction deletes the file's row and records its object key
  in `fabrika_file_deletions` (the foreign key refuses the delete while a reference exists, and a write that holds the
  row `FOR SHARE` makes it wait). The record is a tombstone: the object is deleted only once its key has been queued
  longer than the runtime's retention window, by claiming the record first, then deleting the object. On Bun there is
  none. On Cloudflare it is the installation's file retention, `FABRIKA_FILE_RETENTION_DAYS` (60 days by default, 30 at
  least; ADR-0070 §5), so a backup's or a rewound state's rows still find their files; an application on a framework
  that does not read it keeps 30 days. The sweep runs only in the object that serves, whose file rows and tombstones
  come from one consistent point, so it never deletes a file that object's rows reference. A failed sweep fails the run
  (`file_sweep_failed`), and the next run finishes it. The grace counts from the file's creation. On
  Zerops the crontab runs the sweep when the contract declares a file kind; on Cloudflare the object's alarm runs it.
- **Legacy files.** `0008_files.sql` copies the held files of every file collection of framework 0.6 and earlier into
  `fabrika_files` with their ids, marked `legacy`; the old `fabrika_files_<collection>` tables stay. The sweep never
  deletes a legacy file, and drops the marker once a declared column references it. The application adopts the files
  with its own migration and releases the collection with `fabrika_files_release('<collection>')`
  ([framework migrations](framework-migrations.md)).
- **`scan: true` holds every file until a clean malware verdict.** A claimed file is `quarantined` instead of `live`.
  The framework's scan job (`fabrika-file-scan`, a reserved name no `app.cron` job can take) runs every minute under
  its lease in `fabrika_job_leases`. It takes the due quarantined files of every scanning kind that waited longest first
  (at most 20 and 256 MiB; a file that failed before is scanned alone), so neither a busy kind nor a stream of new files
  holds an older file back. It reads each object whole with its version (an S3 ETag), checks its size and SHA-256
  against the staged ones, checks it as an archive, and hands the batch to one `clamscan` run in a private temporary
  directory, all under one five-minute deadline. Each verdict is written in a transaction fenced by the lease.
  - **Only a clean verdict over verified bytes promotes**, while the file is still quarantined, with the same digest;
    the row records the scanned object's version.
  - **ClamAV's OK does not vouch for an archive**: it skips entries it cannot decode (an LZMA entry, a
    damaged deflate stream) and still answers OK. So the framework reads every ZIP itself — Office Open
    XML documents are ZIPs — and rejects one with an entry other than stored or deflated, an encrypted
    entry, ZIP64, a CRC or size that does not match, bytes outside every entry, more than 1000 entries
    or 256 MiB unpacked, or a ZIP nested deeper than one level. Any other archive (gzip, bzip2, xz, 7z,
    rar, cab, zstd, lzip, lzma, tar), at the top or inside a ZIP, is rejected. ClamAV also finds a ZIP
    by its local header at any offset, so the check is coarse and fails closed: a ZIP-based type must
    start with its local header at offset 0, and a file of any other type — or an entry of a ZIP — that
    holds a ZIP local-header, central-header or end-record signature anywhere is rejected
    (`embedded_archive`). Random binary data holds one by chance about once per 1400 MB, so a rare
    compressed PDF or image is falsely rejected; that is the accepted cost. The end record must be the
    only one in the last 64 KiB, and its comment must end exactly at the end of the file and hold no ZIP
    signature (`ambiguous_directory`). A `scan: true` kind may not admit `application/gzip`.
    PDFs and images are ClamAV's to parse; an archive embedded inside a PDF's streams is a residual
    limit of ClamAV's own coverage.
  - **A rejection** (a `FOUND`: EICAR, an encrypted file, a file past ClamAV's size, recursion or time
    limits; a refused archive; a missing object) deletes the object, then marks the row `rejected`. A
    failed delete leaves the row quarantined and unserved and waits like a retry (one minute, doubled
    up to an hour), so failing deletes never fill every batch.
  - **No verdict** — a scanner error or timeout, a file the scanner skipped, bytes that differ from the
    staged ones — counts a try: the file waits one minute, doubled per try up to an hour, is then scanned
    alone, and is rejected after five tries. Missing, damaged or stale (older than three days) signatures and a
    missing scanner count no try. Neither does a scanner that was killed (`scanner_killed`, usually for memory): its
    files wait a minute, then an hour after each further kill, are scanned alone, and are never rejected for it. A
    scan that could not write its temporary files, on a full disk for example (`temporary_files_failed`), is treated
    the same way, because `clamscan` may then answer OK for files it did not read in full. The scan recognizes this by
    ClamAV's error output. ClamAV reports nothing when it runs out of inodes in some parsers, so keep free inodes in
    the application's temporary directory.
    Every outcome is reported to Operations under a fixed code.
  - **A byte consumer reads only the scanned version**: one conditional read (`If-Match` on the recorded
    ETag) answers the bytes, so a replaced object answers 409 without a byte, and the file is quarantined
    again for the next pass; so is a live file without a recorded version. A new object key is written
    once: the store refuses a key that already holds an object.
  - A `scan: true` kind admits at most 100 MiB per file, the most the scanner reads in full. Turning `scan` off widens
    in the approval diff; a file left quarantined stays unserved.
- `boot` refuses a kind that admits a type the framework cannot sniff, and file kinds without object storage or
  without the `scoped(tables)` data layer. `serveContract` opens the storage (path-style S3, `@fabrika/platform-node`'s
  `S3BlobStore`) from `FABRIKA_APP_STORAGE_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY`; a partial
  set stops the boot. Requests are signed for `FABRIKA_APP_STORAGE_REGION` when the platform writes it (an S3 bucket
  refuses a signature for another region), else for `us-east-1`; a region without the storage, or one that is not
  lowercase letters, digits and hyphens, stops the boot. Two more are optional, for a container cloud:
  `FABRIKA_APP_STORAGE_ADDRESSING` (`path`, the default, or `virtual`) and `FABRIKA_APP_STORAGE_CREDENTIALS` (`static`,
  the key pair, or `container`, which takes no key pair: the store signs with the task's own short-lived credentials
  from the ECS container credentials endpoint at `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, no redirect followed; an
  endpoint stays optional there, an S3 VPC endpoint being one). While the held set is valid every request gets it at
  once; within five minutes of its expiry one refresh runs in the background, a failed or fruitless one waits 30 s
  before the next, and a set that arrives expired, or lasts no longer than the held one, never replaces it. The
  endpoint's variables (`AWS_CONTAINER_CREDENTIALS_*`, `AWS_CONTAINER_AUTHORIZATION_TOKEN*`) are captured with the
  `FABRIKA_*` ones and leave `process.env` before the application loads, so a dependency that copies the environment
  copies no task path. Like every captured variable (the static key pair included) they stay in the process's initial
  environment, `/proc/self/environ` on Linux, which code in the same process can still read (measured, backlog 301):
  the capture stops a copy, not hostile code, so the task role is given the application's own bucket and nothing more.
  A third value, `managed-identity`, is Azure Blob Storage (`AzureBlobStore`): `_ENDPOINT` is the storage account's blob
  host, `_BUCKET` its container and `FABRIKA_APP_STORAGE_CLIENT_ID` the client id of the identity whose token the store
  asks for; a region, an addressing or a key pair beside it stops the boot. The variables of that identity's endpoint,
  `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`, and their older names `MSI_ENDPOINT` and `MSI_SECRET`, are captured the
  same way, on every platform. A fourth value, `workload-identity`, is Cloud Storage (`GoogleBlobStore`), reached as the
  service account the pod runs as: `_BUCKET` is all it takes, and any other of these variables beside it stops the boot.
  An endpoint is an `http(s)://` URL without credentials, a query or a fragment. The parser is `@fabrika/platform-node`'s
  `parseStorageConnection`, which Control's run logs (`FABRIKA_CONTROL_RUN_LOGS_*`) and Operations' payloads
  (`FABRIKA_OPERATIONS_BLOB_*`) read too, each with its own default region (`auto`). An older framework ignores the two
  application variables, so a provider that writes them refuses an application pinned below the first release that
  reads them. On Zerops the platform writes the four into the generated run section as `${<host>_…}`
  references to the application's one `object-storage` service, which must be a bucket the platform created for it. A
  job run (`fabrika job run`) gets ClamAV's `clamscan` from `PATH` as its scanner; on Zerops the build installs it for
  a contract with a `scan: true` kind (see [Zerops platform](zerops-platform.md)). A serving process that keeps the job
  schedule itself (ADR-0080) scans with the same `clamscan`, which its image carries. On Cloudflare the store is the
  environment's R2 bucket (`FABRIKA_FILES`), and a `scan: true` kind is refused at deploy and at boot: no scanner runs
  there.
- A public procedure with a file field also needs `admission.rate.bytesPerHour`, a challenge and scanning kinds
  ([Public procedures](#public-procedures)). `stored-files.test.ts`, `files-handle.test.ts`, `files-removal.test.ts`
  and `file-scan.test.ts` of `packages/app` cover the runtime; `packages/db`'s `stored-files.test.ts` the data layer.

### Queues and claims

A table policy declares `queue: { attempts: '<column>', due: '<column>', maxAttempts? }` and a `version` column; it
needs an update action, and `<due>` is a timestamp column. The migration gives `<due>` a default of `now()` and allows
`null`. An insert may set `<due>`; `attempts` is the layer's. A row is waiting while `<due>` is set and done when it
is `null`.

- **A claim is a lease.** A job calls `claim({ limit, where? })` (`limit` at most 500) on `ctx.db.app('<action>').<table>`
  for an application table or on `ctx.db.over(ctx.within('<action>', '<dimension>')).<table>` for a dimension-scoped
  one, with the table's update action. It runs in a short transaction of its own, fenced by the attempt's lease, and
  commits: it selects rows with `<due> <= now()` (the database's clock) and attempts below `maxAttempts` (10 by
  default), `for update skip locked`, adds one attempt and moves `<due>` by the backoff: the job's schedule period (60 s
  without one), doubled per earlier claim, at most 30 days. It answers each row with the columns of its action, its new
  `version` and `ref`, a capability bound to that row. A file column's reference is one the job may open when the
  claim's action or another action the job holds is a read action of the table.
- **The job finishes a row through `tx.db.on(row.ref)`** inside `ctx.transaction`: `.update(values, { expectVersion,
  done: true })` writes and clears `<due>` in one statement, `.remove({ expectVersion })` deletes the row with the
  table's delete action, and `.requeue({ at? })` sets `<due>` (now by default) and the attempts to zero.
- **The work runs after the lease, one transaction per row.** A failure or a crash leaves the row as the claim left it,
  due again after the backoff. Attempts count claims, so a job claims only what its run will reach. ADR-0060's lease
  keeps two runs of one job off one row.
- **A claim that leased rows re-arms its job.** In its fenced transaction it replaces the job's `claim` wake in
  `fabrika_wakes` with one at the next row it could claim (its `<due>`, at least 1 s ahead); a claim that filled its
  `limit` makes the job due again at once, and a claim that found nothing writes no wake. The claims of one attempt
  keep the earliest re-arm; its first replaces what an earlier run left. So a row whose backoff ends,
  or a backlog larger than one claim, runs its job without waiting for the schedule (`packages/app`'s
  `claim-rearm.test.ts`; the one-second floor under a fixed clock in `packages/db`'s `claim-rearm.test.ts`).
- `claim` is refused inside `ctx.transaction`, in a request and in a query. A row past `maxAttempts` stays in the
  table, not due, for the application to show or requeue (`packages/db`'s `queue.test.ts`).

A `Ref` and a `Within` are classes with private fields, bound to their request with
`AsyncLocalStorage`. Each `boot` makes its own issuer: a mint, held only by that
call, and the `CapabilityAuthority` of `@fabrika/db` that its data layer, file
stored files and `deps` are bound to. The authority refuses a capability its runtime
did not mint, one whose request has ended and one from another live request. Each
resolution returns a fresh frozen copy of the facts fixed at mint, so changing a
returned chain changes nothing the data layer sees. An application that loads
`capability.ts` by URL, or boots a second runtime with IAM keys of its own, mints
only what the served runtime's stores refuse. This hardening stops mistakes and makes
a bypass conspicuous; application code stays trusted in-process
([ADR-0012](../decisions/0012-fabrika-app-runtime.md) §8 says what it does not stop).

## Membership, share links and the anonymous kinds

The framework asks IAM on the caller's behalf through `@fabrika/auth`'s `IamMembership`,
with the verified token, the proxy's `X-Request-Id` and the single-use grant the proxy
forwarded in `X-Fabrika-Delegation`. IAM checks the caller's live permissions, generates
every value and issues every key; the framework writes no grant and mints no credential.
IAM's refusal is the caller's answer (401, 403, 404, 409 for the last creator, 400 for a
request the schema cannot express); an IAM that cannot be asked is 503.

- `creates` hands `ctx.created`. Without the delegation grant the answer is 503 and IAM
  is not asked.
- `ctx.members` (`assign`, `revoke`, `list`) exists only on an endpoint whose action is
  its dimension's `members.manage`, and takes that endpoint's own `Ref`. One request
  carries one grant, so it makes one membership change. Its `list` answers each member's
  `email` and `lastSignInAt`: IAM records a person's last sign-in to the application when
  its proxy redeems the handoff code (`app_sign_ins`), and answers it only to a holder of
  `members.manage`, as personal data like the address.
- On every other endpoint `on` or `in` a dimension that declares members, or one below it,
  `ctx.members` is a read-only directory of the nearest such dimension, at the value the
  `Ref`'s chain holds: a deal endpoint reads its org's. The artifact records each endpoint's
  reach (`directories`, derived by `directoryReach` and read by `endpointDirectory` of
  `@fabrika/auth-core`). `ctx.members.get(principalId)` answers that member (`principalId`,
  `label`, `disabled`, `affiliation`) or `null`; IAM's `findMember` requires the endpoint's own action, one
  of the dimension's reconciled `lookups`, held on the org itself (a grant on a company does
  not count), so an assignment validates the person it stores without a second action.
  `ctx.members.list()` (with `roles`) exists only where the action is the directory's
  `members.list`, and IAM checks that action live on the directory's value, so a caller who
  holds it only below (on a company) is refused 403. No delegation grant, no email, no
  invitation. `label` is `null` unless the dimension declares `directory: 'labels'` in
  the vocabulary (a user's label spells its address); that declaration is in the contract,
  and adding it widens for closer review. Under it the type is `string`, and the framework
  refuses an IAM answer without a label (`iam_answer_unlabelled`, 500). The approval shows each endpoint that can read
  a directory: the first of an action and its callers widens (for closer review where labels show), and another
  endpoint of the same action and callers is shown as unchanged, naming the approved one.
- **The application's own people.** A vocabulary that declares `members: { manage, list }` (and optionally
  `directory: 'labels'`) has people of its own: every principal holding one of its roles, globally or in a value. An
  `app: true` endpoint whose action is that `members.list` gets `ctx.members.list({ after? })`, a page of at most 100
  `{ principalId, label, email, lastSignInAt, roles: [{ role, scope }], disabled, affiliation }`, and `next`; IAM's
  `listAppMembers` checks the action live, held globally. Labels by the vocabulary's `directory` or to its
  `members.manage`; `email` and `lastSignInAt` only to `members.manage`. A holder of `members.manage`, globally,
  grants and revokes the application's global roles in IAM's console (`appPeople.*` of IAM's administration API),
  within its own actions and audited by IAM; the application builds no role management. Any other endpoint's
  `ctx.members` is unavailable for the application's people, and the approval reads a new `members` or
  `directory` as a widening for closer review.
- `ctx.links.issue(ref, { mount, days })` and `ctx.links.revoke(id)` exist on an endpoint
  that declares `issues: '<mount>'` and whose `Ref` carries the mount's `issuedBy` for its
  dimension. IAM binds the key to the object's whole chain; the answer is
  `{ id, url: '<prefix>/#<key>', expiresAt }`. The issuer, or a holder of `members.manage`
  on the chain, revokes it; the proxy stops serving a token minted from it within 30 s (ADR-0022).
- A cron job that declares `issues: '<mount>'`, with the mount's `issuedBy` and every grant
  among its actions, gets the same `ctx.links`. It issues for
  `await ctx.ref('<issuedBy>', '<dimension>', id)` and asks IAM with its own token; IAM
  admits a job only for the mount the approved schema records with it, and the job revokes
  only links it issued. The job is app-wide for that mount: the link is bound to one object,
  the job is not. A webhook issues nothing. The `url` is a path: the job prepends the
  application's public origin from its own configuration before it e-mails the link.
- **Signing a person out** ([ADR-0104](../decisions/0104-an-endpoint-may-need-a-live-browser-session.md) §6). A mutation
  with `session: 'live'` that declares `signsOut: 'self'` gets `ctx.signOuts.start()`; one that declares
  `signsOut: 'members'`, under the vocabulary's `members.signOut` held `app: true`, gets `start({ principalId })` for a
  person holding a role of the application (404 for anybody else). IAM ends every session of the person in the
  installation and the agents working for them; their own keys stay. `start` records the request in
  `fabrika_sign_outs` with the handler's transaction, waits two seconds for IAM and answers
  `{ requestId, state: 'confirmed', confirmedAt }` or `{ requestId, state: 'pending' }`; a refusal is thrown. A cron job
  that declares `signsOut: 'finish'`, which such a contract must have, gets `ctx.signOuts.finish(requestId)`: the
  same two answers or `{ state: 'refused', reason }` (`not_allowed`, `not_a_member`, `expired` after seven days,
  `unknown_request`). A decided request answers what was decided and ends nothing again, and one asked before a later
  sign-out of the same person answers that one's time. The contract refuses such a job where no mutation starts a
  sign-out. `confirmedAt` is unix seconds by IAM's clock; the proxy may serve a token it holds for up to 30 seconds longer. After a timeout the job
  finds out what IAM did: the request may have been carried out and only its answer lost. On Cloudflare the two seconds
  are spent inside the object's transaction, so the environment waits with the person who clicked.
- **A terminal** ([ADR-0067](../decisions/0067-a-terminal-signs-a-person-in-on-an-application-s-word.md)). A
  vocabulary that declares `terminal: { identify: '/path' }` names its identification page: an absolute path that a
  public SPA mount serves, where IAM sends an enrolled terminal's browser with `?identification=<id>`. Its RPC and
  public procedures get `ctx.terminals`: `inspect(id)` answers the terminal and the expiry, or `null`;
  `assert(id, principalId)` answers `{ ok: true, completionUrl }` (IAM's, with no code), which the page navigates to, or
  `{ ok: false, reason }`
  (`not_found`, `invalid_principal`); `cancel(id)` ends an abandoned one. They ask IAM over the membership transport with
  the request's credential, a public procedure's workload token. IAM refusing the application's own credential is a 500
  (`terminal_refused`), IAM out of reach a 503. The application throttles guesses per terminal and signs the person out
  at `/__fabrika/auth/signout?redirect=<path>`. `boot` refuses such a contract without the transport. The test kit's
  IAM answers as IAM does over the identifications a test opens with `kit.openIdentification({ id, label })` (its `id`
  and the page's `url`), single use and for two minutes, and `kit.identification(id)` tells whether it was asserted, for
  whom, cancelled or expired unused; `options.terminals` replaces it. Elsewhere `ctx.terminals` is
  unavailable. A kit test reaches a terminal-only endpoint as a person on a terminal: `testCaller(grants, { terminal: {
  id, label, ceiling, grants } })`, whose token carries `amr` and `terminal` and the permissions IAM signs there (the
  person's own entries the ceiling keeps, none by default, and the terminal's grants with the source `terminal`).
- **The public intake recipe** (a public page, a public procedure, a cron job, a link mount). A public procedure
  inserts a registration into an application table and answers `{}`; the job claims the registrations, creates the
  records, then delivers each record's
  link. It is the skill's outbox recipe: a run takes bounded batches (50, oldest first) and
  each record is its own work, in its own transactions. A record's failure adds one to its
  `attempts`, keeps a fixed step code in `last_failure`, and the run goes on; a delivery's
  failure also sets `next_attempt_at` one minute ahead, doubled per attempt up to an hour, so
  kicks seconds apart cannot spend its attempts during a short outage. A record that failed
  five times is dead (a registration left in its table, no longer due; a delivery `failed`), and so is a
  delivery whose send `ctx.mail.mayRetry` refuses; it is logged once by id and left to an
  operator, and a resend revives a dead delivery. A failure after the
  attempt ended is the attempt's, never the record's, so each e-mail has its own deadline
  inside the attempt's and a hanging one fails its record. Each registration is claimed
  (`claim`, [Queues and claims](#queues-and-claims)) in a short transaction of its own, and the job removes it and
  inserts the record in one transaction under the version the claim answered, so a row another session
  holds waits for a later run and blocks nothing behind it. A job's statements carry no
  scope fragment (a job is app-wide). IAM and the e-mail do not roll back with a
  transaction, so a delivery keeps four invariants:
  1. **It charges the budget first.** One transaction reserves an e-mail of the recipient's
     daily budget (a counter and a window in the row) before any effect, so a delivery that
     fails after its e-mail left still counts; without one left, the row waits for the next
     window as it is.
  2. **It records each step before the next effect**: revoke a superseded link → record it;
     issue → record the link id and its URL sealed (AES-GCM under the application variable
     `LINK_SEAL_KEY`, never in plain text) (`issued`); e-mail → record `sent` and drop the
     seal. The next run finishes a stopped delivery: a link in state `issued` may have been
     e-mailed, so it is sent again from its seal, never replaced; a link issued but not
     recorded was never e-mailed (its key existed only in the job) and expires with its
     `days`; IAM's `issue` takes no idempotency key, so that window stays. Before the
     e-mail the row is `sending`: a run that finds it so (a crash, a lost answer) sends it
     again only over a transport that deduplicates a key, and otherwise makes it dead,
     because the e-mail may have arrived.
  3. **An effect starts only while the attempt is live**: `ctx.signal.throwIfAborted()`
     before each revoke, issue and e-mail, and `ctx.mail.send` aborts with `ctx.signal`. The
     runner aborts the signal before a replacement attempt starts, and `ctx.links` and
     `ctx.mail` of an ended attempt call nothing, so no effect of a stale attempt follows its
     replacement's.
  4. **The link is the delivery's identity**: the e-mail's key is `intake-link-<link id>`,
     behind the application environment's prefix, and a retry sends the same message under
     it, so an idempotent transport sends one e-mail per link even when its answer or the
     commit after it was lost.

  A resend (a second public procedure, `{ email }`) records a request that marks an unverified record due while its
  budget has an e-mail left; the job revokes the sent link before it issues the next. The recipe's test
  e-mail is an outbox of its own: a mutation (`access: { action: 'mail.test', app: true }`,
  `kicks: ['testMails']`) records a `test_mails` row for the caller's address, and the
  `testMails` job sends it under the same rules. Verification is
  application state: a link mutation sets `verified_at` once under `getForUpdate`, and every
  later call answers the same; the link itself is not single use, and IAM's revocation is
  the stop, which a warm proxy cache honours for at most 270 s (the token's 300 s less the
  30 s refresh skew). `packages/app`'s `intake.test.ts` holds each stop, the replaced
  attempts and the budget, and `packages/iam`'s `visitor-link.test.ts` the recipe against
  the real IAM through the proxy.
- A link mount serves its share SPA at `GET <prefix>/*` with
  `<script src="<prefix>/__fabrika-share.js">` inserted as the document's first script.
  That bootstrap takes the key out of the fragment, removes the fragment with
  `history.replaceState` and keeps the key in a closure that `shareKey()` of
  `@fabrika/app/client` reads. A link procedure admits only a key of its own mount and
  re-reads where the object lies on every request: a key whose chain differs, because
  the note moved, is 404.
- An SPA mount below the root also has a row for its bare prefix, `GET <prefix>` (id `<mount>.prefix`), under the
  mount's own access: the application answers it with a 308 to `<prefix>/`, the query kept. Without it `/admin` would
  be the root SPA's path (`/*`) and open another mount's page.
- `c.spa(prefix, { dir, access: { public: true } })` serves the SPA at `GET <prefix>/*`
  to anyone: the row is the anonymous kind `public-spa`, so the proxy reads no credential,
  forwards no token and never bounces to login. The page reaches only the anonymous endpoints
  (a public procedure); every other call still needs a session. `{ public: true }` takes no other key.
- A revoked link, session or key stops working within 30 s, when the proxy next reads IAM's revocation
  feed. A removed member keeps access until its cached token expires, at most 300 s (ADR-0022 rule 6).

## Public procedures

A procedure that anyone may call declares `access: { public: true }` and the `actions` its handler holds
([ADR-0063](../decisions/0063-a-public-procedure-runs-as-its-own-workload.md)):

```ts
const stats = app.group({}, (r) => ({
	cta: r.mutation({
		input: CtaClick,
		output: Empty,
		access: { public: true },
		actions: ['stats.click'],
		admission: { rate: { perClient: 300, perEndpoint: 300 } },
		limits: { maxBytes: 1024 },
	}).handle(async ({ input, ctx }) => {
		await ctx.db.app('stats.click').cta_clicks.insert({
			campaign: input.campaign,
		})
		return {}
	}),
}))
```

- **Where.** Only a procedure of an RPC mount (`app.group`) may be public. A group whose procedures are all public
  declares no callers (`app.group({}, …)`); a group's `callers` applies to its credentialed procedures. A mount takes
  the callers of its credentialed groups, `[]` when every group is public. The row is the anonymous kind `public`: no
  callers, no requirement, no delegation, and the proxy forwards no credential that arrives on it. A proxy that does
  not know the kind refuses the manifest instead of serving it without the admission rules.
- **Its own workload.** The handler holds what IAM signs for the endpoint's own key, as a job and a webhook do. The
  workload is named by the full endpoint id (`api.stats.cta`), so one group mounted twice is two workloads.
  `schemaFromContract` hands IAM `{ kind: 'public', name, actions }`; IAM refuses a schema in which any role grants a
  public action, so a role change cannot widen it. Control issues one key per public procedure of the approved
  contract and writes it as `FABRIKA_PROCEDURE_<ID>_<8 hex of the id's SHA-256>_KEY`, rotated and revoked like a job
  key. `boot` exchanges it at IAM's workload token path, checks `ptype: 'public'` and the workload name, and keeps the
  token until shortly before it expires. With IAM down and the cached token expired the call is 503. On Cloudflare the
  key is a Worker secret.
- **What the handler gets.** `ctx.principal` is `{ kind: 'public', endpoint }`. `ctx.app('<action>')` and
  `ctx.db.app('<action>')` mint only for a declared action the token carries
  ([The staged kit's data handles](#the-staged-kits-data-handles-ctxdb) says what the handle reaches). `ctx.files` puts
  and opens stored files, `ctx.kick` and `ctx.tokens` exist where `kicks` and `signs` declare them, and `ctx.client`,
  `ctx.url` and `ctx.signal` are there as on every procedure. A public procedure declares no other reach: `sql`,
  `unscoped`, `connect`, `issues`, `binds` and `egress` are refused at build.
- **`ctx.client`** is `{ ip, userAgent }` on every procedure. `ip` is the proxy's `X-Fabrika-Client-Ip` where the
  runtime adapter vouches that the proxy saw the visitor (Cloudflare and the test kit); on Bun, and so on Zerops, it is
  `null`: behind the shared IPv4 the balancer forwards no client address
  ([platform facts](zerops-platform.md#public-access)); a dedicated IPv4 is
  [backlog 05](../backlog/05-bring-up-on-a-real-zerops-account.md).
  `userAgent` is cut at 256 characters. It is information, never a check.
- **The honeypot** is a helper: `if (honeypot(input.website)) return {}` (`@fabrika/app`) answers what a real
  submission answers and does nothing.

**The order of a public request**, with the answer of each refusal:

1. The proxy: the row, the body codec, the origin rule (403).
2. The proxy secret and the endpoint header (403, 503).
3. The in-flight share (503), then every bucket the procedure has, charged before the body is read and kept whatever
   follows (429).
4. The bounded body and the strict input, signed tokens verified as it is parsed (413, 408, 400).
5. The workload token, before the challenge spends a token (503).
6. The challenge (400).
7. The file parts, staged as pending files ([Stored files](#stored-files)), so a refused visitor stores nothing.
8. The handler, the output, the commit and the kicks, in one transaction.

`public-procedure.test.ts`, `public-admission.test.ts` and `public-kick.test.ts` of `packages/app` cover it.

### Admission and limits

Every procedure takes `admission: { origins?, rate?, challenge? }` and `limits: { maxBytes?, timeoutMs? }`. The
artifact records each procedure's effective rules (`procedures[<id>]`), and the approval prints them
([ADR-0050](../decisions/0050-approved-access.md)).

| Bound                       | Default                                                                                    | Ceiling         |
| --------------------------- | ------------------------------------------------------------------------------------------ | --------------- |
| `limits.maxBytes`, no files | 64 KiB                                                                                     | 1 MiB           |
| `limits.maxBytes`, files    | 64 KiB + each file field's count × its kind's `maxBytes`                                   | 48 MiB          |
| the body's deadline         | `max(30 s, maxBytes at 16 KiB/s)`: a 10 MiB body gets about 11 min (408 past it)           | —               |
| `limits.timeoutMs`          | 10 s, counted from the last body byte                                                      | 60 s            |
| files per request           | each field's `.max(n)` together                                                            | 20              |
| `admission.rate`            | public mutation: `perClient` 10 and `perEndpoint` 100 a minute; anything else: no bucket   | 10 000 a minute |
| `rate.bytesPerHour`         | required with a public file field                                                          | 64 GiB          |
| public in-flight share      | a quarter of `FABRIKA_APP_DATABASE_CONNECTIONS` (10 by default), for all public procedures | —               |

- **Buckets.** `perClient` counts by the client address and exists on public procedures; `perCaller` counts by the
  verified principal and exists on credentialed and link procedures; `perEndpoint` counts every call. A declared `rate`
  merges into the default, and `null` turns a default bucket off. Each bucket is a counter per database minute in the
  framework's `fabrika_form_admissions`, shared by every instance, and taken with its own statement before the body is
  read. A bucket is a database write, so a public query has none unless it declares one. An IPv6 client counts by its
  /64, and a request without the address header shares one `unknown` client; on Zerops that is every request until
  backlog 05, so there `perClient` counts one client and the approval says so.
- **`bytesPerHour`** is charged the body's declared `Content-Length`, at most the body limit, or the body limit without
  one, before the body is read (`fabrika_form_bytes`, 429 once it no longer fits). A browser declares the length of a
  string, a form or a `Blob` body, so an honest request is charged what it sends; a body streamed without a length
  (chunked) is charged the whole limit. The test kit's `fetch` declares the length of such a body too, and leaves a
  `ReadableStream` body without one.
- **The challenge**, on a public procedure only, by provider. The input carries the widget's token as the string field
  `challengeToken`. `action` is the widget's action, at most 32 letters, digits, `_` and `-` (what Turnstile admits,
  and a path segment); by default the endpoint id with `_` for `.`, and the build refuses a default longer than that
  and an action two procedures share. The artifact records the effective one. A passed token is recorded under the
  action in `fabrika_form_challenges` as long as it could pass again, so a second use is a replay whatever the provider
  answers.
- **ALTCHA**: `challenge: { provider: 'altcha', secret: '<VARIABLE>', action?, cost?, maxAgeMs? }`. The application
  issues and verifies it itself, with the HMAC key the variable holds, and asks no one. The build adds a row of its own
  (source `challenge`, id `<endpoint>.challenge`): `GET /__fabrika/challenge/<action>`, anonymous, from the procedure's
  `crossOrigin`, no body, with buckets of its own (`CHALLENGE_ISSUE_RATE`: 30 per client and 600 a minute, each at
  least twice the procedure's; where the procedure turned one off, the issuer keeps its own, since every issue costs a
  derivation), under the reserved prefix
  `/__fabrika/challenge`, so a path below it no row serves is 404; the artifact refuses a challenge without exactly
  that row. It answers a fresh PBKDF2/SHA-256 challenge signed over its parameters: `cost` iterations per attempt
  (5000 by default, 1000 to 18 000), a counter drawn from 1 to 10 000 that the browser counts up to (from 1, so no
  solver can skip attempts the widget makes), the action and the request's host, and an expiry `maxAgeMs` away (ten
  minutes by default, a minute to an hour). The build refuses a `cost` whose worst draw a slow phone (2 million
  iterations a second over its workers) would not solve within the widget's 90 s or half of `maxAgeMs`
  (`altchaSolvable`). `boot` refuses a key under 32 characters: every challenge publishes a signature made with it. The server knows the attempt that solves it and signs that attempt's key
  with a second key derived from the variable, so verifying is two HMACs and no proof of work. A payload of another
  shape (the widget's `test` mode, a server-signed one), another host or action, an expired or forged one is 400
  `challenge_failed`; nothing is 503, since nothing remote can be down. The replay record keys on the challenge's
  signature, not the token, so a solution re-encoded as other JSON is the same replay. The test kit and
  `fabrika app dev` issue the cheapest challenge (`MINIMAL_CHALLENGE_WORK`, `BootOptions.challengeWork`) and verify it
  as production does; `kit.solveChallenge(api.<procedure>)` fetches one through the kit's proxy and solves it. The page
  fetches it from `challengeUrl(api.<procedure>)` of `@fabrika/app/client`, and `@fabrika/ui/challenge` renders the
  widget, bundled with the page. Its workers start from `blob:` URLs, so the CSP gains `worker-src 'self' blob:`
  (`csp.workerSrc`, which only the build writes) and no origin.
- **Turnstile**: `challenge: { provider: 'turnstile', secret: '<VARIABLE>', siteKey?: '<VARIABLE>', action? }`.
  Turnstile's siteverify
  checks it (5 s, a 16 KiB answer, the request's host, the procedure's `action`, a token at most
  300 s old), and the token's digest is the replay record. A failed or replayed
  token is 400 `challenge_failed`, an unreachable provider or a refused secret 503. Only `fabrika app dev` admits one
  token again (`BootOptions.repeatableChallengeToken`), the one Turnstile's always-passing test widget hands out. The
  secret is the application variable the contract names; without it the application does not boot. Every SPA mount
  serves the site key in its browser config ([Browser error reporting](#browser-error-reporting)), and Turnstile's
  origin joins `script-src` and `frame-src`.
- **A public file field** requires `bytesPerHour`, a challenge and scanning file kinds.
- **`origins`** is `'same-origin'` by default. `'listed'` admits the origins the environment lists
  ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md) "Cross-origin endpoints"): on a credentialed
  procedure with a `px_` key only, never a session. `'any'` admits every origin, on a public procedure only. The row
  records it as `crossOrigin: 'environment'` or `'any'`.

### The HTTP shape

`http: { method?, query?, body?, cache?, path? }` describes the wire independently of the output:

| Field    | Rule                                                                                                                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method` | `POST` by default. A query may declare `GET`, and is `GET` by default when its output is a file or it declares `cache`. A mutation is `GET` only when it is public and its input holds a required `signedToken`; it then answers `redirect()` or a schema, never a file. An export is always `POST`. |
| `query`  | a `POST` only: a flat schema of URL parameters, handed to the handler as `query` beside the body's `input`.                                                                                                                                                                                          |
| `body`   | `json` by default; `multipart/form-data` when the input has a file field; `urlencoded` for flat scalar fields without files.                                                                                                                                                                         |
| `cache`  | a public `GET` query only: `{ maxAgeSeconds }` (1 s to a year) or `'immutable'` (a year, for an input that names a value that never changes, such as a file id).                                                                                                                                     |
| `path`   | a public procedure only: a literal path of its own (`'/register'`) instead of `<prefix>/<dotted.path>`, for a caller on another origin or a published URL. Not under `/__fabrika`, and not equal to or under any mount's prefix or path but the root SPA's. The endpoint id stays the procedure's.   |

- **URL parameters.** A `GET` input and a `query` are flat scalar fields in their canonical spelling (a number as
  `String(n)`, `true`/`false`, `null`). A name sent twice and an unknown name are refused (400); a URL over 8192
  characters is 414.
- **`cache`.** A successful (200) answer gets `Cache-Control: public, max-age=<n>`, or `public, max-age=31536000,
  immutable`, in place of `no-store`; an error or a redirect keeps `no-store`. The framework, the Cloudflare proxy
  Worker and Caddy apply it from the row (`@fabrika/proxy-core/headers`). Every other answer is `no-store`.
- **`redirect({ origins? })`** is an output: the handler returns `{ to }`, and the framework answers 303 after a `POST`
  and 302 after a `GET`. A target is a path of the application's own origin, a URL of an origin `origins` lists, or an
  `http(s)` URL a verified signed token of this request carries. Any other target is a 500 and a log line, never an
  open redirect, and the transaction rolls back. A request whose `Accept` names JSON and not HTML (the typed client's)
  gets `200 { result: { to } }` instead, and the caller decides whether to navigate.
- **A `GET` mutation** changes state on a navigation, which a link scanner may trigger; the approval says so. A session
  mutation is never `GET`: a top-level navigation carries the session cookie.
- **Browser admission.** The proxy enforces it per row ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)):
  a session request that is not a `GET` needs `Sec-Fetch-Site: same-origin`; a session `GET` reaches a query only; a
  bearer from another origin needs the row's `'listed'` origins and its preflight; a public `multipart/form-data` or
  `urlencoded` body (no preflight) needs an `Origin` of the application itself or one its row admits, where a request
  without `Origin` passes and `Origin: null` does not. A public `GET` mutation is admitted by the application: a valid
  signed token in its input.

## Kicks

A mutation (of an RPC, link or public procedure), a webhook or a cron job declares `kicks: ['<job>']` and calls
`ctx.kick('<job>')` ([ADR-0060](../decisions/0060-a-handler-kicks-a-declared-job-after-its-commit.md)).

- `ctx.kick` is request-bound and accepts only the declared names. A kick carries no payload: the row it looks at is
  the only record of the work.
- **Every kick is a durable wake.** It writes a `kick` row of `fabrika_wakes` in the site's transaction, before the
  answer, so it commits and rolls back with the writes it follows. A kick without a time is due now by the database's
  clock, the one leases are taken by. A thrown handler, a refused output, a cancelled
  request and a failed commit kick nothing. A job's kick wakes are written after its attempt succeeded, before its
  finish.
- Kicks without a time are deduplicated per job and sent after the output validated and the transaction committed. A
  procedure without a transaction kicks once its answer is built. A job's kicks are sent after its lease is released.
- **`ctx.kick(job, { at })` is a kick for later.** It writes only the wake, due at `at`, and starts nothing now.
  Wakes of one job due in the same second merge into one at the earliest. An `at` that is not a valid `Date` is
  refused `invalid_argument`. The scheduler runs the job when the wake comes due: the object's alarm on Cloudflare, the
  serving process's wake timer on Bun.
- The serving process starts one run in the background (`waitUntil` where the runtime has one, detached otherwise)
  under the job's own key, never the request's. A kick waits for no lock, so it never holds a connection requests
  need: when it cannot take the lease at once it sets the shared flag `fabrika_job_kicks.pending`, and the run holding
  the lease runs the job once more after it succeeded. Every run clears the flag when it starts, so at most one run is
  active and one is pending whatever the number of kicks and instances; after a failed run the flag waits for the
  schedule.
- **On Bun the serving process keeps one timer to the next wake** (`WakeTimer`). A write of this process lowers it in
  the write's transaction, by the delay to the next wake on the database's clock; the 60 s job check refreshes it,
  which is when it finds a wake another container wrote. When it fires it reaps crashed holders and kicks each job with
  a due wake through the kick path, so the lease admits one run across containers. A wake already due when the timer
  is armed is looked at 1 s later, because its own kick is under way. A wake the timer was lowered for but a refresh
  cannot see yet (its write still committing) is looked for again after 1, 2, 4 and 8 s, within 15 s. A stopping
  server waits for the refresh under way before it drains the timer's kicks. On both runtimes the scheduler skips a
  job whose lease holder owns every due wake: that run consumes them. The crontab still runs the schedule.
- **Where no crontab runs, the serving process keeps the schedule** (ADR-0080). A provider whose containers run no
  crontab writes `FABRIKA_JOBS_SCHEDULE=process` and `FABRIKA_JOBS_SCHEDULE_GENERATION`, a lowercase UUID that rises
  with every deploy of the environment; without them nothing changes, and any other value stops the boot
  (`jobScheduleOf`). Each refresh of the timer first runs `JobWakes.keepSchedule`, one transaction under the row of
  `fabrika_job_schedule`: it raises the stored generation, with the cron keys its deploy declares, and for the stored
  generation only reconciles the cron wakes against the declared jobs and adds each job's missing next fire, the
  framework's own jobs included. A process of an older generation (the old revision of a rolling update) writes none
  of it; the process of the stored one then reaps a crashed holder of any job. Every process takes the lease of each
  job with a due wake and runs it with durable retries, as the alarm does, but only when the lease owns a due wake: a
  lease taken while another write held the wake's row, or after another replica already ran the fire, is released
  without recording a run (`JobLeases.release`). It never sets the pending flag: a replica's lease may still be
  committing, so a flag set then would run the winner twice for one fire. A due wake the holder does not own stays
  due, and the holder's finish lowers its own timer to it. A finish writes its job's next fire only under a key the
  stored schedule declares (`nextCron.scheduled`). The timer, and what a write projects, count only the wakes of jobs
  the process declares. On SIGTERM those runs stop with the process's kicks and keep their wakes
  (`process-schedule.test.ts`). The serving process also checks the jobs every 60 s when the contract has no `c.cron`
  but framework jobs.
- The wake is the recovery path: a kicked run that dies before its finish leaves its wake, and the scheduler runs the
  job again once the lease expired; the schedule stays a second one. A run that fails past its inline retries consumes
  the wakes it owned, so a failing job does not loop (`public-kick.test.ts`, `mutation-kick.test.ts`). On SIGTERM a Bun
  server first aborts the kicked runs in flight: a stopped run frees its lease as failed with the code `stopped`, logs
  that its schedule runs it again, and reports nothing to Operations. It then stops accepting requests and waits at
  most 10 s for the rest of its background work before it closes the database.
- The build and the checker refuse `kicks` on a query, a read-only site and an export, a name that is no cron job of
  the contract, and a cycle of kick edges between jobs. The artifact records the edges as
  `declared[<site>].kicks`, absent unless declared. The approval shows a new edge; from a public procedure it widens
  with closer review, because anyone who calls it then decides when the job runs.

## An open page that keeps up

A contract with `realtime: true` in its vocabulary gives the pages of its signed-in SPAs a live connection
([ADR-0105](../decisions/0105-an-open-page-learns-of-a-change-over-a-live-connection.md)). It adds two rows under
`/__fabrika/live`, decided by the proxy as every other row, and one key per environment, which Control keeps. A contract
without it compiles to the artifact and the digest it had, and its sites have no `ctx.live`.

The connection says that something changed, never what. It ends within 70 s of the session it lives on, and at once with
`ctx.live.close(person, { connection }?)`, which every site that writes has and which takes effect with the commit:

- It ends what the proxy admitted up to the commit, and nothing the person opened later, however late or often the hub is
  told. Two machines tell the two times, so the 5 s after the commit count as before it: whoever may still come in gets a
  connection again after that.
- After the end of a connection or of what it was granted, the page hears at most that something changed, from a message
  the hub began to handle before that end. After a `close` it hears nothing more.
- The answer waits for it, for two seconds at most, and nobody hears of what the site changed before that.
- When the hub cannot be told, the write stands, the log says `live_publish_failed`, and the 70 s apply. Nobody is told of
  any change until the hub took the end, which every later write and renewal tries again; the pages refresh as their grants
  run out. For a single connection the log says `live_close_failed` and nobody tries again. The 70 s apply too when the
  clock of the process that closes is too far behind the hub's. When it is far ahead, the person gets no connection until
  then. The log says `live_clocks_apart` for a clock, also the proxy's, that is more than 30 s off.
- A person holds at most 20 connections in one hub. One more closes the one the proxy admitted first.

On Bun with Postgres the processes of an environment tell each other over one database client each, which holds two of the
process's connections. While a process does not hear the others it serves no live connection and says why once:
`live_line_down`, or `live_line_stuck` when its client could not be closed and it therefore opens no other. Its pages
refresh by the clock until then. All of them hear of ends and changes in one order, so nothing told after an end reaches
the person. A change whose look for ends began before the end was committed may still be on its way to another process when
the answer is given.

### What is written down of a change

With `realtime`, triggers write what changed into `fabrika_live_changes`, whoever the writer is
([ADR-0106](../decisions/0106-a-change-is-told-only-to-whoever-reads-all-of-it.md)). They are worked out of the table
policies (`tables.*.live` in the contract's artifact), so an application declares nothing. A row there is a transaction
and a _topic_, such as `notes@project/o1/p1`: something of `notes` in that project changed.

- A topic carries what one right reads. The rows of an action with a condition, the rows a relation narrows and the columns
  with a read action of their own have topics of their own names, so a change that only some readers may see is not told
  to the others.
- `live` of a table's policy: `{ ignore: ['<column>'] }` for columns whose change is no news,
  `{ person: '<column>' }` for rows that concern one person, `false` for a table nobody hears of,
  `{ published: { when: { … }, columns: ['<column>'] } }` for what the application shows of the table to people who may
  not read it, and `{ readers: ['<relation>'] }` for rows that an access view lists.
- For `readers` the trigger marks the row, `notes%member=<nodes>/<key>`, and the view is asked who reads it once the transaction is
  committed, so a slow or failing view holds up no write. Where a transaction marked more than 100 rows for one view or
  wrote 1,000 topics, or the view answers with more than 1,000 pairs of a row and a reader, none of them is told and
  their pages ask by the clock.
- The triggers follow the contract, not the migrations: `fabrika db migrate` and the deploy of a Postgres environment on
  Cloudflare put them in place after the last migration, and a Durable Object when it boots. The log then says
  `live triggers brought to the contract: <tables>`, and nothing where nothing differed. The object names
  under `fabrika_live_` are theirs. Another trigger or trigger function found there is dropped and named in the log; a
  table, a view or anything else stops the deploy with `live_triggers_foreign`. A test kit puts them in place in the
  database `testDatabase` opened, before its first call.
- What nobody told within 5 s, because the process died or the hub was away, the next write or renewal of any process
  tells. After ten minutes it is deleted, whether or not anything can be told, but for whose access ended.
- The views of `readers` are asked by one round at a time in a process, after the rest was told and for two seconds each at
  most. A view that fails or takes longer is not asked again: the log says `live_readers_failed`, and its readers' pages
  find out by the clock.
- **A deploy that migrates, or changes a trigger, closes every live connection.** Nobody knows whose access a migration took
  away, so everybody's grants end with it. The pages keep what they show, connect again after 5 to 8 s and read. The release
  that still serves tells of no change from then on, and its pages refresh by the clock until they load the next one. After
  a rollback the same happens in the other direction.
- **Restored a Postgres database yourself? Write down that everybody's access ended**, before the application serves again:
  `INSERT INTO fabrika_live_changes (tx, topic) VALUES (pg_current_xact_id(), '-*')`, in the application's schema. The rows
  are of another time and no trigger says so, while a hub that went on running remembers the time before. Without it a page
  may hear, for up to five minutes, that something changed where its person may no longer look. A restore or an import on
  Cloudflare's SQLite writes it itself when the object opens.
- **An application tells of a change only while the triggers in its database are those of its own deploy.** On Cloudflare
  with Postgres the deploy names them in `FABRIKA_LIVE_TRIGGERS`, elsewhere the application puts them in place itself. When
  others have stood for ten minutes, the log says `live_triggers_not_ours`, and Operations gets a `LiveTriggersNotOurs`
  issue, once an hour from each process. Writes work, and the pages refresh by the clock. The reason is in the message and
  in the tag `why`:
  - `none`: no deploy put any there. Deploy again with a platform that knows `realtime`.
  - `unfinished`: the last deploy took them away and put none back. Either it failed, and its log says where: deploy again.
    Or it went back to a version whose triggers the tables no longer fit, and its log says
    `no live triggers, since a later release changed what they read`: that lasts until a version that fits them is deployed.
  - `other`: they are of another deploy. An old process is left, or the last deploy ended before it started the new version.
  - `form`: the platform and the application are of releases that write changes down differently. Update the older one.
- A migration writes no change down, and one that drops or retypes a column so that a trigger could not run drops the table's
  live triggers with it. They are back after the last migration. What is written in between is told to nobody.
- The triggers run with the rights of whoever writes; only for rows that a foreign key deletes or changes in its turn they
  run as the owner of the table, since Postgres 18. `permission denied for table fabrika_live_changes` on a write means a
  role made by hand that holds a right to a live table alone; it needs `GRANT SELECT, INSERT ON fabrika_live_changes` as
  well. With it the role sees the names of the rows that others changed, may tell of a change or of an end of somebody's
  access that was none, whose page then connects once more, and may keep its own writes from being told
  (`fabrika.live_off`). The runtime role has both grants and could do all of that before.
- A deploy that would leave a live table without triggers fails before it changes any: with `live_triggers_missing`, which
  names what the database lacks, usually a column that a migration dropped and the policy still reads, or with
  `live_triggers_unfit`, where a condition of the policy compares a column with what its type does not take. Only after a
  rollback, when the database is ahead of the release, is the table left without them, and the log says
  `no live triggers, since a later release changed what they read`.
- A release whose contract is missing or does not read is not migrated over a database that has live triggers (`live_triggers_unread`):
  nothing would say which ones to leave.

### What an answer says of its own freshness

The answer of a query brings its page a grant to hear of changes, beside `result`: `{ result, live }`. Only a person's
request that carries `Fabrika-Connection` gets it, with the name of its page's connection or `-` before there is one. Any
other answer is what it is without `realtime`, to the byte, and so are an error, a file, and the answers of a mutation, an
agent, a share link and an export.

| `live`  | What it says                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------- |
| `grant` | Goes into a `sub` or a `resume` frame as it is. It names no table, no id and no reason                   |
| `for`   | How long it holds, in milliseconds from now: five minutes at most, and no longer than the person's token |
| `ends`  | What the page shows is the person's only until then: drop it, and then ask again                         |
| `poll`  | Not every change is told: ask by the clock as well. Without a `grant` the clock is all there is          |

- The tables come from what the query read through its own handles, and which of their changes may be told from the
  capability it read by. An endpoint declares `live` only for what the handles do not see:
  `live: { reads: ['notes', 'notes.published'] }` beside `ctx.sql`, a view or a service, and `live: false` for a page that
  the clock is enough for. A query that people call and that declares `sql` says one of the two, or the application does not
  start (`live_reads_missing`). `reads` widens nothing: the capability still says which rows of `notes` are told. It settles
  the tables it names, a view and a service: an unscoped read of another table is asked by the clock, and so are another
  application (`connect`), an address outside (`egress`) and a file that waits for its scan. An endpoint
  with `ctx.caller` reads that row too: from a view, or from a table that says `live: false`, it is asked by the clock,
  unless `live.reads` names the tables. One that asks IAM for members is asked by the clock whatever it declares.
- `ctx.live.until(date)` ends the answer at a time the query knows. `ctx.live.nodes('project', ids)` narrows it to the
  nodes it read, those of every call together; one the caller reads nothing at has the page ask by the clock, whether there
  is such a node or not. A person from outside, to whom a query without a target shows
  `<table>.published`, is told of these alone, or of those their capability names.
- An answer is granted 500 topics at most. Thirty projects over five tables are some 180. A person who reaches more than 500
  nodes, or an answer of more topics, hears only of access gained, and the page asks by the clock. Five minutes, the
  person's token, the end of a relation it took to ask (`confers.expires`) and `ctx.live.until` end it.
- **A query that is not live all the way** is asked by the clock too. The test kit prints each one with the table and the
  reason, once for a run, and keeps them in `kit.live.polls`. One that reads at too many places fails there with
  `live_scope_too_wide`.
- **Of a change of many rows the page of one hears through all of them:** where a transaction changed more than 200 tasks of
  a project, each of them is told as `tasks@task/<org>/<project>/~`, which is granted to whoever may read all tasks there
  (`LIVE_MANY`, `manyOf` of `@fabrika/db`). The page of somebody who may read a single one reads when its grant ends. One
  transaction tells 10,000 topics at most (`LIVE_MOST`), and what lies deepest is left out first.
- The question what may be told is asked after the query's transaction, and never fails the query: the log says
  `live_answer_failed`, and the page asks by the clock. It may take two seconds, and after one that took longer nobody asks
  for five. So the page does without a grant while the triggers in the database are not
  this release's, or were put there while the query ran.

### In the page

`<prefix>/__fabrika-config.json` of such a mount carries `live`: `"socket"` where the environment runs a hub, `"poll"`
where it does not (AWS, Azure, Google Cloud, a database with too few connections, an older deploy). `FabrikaProvider`
(`src/client/live.ts`) then:

- reads what nobody would tell it of again every 15 s while it is visible, and at once when it becomes visible or the
  network returns: every query without a connection, and with one those whose answer says `poll` or whose grant is about to
  end. A view changes only when the answer does;
- with `"socket"`, shows the hub the grant of each answer and reads a query again when one of its topics changed
  (`src/client/live-reads.ts`): within 0.1 s, one query at most once a second, and once more where the change came while a
  request was under way. What the page changed itself comes back marked with its own connection; it reads nothing for it
  that the store read after the write anyway. An answer that says `ends` is dropped at that time, and until a new one is there in full, that
  end counts. So it does for data that `keepPrevious` leaves on the screen;
- with `"socket"`, holds one connection. The hub asks it to renew, and the page answers with a request to the proxy.
  Refused, it drops everything it read and asks again, which offers the sign-in. Closed by the application, it does the
  same and connects again after the 5 s above. A connection that fails is tried again within 3 s, then after about 5, 15,
  30 and 60 s. Once it is back the page shows its grants again, and the hub says what changed since each was read; a person
  from outside is not told that something did, so their page reads. A WebSocket that a network blocks leaves the page with the clock;
- reads the caller document (`<prefix>/__fabrika-me.json`) again when a connection or the person comes back, and before
  each round of the clock while there is no connection. Is it another person's, everything the page read goes before
  anything of theirs is shown. A page that looks at an open connection hears it from the renewal. A grant names its person
  too, so an answer to another one than the answers before empties the page by itself. That is never a check: the page only
  drops by it. Without a connection there are no grants, so what a page asks for between two rounds, or while the caller
  document does not answer, may stand beside what the person before read, for 15 s or until it answers. The document has no
  id: a person is their mailbox and name, and who is renamed reads everything anew;
- answers `useLiveStatus()`: the state, `syncedAt` (what the page shows is no older), whether a newer release is deployed,
  and the connection's id.

An application whose page keeps what it read in a store of its own starts the same with `connectLive` of
`@fabrika/app/client` (`src/client/connect-live.ts`), without React:

```ts
const live = connectLive({
	spa: '/', // the prefix of the mount
	refresh: async (again, due) =>
		await store.readAgain({ alsoUnauthenticated: again, only: due }),
	wipe: () => store.dropAll(),
	drop: (key) => store.drop(key), // one answer that is over; without it such an end wipes everything
})
const list = await api.tasks.list(input, live.reading('tasks')) // any name the store gives what it shows
await api.tasks.close({ id }, live.writing())
live.status // { state, syncedAt, newVersion, connection }: another object whenever something changed
const unsubscribe = live.subscribe(() => render(live.status))
live.stop()
```

`refresh` reads again what the page shows, of it only the keys for which `due(key)` is true, and answers whether all of it
was answered; a rejection counts as not. A query without `reading` is read by the clock. `live.reading(key, { more: true })`
is for the next page of a list under one key. `drop(key)` drops one answer that ended and asks for it again. `wipe`
drops everything the page read, because the person may read none of it any more, and asks again for what it shows; the
store must also drop the answer to a request it sent before. A round of `refresh` that takes longer than a minute does
not hold back the next one, so an older answer may come after a newer one, and the store must keep the newer. The rows
it hands to a form may change while somebody types: the form keeps its text and saves over the version it began with.
What `wipe` throws is reported as an uncaught error, and the connection goes on. A page that has a `FabrikaProvider` too
gives it `live={false}`, or it holds two connections.

## Repeated requests

A mutation whose request carries `Idempotency-Key` is answered from a receipt when it is repeated
([ADR-0078](../decisions/0078-a-repeated-request-is-answered-from-its-receipt.md); `implement/receipts.ts`,
`@fabrika/db`'s `request-receipts.ts`).

- **The key** is 1–128 characters of `A–Z a–z 0–9 . _ ~ : -`, bare or quoted; anything else is a 400
  `request_key_invalid`. The typed client sends it from `api.x(input, { requestKey })`.
- **Where.** A credentialed staged-kit mutation that answers JSON, with the data layer bound. A query, an export, a
  procedure that answers a file, an attachment or a redirect, a procedure without a site, a public procedure and a
  `creates` procedure (it creates its scope at IAM in its access form) refuse the header with a 400
  `request_key_not_accepted`, before the body is read.
- **When.** After the proxy, the token, the requirement, admission, the caller's row and the access form, inside the invocation's
  transaction and before the handler. A caller any of them refuses gets the refusal, never a stored answer.
- **The identity** is the principal (`sub`) and the key; the receipt records the endpoint id and the SHA-256 of the
  canonical input and `query` (keys sorted, every value tagged by kind; a file is its kind, name, type, size and the
  digest its upload computed). Another endpoint or another identity under the key is a 409 `request_key_reused`.
- **A match** is answered `200 { result }` from the stored JSON without running the handler: nothing is written, no
  kick is recorded, and the files the request uploaded are released. The stored output is run through the current
  output schema first, not projected again; one it refuses or would change is a 409 `request_replay_incompatible`.
- **No receipt**: the handler runs, and the validated output is recorded in `fabrika_request_receipts` in the
  invocation's transaction, before the commit. A thrown handler, a refused output, a cancelled request and a failed
  commit leave none. An output over 64 KiB of JSON fails the request (500, `request_receipt_too_large`). On Postgres
  the receipt read first takes a transaction lock on the principal and key, so a concurrent copy waits and then reads
  the receipt; a receipt that still appears at the insert is a 409 `request_key_concurrent`.
- **Retention.** Each receipt write deletes up to 32 receipts older than 7 days; a receipt that still exists answers.
- `request-receipts.test.ts` (`@fabrika/app`) holds each rule with its negative control; the `@fabrika/db` test of the
  same name runs the statements on both dialects.

## MCP tools

A procedure of a group that admits `agent` may declare that it is a tool of an MCP client
([ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md)). The contract holds and checks the
declaration, the approval shows it, and the proxy serves the tools of an environment that was told to.

```ts
get: r.query({
	input: z.strictObject({ task: TaskId }),
	output: z.strictObject({
		id: TaskId,
		brief: untrusted(z.string().max(4000), 'email'),
	}),
	access: { action: 'work.read', on: 'task', from: 'task' },
	mcp: {
		name: 'get_task',
		description: 'Reads one task: its brief and its state.',
	},
})
```

- **`mcp`** holds the tool's `name` (3 to 64 lowercase letters, digits and `_`, a letter first, unique in the
  application) and its `description` (1 to 1,024 characters, a line break allowed), which the model reads. Neither it nor
  the names, values and checks of the input and the output hold an invisible character. A mutation also takes `destructive` (`true` without it) and `idempotent` (`false` without it); that a
  query only reads follows from its kind.
- **What is no tool.** The build refuses `mcp`, naming the procedure, on a group without `agent`, a public procedure, a
  link, an export and `defineContract`; on a procedure that takes or answers a file, answers an attachment or a redirect,
  takes a urlencoded body or reads `http.query`; on a query that declares `issues`; on one whose input is no object or has a
  field `idempotency_key`; on a `GET` with a field that takes a value its URL gives back as another one, `null` of
  `z.string().nullable()` for one; and on a
  mutation whose output holds an `untrusted()` text or a `.default()`. It refuses a second tool of a name, a 65th tool, more than 256 KiB of
  definitions, and an endpoint of the application that serves `/mcp` in any letter case. The page of the root SPA does not count: it answers
  what nothing else claims.
- **`untrusted(schema, source)`**, from `@fabrika/app/schema`, marks a text somebody outside wrote: `'email'`, `'call'`, `'chat'`, `'form'`, `'file'` or
  `'web'`. It takes a `z.string()` or a string format of either `z`, and goes around each text, inside a list, an optional
  value or a union. Write the checks inside it, `untrusted(z.string().max(200), 'email')`: the checker refuses a check after
  the call, except on a const that holds the marked text (`Chat.max(200)`), where the mark stays. It changes no answer of the API, no shape and no export's
  description. In a tool's result the text is `{ "untrusted": "email", "text": "…" }`, and the output schema says so under
  `x-fabrika-untrusted`. Two options of a union that mark one place differently are labelled `mixed`, and a plain text of
  one option is labelled where another option marks one; a record's mark covers each field of the other options.
- **The artifact** holds the tools under `mcpTools`, by endpoint id: name, description, hints and the marks of the output.
  It is absent without a tool, so every other contract keeps its digest. `mcpToolDefinitions` (`@fabrika/auth-core`)
  derives what a client reads. The input schema checks structure, an enum, a number's range and a text's longest length; a
  format, a pattern, a shortest length over 1 and a fractional step stand in the field's `description`, because clients
  check them by other rules than the application, which checks them all. The output schema states structure only. An
  answer that is no object stands under `result`. `idempotency_key` is offered where the application answers a repeat from
  its receipt ([Repeated requests](#repeated-requests)); not where the answer may hold a list with an element left out or a
  URL in a union.
- **Where they are served.** An environment serves its tools once a person signed in to the console says so on the
  application's Access page: `apps.environments.setMcp` with `access.approve` for the whole installation, `off` or `cli` (the
  agents people approve for the command line), `app.env.mcp` in the audit log. No key, agent or approver of one application
  sets it, and a deploy keeps it. Off is the default, and `/mcp` of an application that declares a tool then answers 404, to
  a valid token too. Behind a namespace proxy the change republishes it; on Cloudflare a deploy started after
  it carries it ([deployment namespaces](deployment-namespaces.md)). The proxies of AWS, Azure and GCP serve no tools yet, and
  turning them on there is a 409. A local run (`composeLocalApplication`, `testKit`) always serves them.
- **A call.** `POST /mcp` of the application's host is stateless Streamable HTTP in protocol versions `2025-11-25` and
  `2026-07-28`, one JSON-RPC message in a request, with an agent's token as the bearer. The proxy answers it. A tool's
  call becomes an ordinary request for its procedure and passes the decision every request passes, so the list shows what
  the grant could call and the application checks the input. The application receives what the same request sent directly
  would carry, plus `X-Fabrika-Via: mcp`, which a group that lists `agent` reads as `ctx.via` (`'mcp'` or `'http'`).
- **A client** connects with `fabrika agent mcp <origin>`, a stdio server that relays to `/mcp` with the grant
  `fabrika agent login` asked for ([the CLI](cli-device-grant.md#with-the-cli)), or sends the bearer itself.
- **The key of a repeat.** The proxy takes `idempotency_key` out of the input and sends `Idempotency-Key: mcp-<digest>` of
  the grant, the tool and the key. A request that comes no other way than before keeps the key it sent.
- **What a call answers.** The answer as `structuredContent` and the same JSON as text. A tool that does not exist and one
  outside the grant are both `-32602`, `unknown tool`, and a grant that is no longer valid is a 401 whatever the name. A 4xx of the application is a result with `isError`: its error's
  type and message, or the fields its input schema refused and what is wrong with each by the schema's code, never its
  message: one the application wrote may repeat the refused value. A 5xx, a redirect or no answer is `unavailable`, and a
  mutation's says that the change may have been made. A procedure that answered nothing (an optional output) is a result
  without a `result`. A refused credential is an HTTP 401 with the challenge, as on every other path.
- **Limits.** The input of a call holds at most 256 KiB, its result 1 MiB with the labels counted, and a call waits 120 s; past
  either size the tool's error says to ask for less. A message over 1 MiB is a 413. A grant sends at most 120 requests
  and 30 mutations a minute, counted in the memory of each proxy instance, so a proxy of several instances lets more
  through; over it the answer is a 429 with `Retry-After`.
- **The proxy's log.** A refused call is a `deny` line as the same request sent directly is, with the method and path of the
  procedure, the tool, the grant and the reason, which the client is not told. A 429 is a line of its own.
- **In a test**, `kit.fetch` of `/mcp` with the token of `kit.agentGrant` is answered by the same service.
- **An action an agent holds only by name**: `'finance.read': { label: 'Read finances', consent: 'explicit' }` in the
  vocabulary, beside `held: 'relation'` or without it. A person's grant to an agent, or to another OAuth client, holds it
  only when the grant names it: `read` alone does not, and neither does a pattern of a client's scope (`finance.*`, `*`).
  Its tools and endpoints are then outside the grant. The person holds the action as before. IAM applies the rule at every
  exchange, to grants given before the mark too. A grant given without the action does not get it when the mark goes. `kit.agentGrant` and the approval follow it: asking for the name narrows
  and no longer asking widens (`action.consent`). The build refuses the mark on an action longer than an agent's grant can
  name (193 characters).
- **The approval** shows a new tool as a widening with its whole description, the names and texts of its input and the
  origins and services it calls, a changed one as a line that widens nothing, and a removed one as a narrowing. A new tool
  and a changed one belong to the category `off-road`, so a protected environment waits for them by default.

## Webhooks

```ts
export const stripe = app.webhook('/hooks/stripe', {
	scheme: 'stripe',
	boundTo: 'app',
	actions: ['billing.record'],
	input: StripeEvent,
}).handle(({ input, ctx }) =>
	ctx.db.app('billing.record').payments.insert(
		{ stripe_id: input.data.object.id, state: input.type },
		{ onConflict: { columns: ['stripe_id'], do: 'update' } },
	)
)
```

`app.webhook(path, { scheme, boundTo, actions, input, limits?, kicks?, signs?, egress?, sql?, unscoped? })` answers
`POST <path>/:bindingId`.

- **The verifier** is `scheme`, computed by the framework with the binding's secret; a verifier is never application
  code.

  | `scheme`                                                | What the delivery carries                                                                                   |
  | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
  | `'github-sha256'`                                       | `X-Hub-Signature-256: sha256=<hex>` over the body                                                           |
  | `'stripe'`                                              | `Stripe-Signature: t=<s>,v1=<hex>` over `<t>.<body>`; any `v1` of a rotated secret                          |
  | `'standard-webhooks'`                                   | `webhook-signature: v1,<base64>` over `<webhook-id>.<webhook-timestamp>.<body>`, with a `whsec_` secret     |
  | `'slack'`                                               | `X-Slack-Signature: v0=<hex>` over `v0:<X-Slack-Request-Timestamp>:<body>`                                  |
  | `'twilio'`                                              | `X-Twilio-Signature`: base64 HMAC-SHA1 of the public URL and a form's sorted parameters                     |
  | `{ hmac: { header, algorithm, encoding, prefix?, … } }` | the declared header: `sha1`, `sha256` or `sha512`, `hex` or `base64`, over the body or `<timestamp>.<body>` |
  | `{ basic: true }`                                       | `Authorization: Basic …` whose password is the secret; the user name is not checked                         |
  | `{ bearer: true }`                                      | `Authorization: Bearer <secret>`                                                                            |

  A signed timestamp must be within five minutes. A `slack` or `twilio` row admits an urlencoded form as well as JSON,
  read into the input as a procedure's form is (a repeated name is 400). Slack's `url_verification` request is answered
  `{ challenge }` once its signature verifies, and no handler runs. Twilio's public URL is `FABRIKA_APP_ORIGIN` with the
  request's path and query, and a JSON body is covered by its `bodySHA256` parameter; a `twilio` delivery where the
  environment has no `FABRIKA_APP_ORIGIN` is a 500 `webhook_unverifiable`. A `basic` or `bearer` row declares `authorization: 'forward'`,
  so the proxy passes the sender's `Authorization` on without reading it, unless it carries a `px_` key
  ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md) rule 3).
- **`boundTo`** is a dimension or `'app'`. A webhook bound to a dimension gets `ctx.refs`, a `Ref` of the bound value
  for each declared action. One bound to `'app'` has one binding for the whole application, and its handler mints
  `ctx.app('<action>')` and reaches `ctx.db.app('<action>')` as a job does.
- **Binding.** A credentialed RPC mutation that declares `binds: '<webhook>'` gets `ctx.webhooks('<webhook>')`:
  `bind(capability, account)`, `setSecret(capability, id, secret)` and `unbind(capability, id)` take this request's
  `Ref` of the bound dimension or its `AppCapability` for `'app'`, and write in the mutation's transaction. A `Ref`
  held through a relation, a member reveal or a secondary path is refused (`conditional_binding`): a binding outlives
  the rows that hold it. `bind`
  answers the URL and a generated secret once (`WebhookSecret`). A provider that issues its own secret (Stripe, Slack,
  Twilio) shows it after the URL is registered; `setSecret` replaces the generated one with it and answers `false` when
  the value has no binding of that id. A secret is 1 to 512 printable characters without spaces, a `standard-webhooks`
  one is `whsec_` and base64, and a `basic` or `bearer` one never contains `px_` (400 otherwise). The framework keeps
  the bindings in its `fabrika_*` tables.
- **A delivery** is checked in order: the binding (404), the signature (401), for `github-sha256` the account its
  payload names (403), the input, parsed with its schema after every undeclared field is dropped (400), and the
  webhook's credential (503 when IAM refuses its key, cannot be asked, or signs a token without a declared action; a
  delivery that cannot run is one the provider must redeliver). Then the delivery key is
  claimed under a lease ([The staged kit's data handles](#the-staged-kits-data-handles-ctxdb)). It is the SHA-256 of the
  binding id, the event's id where the scheme signs one (`standard-webhooks`, an `hmac` with `id`), and the raw body; under
  any other scheme two events with the same body count as one. A key the binding completed in the last 30 days is
  answered 200 and not run again, whatever the provider's unsigned delivery header says. A key another copy holds is
  answered 503 with `Retry-After`: that copy may still fail, and a 200 would lose the event with it. The handler gets `ctx.delivery.key`, and `ctx.files` to put and open
  stored files. **It runs at least once**, so it writes idempotently: `insert(…, { onConflict })` needs no `sql`.
- **Limits.** `limits.maxBytes` is 1 MiB by default and at most 48 MiB, so an inbound mail can carry its attachments
  for `ctx.files.put` (each within its kind's `maxBytes`); the body is read within the deadline it derives.
  `limits.timeoutMs` is 10 s by default and at most 60 s.
- A webhook has a key of principal kind `webhook` (`FABRIKA_WEBHOOK_<NAME>_KEY`), one per webhook declaration. Not
  covered: a provider that validates its URL with a `GET`, or that needs an answer body of its own other than Slack's
  challenge.

## Relays

```ts
const check = app.step({ input: Call, output: Verdict }).handle(
	async ({ input, ctx }) => {
		const caller = await ctx.db.app('gate.forward').clients.list({
			where: [['token_hash', '=', input.tokenHash]],
		})
		return { allowed: caller.items.length === 1 }
	},
)

export const upstream = app.relay('/upstream', {
	methods: ['GET', 'PUT'],
	actions: ['gate.forward'],
	steps: { check },
	limits: { maxBytes: 67_108_864, timeoutMs: 120_000 },
	egress: ['https://api.example.com'],
}).handle(async ({ request, ctx }) => {
	const verdict = await ctx.run.check({
		tokenHash: await hashOf(request.headers.get('authorization')),
	})
	if (!verdict.allowed) return new Response(null, { status: 403 })
	return fetch(upstreamUrl(request), {
		method: request.method,
		body: request.body,
		redirect: 'manual',
		signal: ctx.signal,
	})
})
```

`app.relay(prefix, { methods, actions, steps, limits?, egress?, clientCertificates?, issuers? }).handle(({ request, ctx }) => Response)`
serves every request below `prefix` with a handler that runs outside any transaction, and reaches the application's
data only through its steps, `app.step({ input, output, limits? }).handle(({ input, ctx }) => output)`
([ADR-0100](../decisions/0100-an-application-relays-a-streamed-request-outside-its-transaction.md)). The contract mounts
it by name. It is for a client that speaks another HTTP API (a CLI with a base URL, an SDK): the application checks
each request and forwards it upstream, with a credential the client never holds where a step answers one.

- **The rows.** One row per declared method, id `<mount>.<method in lower case>`, kind `relay`, path `<prefix>/*`,
  source the mount, no callers, no requirement, admission `{ contentTypes: ['*/*'], maxBytes }` and
  `authorization: 'forward'` (`contract/build.ts`, `#relay`). The methods are a non-empty subset of `GET`, `POST`,
  `PUT`, `PATCH` and `DELETE`, each once; `PUT`, `PATCH`, `DELETE` and `*/*` exist on no other row. The prefix is
  literal (segments of unreserved characters, none starting with `.`, so no `:param` and no `*`), not `/`, not at or
  under `/__fabrika` (`isRelayPath`), and no other mount's prefix or path, nor a public procedure's `http.path`, lies
  at, under or above it. The build reserves the prefix, so a method the relay does not declare is refused there and
  never reaches the root SPA. The relay's site in `declared` is `<mount>.relay`, with its actions and its egress.
- **The proxy** reads no credential on a relay row and mints no token. It keeps the request's `Authorization` for the
  application, unread, and removes a value that carries a `px_` key, with the `X-Fabrika-Forward-Authorization`
  marker of a webhook's own `Authorization` ([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)
  rule 3). It admits any media type, a request without `Content-Type` included. A request whose `Origin` is not the
  entry's own is 403 `cross_origin`; a request without `Origin` passes, `Origin: null` does not, and no preflight is
  answered: a relay row has no cross-origin form.
- **The handler** gets `request`: the method, the raw path and query, the headers without any `FABRIKA_HOP_HEADERS`
  name (`Authorization` kept), and the body as a stream that fails once it passes `maxBytes`, never buffered. A
  declared `Content-Length` above `maxBytes` is a 413 `too_large` before it runs, and so is a handler that failed while
  its body passed the bound (`implement/relay.ts`). `ctx` holds `run`, `signal` (the request's end or the relay's
  `timeoutMs`) and `requestId`; there is no `ctx.db` (a type error), no `deps` (`serve` binds the relay without them;
  its steps have them) and no stored file. The global `fetch`
  reaches only the relay's `egress` while it runs. The answer is the handler's `Response` as it is. The maintenance
  barrier counts the handler a read.
- **A step** runs in one invocation's transaction, commit on return and rollback on a throw, admitted as a write. A
  step that fails, or whose `timeoutMs` passed, before its commit is requested rolls back; past that point the outcome
  can be unknown on every runtime (a lost commit acknowledgement; on Cloudflare a lost answer, or a deadline the
  object could not see, since a deployed Worker's clock advances only on I/O, so `timeoutMs` bounds a step's waits,
  not its synchronous CPU). `ctx.run` makes one attempt and never retries: a step that writes must be safe to run
  again, its write keyed on something the caller repeats (an id in its input), as a webhook keys on its delivery
  (ADR-0100). Its
  input is validated by the approved schema before it runs and its output before the commit. It holds `ctx.app(action)`
  and `ctx.db.app(action)` (insert and read on application tables whose policy names the action), `ctx.signal` and
  `ctx.requestId`, as a public procedure's handler has them, and makes no network call. An action outside the relay's
  `actions`, or one the workload's token lacks, is refused. A step that refuses with a 4xx rejects `ctx.run` with a
  `RelayStepError` (`@fabrika/app/implement`) of that status, type and message. A step the maintenance barrier refuses
  is the 503 `unavailable` (`MAINTENANCE_STEP_OUTCOME`), not reported: `ctx.run` rejects with a `RelayStepError` the
  dispatcher answers, left uncaught, as `maintenanceRefusal()`, a 503 with `Retry-After` (`isMaintenanceStepRefusal`).
  Any other failure is the fixed 500, reported. A 4xx left uncaught in the handler answers the request with its
  status.
- **Authority.** The relay is a workload of the kind `public` named `<mount>.relay` (`relaySite`), holding its
  `actions`, so IAM's schema and Control's keys treat it as a public procedure's workload: `contractWorkloads` lists it,
  Control issues its key as `FABRIKA_PROCEDURE_<…>_KEY`, and every step runs under the token IAM signs for that key.
  `boot` refuses a relay without its key or without a `scoped(tables)` layer, and `serve` refuses a relay or a step
  without `.handle`. IAM refuses an application schema in which a role grants an action of a `public` workload
  (`packages/auth/src/app-schema.ts`, `appSchemaSchema`), so a relay's actions are granted by no role: give the relay
  actions of its own.
- **Where the handler runs.** On Bun the serving process dispatches a relay row like any request, after the proxy
  secret and the endpoint check, runs its steps in process, and lifts the connection's idle timeout to the relay's
  `timeoutMs` plus a second for that request; the test kit serves relays too (`kit.fetch`). A runtime without
  `BootOptions.servesRelays` answers a relay row 503 `relay_elsewhere`. On Cloudflare the application's Worker answers
  a relay row itself, before the object, and each `ctx.run` is a `POST` to the environment's object with the proxy
  secret and `X-Fabrika-Relay-Step: <mount>.<step>`
  ([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §9); the
  object runs the steps only. Cloudflare refuses a request body above the zone plan's limit before the Worker runs,
  100 MB on the Free and Pro plans, which is no more than `RELAY_MAX_BYTES` (100 MiB): on those plans a relay receives
  at most what the plan admits.
- **Limits** (`RELAY_LIMITS`, `contract/defaults.ts`). The handler's ceiling stays below the 255 s Bun allows a
  request's idle timeout, which the serving process lifts to it. A step's ceiling is the most a Cloudflare object runs one
  handler, on every runtime, so a contract that runs on Bun also runs on Cloudflare. A relay declares at least one
  method, one action and one step.

  | Limit                       | Default | At most                     |
  | --------------------------- | ------- | --------------------------- |
  | `limits.maxBytes`           | 10 MiB  | 100 MiB (`RELAY_MAX_BYTES`) |
  | `limits.timeoutMs`          | 60 s    | 240 s                       |
  | a step's `limits.timeoutMs` | 10 s    | 25 s                        |

- **Issuers** (`implement/issuers.ts`). `issuers: { <name>: { issuer, jwks, algorithms?, maxAgeMs? } }` names the
  external OIDC issuers whose tokens the handler checks, at most 4 (`RELAY_ISSUER_LIMITS`). `issuer` is the exact `iss`
  and `jwks` the key set's URL, both `https:` without credentials or fragment (an issuer also without a query,
  `relayIssuerUrlProblem`); `algorithms` a non-empty subset of `RS256` and `ES256` (`RS256`); `maxAgeMs` the oldest
  `iat` accepted (10 min, at most 1 h). The mount's artifact holds `issuers` only when declared, each issuer complete
  and its algorithms sorted. Only then does the handler's `ctx` hold `verify` (otherwise a type error):
  `ctx.verify.<name>(token, { audience })` answers `{ ok: true, claims, acceptedUntil }` or `{ ok: false, reason }`
  and never throws for the token; a missing or empty `audience` is the handler's mistake and rejects with a
  `TypeError`. It checks the signature under a declared algorithm, `iss`, `aud` equal to `audience` as a single
  string, a required `exp` and `iat` and `nbf` when present, those three with a 30 s skew (`ISSUER_TOKEN_LIMITS`), and
  `iat` within `maxAgeMs`, a strict cutoff without the skew. A time that is negative, past `maxTimeSeconds` (the year
  9999) or no number, and a `kid` that is not a string, are `malformed`. `acceptedUntil` is `exp` plus the skew in ms,
  a finite integer, how long a `jti` kept against a replay must stay kept. The reasons are `malformed`, `algorithm`, `signature`, `issuer`, `audience`, `expired`, `not_yet_valid`,
  `too_old` and `unavailable` (no key set could be had). The key set is fetched by the framework outside the relay's
  egress (`platformCall`), with `redirect: 'manual'`, at most 64 KiB within 3 s (`JWKS_LIMITS`); each isolate keeps
  the sets it received, never a request under way; with none held, a failed fetch is not repeated for a minute (one
  its own request ended does not count). It refetches for an unknown `kid` at most once a minute, refreshes a set older
  than 1 h, keeps a good set when a refresh fails or has no usable key, answers the newest set when fetches finish out
  of order, and verifies with a stale set for at most 24 h past its age. Only usable keys of a declared algorithm are
  kept: RSA of at least 2048 bits (`JWKS_LIMITS.minRsaBits`), a point on P-256. Neither the token nor a claim is logged. The test
  kit's `jwksFetch` option stands in for the key set's network; no runtime adapter sets it. `boot` and the Worker's
  `bindWorkerRelays` refuse a relay whose declared issuers, with the build's defaults, differ from the approved
  artifact's in any field (`declaredIssuersApproved`).
- **Approval.** Control's diff shows a new relay mount with its methods, prefix, handler time and steps; each of its
  rows as a call anyone sets off, with its body limit; its workload's actions and egress; and each issuer it trusts.
  A row, a gained action, a gained origin, and an issuer added or its `iss`, key set or algorithms changed are
  closer-review lines; a longer `maxAgeMs` widens, a removed issuer and a shorter one narrow
  (`packages/control/src/approval/diff.ts`).
- **Rollout.** The relay is an additive protocol change
  ([ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md)). An older platform's artifact
  reader and an older proxy's strict manifest parser refuse the `relay` kind, the methods `PUT`, `PATCH` and `DELETE`,
  the content type `*/*` and the `relay` mount, so an application that declares a relay deploys only to an
  installation whose platform release knows it, and a Zerops namespace pinned to an older proxy source refuses the
  deploy until its proxy is current. `issuers` is additive the same way: a relay without it keeps its artifact and
  digest, and an older platform's artifact reader refuses a relay mount that has it.

## Signed tokens

A purpose is declared once, in the kit's options, with its claims and its longest lifetime:

```ts
// src/app-kit.ts
export const app = defineApp(vocabulary, tables, {
	tokens: { unsubscribe: token(Recipient, { maxDays: 400 }) },
})
```

- **Verifying.** `signedToken('<purpose>')` is a top-level field of a procedure's input or its `http.query`. The
  framework verifies it as it parses the input: an HMAC-SHA256 over the key id, the purpose, the expiry and the claims,
  then the claims parsed again by the purpose's schema. The signature is compared as its base64url text, so a token has
  exactly one spelling. The handler receives the typed claims. An invalid token and an expired one are 400, and the
  answer says nothing about the keys. A token in an export or a webhook input, anywhere but at the top level, or of an
  undeclared purpose is refused at build.
- **Signing.** A procedure of an RPC mount, a job or a webhook declares `signs: ['<purpose>']` and calls
  `ctx.tokens.sign('<purpose>', claims, { days })`, with `days` at most the purpose's `maxDays` (3650 at most). An
  export and a link procedure never sign.
- **Keys.** Control keeps each environment's keys in its vault (`app_env_token_keys`) and writes them as
  `FABRIKA_TOKEN_KEYS`, the signing key first; `boot` refuses a contract with purposes when it is not set. A token
  carries its key's id. `apps.environments.rotateTokenKey` asks the next deploy of one environment to rotate. A
  retired key keeps verifying until its retirement plus the largest `maxDays` the contract had while it signed, so a
  400-day unsubscribe link survives a rotation; a key no token can carry any more is deleted. On Cloudflare
  `FABRIKA_TOKEN_KEYS` is a Worker secret, never a plain variable.
- A token is single-purpose and no credential: it opens no mount. Single use and revocation are the application's
  state. The artifact records `tokens` (claims and `maxDays`) and `declared[<site>].signs`; the approval shows a new
  purpose, a lifetime change and a site that starts signing (`signed-tokens.test.ts`).

**Links to the application's own procedures.** `ctx.url('<endpoint id>', { input?, query? })` exists on every site
(a procedure, a webhook, a job). It answers the environment's canonical origin (`FABRIKA_APP_ORIGIN`, which Control
writes on every deploy), the procedure's path, and the parameters its HTTP shape reads from the URL: the input of a
`GET`, the `query` of a `POST`. An unknown endpoint, a parameter the shape does not read and an environment without an
origin are refused; a malformed origin refuses the boot. The checker's `url-endpoint` refuses a literal endpoint id
that names no procedure.

## Outbound calls

`egress: ['https://api.example.com']` on a credentialed procedure, a webhook or a job declares the HTTPS origins its
code calls: no path, at most 16, each once. An entry is an exact origin or a pattern `https://*.<domain>[:port]`,
which admits exactly one DNS label in front of the domain on a label boundary, on its port (the default one unless it
names another): `https://*.tenants.example.com` reaches `https://acme.tenants.example.com`, not
`https://a.b.tenants.example.com`, `https://tenants.example.com` or `https://evil-tenants.example.com`. The build
refuses another scheme (`http` included), a second or inner wildcard, a wildcard on an IP address or a public suffix
(`*.com`, `*.co.uk`, by the fixed rule of `parseEgressEntry` in `@fabrika/auth-core`), and an entry not written as
`new URL` normalizes it (lower case, punycode, no default port, no trailing dot), naming the canonical spelling. The
guard compares the request's host as `new URL` normalizes it, a trailing dot aside ([ADR-0012](../decisions/0012-fabrika-app-runtime.md)
§15). `boot` wraps the global `fetch` once; while a staged-kit
site's handler runs, a call to an origin the site does not declare is refused (`capability_refused`,
`undeclared_egress`). The guard sends every request with `redirect: 'manual'` and follows a redirect itself, as the
request's mode asks (at most 20; `manual` hands it back, `error` refuses it), each hop refused like a first request
unless the site declares its origin; a 307 or 308 sends the body again, a cross-origin hop drops `Authorization`,
`Proxy-Authorization` and `Cookie`. A site that declares none, a public, link or export procedure included, reaches no origin. The
framework's own requests (mail, connectors, IAM, workload tokens, the object store, the JWKS) run outside the site's
scope. The guard stops mistakes and makes a bypass conspicuous; it is no sandbox: code that kept the `fetch` it found
before boot, or opens its own sockets, escapes it ([ADR-0012](../decisions/0012-fabrika-app-runtime.md) §8). The
checker's `cross-app-fetch` accepts an absolute URL whose static prefix names an origin some site's entry admits, or a
template whose first label alone is interpolated under a declared pattern (`` `https://${tenant}.tenants.example.com/` ``).
The approval lists every origin, and spells a pattern out as every host one label under its domain, wider than one
origin (`egress.test.ts`).

A handler that passes `fetch` a runtime's own transport field, Bun's `tls`, `proxy` or `unix`, is refused under any
egress (`capability_refused: refused_transport`), and nothing is sent: `tls` could turn the server's certificate check
off (`rejectUnauthorized: false`, `checkServerIdentity`) or name another server (`serverName`), and `proxy` and `unix`
send the request elsewhere than its URL. Every other non-standard field is dropped.

### Client certificates

`clientCertificates: { 'https://api.partner.example': { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_TLS_KEY', passphrase?: 'PARTNER_TLS_PASSPHRASE', ca?: 'PARTNER_TLS_CA' } }`
beside `egress` presents a client certificate (mutual TLS) to that origin
([ADR-0093](../decisions/0093-a-declared-origin-may-receive-a-client-certificate.md)). A key is an exact origin the
site's own `egress` list names (no pattern, never beside `'public'`); each value is the name of an application variable
(`[A-Z][A-Z0-9_]*`, never `FABRIKA_*`, one per field), never the PEM. The key's and the passphrase's names must read as
secrets (`SECRET_NAME` of `jobs/scrub.ts`: `…_KEY`, `…_PASSPHRASE`), since reports and logs scrub an application
variable by its name. The artifact records the names under the site (`declared[site].clientCertificates`); the
artifact parser refuses an origin the site's `egress` does not list; the format stays 2.

`boot` reads every named variable once, from the application's environment, and refuses to start when one is not set,
when a `cert`, `key` or `ca` holds no PEM block, or when the runtime adapter does not say its `fetch` presents a client
certificate (`presentsClientCertificates`, which the Bun adapter and the test kit set): a Worker's `fetch` takes no
`tls`, so a Cloudflare application with one does not boot. A problem names the variable, never its value. The guard then
attaches the certificate to each hop whose origin it names, and to no other: a redirect to another declared origin goes
without it. Such a hop carries Bun's `tls` with `cert`, `key`, `passphrase` and `ca` as declared,
`rejectUnauthorized: true` (which also overrides `NODE_TLS_REJECT_UNAUTHORIZED`) and `serverName` the origin's host (none
for an IP literal), takes no pooled connection (`keepalive: false`, so a connection made with the certificate never
serves a request without it), and sends no `Host` the handler set. A declared `ca` replaces the default roots for that
origin. `egress-client-certificate.test.ts` runs the handshake against a local Bun server that requires the
certificate. The approval diff shows each certificate as its own line beside the origin's, with closer review, naming
its variables; other variables for the same origin show again, a dropped certificate narrows.

### Public egress

`egress: 'public'` on a cron job, instead of a list, reaches every public host over HTTPS or HTTP on the scheme's
default port: a job that calls the websites its operators name, such as a crawler or an auditor
([ADR-0075](../decisions/0075-a-cron-job-may-reach-the-public-web.md)). A procedure, a mutation and a webhook name their
origins; the build and the types refuse `'public'` there. The artifact records `'public'` under the job's site, and the
format stays 2. The guard (`implement/egress.ts`, over `publicEgressRefusal` in `@fabrika/auth-core`) refuses before
each hop, with `capability_refused: refused_egress`:

- another scheme, a non-default port, credentials in the URL, every IP literal, a name of one label, and a name under `localhost`, `local`,
  `internal`, `intranet`, `lan`, `home`, `corp`, `private`, `arpa`, `test`, `invalid`, `example`, `onion`, `alt`,
  `zerops`, `workers.dev` or `zerops.app` (the platform subdomains of an installation's Workers, proxies, Control and
  IAM, which Control holds no list of), and a name with an empty label; trailing dots are dropped first;
- the installation's own hosts: every host a framework variable of the environment names (IAM, Operations, its own
  origin, the platform's receivers, the object store) and `FABRIKA_EGRESS_REFUSED_HOSTS`, which Control writes for a
  contract with such a job (Control's, IAM's, Operations' and every environment's domain and public origin; `null`
  otherwise). The list is the registry at the deploy: a domain added later is refused from the environment's next
  deploy;
- on Bun, a host with any resolved address that is not public unicast (`node:dns`, every address; the Bun adapter
  passes `resolveHost` to `boot`), Azure's host endpoint `168.63.129.16` included. The hop is then sent to the checked
  address (IPv4 first) with the checked name as `Host` and TLS `serverName` and `keepalive: false`, so the name is
  resolved once per hop and a changed answer (DNS rebinding) reaches nothing; Bun checks the certificate against that
  `serverName` and takes no pooled connection, which it keys by address (`public-egress-pinning.test.ts`). A Worker's
  `fetch` resolves the name inside Cloudflare's network, where no answer the guard checked would pin it, so on
  Cloudflare the guard checks no address; an installation there has no private network for one to point at.

Every hop goes out with `redirect: 'manual'`. Under the caller's `follow` the guard follows at most 10 redirects
itself, checking each; a 303 (and a 301 or 302 of a `POST`) becomes a `GET` without its body, and another origin loses
`Authorization`, `Proxy-Authorization` and `Cookie`. `manual` hands the redirect to the caller, and `error` refuses it.
No hop carries a forbidden request header of the Fetch standard (`Host` among them), `Forwarded`, `X-Forwarded-*`,
`X-Real-IP`, `Proxy-*`, `Sec-*` or `X-Fabrika-*`. A preconnect under public egress is refused, and one under an origin
list reaches only a declared origin; a handler's `unix`, `proxy` or `tls` is refused (`refused_transport`).
A request has 60 seconds, its redirects and the reading of its body included, beside the caller's signal. The guard
reads the body whole before `fetch` answers, up to 16 MiB, refused past it by its `Content-Length` or as it arrives
(`capability_refused: oversized_egress`); it aborts the hop's request at the cap and when it drops a redirect's body,
since cancelling a reader leaves Bun downloading. Every hop asks for `Accept-Encoding: identity` with Bun's decoding
off (`decompress: false`), and an answer with any other `Content-Encoding` is refused unread
(`capability_refused: encoded_egress`). The response carries the URL of its last hop. The approval diff shows gaining `'public'` as one line for closer review, and the
checker's `cross-app-fetch` accepts an http(s) prefix the URL rules admit, or whose host is not complete yet, where
some job declares it (`public-egress.test.ts`).

## A mount's compatibility promise

`c.rpc('/api/v1', groups, { compatibility: 'backward' })` promises the export's rule to the callers of an RPC mount
(`'unchecked'` is the default). Control refuses a publication that removes a procedure, makes its input or `http.query`
accept less, or changes its output, its HTTP shape (method, path, body codec), its file answer or its access, and one
that removes or moves the mount (`MountCompatibilityRefused`), whoever approves it. A breaking change is a new mount
beside the old one. The approved side's promise binds, so a deploy that drops it is still held to it; the next one is
free (`mount-compatibility.test.ts`).

## Jobs

An `app.cron` job takes its handler beside it, and the contract mounts it under `jobs`:

```ts
// src/notes/endpoints.ts
export const purge = app.cron('0 3 * * *', {
	actions: ['notes.read', 'notes.delete'],
	limits: { timeoutMs: 300000 },
	retries: 2,
})
	.handle(async ({ ctx }) => {
		const trashed = await ctx.db.over(ctx.within('notes.read', 'workspace')).notes
			.list({ where: [['trashed', '=', true]] })
		await ctx.transaction(async (tx) => {
			for (const note of trashed.items) {
				await tx.db.on(await ctx.ref('notes.delete', 'note', note.id)).remove({
					expectVersion: note.version,
				})
			}
		})
	})

// fabrika.contract.ts
export const contract = app.contract((c) => ({
	api: c.rpc('/api', { notes }),
	jobs: { purge },
}))
```

On Cloudflare the environment's Durable Object runs each job on its alarm when the job's wake is due, and the Worker's
cron trigger forwards the repair tick that rebuilds the wakes ([On Cloudflare](#on-cloudflare)); the leases and the
wakes live in the object's SQLite. On Zerops each crontab entry runs `fabrika job run <name>` in the application's container, and the
lease lives in the application's Postgres schema. The command boots
the application exactly as `serveContract` does — the framework variables leave the
process first — and runs one job:

1. The run takes the job's lease in `fabrika_job_leases` (a framework table of
   `fabrika db migrate`). While another run holds it, this run does not start. Every
   lease time is the database's clock, so containers whose clocks disagree still agree.
   A run clears the `fabrika_job_kicks.pending` flag a kick leaves when it starts,
   and runs once more when the flag is set again by the time it succeeded.
2. Each attempt holds one generation of the lease and a deadline (its `limits.timeoutMs`,
   14 minutes by default, at most 24 hours). Every insert, update and delete of the data layer checks the
   generation and the deadline inside its own transaction, before the write and again
   just before `COMMIT`, with `statement_timeout` set to the time left. When an attempt
   ends, the runner cancels the statements it still has running. An attempt that timed
   out, failed or lost the lease commits nothing more (`LeaseLostError`). A staged-kit
   job writes only in `ctx.transaction((tx) => …)`, one fenced transaction for every
   write in it; its `ctx.db` outside reads only.
3. An attempt that outlives its `limits.timeoutMs` is cancelled (`ctx.signal` aborts, its
   capabilities are refused) and fails. A failed attempt is retried up to `retries`
   times with jittered exponential backoff, under a new generation each time, except an
   attempt that failed with `mail_failed` the one retry rule refuses and a `stopped` one.
   On Cloudflare a run the alarm started retries durably instead of sleeping: a failed
   attempt keeps the wakes its run owned, moves them to now + backoff and counts the attempt,
   and the alarm starts the next attempt; past `retries` the cron wake advances to the
   next fire. One segment covers the attempt's IAM exchange, its handler and its finish:
   the exchange and the handler end 30 s (at most a tenth) before it, so a slow exchange
   leaves the handler only what remains, and no finish starts past it (the lease expires
   and its reap runs the job again). An exchange the attempt stopped waiting for counts in
   a maintenance drain, and the next attempt asks IAM afresh. A kicked run retries inline.
4. Failures are fixed codes: `timeout`, `lease_lost`, `handler_failed`,
   `query_refused`, `capability_refused`, `framework_fault` and `unavailable` (a framework
   failure, chosen by class as a request's 5xx is, with its catalog reason in the result,
   the log line and the report's `reason` tag; IAM met inside the handler is named as at the
   attempt's start, `iam_unavailable` or `unauthorized`), `mail_failed` (a send error the handler did not catch, with the
   `EmailDeliveryError` code as its reason), `driver_failed`, `crashed`, `unauthorized` (IAM
   refused the job's key), `iam_unavailable` (IAM could not be asked for its token),
   `stopped` (a kicked run the process aborted while it shut down; not reported), and
   `boot_failed` from the CLI. An application error's name and message are never logged;
   the report carries them scrubbed (below). A `mail_failed` report carries no error, only
   its code and reason.
5. A run that failed after its retries, and a run that crashed (its lease expired
   before it finished), is a `JobFailed` error event in Operations. A job that has not
   succeeded within twice its period is `JobMissed`, at most once per period. The
   serving process registers every job when it starts and checks every job once a
   minute, so a schedule that never fires is reported too. Reports go through the
   application's own ingest (`FABRIKA_OPERATIONS_DSN`), and Operations alerts on the
   new issue. Operations ingests error events only: a successful run, its start and
   its duration stay in the lease row (backlog 96).

Job reports are informational, not authenticated: they use the public ingest key, so
whoever holds the browser DSN can forge one, as they can forge any error event.
Operations treats the `fabrika-job-*` fingerprints like any other. The job's workload
key exists, but Operations' ingest cannot verify a `px_` key without asking IAM per
event, so it does not authenticate the reports yet (backlog 96).

A job has no caller. It has a **workload key** of principal kind `job` (ADR-0022
"Principal kinds"): Control issues it at IAM for each job of the approved contract,
seals it in its vault, and writes it as `FABRIKA_JOB_<NAME>_KEY`. At the start of every
attempt the runner exchanges the key at IAM's public `POST /auth/workload/token` for a
token, which carries the actions IAM's reconciled schema declares for the job. Its
`ctx` mints a capability only for an action the contract declares **and** the token
carries: `ctx.within(action, dimension)` reaches every value (a job is application-wide), `ctx.app(action)` mints an
`AppCapability` for `ctx.db.app(action)`, and
`ctx.ref(action, dimension, id)` locates one object, 404 when it is missing; `tx.ref` inside `ctx.transaction` locates
it in that transaction, so it finds an object the transaction wrote. On a first
deploy IAM's reconcile runs after the new version is active, so an attempt that starts
before it gets no capability. The principal of its writes is `job:<name>`. A job cannot
create scopes or manage members, issues share links only for a mount it declares in `issues`, and no mount accepts its
key. A job may kick another job (`kicks`, [Kicks](#kicks)), claim the rows of a queue table
([Queues and claims](#queues-and-claims)), put files, sign tokens and call declared origins.
`boot` refuses a job without `@fabrika/db`, a job without its key or without a token exchange, a schedule that
is not a five-field cron expression, and a missing or undeclared job handler. A webhook
has a key of principal kind `webhook` the same way (`FABRIKA_WEBHOOK_<NAME>_KEY`), one
per webhook declaration: its `ctx.refs` exist only when the token carries every declared
action. A public procedure has one of principal kind `public` ([Public procedures](#public-procedures)). On
Cloudflare every workload key is a Worker secret.

### E-mail from a job

A cron job of a kit contract that declares `mailer: 'installation' | 'own'` gets `ctx.mail` (`AppMail`,
`packages/app/src/jobs/mail.ts`); no other site does. On an endpoint, a link procedure, an export and a webhook
`ctx.mail` is an `Unavailable` that names the outbox, and on a job without `mailer` one that names the declaration.
`mailer` is declared reach (`ContractArtifact.declared['job:<name>'].mailer`), which the runtime reads from the approved
artifact; the approval diff shows a new `installation` for closer review and a new `own` as a widening. A
`defineContract` contract cannot declare it. On Cloudflare a `mailer: 'installation'` job of an application on
framework 0.9 or newer runs in its Durable Object and gets the installation's `FABRIKA_EMAIL_*` set, which Control holds
as its own Worker's vars and secrets. The provider refuses that deploy for an older release, whose stateless Worker runs
no job. `mailer: 'own'` sends through the application's own sender.

- `ctx.mail.send(message, signal?)` takes `{ to, subject, text, html?, idempotencyKey, replyTo?, fromName? }` and
  answers `{ status: 'accepted', provider, messageId }`. It aborts with the attempt's `ctx.signal` and with `signal`,
  and refuses once the attempt ended (`capability_refused`). The key is 1 to 200 visible ASCII characters, or the send
  fails `invalid_message` before any I/O. The transport gets it behind `mailKeyPrefix`: `fabrika:`, the first 32 hex
  characters of `sha256('<FABRIKA_IAM_ISSUER>\n<FABRIKA_IAM_APP_ID>')` and `:`, so two installations, applications or
  environments on one provider account never share a key. Renaming IAM's origin changes every prefix once.
  `transportMailKey(scope, key)` of `@fabrika/app/testing` computes the transport's key.
- `attachments: [fileRef]` (at most 20) sends stored files: each is read through the attempt's `ctx.files.open`, so
  only a `live` file whose reference the attempt holds goes out; a pending or quarantined one fails with 409
  `file_not_ready`, a rejected one with `file_rejected`. All attachments together stay within the transport's
  `maxAttachmentBytes`, else the send fails `invalid_message`, which is final; a transport without the capability
  refuses a message that has any, on the send. Under the relay the rules of Control's own transport (its size cap and
  the file types it refuses or lists) refuse the message at the handoff the same way. The attachments are part of the content a repeated idempotency key must
  match.
- `unsubscribe: { url }` hands the transport an exact `https` URL; a transport with the `listUnsubscribe` capability
  writes `List-Unsubscribe: <url>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), and one
  without it refuses the message. There are no free headers. The URL is usually
  `ctx.url('<endpoint id>', { query: { t: token } })` of a public procedure that takes the signed token
  ([Signed tokens](#signed-tokens)).
- `broadcast: true` marks one message of a send to many recipients, as opposed to mail the recipient's own action
  triggers. It needs `unsubscribe`. The transport sends it on the provider's channel for broadcast mail (Postmark's
  broadcast stream, Lettermint's broadcast route); one without `capabilities.broadcast` refuses it as
  `invalid_message`, on the relay already at the handoff when Control's own transport sends none. Under the relay
  `capabilities.broadcast` is true whatever Control's transport is, so that first refusal is how a job learns it.
  `jobMail` checks the capability itself before the sender sees the message, so a sender written before the field
  cannot send it as transactional mail. It is part of the content a repeated idempotency key must match.
- `ctx.mail.available` is false where the installation has no transport: Control handed `FABRIKA_EMAIL_PROVIDER=none`,
  a local installation configures none, or the kit runs with `mail: 'none'`. Control never hands `none` to an
  application on the relay: the relay holds what it cannot send, so `available` is true there and an accepted message
  waits for an operator. Every send then fails
  `mail_not_configured`, outcome `not_sent`, with no I/O. An outbox checks it first and leaves its rows queued without
  spending an attempt; they leave on the first run after a transport is added and the application is deployed again.
- `ctx.mail.capabilities` are the transport's (`idempotent`, `confirmation`, `maxBatch`, `listUnsubscribe`,
  `maxAttachmentBytes`); over the relay they are `PLATFORM_MAIL_CAPABILITIES`: idempotent, `queued`, one message a
  call, `listUnsubscribe`, 10 MiB of attachments. `ctx.mail.mayRetry(error)`
  is `mayRetryDelivery` over them ([outbound email](outbound-email.md)). A send rejects with `EmailDeliveryError`; any
  other rejection of an application's own transport becomes `provider_unavailable`, its message dropped unread.
  `@fabrika/app/implement` re-exports `EmailDeliveryError`, `mayRetryDelivery` and the email types, so an application
  needs no `@fabrika/email` dependency.
- A send error the handler does not catch fails the attempt as `mail_failed`, with the error's code as its `reason`;
  the runner retries the attempt only where `mayRetryDelivery` holds. Nothing logs or reports a message field, a key,
  a transport's message, a credential or a `messageId`.
- `boot` resolves each transport once (`resolveMailTransports`). `installation` reads the framework's `FABRIKA_EMAIL_*`,
  which Control hands a deploy ([outbound email](outbound-email.md#applications)). `FABRIKA_EMAIL_PROVIDER=platform`
  builds a `PlatformEmailSender` to Control's relay from `FABRIKA_PLATFORM_MAIL_URL` and `FABRIKA_PLATFORM_MAIL_KEY`
  ([outbound email](outbound-email.md#the-relay)) and needs no `FABRIKA_EMAIL_FROM`; a missing or invalid URL or key
  refuses the boot as `invalid_configuration`, naming the variables. Any other provider is read against
  `BootOptions.emailProviders` (the built-in providers by default). `own` calls `serve(contract, { mail: (env) => EmailSender | null })` once with
  the application's variables. `FABRIKA_EMAIL_PROVIDER=none` resolves to no mail, and boot logs it once per job. Boot
  refuses an `own` job without `mail`, a `mail` that no `own` job uses, an invalid installation configuration (its
  message names variables, never values), an absent `FABRIKA_EMAIL_PROVIDER` for an `installation` job (Control writes
  it on every such deploy), a `mail` that throws `EmailDeliveryError` or answers no `EmailSender`, and an `own` `mail`
  that answers `null`.
- A local installation, one whose `FABRIKA_IAM_ISSUER` is a loopback origin, treats a missing transport as no mail,
  and boot logs it once per job. Only there does boot add `BootOptions.localEmailProviders`,
  which `@fabrika/app/bun` sets to the `directory` provider (`FABRIKA_EMAIL_DIRECTORY`), the local stack's capture.
  Anywhere else that name is an unknown provider.
- `testKit` and `devKit` pass a `MemoryEmailSender` as `BootOptions.mailStandIn` (`TestKitOptions.mail`, a new one by
  default) for every mailer job; boot then reads neither `FABRIKA_EMAIL_*` nor `mail` (below). `mail: 'none'` passes
  `'none'` instead, an installation without a transport.

### Who lost access

One cron job of a kit contract may declare `memberChanges: true` and hears whose access to the application ended or came
back ([ADR-0111](../decisions/0111-an-application-asks-iam-who-lost-access.md)). IAM mints no token from the moment an
administrator disables a person or takes its last role; what the application holds for the person (a connected account, a
stored token, assigned work) is the application's to clean up, and this job does it.

- `ctx.memberChanges.pending({ limit?, includeInitial? })` answers the changes that wait for the job, oldest first: at most
  `limit` (50 by default, up to 500), each `{ principalId, state, changedAt }`. `state` is where the person stands now:
  `active`, `no_access` (no role or action at this application), `disabled` or `erased` (IAM knows it no more). A person who left
  and came back between two readings is no change. The change names the person by its principal id only.
- `tx.memberChanges.done(change)` marks it handled, inside the `ctx.transaction` that does the work, so both commit or
  neither does. It answers `false` and marks nothing when the person changed again since `change` was read, or the change
  was already marked: skip the work then. Work outside the database (a token revoked at a provider) bears repeating, since
  a crash before the commit delivers the change again.
- The framework's own job, `MEMBER_CHANGES_JOB` (`fabrika-member-changes`, every minute), asks IAM with the declaring job's
  token over the membership transport, stores what changed in `fabrika_member_states` and kicks the declaring job. So a
  change reaches the job within about two minutes. It runs in the crontab on Zerops, in the serving process on a Bun host
  whose provider schedules none, and on the object's alarm on Cloudflare.
- Nothing is lost while either side is down. The reading resumes from where the last complete one began
  (`fabrika_member_cursor`), a page and the job's kick commit together, and once a day everyone is read. Operations hears
  when IAM has not answered in full for 15 minutes, then hourly. A failing job keeps its change waiting and is not started
  again by the reading: its own schedule is its retry, so give it one, daily at least.
- **Nobody is `erased` for being missing.** IAM names an erased person for 30 days. When the daily list leaves out somebody
  IAM never called erased, the application may be asking another IAM, or one restored from an old backup: the person keeps
  its state, the job hears nothing of it, however long that lasts, and Operations hears once a day
  (`MemberListingDoubted`). An administrator decides. If the people named in the application's log were erased while the
  application did not ask for more than 30 days, remove their data by hand and ignore the issue; another person who goes
  missing opens a new one. Otherwise correct which IAM is asked.
- After a gap longer than those 30 days Operations hears as well (`MemberChangesGap`): who was given access and erased in it
  is named by nobody any more, and `ctx.memberChanges` does not tell of it. The administrator compares the people the
  application keeps data for with the people IAM lists, and removes the data of whoever IAM does not know.
- The first reading starts no work: it records everyone as they stand, except whoever left after the first question (or in
  the two minutes before it, as the clocks may differ). `includeInitial: true` also answers those people,
  until the job marks them.
- IAM answers only the job that declares it, and only about people who hold or held a grant naming this application or
  signed in to it. A role at every application is not one of this application's, so its holder is `no_access` here.
- The declaration is reach (`ContractArtifact.declared['job:<name>'].memberChanges`): a widening in the approval diff. A
  `defineContract` contract cannot declare it. An application without it asks nothing, and its two tables stay empty.

## Connectors

An application reads another's data through a connector: the owner exports queries, the consumer imports
them. v1 is read-only.

```ts
// the owner: an export with its handlers, mounted by the contract under `exports: { products }`
export const products = app.export({
	version: 1,
	consumers: ['shop'],
	audience: 'any consumer user',
	procedures: (e) => ({
		get: e.query({ input: BySku, output: z.nullable(Product), access: { action: 'catalog.product.read', over: 'catalog' } })
			.handle(async ({ input, ctx }) => {
				const [row] = (await ctx.db.within.products.list({ where: [['sku', '=', input.sku]], limit: 1 })).items
				return row === undefined ? null : fromRow(Product, row)
			}),
	}),
})

// the consumer: `fabrika connect add catalog/products@1 --consumer=shop --env=prod`
// writes fabrika/connect/catalog.products.v1.ts with catalogProductsV1 and its digest;
// the kit (src/app-kit.ts) imports it, and the endpoint that calls it declares `connect`
const app = defineApp(vocabulary, tables, { imports: { catalog: { snapshot: catalogProductsV1, procedures: ['get'] } } })
show: r.query({ input: BySku, output: Shown, access: { action: 'shop.view', over: 'shop' }, connect: ['catalog'] })
	.handle(async ({ input, ctx }) => {
		const product = await ctx.connect.catalog.get({ sku: input.sku })
		return product.outcome === 'ok' ? { name: product.value?.name ?? null } : { name: null }
	}),
```

The owner side:

- Each procedure is `POST /__fabrika/connect/<export>.v<version>.<procedure>`, and the export's
  description — its schemas and `exportDigest` — is `POST /__fabrika/connect/<export>.v<version>`. The
  description has the callers and the requirement of the procedures it describes; in v1 every procedure of
  an export declares the same action in the same dimension.
- Their callers are the consumers' `app:<id>` and nothing else; no other endpoint may name `app:<id>`.
  The owner's schema declares each consumer as an `app` workload holding the actions of the export rows it
  may call, so the consumer's key at the owner carries exactly those, app-wide (ADR-0022 "Principal kinds").
- An export handler runs read-only. The data layer refuses every write and lock in its request, whatever
  capability it carries, and reads in `READ ONLY` transactions — the access check's own reads included. An export may not declare an action a
  table writes with, nor one that manages members. Its context has no `ctx.connect` and no membership or file API.

The consumer side:

- `boot` checks each import against its vendored snapshot: same app, export and version, the import's
  digest, and schemas that still describe to that digest. It reads the owner's origin from
  `FABRIKA_CONNECT_<IMPORT>_URL` and the key from `FABRIKA_CONNECT_<IMPORT>_KEY` (`catalog` →
  `CATALOG`, `productCatalog` → `PRODUCT_CATALOG`). Both are framework variables, so no application
  module reads them, and nobody sets them: Control writes them when it deploys the consumer.
- `ctx.connect.<import>.<procedure>` exists only on the endpoints that declare the import in `connect` (the
  contract's `imports` section records them as its `usedBy`), and only for the
  request that received it: a method kept and called later, from another request or from an export
  handler is `denied` and sends nothing. A call validates its
  input against the snapshot and resolves to `ok`, `denied`, `invalid_input`, `unavailable`, `timeout`
  or `contract_violation`; it never throws for the owner's answer, and `unavailable` is never reported
  as `denied`.
- A deadline bounds every call and its retries: the import's `timeoutMs`, 3 s by default and at most
  10 s. A call is retried at most twice on `unavailable` or `timeout`, inside the deadline.
- The answer is validated against schemas the framework built from the checked snapshot. An answer
  that breaks them, that is not `application/json` or that is larger than 1 MiB is
  `contract_violation`, logged once with a fixed code and the schema's own path, so a drifted owner is
  caught on the first call. A redirect is `unavailable` and never followed; the deadline also cancels
  a body still being read.
- On Cloudflare the deployer binds `FABRIKA_CONNECT_<IMPORT>` to the owner's proxy Worker, which carries the
  call, its URL naming the owner's host; a binding routes by the binding, not by the URL. Elsewhere the call
  goes to the owner's public origin with `fetch`. The Zerops balancer forwards `Authorization` unchanged
  (verified live, [zerops-platform.md](zerops-platform.md)).

Control joins the two sides (ADR-0022 "Principal kinds"):

- An edge is a consumer environment's import of an owner's export in the environment of the same name,
  computed from both approved snapshots. `fabrika connect add` and `pull` read the description from Control
  (`connectors.describe`), which answers the owner's approved export to its consumer only.
- A consumer deploy issues one key per owner it imports from, at `<owner>@<env>` naming the consumer, kept and
  rotated like a job key, and writes it under each import of that owner with the owner environment's
  `https://<domain>`. An owner environment without a domain fails the deploy.
- A publication that breaks an edge fails, approved or not. A consumer import must name the owner's approved
  export exactly, digest included (`run fabrika connect pull`). An owner deploy may not remove an export version
  an approved consumer imports, stop naming that consumer, remove an imported procedure, accept less input,
  change an output or change the audience; a breaking change is a new version served beside the old one. A new
  procedure and a new optional input field are compatible; an output may not gain a field, because the consumer
  parses every answer strictly.

## Who enforces each guarantee

What the paved road promises an application, and which layer keeps each promise. The layers: **types** (tsc, at the
line that breaks it), **checker** (`fabrika-check`, a refusal fails the Zerops build and the Cloudflare deploy's `check` step), **boot** (`boot` refuses to start),
**runtime** (the call is refused before anything is sent), **proxy** (the one enforcement decision, ADR-0022) and
**review** (a line of the approval diff, `packages/control/src/approval/diff.ts`, that a human approves on a protected
environment, ADR-0050). The data layer runs in the application's process: it stops honest mistakes and makes a bypass
conspicuous, and the checker's refusal of casts, `any` and suppression comments
(`packages/check/src/rules/types.ts:26`, `:30`, `:58`; a generator's output is exempt, `isGeneratedModule`) keeps the types honest. The lift column names the declarations
that step past a row; each is a closer-review line of the approval diff when it is new or its reach grows
(`diff.ts:251`). Within the application's own tables a `sql` statement is bounded only by the text rules and, on
Postgres, the runtime role, so where `sql` lifts a row, the approver's review is what holds. "None" means no declaration lifts it; a migration is then the only way, and its database code is
reviewed too (`diff.ts:292`).

| Guarantee                                                                                                                                                                                                                                                                                     | Enforced by                  | Lifted by                                                                                             | Enforcing code or approval line                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A handler runs only for a caller the proxy admitted for its endpoint, and reads who it is from the verified token                                                                                                                                                                             | proxy, runtime               | none (an anonymous kind is declared as one: review)                                                   | `packages/auth-core/src/requirement.ts:14`; `packages/auth/src/iam.ts:136`; `packages/app/src/implement/dispatch.ts:372`; "Endpoint … becomes public" `diff.ts:361`                                                      |
| An `app` endpoint runs only for a global grant of its action                                                                                                                                                                                                                                  | proxy                        | none                                                                                                  | `packages/auth-core/src/requirement.ts:21`; "the endpoint's audience (app-wide: a global grant)" `diff.ts:651`                                                                                                           |
| The handles reach rows only through the capability: every statement they build carries its scope predicate as the top-level conjunct                                                                                                                                                          | types, runtime               | `unscoped: { <table>: 'read' \| 'write' }`; `sql: 'read' \| 'write'` (a statement without a fragment) | `packages/db/src/guard.ts:110`; `packages/db/src/orm.ts:575`; "declares table `…` unscoped" `diff.ts:255`; "declares raw SQL" `diff.ts:253`                                                                              |
| A handle's operation needs the table's action for it (insert, update, delete; a column's own write action)                                                                                                                                                                                    | types, runtime               | `sql: 'write'` (a statement without a fragment); `unscoped: { <table>: 'write' }`                     | `packages/db/src/orm-types.ts:236`; `packages/db/src/store.ts:161`                                                                                                                                                       |
| A handle reads a column with its own read actions only under one of them                                                                                                                                                                                                                      | types, runtime, review       | `sql: 'read' \| 'write'` (an `unscoped` read still omits it)                                          | `packages/db/src/orm-types.ts:219`; `packages/db/src/policy.ts:596`; "Column … loses its read policy" `diff.ts:745`                                                                                                      |
| The key, the containment chain, `version` and `createdBy` are stamped, never written by a handle                                                                                                                                                                                              | types, runtime               | `unscoped: { <table>: 'write' }` takes the chain; `sql: 'write'` (a statement without a fragment)     | `packages/db/src/store.ts:665`; `packages/db/src/policy.ts:825`                                                                                                                                                          |
| Every action is the vocabulary's, and a containment column is a foreign key to its container                                                                                                                                                                                                  | types, boot, checker         | none                                                                                                  | `packages/db/src/policy.ts:368`, `:448`, `:1099`; the checker reads `src/db/tables.ts` through the same parse                                                                                                            |
| A handle writes an application table only from an `app` endpoint, by the table's action for the operation                                                                                                                                                                                     | types, runtime               | `sql: 'write'` (a statement without a fragment); `unscoped: { <table>: 'write' }`                     | `packages/db/src/orm-types.ts:428`; `packages/db/src/store.ts:538`                                                                                                                                                       |
| `ctx.db.app` lists a dimension or child table under its read action or an `appRead` one, with the columns of that action, and only counts it (no aggregate) under an `appCount` one                                                                                                           | types, runtime, review       | `actions.appRead`, `actions.appCount` in the policy; `unscoped`, `sql` read it too                    | `packages/db/src/orm-types.ts:405`; `packages/db/src/store.ts:461`; `packages/db/src/orm.ts:427`; "is read app-wide with" `diff.ts:765`; "is counted app-wide with" `diff.ts:766`                                        |
| A scoped site reads an application table only under its read action, and never writes it                                                                                                                                                                                                      | types, runtime               | `unscoped: { <table>: 'read' \| 'write' }`; `sql: 'read' \| 'write'` (a statement without a fragment) | `packages/db/src/orm-types.ts:457`; `packages/db/src/store.ts:565`                                                                                                                                                       |
| A reference table is read-only: no handle writes it, and no fragment scopes a write of it                                                                                                                                                                                                     | types, runtime               | `sql: 'write'` (a statement without a fragment)                                                       | `packages/db/src/orm-types.ts:492`; `packages/db/src/orm.ts:136`, `:625`                                                                                                                                                 |
| A query and an export write nothing                                                                                                                                                                                                                                                           | types, runtime               | none                                                                                                  | `packages/db/src/database.ts:200`                                                                                                                                                                                        |
| A job writes only inside its fenced transaction, while it holds its lease                                                                                                                                                                                                                     | types, runtime               | none                                                                                                  | `packages/db/src/orm-types.ts:236`; `packages/db/src/store.ts:647`                                                                                                                                                       |
| `ctx.sql` exists only on a site that declares it, in that mode                                                                                                                                                                                                                                | types, boot, runtime, review | `sql: 'read' \| 'write'`                                                                              | `packages/app/src/contract/context.ts:128`; `packages/app/src/implement/invocation.ts:313`; "declares raw SQL (`…`)" `diff.ts:253`                                                                                       |
| Every `ctx.sql` value is a bound parameter; one statement, read or DML, no `fabrika_*` name; on Postgres the application's schema and no `pg_*` name, on SQLite no `sqlite_*` name and no written parameter                                                                                   | runtime, checker             | none (a migration)                                                                                    | `packages/db/src/sql.ts:244`; the runtime role on Postgres (ADR-0017); on SQLite workerd's authorizer (ADR-0065); raw SQL outside `ctx.sql` `packages/check/src/rules/runtime.ts:303`                                    |
| A `'read'` statement writes nothing, also inside a writing invocation                                                                                                                                                                                                                         | runtime                      | none                                                                                                  | Postgres: the `READ ONLY` transaction of a query, `packages/db/src/sql.ts:267`; SQLite: `packages/db/src/database.ts:235`, `packages/db/src/sqlite.ts:144`                                                               |
| An application migration on Cloudflare names no `fabrika_*` table but `REFERENCES fabrika_files`                                                                                                                                                                                              | checker                      | none                                                                                                  | `packages/check/src/rules/migrations.ts:84`                                                                                                                                                                              |
| A scope fragment carries its action for the use it states: `use: 'update'` or `'delete'` needs that operation's action (`'update'` also a column's own write action) on a `'write'` site; `'read'` an action the handles read with. Where it stands in the statement is reviewed, not checked | types, runtime, review       | `sql: 'write'` (a statement without a fragment)                                                       | `packages/db/src/orm-types.ts:715`; `packages/db/src/store.ts:521`, `:560`; `packages/db/src/sql.ts:573`                                                                                                                 |
| A site's declared reach is the approved contract's, not the handler module's                                                                                                                                                                                                                  | boot                         | none                                                                                                  | `packages/app/src/implement/invocation.ts:137`                                                                                                                                                                           |
| Another application is called only through a declared import                                                                                                                                                                                                                                  | types, runtime, review       | `connect: ['<import>']`                                                                               | `packages/app/src/contract/context.ts:310`; "calls connector `…`" `diff.ts:258`                                                                                                                                          |
| A share link is issued only from a site that declares its mount                                                                                                                                                                                                                               | types, runtime, review       | `issues: '<link mount>'`                                                                              | `packages/app/src/contract/context.ts:297`; "issues share links of mount `…`" `diff.ts:262`                                                                                                                              |
| An endpoint sends no e-mail; a job sends only through the transport it declares, under a key prefixed per installation and application environment                                                                                                                                            | types, boot, runtime, review | `mailer: 'installation' \| 'own'` (a cron job)                                                        | `packages/app/src/contract/context.ts:414`; `packages/app/src/jobs/runner.ts:747`, `mail.ts:37`; "sends e-mail through the installation's mail transport" `diff.ts:278`                                                  |
| Only the one cron job that declares it learns whose access changed, and only about the application's own people                                                                                                                                                                               | types, boot, IAM, review     | `memberChanges: true` (a cron job)                                                                    |                                                                                                                                                                                                                          |
| A public procedure's handler holds only its declared actions, on application tables: an insert reads nothing back, a read needs the table's read action, an update or a remove needs an id a verified signed token carries; no role holds a public action                                     | types, runtime, review       | none                                                                                                  | `packages/db/src/orm-types.ts` (`PublicApplicationRows`); `packages/app/src/implement/dispatch.ts` (`#publicInvocation`); `packages/auth/src/app-schema.ts` (an app schema whose role grants a public action is refused) |
| A public procedure's file body is challenged, budgeted, and admitted only from an origin its row admits; its files are scanned before any byte is served                                                                                                                                      | build, proxy, runtime        | none                                                                                                  | `packages/app/src/contract/build.ts`; `packages/proxy-core/src/authorize.ts` (`admitFormOrigin`); `packages/app/src/files/kinds.ts`                                                                                      |
| A stored file is served, opened or written into a column only through a reference the request holds and may read, of the column's kind, and served only when `live`                                                                                                                           | types, runtime               | `sql: 'write'` (a statement can write any file id)                                                    | `packages/db/src/file-columns.ts`; `packages/app/src/files/kinds.ts`                                                                                                                                                     |
| A site's `fetch` reaches only the origins it declares, a job's `'public'` only public hosts                                                                                                                                                                                                   | runtime, checker, review     | `egress: ['https://…']`, `egress: 'public'` (a cron job)                                              | `packages/app/src/implement/egress.ts`; `packages/check/src/check.ts` (`cross-app-fetch`)                                                                                                                                |
| The framework's binding of the data layer and its test kit stay out of application code                                                                                                                                                                                                       | checker, runtime             | none                                                                                                  | `packages/check/src/rules/modules.ts:58`, `:108`; `packages/check/src/rules/framework.ts:149`; `packages/db/src/production.ts:22`                                                                                        |
| The application reads no environment variable and no other application's origin itself                                                                                                                                                                                                        | checker                      | none                                                                                                  | `packages/check/src/rules/runtime.ts:326`, `:131`                                                                                                                                                                        |

An application's own tests catch a handler that breaks one of these rows in a way the layers above cannot see, such
as a cache keyed by nothing; they are not an enforcer.

## Runtime boundary

Dispatch, RPC, validation, and the client use Web Fetch API types. A
`FetchService<Env>` (a type from `@fabrika/app`) is `{ fetch(request, env, exec) }`;
`serveService` returns one. Runtime adapters add process lifecycle without changing
request behavior:

- `@fabrika/app/cloudflare` exports `createCloudflareWorker()`. It builds a
  Worker-shaped `{ fetch, scheduled?, queue? }` module from a `FetchService`.
  Minimal structural types for the execution context, cron, and queues remain in
  this entrypoint. `createContractWorker()` is the Worker of a contract application: its
  `fetch` serves the SPA and link mounts' static requests itself and forwards every other request to the
  environment's Durable Object, `FabrikaApplication`, with the proxy secret, and its `scheduled` forwards the repair tick. The object boots the
  application with its environment, verifying tokens through the `IAM` binding and serving
  the SPA from `ASSETS` ([On Cloudflare](#on-cloudflare)).
- `@fabrika/app/bun` exports `createBunHandler()`. It binds one `FetchService` to
  its process dependencies and returns `fetch()` plus `drain()`. It tracks every
  `waitUntil()` promise, reports rejected background tasks through a required
  callback, and drains all pending work during shutdown. A service that already
  owns a supervised execution context may inject it; that service remains
  responsible for draining the context. `serveContract()` boots a contract
  application on `PORT`, reads IAM's key set from the issuer's
  `/.well-known/jwks.json`, serves each SPA from its build directory and stops on
  SIGTERM: it aborts the kicked runs, stops accepting requests, drains the rest of
  its background work for at most 10 s, then closes the database.

Provider authoring remains separate: an app's `fabrika.config.ts` imports its
selected provider package. Portable request code imports `@fabrika/app`; only the
deployment entrypoint imports its runtime adapter.

### A foreign runtime's host

An application on another runtime framework that owns its database (`database: 'owned'`,
[ADR-0098](../decisions/0098-an-application-on-a-foreign-runtime-owns-its-database.md)) serves its own requests and
runs none of `@fabrika/app`'s dispatch. `@fabrika/app/foreign` gives it the checks the framework runs on the proxy hop,
as the same code, so its answers cannot drift from a contract application's. The subpath is platform protocol
([ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md)): it changes only additively.

- `foreignHost(contract, env)` compiles the owned contract and refuses to start, with one `ForeignHostError` listing
  every problem, when the contract does not own its database, its digest differs from `FABRIKA_CONTRACT_DIGEST`, or
  `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID` or `FABRIKA_PROXY_SECRET` is missing or malformed. A problem names the
  variable; it may quote the application id or a digest, never the proxy secret.
- `host.admit(request)` resolves to `{ endpoint, row, principal }`, or to a `Response` the runtime returns unchanged:
  403 without the proxy's secret (the health row excepted), 503 on a missing or disagreeing `X-Fabrika-Endpoint`, 404
  when no row serves the request, 401 on a missing or invalid token, 403 on a caller or permission the row does not
  admit, 503 when IAM's keys are unavailable, and 400 on a refused content type. `principal` is `null` on an anonymous
  row, otherwise the token's `sub`, `perms` and caller kind (`human`, or `app:<id>` on an export row). Errors carry the
  framework's own bodies.
- `host.exportDescription(name)` answers an export's description endpoint, and `host.connectorAnswer(value)` an export
  procedure's result, both in the `{ result }` envelope a consumer's connector reads.

The host does not check what an application checks in its own data: a tenant role or a per-record assignment is the
runtime's authorization (ADR-0098 rule 5).

## Runtime conformance tests

The installation's services prove that a request answers the same on every runtime.
A private test fixture, `packages/app/src/__tests__/fixtures/runtime-conformance.ts`,
runs an equivalent fresh request through a direct `fetch()` of the `FetchService`,
the Bun adapter, and the Cloudflare adapter. It normalizes the response status,
headers, and text body and asserts that all three values match. The
`runtime-conformance.test.ts` suites of IAM, Control and Operations use it. It is
not part of `@fabrika/app/testing`.

Each execution receives fresh environment state and a fresh `Request`. Use these
tests for rows that are intentionally portable. Keep composition-specific
surfaces separate; for example, IAM's process health and shared-secret HTTP RPC
transports exist only in the Bun composition.

## The typed client of a contract

`@fabrika/app/client` is browser-safe. `createClient(contract, mount, options?)`
builds one function per procedure of an RPC or link mount from the contract value:

```ts
const api = createClient(contract, 'api')
await api.notes.remove({ id }) // POST /api/notes.remove, body {"id":"…"}
const shared = createClient(contract, 'shared', { key }) // POST /s/api/<procedure>
```

- The path is the one `compileContract` gives the procedure: `<prefix>/<dotted.path>`,
  a public procedure's own `http.path`, and `<prefix>/api/<dotted.path>` for a link mount
  (`procedurePath`). A procedure without input sends `{}`.
- Only declared procedures exist, the input is typed by the input schema, and the
  answer is parsed with the output schema; an answer it refuses is an `RpcError` of
  type `invalid-response`, never a value.
- **A page older than the server.** A page left open across a deploy parses the new release's answers with the output
  schemas it was built with. A field they do not declare is left out, at any depth: in a nested object, an array item,
  a record's value, the branch a discriminator names, under `optional` and `nullable`. It is in no value and in no
  error. A missing field, another type, an unknown enum value, an unknown discriminator and an unknown key of a record
  keyed by an enum are still `invalid-response`. The server stays strict: it answers only what its contract declares and
  refuses an input field it does not know, and the contract and its digest are the same.
- **A plain `z.union` in such an answer.** Nothing is left out in it, at any depth below it, so an answer with an
  undeclared field there is refused. The wire does not tell a field added to one branch from a new branch, or from a new
  enum value of another one: `{ id, status: '<new value>' }` would read as a branch `{ id }`. Write a union of objects
  as `z.discriminatedUnion`; the same branches have the same digest either way. Where the page's schema has one object
  and no union, a branch the server's contract put beside it reads as that object with undeclared fields. Add a field or
  a procedure instead, or declare the union in one release and answer its new branch in the second.
- `key` sends a `px_` key as `Authorization: Bearer` and no cookie. A link mount's
  client needs it: the share key is the caller. In a browser, a client with a key
  refuses a `baseUrl` of another origin. Without a key the request is same-origin and
  carries the session cookie.
- An input that does not serialize rejects with an `RpcError`.
- An error envelope, or a proxy denial, is an `RpcError` with `type`, `httpStatus`,
  `issues`, `loginUrl` and `data` (what the caller acts on beside the message, unparsed). `bounceOnAuth` sends the browser to sign in on a 401 that
  carries a login URL, as `createRpcClient` does.
- **The HTTP shape.** A procedure whose `http` declares `GET` (or a query that answers a file or declares `cache`) is
  called with `GET`, its input in the URL. The client sends no `http.query`: such a procedure is for a native form or
  a link that `ctx.url` builds.
- **Files.** An input whose fields hold a `Blob` goes as `multipart/form-data`: the JSON of the other fields first,
  then each file under its field's name; an input with none stays JSON. A file field's type is a `Blob` on the client.
  A procedure whose output is a file (or an `attachment()`) is no function: `download(api.x, input)` fetches it with
  the caller's credential and answers a `DownloadedFile` (a `File` with `blob()`, `stream()` and `save()`). In a browser
  `download` also offers an `attachment()` as a download under its declared name; a file output it only answers.
  `fetchFile(api.x, input)` is the same call, with the same input, credential and refusal, that offers nothing: a page
  that packs several attachments into one archive, or shows one, reads the file and saves only its own result. The
  answer is one `Blob` of the whole body: pass it on as it is or read a large one through `stream()`, because
  `arrayBuffer()` copies it into memory. In a screen, `useFetchFile(api.x)` of `@fabrika/app/react` answers that
  function on the provider's client. A `GET` file procedure also has `api.x.url(input)`, the URL a same-origin page
  links to (`<img src>`, `<a download>`). A client with a key has no `url`: a key never goes into a URL, so a link page
  downloads.
- **`redirect()`.** The client sends `Accept: application/json`, so a `redirect()` procedure answers it `{ to }`
  instead of a redirect that `fetch` would follow; the caller decides whether to navigate.
- **`requestKey`.** `api.x(input, { requestKey })` sends the key as `Idempotency-Key`: a repeat with the same key and
  input is answered from the receipt of the first commit ([Repeated requests](#repeated-requests)). One key per
  submission, the same for each retry of it.
- `ResultOf<F>` and `InputOf<F>` name a client procedure's answer and its input as the caller writes it.

## Testing a contract application

`@fabrika/app/testing` exports `testKit(app, options?)`. It boots the application as
its generated entrypoint would, for the audience `<app>@test`, behind the production
proxy decision and a stand-in for IAM; it has no test-runner dependency. An
application on `@fabrika/db` passes its connection as `options.database`, which the kit
hands to `boot` as a runtime adapter does; without one it does not boot. Test files of the
author's that boot the application on a database run in one process too: a later kit of the same application takes
its data layer over from the earlier one, which must have drained the work its requests left, and boots on the
contract the process already compiled and hashed. The template's `test` script passes `--isolate`, which gives each
file fresh modules; `bun test --parallel=N --no-isolate` runs many files per worker, and needs files that leave no
module state, clock or mock behind.

```ts
const kit = testKit(app, { database: postgres.database }) // app: the default export of src/app.ts
const editor = kit.testCaller([{
	role: 'editor',
	scope: { type: 'workspace', value: 'w1' },
}])
const api = createClient(contract, 'api', { fetch: kit.browser(editor) })
```

- `kit.testCaller(grants, { kind, via })` makes a principal of the test IAM. A grant
  is an action or a role of the contract, global or in one scope; a role resolves to
  its actions in that scope, and a membership role needs a scope of its dimension.
  A human signs in with a session (`cookie`) or a `px_` key; `machine` and `link`
  callers present a key. A `link` caller's key is bound to one object with
  `{ kind: 'link', link: { mount, chain } }`: the object first, then each value containing it.
- The kit boots with a stand-in for IAM's membership transport (`kitMembership`,
  `packages/app/src/testing/membership.ts`), whatever the contract declares, so an application that creates scopes,
  manages members or issues share links tests them without a transport of its own, and so does the policy isolation
  kit's probe. It answers a member directory (`ctx.members.list()` and `get`) from the kit's callers: each caller's
  membership roles in the scope, labels only to a `members.manage` holder or where the dimension declares
  `directory: 'labels'`, `lastSignInAt` (`testCaller`'s option) only to a `members.manage` holder, the application's own directory from every caller holding a role of the contract, and `not_allowed` to a caller without the dimension's `members.list` there (a list) or the
  endpoint's action on the chain (a lookup). It answers the writes under IAM's rules for the caller's grants: a
  single-use delegation grant per request, `members.manage` on the value itself, an assigning role (`assignableBy`)
  there or, an application-wide one, globally, every action of the role assigned, a link mount's `issuedBy` and grants
  on its chain, the last creator's revoke (`last_creator`), IAM's input bounds, a credential of another application,
  an expired token and a connector. A role it assigns or revokes, and the creator role of a value it creates, is live
  as in IAM: the directory, its own checks and the next token the kit signs for that principal read it.
  `kit.acceptInvitation(invitationId, person?)` is IAM's onboarding as a test step: the invitation closes, and
  `person`, or a new person labelled by the invited address (`external` for an external role), holds the invited
  role from then on. As IAM, it first refuses an external `person` for a role not declared external (`not_eligible`)
  and an invitation whose inviter can no longer give the role, by its live roles and permissions (`not_allowed`),
  and leaves the invitation open. `options.membership` replaces the stand-in with the test's own `IamMembershipRpc`; that kit
  accepts no invitation.
- `kit.runJob(name)` runs a cron job once, as `fabrika job run <name>` does: under its lease in
  `fabrika_job_leases`, with the actions IAM signs for its key, its writes fenced. It answers the run's result
  (`{ status: 'succeeded', attempts }`). It first waits for the runs a `ctx.kick` started through
  `kit.fetch`. `kit.drain()` waits for them without running a job, and each method of the endpoint access
  kit drains before it answers, so no test closes the database under a kicked run. `FILE_SCAN_JOB` runs the scan of
  `scan: true` file kinds with the kit's `scanner`, and `FILE_SWEEP_JOB` the sweep of stored files.
- `kit.disable(person)`, `kit.enable(person)`, `kit.revokeRoles(person)` and `kit.erase(person)` are an administrator's
  changes in IAM: the person's next request is answered as IAM would answer it, and `kit.runJob(MEMBER_CHANGES_JOB)` reads
  the change and runs the job that declares `memberChanges`. The first such run records the kit's people and starts no work,
  so run it once before the change. A kit given its own `membership` has no such person and throws.
- A failed request or job names its code and reason only, as in production. `options.revealHandlerErrors` (a
  `HandlerErrorSink`, the one `fabrika app dev` passes) also receives what a request's 5xx or a job attempt threw,
  whole: a handler's own error, or a framework failure with the message its log line withholds. A sink that throws
  changes nothing of the failure. The kit sets none by default: the platform build's test step echoes the test run's
  output into its build log, and a refusal's message may quote a value.
- `kit.mail` is the stand-in transport of every job that declares `mailer` (a `MemoryEmailSender` of
  `@fabrika/email/memory`, re-exported by `@fabrika/app/testing`; `TestKitOptions.mail` replaces it, for example with
  `capabilities: { idempotent: false, confirmation: 'queued' }`). `accepted` is what reached the inbox, once per key,
  and `handoffs` every send that passed validation, with its answer; `refuse`, `unavailable`, `unreachable`,
  `loseAnswers`, `during` and `heal` inject and clear faults. Each message carries the transport's key,
  `transportMailKey(kit.mailKeyScope, key)`.
- An SPA mount whose built directory exists under `options.root` (the working directory when omitted) is served from
  it as the Bun deploy serves it (`diskAssets`): a file by its path, every other page route of the mount by its
  `index.html` (a missing asset is 404); a mount not built is an empty HTML document, and `options.assets` replaces both.
- `fabrika app dev` (`packages/cli/src/app-dev.ts`) serves the application through this kit (`devKit`, the kit with
  its stand-in IAM) on a loopback port, to click through its screens: a throwaway schema of
  `FABRIKA_TEST_POSTGRES_URL` migrated from `db/migrations/` and dropped on exit, the SPAs from their built
  directories, file objects in memory, and the application's variables from `dev/dev.env` over the environment without
  the `FABRIKA_*` names. A public procedure's challenge passes (`passingChallenge`). A job's mail goes to the kit's stand-in
  (`kit.mail`), and the mail view lists it with the invitations the stand-in IAM sent, newest first, at most 200: the
  recipient, the subject, the job's key, the time and the transport's answer. A job's message opens at
  `/__fabrika/dev/mail/<id>` with every field, its text, and its HTML in a `sandbox=""` `srcdoc` frame under the page's
  `default-src 'none'` policy, so it runs no script and loads nothing. An invitation's row shows the subject IAM would
  send, and its message opens at `/__fabrika/dev/mail/<invitation id>` the same way, written as IAM writes it
  (`iamMessageTemplate` of `@fabrika/auth-core`): in the invitation's language, else the one the mailbox's person keeps
  from an earlier accepted invitation, else the application's, from the application's `mail` template of that
  language or IAM's own wording, with the dev accept route as its link and this server's address as `{{appUrl}}`. The
  page around it keeps the application's language and offers the row's accept (or continue-as) button, since a link
  inside the frame opens nothing. Every request the process sends to `https://outbox.invalid` (`DEV_OUTBOX_ORIGIN`, the dev outbox, for another outside service) is captured, answered
  200 and listed in a section of its own. A `ctx.kick` starts its job.
  Once the seed is done, the contract's cron jobs run in the UTC minute their schedules name (`devKit`'s `cronJobs()`,
  `packages/cli/src/app-dev-cron.ts`), each run as `kit.runJob` runs it, but beside a kicked run instead of after it:
  one run of a job at a time, two jobs at once, a due job waiting for a place until its minute ends, and no catching up
  on minutes the machine slept through. `--cron=<job>`, repeatable, runs the named jobs only and `--no-cron` none. A stop
  waits five seconds for running jobs, kicked ones too, and then aborts them (`JobRunOptions.signal`); the process ends
  within six seconds. The framework's own file jobs do not
  run.
  What the seed throws is printed with its stack, and so is what a request's 5xx or a job attempt threw
  (`BootOptions.revealHandlerErrors`), after the log line that names its code and reason. A seed module (`--seed`, or `dev/seed.ts`)
  default-exports a `DevSeed`: it gets the kit and `DevOutside`, whose `outbox()` reads the dev outbox and `mails()`
  the jobs' mail (`DevMail`, oldest first), writes through the endpoints, and answers personas (a person the kit made), link pages (a URL `ctx.links` answered) and labelled scope
  values. `/__fabrika/dev` picks the caller: a persona, a role of the vocabulary held app-wide or in one scope value,
  or anonymous; a cookie keeps the choice, which never reaches the application, and the kit's own session never leaves
  the process. A sign-in the proxy answers (a redirect to the kit's IAM, a 401's `loginUrl`) points to the picker.
  Every SPA page it serves gets a same-origin toolbar script (the kit's `script-src 'self'` admits it; `app dev`
  changes no policy): who the browser is, a persona switch, the link pages, the invitations the stand-in IAM sent, each
  with a link that accepts it as IAM's onboarding does, the jobs' mail, and the dev outbox's messages. The stand-in IAM signs no password, so there is no reset
  mail. It listens on `127.0.0.1`, `::1` or `localhost` only, answers no request addressed to another host name, and
  prints its address and nothing of the environment.
- The kit's stand-in IAM mints for the key of a share link it issued through `ctx.links`, as IAM resolves a link key:
  the mount's grants on the link's object, bound to its chain, until the link is revoked. A job's own key, and the
  tokens the kit signs for it, are its credential at the stand-in's link operations, as at IAM's: its declared actions
  app-wide, its declared `issues` mount only, and only links it issued; so a job's `ctx.links` works in a plain kit and
  under `fabrika app dev`.
- The stand-in ends a person's sessions as IAM does: after `ctx.signOuts` confirmed, every caller the test made for that
  person before it is signed out (401), a new `testCaller` of the same id is a new sign-in, and their `via: 'key'` caller
  goes on. `kit.signOuts.unreachable()` makes IAM miss the requests, `loseAnswers(n)` makes it carry the next `n` out and
  lose the answers, `heal()` brings it back. A kit with a `membership` of its own has none of it.
- `kit.fetch` takes a request as it reaches the proxy; `kit.browser(caller?)` adds
  what a page of the application sends: `Sec-Fetch-Site: same-origin` and, unless the
  request's credentials are `omit`, the caller's session cookie. Both refuse a host
  other than the application's.
- A caller whose token would exceed `MAX_APPLICATION_TOKEN_BYTES` (24 KiB) is refused with
  403, as IAM refuses to sign it.
- Only test files may import the kit: `@fabrika/check` reports `test-only-import`
  for `@fabrika/app/testing` (and its subpaths), `@fabrika/db/testing`, or a test
  module, loaded from any other file, a directory index included.
- The proxy decision runs first, and it is production's: proxy-core's verify service
  over `contractProxyTable(kit.artifact)`, with the kit's IAM (`kit.iam`) behind it. A
  denial or a login answer reaches the test as the proxy sends it: canonical path (400),
  `planEndpoint` (no endpoint is 403), a `px_` key whose caller kind must be a caller
  (401 unknown, 403 wrong kind) or the session (401 when `human` is not a caller, the
  login answer when there is none), the requirement (403) and admission (cross-site
  403, media type 400). An allow forwards `X-Fabrika-Endpoint` as production does.
- A request loses every `X-Fabrika-*` header, `X-Request-Id` and the forwarding
  headers before the decision, and the `__Host-px_*` cookies before the application.
  It carries the proxy's token, signed by the kit the way IAM signs, and the real
  verifier and dispatcher answer it.
- `options.connect` wires each import: the owner's origin, the key, and the `fetch`
  that reaches the owner — usually another kit's `fetch`, so a connector call meets the
  owner's own proxy decision. The owner kit issues the consumer's key with
  `testCaller(grants, { kind: 'app', app: '<consumer>' })`, an `app` token as IAM signs it.

### How the enforcement is tested

The proxy and the data layer (`@fabrika/db`) are the enforcement, and fabrika tests them once:
`@fabrika/app`'s `policy-enforcement.property.test.ts` generates vocabularies, tables and policies and drives the
isolation kits over them on SQLite, and on Postgres when `FABRIKA_TEST_POSTGRES_URL` is set. An application carries no
test of the enforcement; its own tests check what its handlers decide.

A handler can still leak what it reads outside the access form: `ctx.sql` without its scope fragment, a cache kept
between requests. An application that opts in calls `leakSweep(app, tables, database, options?)`
(`@fabrika/app/testing/isolation`) once in its suite; nothing requires it, and no file is generated. The sweep plans one
case per `on`, `in` and `over` endpoint from the compiled contract, in memory, and runs it through the endpoint access
kit: a caller of another scope asks first, then a caller of the own scope. A case fails when the own answer holds a
value of the other scope's rows, or, for a query, when the own answer changes after one row of every dimension and
child table was added in two fresh chains that no caller of the case holds (a count or a sum that forgets its scope).
Everything it cannot check is a hint printed after the run, never a failure: an input no sample admits, a row the
seeder cannot write, an own answer that is a refusal or a 5xx, a query whose answer changes between two asks by itself,
an endpoint that declares `unscoped`. `options.inputs` lays fields over an endpoint's sample and `options.seeds` gives
the addressed row's state.

The same call asks every procedure that declares `session: 'live'` with the own key of a person who holds its actions, and
fails unless the answer is 403 `session_required`. This case has no hint: the refusal comes before the input is read.

An application's Postgres-backed test opens a test database with `@fabrika/db/testing`'s `testDatabase`: a fresh
schema `app_test_<database>_<hex>` that the real migration runner fills with the framework's tables and then `db/migrations/`, as
`fabrika db migrate` does. Without `FABRIKA_TEST_POSTGRES_URL` it prints the standard skip message and the file
registers no test; `FABRIKA_TEST_POSTGRES_REQUIRED=1` turns that into a failure. The Zerops build runs the tests
before any database: it counts those skip lines and reports `fabrika-tests: N Postgres-backed test files did not run`,
and no later step runs them.

- **Throwaway schemas.** A schema is held by a session-level advisory lock derived from its
  name, taken before it exists and kept for its whole life. Every test database first drops
  the `app_test_*` schemas whose lock it can take (a run that crashed or was killed) and
  never one whose lock is held (a live run, in any process). The lock is one database's and
  roles are the whole server's, so the name carries the database's OID: a run leaves the
  roles of another database alone, unless that database is gone. Several working copies may
  test on one server, each in a database of its own. A schema is dropped again when
  its migrations fail, and `close` runs every cleanup step. Every application plan refuses a
  migration that names `public`, an `app_…` or a `fabrika…` schema, quoted or not, so neither
  the test run nor `fabrika db migrate` can reach a live schema; names resolve through the
  runner's `search_path`. A file is classified before any SQL runs (ADR-0017): tables,
  indexes, enum types, renames, drops, truncates, comments and backfills are paved; functions,
  triggers, views, rules, policies, `DO` and an expression that calls
  anything but a paved built-in are deviations the approver reviews; what escapes the schema,
  the transaction or the platform (another schema, a framework `fabrika_*` table, `COPY`,
  `GRANT`, a domain, a `serial` column or sequence, a routine overload, `SECURITY DEFINER`, a foreign language, dynamic `EXECUTE`, a call outside the
  function allowlist, a rule with several actions) is refused. Access tables are written only by the platform: a function or procedure body or a
  rule action that writes one (a table that confers a relation or reveals a node, and a table a principal path or a relation's condition reads)
  or a view over one, a `BEFORE` or `INSTEAD OF` trigger or a rule on either, and a rename of another relation to either's name, are refused too, by Control's snapshot read and
  `fabrika-check`, which read the access tables from `src/db/tables.ts`. A check before each commit rolls back a file that leaves an
  escape or an object no migration declares in the schema.
- **The suite stays whole.** The checker refuses `mock.module` of `bun:test`, of `@fabrika/*` and with a computed
  specifier (`mock-module`), and a `bunfig.toml` that sets `[test] root`, `pathIgnorePatterns` or `retry`
  (`skipped-test`). The kits refuse to load or run in a process the generated entrypoint started
  (`markProductionProcess`, one non-configurable property of `globalThis` that every installed package copy reads).

## The agent skill

`@fabrika/app`'s `skill/` (the skill `fabrika-app`) is the one text that tells a coding agent how to write an
application. `SKILL.md` leads with the paved road in code, the declared steps off it, the loop (migrate, codegen,
typecheck, `fabrika-check`, the tests) and when to ask the human; `references/<topic>.md` holds one topic
each: `start`, `app-setup`, `table-and-migration`, `endpoint`, `jobs`, `files`, `public-intake`, `spa`,
`webhooks-links-connectors`, `tests`, `dev` and `errors`. Its frontmatter `version` is the package's. Three places carry it, all read through
`@fabrika/app/agent-skill`:

- `fabrika builder init` installs every file verbatim as `.claude/skills/fabrika-app/` and
  `.agents/skills/fabrika-app/`, from the `@fabrika/app` the application installed (`installedAppAgentSkill`), else
  from the builder's own copy;
- Control's MCP server answers it from the read-only tool `get_app_rules`, which its `instructions` name: the body, or
  one reference file by `topic`, headed by the version, with a warning when the workspace given as `workspaceId` pins
  an `@fabrika/app` range the version is outside;
- the template's `AGENTS.md` is `renderAgentsFile`: the body under a generated-file marker, then an index of the
  reference files, each with its topic, its heading and its path in the installed `@fabrika/app`.
  The template is `examples/zerops-app`. This repository does not commit its `AGENTS.md`, so two changes of the skill
  never conflict on it: `release.ts example-pin` renders it into the standalone repository, and the local stack's
  Notes fixture renders it the same way.

Every code block names its file and is checked: `skill-code.test.ts` compiles the blocks as one application with the
skill's own `tsconfig.json`, classifies its migrations as the runner does, and on Postgres migrates them. Change the
rules in `skill/` only, and keep them to what is built.

## What the platform writes into an application

A deploy writes a small, fixed set of names into the deployed application's environment on every
provider — `managedEnvironment`. They are not application configuration: each is one value per
installation or per deploy that the control plane is the only thing to know, so an application neither
commits them nor sets them, and an application VARIABLE of the same name is refused at deploy
([ADR-0035](../decisions/0035-the-platform-owns-the-application-iam-issuer.md)).

| Name                                                           | What it is                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `FABRIKA_IAM_ISSUER`                                           | The IAM origin: the `iss` of every token the app verifies, and its JWKS base    |
| `FABRIKA_IAM_APP_ID`                                           | The IAM application id `<app>@<env>`: the `aud` of every token the app verifies |
| `FABRIKA_RELEASE`                                              | The deploy-scoped release name                                                  |
| `FABRIKA_OPERATIONS_DSN`                                       | The browser-safe public ingest DSN for this application environment             |
| `FABRIKA_APP_ID`, `FABRIKA_ENVIRONMENT`, `FABRIKA_SERVICE_KEY` | The ingest coordinates that DSN reports under                                   |

A deploy of an approved contract with a job that declares `mailer: 'installation'` also writes the mail transport
([outbound email](outbound-email.md#applications)). An application on framework 0.7 on Zerops gets the relay:
`FABRIKA_EMAIL_PROVIDER=platform`, `FABRIKA_PLATFORM_MAIL_URL` (Control's public origin, plain) and
`FABRIKA_PLATFORM_MAIL_KEY` (its environment's transport key, sensitive). An older release gets every `FABRIKA_EMAIL_*`
name Control holds, sensitive on Zerops, or `FABRIKA_EMAIL_PROVIDER=none` when Control has no transport. On Cloudflare
such a deploy always gets the set, its credentials as Worker secrets, since the Worker runs no relay. With an invalid
transport, Control refuses a deploy that hands the set before any effect. A deploy after the contract stops declaring it removes
them. An application cannot set a `FABRIKA_EMAIL_*` or `FABRIKA_PLATFORM_*` variable of its own: both families are
framework-only.

Every deploy also writes `FABRIKA_APP_ORIGIN`, the environment's public origin that `ctx.url` builds links on (`null`
removes it from an environment without one), and `FABRIKA_TOKEN_KEYS`, the environment's signed-token keys, `null`
unless the approved contract declares a token purpose. Each workload of the approved contract gets its key: a job
`FABRIKA_JOB_<NAME>_KEY`, a webhook `FABRIKA_WEBHOOK_<NAME>_KEY` and a public procedure
`FABRIKA_PROCEDURE_<ID>_<8 hex>_KEY`.

Control parses what it hands a deploy once (`parseManagedEnvironment`, `@fabrika/auth-core/src/managed-environment.ts`)
and marks each credential (`isManagedCredential`). On Cloudflare the identities, origins and the release are Worker vars,
and every credential, `FABRIKA_PROXY_SECRET` among them, is a Worker secret uploaded with the version
(`wrangler deploy --secrets-file`); on Zerops a credential is a sensitive service variable. Each deploy then removes the
managed variables it no longer writes (`staleManagedVariables`).

A name whose value the installation cannot supply is REMOVED from the service rather than left stale —
an app verifying against a previous installation's issuer is worse than one that fails to boot.

Everything else an app needs per environment is its own `pipeline.vars`, which are inputs to the app's
CONFIGURATION rather than its runtime environment: the deploy makes each declared name available while
the app's config is compiled, and the config decides what to do with it. A variable the artifact does
not declare is refused where it is set.

## Who calls

A handler's `ctx.principal` comes from the verified token. A `human` caller is
`{ kind: 'user', id, label, email }`: `email` is the token's `email` claim, the mailbox IAM
recorded for the person (lower-cased), and `label` the spelling IAM displays. The signature
authenticates that IAM recorded it; it does not prove the person controls the mailbox beyond
what the login method checked. A `machine` caller is `{ kind: 'service', id, label }` and has
no address, and neither has a link holder or a connector. A person an application asserted at a terminal also has
`terminal: { id, label }`, from the token's `terminal` claim; every other principal has none. `boot` refuses (401) a `human` token
without the claim: upgrade IAM first, and an application to this version only once 300 s (the
token lifetime) have passed, and roll an application back before IAM
([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md) rule 6).

Every member SPA serves `<prefix>/__fabrika-me.json` to the person its access admitted, from
the same token and without asking IAM:

```json
{
	"label": "Ann@Example.com",
	"email": "ann@example.com",
	"actions": {
		"app": ["positions.read"],
		"scopes": [{ "type": "org", "value": "acme", "actions": ["tasks.read"] }]
	}
}
```

`app` holds the actions granted globally, `scopes` each value with its own, sorted by
dimension and value; a pattern grant (`*`, `tasks.*`) is listed as the contract's actions it
covers. `parsePageCaller` (`@fabrika/app/client`) reads it. It is information for the page,
never a check: every endpoint decides again. A public SPA answers it 401, because the proxy
forwards no token to an anonymous kind. The test kit serves it for a test caller, whose
`email` is `<kind>-<n>@<app>.test` or the `email` option, lower-cased.

### A procedure only a live session reaches

`session: 'live'` on a query or a mutation of a group whose one caller is `human`
([ADR-0104](../decisions/0104-an-endpoint-may-need-a-live-browser-session.md)) admits a person signed in to a browser at
IAM and nobody else. The proxy refuses the person's own `px_` key and a session asserted at a terminal with 403
`session_required`, right after the caller kind; `request-checks.ts` repeats it over the token (`liveSession` of
`@fabrika/auth-core`), so an application behind an older proxy refuses the key too. The contract build refuses the field
beside another caller, on a public, link or export procedure, on a `defineContract` one, and with
`admission.origins` other than `'same-origin'`.

The handler has `ctx.session: { id }`, the token's `sid`: the application's own session at IAM. It is stable for as long as
that session lives and another one on every device. It is an id, never a credential, so it may be stored to compare a
later request with ("show the value only where it was asked for"). A browser that lost the application's cookie gets a new
session from IAM's sign-in, so treat a mismatch as "ask again", not as an attack. No other handler has `ctx.session`.

It proves the session of a person who signed in, not that a person sits at the browser: an agent that drives the browser
passes.

## Installing an SPA as an application

Every credentialed SPA mount (access `member`, an action or `app`) can be installed by a browser as an application in
its own window ([ADR-0087](../decisions/0087-an-spa-mount-is-installable-under-its-own-access.md)). The framework serves,
under the mount's own access and before the asset server:

- `<prefix>/__fabrika-app.webmanifest`, the web app manifest, as `application/manifest+json`: `name` is the contract's
  `displayName` (or its id), followed by `· <mount>` below the root; `short_name` at most 12 characters (the root
  mount: the name, else its first word, else its first characters; below the root: the name and the mount, else the
  first word and the mount, else the mount); `id`, `start_url` and `scope` the mount, `<prefix>/`; `display:
  standalone`; the mount's colour as `theme_color` and `background_color`; the 192 px and 512 px icons, the 512 px one
  also as `maskable`.
- `<prefix>/__fabrika-icon-180.png`, `-192.png` and `-512.png`: the mount's colour with the name's first letter or
  digit in white, drawn by the framework (`installable.ts`). The root mount's hue follows from the application id; a
  mount below the root turns it by 90° to 270°, by its own name (`mountHue`).

The root mount's scope `/` covers the whole host, so its installed window also opens the other mounts' pages; a mount
below the root keeps its window to its own prefix. A scope cannot exclude a path; the proxy decides every request.

Every HTML answer of the mount gets `<link rel="manifest" href="…" crossorigin="use-credentials">` and
`<link rel="apple-touch-icon" href="…-180.png">` at the start of its head: after `<head>`, or, in a page that omits
that tag, after the DOCTYPE and `<html>` (`headInsertionPoint` in `html.ts`, where the share bootstrap goes too).
Without `use-credentials` a browser fetches the manifest without the session, and the proxy refuses it. A visitor
without a session gets the mount's refusal for these files too (a bounce on navigation, else 401). A public SPA mount
and a link mount serve none of it. No service worker is installed and no answer is cached: an installed application
needs the network, keeps only its manifest and icons on the device, and its sign-in after an expired session is IAM's
page inside its window.

The contract build refuses a contract in which another endpoint takes the `GET` of one of a mount's own files (its
browser config, its caller document and, on a credentialed mount, these), naming the path and the endpoint.

## Browser error reporting

Fabrika supplies an application's Operations ingest settings as three managed
runtime values:

- `FABRIKA_OPERATIONS_DSN` is a browser-safe public DSN scoped to one application
  environment.
- `FABRIKA_RELEASE` is the current deploy-scoped release name.
- `FABRIKA_ENVIRONMENT` is the environment's name.

Every SPA mount of a contract application (`c.spa`, member or public) serves
`<prefix>/__fabrika-config.json` with these three values, `{ "dsn": …, "release": …, "environment": … }`
(`null` when unset), and under `public` (present only when there is one) the public values the contract names: each
public procedure challenge's `siteKey` on every SPA mount, and the variables the mount lists in
`c.spa(prefix, { browserConfig: […] })` on that mount only, by variable name. A signed-in mount of a contract with
`realtime` adds `live` ([above](#in-the-page)). Nothing else of the environment reaches it. A named variable
that is not set refuses the boot, and the contract refuses a variable that is both a challenge's
secret and public; a member SPA's answer needs a
member's session like every file of its mount.

`FabrikaProvider` (`@fabrika/app/react`, `src/client/error-reporting.ts`) reads that file
when it mounts, and again after a while when no answer came. With a DSN, it sends every uncaught error and unhandled rejection of the
page to the ingest as one Sentry error event: the exception's type, message and stack
frames, the release, the environment, and the page's address without its query and
fragment. It sends a simple request (the DSN's key in the query, a `text/plain` body), so
the proxy's `connect-src`, which admits the ingest origin, is all it needs. It drops an
error equal to the one just sent and stops after 20 per page; `reportErrors={false}` turns
it off, and a missing or DSN-less config (local development, a test) installs nothing.
`tests/browser/operations-sdk-ingest.test.ts` proves the round trip on the local stack.

An SPA build writes each script's source map beside it (`sourcemap: 'external'`), and no
SPA or share-link mount serves a `.map` file (404): the platform build uploads the maps to
Operations for the release the page reports
([operations errors](operations-errors.md#release-source-maps)).

A request that answers 5xx is one error event too (`RequestFailed`, logger
`fabrika.requests`): the endpoint id, the proxy's request id, a fixed failure code and the
release, at most `MAX_FAILURE_REPORTS_PER_MINUTE` (30) per process and minute. A framework refusal adds
its reason from a closed catalog — `@fabrika/db`'s `QUERY_REFUSALS` and `CAPABILITY_ERRORS`,
the runtime's `CAPABILITY_REFUSALS` and `SERVER_FAULTS` — and the log line adds that reason's
fixed text. The log line never carries the error's name or message.

A request's and a job's event also carries what was thrown, before the framework's own
exception: its type, its message, its stack frames and its causes
([ADR-0059](../decisions/0059-application-server-errors-carry-their-stack-and-message.md)).
A framework refusal sends its reason and catalog text instead of its message. Every text is
scrubbed in the process first (`jobs/scrub.ts`): the values of the secret `FABRIKA_*`
variables and of application variables named as secrets, JWTs, authorization schemes,
credential headers, URL userinfo and credential query parameters. The event never carries the
input, a header or row data. With a DSN, a Bun process also reports a startup that throws, and
once it serves, its first uncaught exception or unhandled rejection, then fails as Bun does; a
Worker reports an isolate's first failed boot and its unhandled rejections. Operations' side of
these events: [operations errors](operations-errors.md#application-server-reports).

The tested compatibility profile is deliberately narrow. Fabrika accepts the
envelope authentication query and an `event` item for a captured browser
exception. It parses the exception, JavaScript stack frames, release,
environment, level, tags, and optional SDK fingerprint used for grouping.
Non-event items are not processed; bounded item types such as `client_report`
are ignored when an envelope also contains an event. Tracing, sessions, replay,
logs, metrics, and general Sentry protocol compatibility are not supported by
this witness.
