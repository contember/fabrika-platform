# references/webhooks-links-connectors.md — webhooks, share links, connectors and relays

Each of these lets someone in who is not a signed-in member of the scope. Ask the human before you add one, and say
what it lets that caller do.

## Webhooks

```ts src/github/endpoints.ts
import { WebhookSecret } from '@fabrika/app/contract'
import { z } from 'zod/v4'
import { app } from '../app-kit'

const RepositoryEvent = z.strictObject({
	action: z.string(),
	repository: z.strictObject({ full_name: z.string().max(200) }),
})

/** A repository created in the bound GitHub account becomes a project of the org the binding is for. */
export const github = app.webhook('/hooks/github', {
	scheme: 'github-sha256',
	boundTo: 'org',
	actions: ['tasks.write'],
	input: RepositoryEvent,
})
	.handle(async ({ input, ctx }) => {
		if (input.action !== 'created') return
		await ctx.db.in(ctx.refs['tasks.write']).projects.insert({
			name: input.repository.full_name,
		})
	})

const Connect = z.strictObject({
	orgId: z.string(),
	account: z.string().regex(/^(installation|repository):\d+$/),
})

/** Binds an org to a GitHub account: answers the secret and the URL once. */
export const integrations = app.group({ callers: ['human'] }, (r) => ({
	connectGithub: r.mutation({
		input: Connect,
		output: WebhookSecret,
		access: { action: 'members.manage', on: 'org', from: 'orgId' },
		binds: 'github',
	})
		.handle(({ input, ctx }) =>
			ctx.webhooks('github').bind(ctx.target, input.account)
		),
}))
```

- Mount it by name in the contract: `github,` beside `api`, and the group in `api`. It answers
  `POST /hooks/github/:bindingId`.
- A binding is made by a procedure that declares `binds: '<webhook>'` and calls `ctx.webhooks('<webhook>').bind(ref,
  account)` with a capability on the bound value (`ctx.target`, an org here), in its transaction; `unbind(ref, id)`
  removes one. The `Ref` must come from an IAM grant: one held through a relation, a member reveal or a secondary
  path is refused, because the binding would outlive the rows that hold it. A GitHub account is `installation:<id>` or `repository:<id>`. The answer carries the secret and the URL
  once.
- The framework checks the signature, the account and the input (undeclared fields are dropped).
  `ctx.refs['<action>']` is a `Ref` of the bound org for each declared action.
- It claims the delivery key (a digest of the binding, the event's id where the scheme signs one, and the body) under a
  lease before the handler runs, marks it complete in the handler's transaction, and answers a delivery it already ran in
  the last 30 days without running it again. A copy that arrives while another one runs gets 503 with `Retry-After`. A
  handler that outlives `limits.timeoutMs` still commits; only `ctx.signal` ends, so one that stops there with work left
  calls `ctx.signal.throwIfAborted()` and never returns early. A sender that hangs up does not end it. A handler that
  throws commits nothing, and a process that dies before the commit leaves the lease to expire, so the provider's next
  redelivery runs it again from nothing. So make every effect idempotent, and key an external effect after
  the data work on `ctx.delivery.key`; never rely on exactly one run.
- An idempotent write needs no `sql`: `insert(values, { onConflict: { columns: ['<unique column>'], do: 'nothing' } })`
  (or `do: 'update'`) on a unique index (`references/table-and-migration.md`).
- **The verifier.** `scheme` is a preset or a shape the framework computes against the binding's secret; never verify
  a signature yourself:

  | `scheme`                                                                                                  | For                                                                      |
  | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
  | `'github-sha256'`                                                                                         | GitHub; it also checks the account                                       |
  | `'standard-webhooks'`                                                                                     | senders of the Standard Webhooks spec                                    |
  | `'stripe'`                                                                                                | Stripe                                                                   |
  | `'slack'`                                                                                                 | Slack events, slash commands and interactivity (JSON or a form)          |
  | `'twilio'`                                                                                                | Twilio callbacks (a form, or JSON); signs the public URL                 |
  | `{ hmac: { header, algorithm, encoding, prefix?, timestamp?, signed: 'body' \| 'timestamp.body', id? } }` | most other HMAC senders (Shopify, …)                                     |
  | `{ basic: true }`                                                                                         | a sender that sends the secret as a Basic password (an inbound mail API) |
  | `{ bearer: true }`                                                                                        | a sender that sends the secret as `Authorization: Bearer <secret>`       |

  A signed timestamp must be within five minutes. `id` must be the event's own and the same on every attempt: a new one is a new event. Slack's URL check (`url_verification`) is answered for you. A form's
  fields are the input, as strings or the scalars the schema reads.
- **A secret the provider issues.** Stripe, Slack and Twilio show their signing secret only after you register the
  URL. Bind first, show the URL, then take the provider's secret in a second mutation with the same `binds` and call
  `ctx.webhooks('<webhook>').setSecret(capability, id, secret)`; until then deliveries are refused (401).
  `setSecret` answers `false` when the value has no binding of that id. A `basic` or `bearer` secret never contains
  `px_`: the proxy removes a platform key from every request.
- **`boundTo: 'app'`** gives one binding for the whole application, for a provider with one endpoint per account
  (Stripe). Its handler holds its `actions` application-wide, as a job does: `ctx.db.app('<action>')`. The procedure
  that binds it takes an `app` capability: `access: { action, app: true }`, `binds`, and
  `ctx.webhooks('<webhook>').bind(ctx.app, account)`.
- `limits: { maxBytes?, timeoutMs? }`: the body is 1 MiB by default and at most 48 MiB; the handler runs 10 s by
  default, at most 60 s (25 s on Cloudflare). A webhook may declare `kicks`, `signs`, `egress`, `sql` and `unscoped`, and `ctx.files.put`
  stores a file a provider sends (an inbound e-mail's attachment) for a file column: raise `limits.maxBytes` to the
  mail you accept.
- Not covered: a provider that validates its URL with a `GET`, or that needs a custom answer body.

## Share links

```ts src/sharing/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { TaskStatus } from '../schemas'

const ShareTask = z.strictObject({ id: z.uuid(), days: z.int().min(1).max(30) })
const Shared = z.strictObject({ url: z.string() })
const SharedTask = z.strictObject({ title: z.string(), status: TaskStatus })

export const sharing = app.group({ callers: ['human'] }, (r) => ({
	share: r.mutation({
		input: ShareTask,
		output: Shared,
		access: { action: 'tasks.write', on: 'task', from: 'id' },
		issues: 'shared',
	})
		.handle(async ({ input, ctx }) => ({
			url:
				(await ctx.links.issue(ctx.target, { mount: 'shared', days: input.days }))
					.url,
		})),
}))

export const shared = app.link('/s', {
	spa: 'dist/share',
	dimension: 'task',
	grants: ['tasks.read'],
	issuedBy: 'tasks.write',
	maxDays: 30,
	procedures: (l) => ({
		task: l.query({ output: SharedTask, access: { action: 'tasks.read' } })
			.handle(async ({ ctx }) => {
				const task = await ctx.db.target.get()
				return { title: task.title, status: task.status }
			}),
	}),
})
```

- Mount both: `api: c.rpc('/api', { …, sharing })` and `shared,`. The link's procedures are `POST /s/api/<name>` and
  its SPA is served under `/s/`.
- The issuing endpoint declares `issues: '<mount>'` and its action is the mount's `issuedBy`. IAM binds the key to the
  task's whole chain; the answer is `<prefix>/#<key>`, and a moved task's key reaches nothing.
- The share SPA reads the key with `shareKey()` of `@fabrika/app/client` and calls
  `createClient(contract, 'shared', { key })`. Never read `location.hash`.
- Issue the link after the data work: IAM does not roll back with the transaction.
- `ctx.links.issue` answers `{ id, url, expiresAt }`. A holder of that link calls with `ctx.principal.kind === 'link'`
  and `ctx.principal.credentialId` equal to that `id`, so a row that stores the `id` finds what the link was issued
  for. Keep the `id` (never the key) to end the link later with `ctx.links.revoke(id)`, which the same `issues` declaration gives; its issuer or a holder of `members.manage` on its
  chain may. A revoked link still works until the proxy's token for it expires, at most 5 minutes.
- A link procedure acts on the link's own object (`ctx.db.target`), with no `from` and no id in its input. A link
  that should work once records its use in the row: a `verify` sets `verified_at` once under `getForUpdate`, and a
  second call answers the same. IAM counts no uses.
- A cron job may issue links too (`issues` on `app.cron`, `references/jobs.md`): a visitor without an account gets a
  link by e-mail from a job that claims a public procedure's rows. `references/public-intake.md` is that recipe end to
  end, with the files a link holder uploads through the link's own procedures (`references/files.md`).

## Connectors: another application's data

A consumer imports an owner's export. The snapshot comes from Control, so this step needs an operator's credential,
not the application's: `FABRIKA_CONTROL_URL` (or `--url=<control origin>`) and `FABRIKA_CONTROL_KEY`, a machine key
that holds `deploy.read` on the consumer, both in the shell that runs the command only. Ask the human for them; they
are CLI credentials, never application variables, and never committed.

```bash
bunx fabrika connect add catalog/products@1 --consumer=tasks --env=prod    # writes fabrika/connect/catalog.products.v1.ts
bunx fabrika connect pull catalog/products@1 --consumer=tasks --env=prod   # refreshes it from what the owner approved now
```

The kit takes the snapshot, and an endpoint that calls it declares `connect`:

```ts src/app-kit.ts
import { defineApp } from '@fabrika/app/contract'
import { catalogProductsV1 } from '../fabrika/connect/catalog.products.v1'
import { tables } from './db/tables'
import { vocabulary } from './vocabulary'

export const app = defineApp(vocabulary, tables, {
	imports: { catalog: { snapshot: catalogProductsV1, procedures: ['get'] } },
})
```

```ts src/products/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'

const BySku = z.strictObject({
	orgId: z.string().min(1).max(100),
	sku: z.string().min(1).max(64),
})
const ProductName = z.strictObject({
	name: z.nullable(z.string()),
	status: z.enum(['found', 'missing', 'unavailable']),
})

export const products = app.group({ callers: ['human'] }, (r) => ({
	name: r.query({
		input: BySku,
		output: ProductName,
		access: { action: 'tasks.read', in: 'org', from: 'orgId' },
		connect: ['catalog'],
	})
		.handle(async ({ input, ctx }) => {
			const product = await ctx.connect.catalog.get({ sku: input.sku })
			if (product.outcome !== 'ok') return { name: null, status: 'unavailable' }
			return product.value === null
				? { name: null, status: 'missing' }
				: { name: product.value.name, status: 'found' }
		}),
}))
```

- A call never throws for the owner's answer and never becomes an HTTP error by itself: it resolves to an outcome,
  `ok`, `denied`, `invalid_input`, `unavailable`, `timeout` or `contract_violation`. Decide what each one answers, as
  the example does: a missing product and an unreachable owner are different answers.
- Exports are read-only and carry no per-user data. When the export you need does not exist, ask the owner
  application's maintainer. The platform writes `FABRIKA_CONNECT_*`; never read or set them.

The owner side is an export, mounted under `exports` in the contract. Its procedures run read-only for the consumer
applications it names:

```ts src/billing/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'

const ProjectCount = z.strictObject({ projects: z.int() })

export const projectCounts = app.export({
	version: 1,
	consumers: ['billing'],
	audience: 'any consumer user',
	procedures: (e) => ({
		count: e.query({
			output: ProjectCount,
			access: { action: 'tasks.read', over: 'org' },
		})
			.handle(async ({ ctx }) => ({
				projects: await ctx.db.within.projects.count(),
			})),
	}),
})
```

Change a published export only by adding to it (a new procedure, a new optional input field) or by a new version
served beside the old one.

## Private services: an image beside the application (Cloudflare, Google Cloud)

Work a handler cannot do (a solver, a library that exists only for Python) runs as a private service: an image the
platform runs beside the application, with no route, no secret, no data and no internet but the origins it declares
(ADR-0097). The contract declares it in a `services` section beside the mounts, at most one:
`services: { solver: { image: 'docker.io/<namespace>/<repository>@sha256:<digest>', port: 8080, maxInstances: 2 } }`.

- `image` is pinned by its digest, from Docker Hub, a private Amazon ECR or Google Artifact Registry; a tag alone, and
  any other registry, is refused. Build and push the image outside the application; nothing builds it from the checkout.
- `port` is where the image serves HTTP; `vcpu` and `memoryMib` are the least it needs (the provider's smallest size
  without them); `maxInstances` (at most 20) is how many run at once.
- `egress: ['https://api.example.com']` lists the exact `https:` or `http:` origins the image may call; no pattern.
  For `https:` the image must trust `/etc/cloudflare/certs/cloudflare-containers-ca.crt`, the certificate the platform's
  egress gate presents. An answer without `Content-Length` reaches the image whole with its length, up to 4 MiB; a
  longer one is a 502, so egress suits API calls, not large downloads without a length.
- A credentialed procedure, a webhook or a job that calls it declares `services: ['solver']` and gets
  `ctx.services.solver.fetch(new Request('http://solver/solve', { method: 'POST', body }))`. It answers
  `{ outcome: 'ok', response }` with the service's own answer, or `unavailable` (no instance came up: a full pool, a
  cold start past 30 s) or `timeout`; it never throws. A public, link or export procedure calls none.
- On Google Cloud a service that declares `egress`, or whose image is in Amazon ECR, is refused. The image runs as user
  1000 whatever it names, so it must not need root. All `maxInstances` instances run all the time, so no call meets a
  cold start and each one is paid for around the clock.
- On Cloudflare an instance stays up 10 minutes after its last call. The first call to an instance waits for its cold start,
  seconds on a node without the image; a mutation holds the environment's transaction meanwhile, so a long call
  belongs in a job.
- A new image, size or cap waits for a person on a protected environment. In tests, `testKit(app, { services: { solver:
  (request) => … } })` stands in for it; without a stand-in a call answers `unavailable`. Zerops, AWS
  and Azure refuse a contract with a service. The local Cloudflare run starts none (Lopata cannot start one without
  network): there it answers `unavailable`.

## Relays: in front of another HTTP API

A relay serves every request below a prefix of its own, of the methods it names, and lets a client that speaks
another API (a CLI with a base URL, an SDK) send its requests to the application, which checks each one and forwards
it (ADR-0100). Its handler runs outside any transaction, so it may stream a large body and wait on the upstream; it
reaches the data only through its steps, each a short transaction of its own. The relay's actions are its own
workload's: add them to the vocabulary and to no role, because IAM refuses the schema when a role grants one.

```ts src/vocabulary.ts
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'tasks',
	dimensions: {
		org: { members: { manage: 'members.manage', list: 'tasks.read' } },
		project: { in: 'org' },
		task: { in: 'project' },
	},
	actions: {
		'tasks.read': 'Read projects, tasks and comments',
		'tasks.write': 'Create and edit projects, tasks and comments',
		'tasks.assign': 'Assign a task to a member',
		'members.manage': 'Invite and remove members',
		'upstream.forward': 'Forward a request to the upstream API (the relay only)',
		'deploys.admit': "Admit a CI job's deploy request (the deploys relay only)",
	},
	roles: {
		owner: {
			grants: ['tasks.read', 'tasks.write', 'tasks.assign', 'members.manage'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
		member: {
			grants: ['tasks.read', 'tasks.write'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
	},
})
```

```ts src/upstream/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'

const Call = z.strictObject({ method: z.string(), path: z.string().max(2048) })
const Verdict = z.strictObject({ allowed: z.boolean() })

const check = app.step({ input: Call, output: Verdict })
	.handle(({ input }) => ({
		allowed: input.method === 'GET' || !input.path.startsWith('/upstream/admin/'),
	}))

/** The upstream API below /upstream: the client's own bearer goes on, after a step admitted the call. */
export const upstream = app.relay('/upstream', {
	methods: ['GET', 'PUT'],
	actions: ['upstream.forward'],
	steps: { check },
	limits: { maxBytes: 67_108_864, timeoutMs: 120_000 },
	egress: ['https://api.example.com'],
})
	.handle(async ({ request, ctx }) => {
		const url = new URL(request.url)
		const verdict = await ctx.run.check({
			method: request.method,
			path: url.pathname,
		})
		if (!verdict.allowed) return new Response(null, { status: 403 })
		return fetch(
			`https://api.example.com/${
				url.pathname.slice('/upstream/'.length)
			}${url.search}`,
			{
				method: request.method,
				headers: {
					authorization: request.headers.get('authorization') ?? '',
					'content-type': request.headers.get('content-type')
						?? 'application/octet-stream',
				},
				body: request.body,
				redirect: 'manual',
				signal: ctx.signal,
			},
		)
	})
```

```ts fabrika.contract.ts
import { app } from './src/app-kit'
import { comments } from './src/comments/endpoints'
import { deploys } from './src/deploys/endpoints'
import { github, integrations } from './src/github/endpoints'
import { members } from './src/members/endpoints'
import { priorities } from './src/priorities/endpoints'
import { products } from './src/products/endpoints'
import { projects } from './src/projects/endpoints'
import { reports } from './src/reports/endpoints'
import { shared, sharing } from './src/sharing/endpoints'
import { tasks } from './src/tasks/endpoints'
import { upstream } from './src/upstream/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', {
		projects,
		tasks,
		comments,
		reports,
		members,
		priorities,
		integrations,
		sharing,
		products,
	}),
	files: {
		attachments: c.files({
			types: ['image/png', 'image/jpeg', 'application/pdf', 'text/plain'],
			maxBytes: 5242880,
		}),
	},
	site: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	health: c.health('/healthz'),
	github,
	shared,
	upstream,
	deploys,
}))
```

- The contract mounts it by name, `upstream,` (above, with this file's other mounts). Each method is a row of its own
  at `/upstream/*`; `methods` are of `GET`, `POST`, `PUT`, `PATCH` and `DELETE`. The prefix is literal, never `/`,
  never under `/__fabrika`, and no other mount's prefix or path lies at, under or above it.
- The rows are anonymous: the proxy reads no credential and mints no token, and passes the client's own
  `Authorization` on unread (a `px_` key is removed). Checking that bearer is the relay's job. Any media type is
  admitted. A browser page on another origin is refused (`cross_origin`); a relay is for clients that are not pages.
- The handler gets `request` (the method, the raw path and query, the headers without the platform's, the body as a
  stream) and `ctx` with `run`, `signal` and `requestId`. It has no `ctx.db`, no `deps` (its steps have them), no files
  and no secret, and `fetch` reaches only its `egress`. A body larger than `limits.maxBytes` (10 MiB by default, at
  most 100 MiB) fails the stream, and a declared larger `Content-Length` is a 413 before the handler runs.
  `limits.timeoutMs` (60 s by default, at most 240 s) bounds the handler, the body's streaming included; pass
  `ctx.signal` to `fetch`.
- A step is `app.step({ input, output, limits? }).handle(…)`, called as `ctx.run.<name>(input)`. Its input and output
  are strict schemas, validated both ways. It runs in one transaction (a throw rolls it back) as the relay's workload,
  with `ctx.app('<action>')` and `ctx.db.app('<action>')` over application tables (`scope: { app }`) whose policy names
  the relay's actions, as a public procedure has them; it makes no network call. Check the caller or record what was
  forwarded there; this example's step decides from its input only. A credential the upstream needs comes back from a
  step as a value: never log it. `limits.timeoutMs` of a step is 10 s by default, at most 25 s; on Cloudflare it bounds
  the step's waits, not its synchronous work. A failed `ctx.run` does not prove the step rolled back: its commit or
  its answer can be lost on any runtime, and `ctx.run` never retries. Make a step that writes safe to run again, keyed
  on something the caller repeats (an id in its input), as a webhook keys on its delivery.
- A step that throws a 4xx (`ConflictError`, `HttpError(403, …)`) rejects `ctx.run` with a `RelayStepError`
  (`@fabrika/app/implement`) of that `status`, `type` and `message`. A step that maintenance refuses rejects it with
  the 503 `unavailable`; let that one go, and the relay answers the maintenance 503 with `Retry-After`. Any other
  failure is the fixed 500. Answer the client from a 4xx, or let it go: the relay then answers that status.
- On Cloudflare the application's Worker runs the handler, outside the environment's object, and each step crosses
  to the object. Cloudflare refuses a body above the zone plan's limit (100 MB on Free and Pro) before the Worker runs.
- In tests `kit.fetch('/upstream/…', { method: 'PUT', body })` reaches the relay through the kit's proxy. Stub the
  upstream with `spyOn(globalThis, 'fetch')` before `testKit(…)`, so the kit's egress guard wraps the stub.

### A relay that accepts an external issuer's tokens

A client that holds an identity token of an external OIDC issuer (a CI job's token, for example) presents it as its
bearer. Declare the issuer on the relay, and the framework checks the token: never fetch a key set or verify a
signature in the handler.

```ts src/deploys/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'

const Job = z.strictObject({ repository: z.string(), ref: z.string() })
const Verdict = z.strictObject({ allowed: z.boolean() })

const admit = app.step({ input: Job, output: Verdict })
	.handle(({ input }) => ({
		allowed: input.repository === 'acme/tasks'
			&& input.ref === 'refs/heads/main',
	}))

/** Deploy hooks for CI jobs, each request carrying the job's token. */
export const deploys = app.relay('/deploys', {
	methods: ['POST'],
	actions: ['deploys.admit'],
	steps: { admit },
	issuers: {
		ci: {
			issuer: 'https://token.ci.example',
			jwks: 'https://token.ci.example/.well-known/jwks',
		},
	},
})
	.handle(async ({ request, ctx }) => {
		const bearer = request.headers.get('authorization') ?? ''
		const verdict = await ctx.verify.ci(
			bearer.replace(/^Bearer /, ''),
			{ audience: 'https://tasks.example/deploys' },
		)
		if (!verdict.ok) {
			const status = verdict.reason === 'unavailable' ? 503 : 401
			return new Response(null, { status })
		}
		const { repository, ref } = verdict.claims
		if (typeof repository !== 'string' || typeof ref !== 'string') {
			return new Response(null, { status: 403 })
		}
		const job = await ctx.run.admit({ repository, ref })
		return new Response(null, { status: job.allowed ? 204 : 403 })
	})
```

- `issuers: { <name>: { issuer, jwks, algorithms?, maxAgeMs?, keysUnavailable? } }`, at most 4. `issuer` is the
  token's exact `iss`; `jwks` the `https:` URL of its key set, on any origin and no egress of the relay; `algorithms`
  of `RS256` and `ES256` (`['RS256']` by default); `maxAgeMs` the oldest `iat` accepted (10 min by default, at most
  1 h). Only a relay that declares issuers has `ctx.verify`, and it has one function per name. A step has none.
- The framework refreshes a key set older than 1 h. When the refresh fails, the set it holds keeps verifying for
  24 h. Declare `keysUnavailable: 'refuse'` on an issuer when the application must not accept a token on stored keys
  while the issuer's key set cannot be loaded: then every token that needs the key set is `unavailable` until a
  refresh succeeds (a `malformed` token or an undeclared `algorithm` is still refused as such). A set it fetched still
  verifies for up to 1 h without contacting the issuer. Answer `unavailable` with 503, so the caller
  retries.
- `ctx.verify.<name>(token, { audience })` never throws for the token. It answers `{ ok: true, claims, acceptedUntil }`
  or `{ ok: false, reason }`: `malformed`, `algorithm`, `signature`, `issuer`, `audience`, `expired`,
  `not_yet_valid`, `too_old`, or `unavailable` when the issuer's keys could not be had (answer 503, not 401).
  `audience` is the one `aud` this relay expects, compared exactly; name a value only this relay uses. `exp`, `nbf`
  and a future `iat` allow a 30 s clock skew; `maxAgeMs` is a strict cutoff. Never log the token or a claim.
- The token proves who the issuer says the caller is, nothing more: decide what that caller may do in a step, from
  the claims (`repository` and `ref` above) and the application's data. A token can be presented again until it
  expires: to accept one only once, record its `jti` in a step and keep it until `acceptedUntil` (ms).
- The approval shows each issuer the relay trusts; a new issuer, or another `iss`, key set or algorithm, is reviewed
  closer.
- In tests pass `jwksFetch` to `testKit(…, { jwksFetch })`: a function `(url, init) => Promise<Response>` that answers
  the key set (`{ keys: [<public JWK>] }`) the test signs its tokens for, with `jose`'s `generateKeyPair`,
  `exportJWK` and `SignJWT` (`jose` as a dev dependency). The kit's key sets are its own; a deployed application
  never sets it.
