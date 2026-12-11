# references/webhooks-links-connectors.md — webhooks, share links and connectors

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
- It claims the delivery key (a digest of the binding and the body) under a lease before the handler runs, marks it
  complete in the handler's transaction, and answers a body it already ran in the last 30 days without running it
  again. A handler that throws commits nothing, and a process that dies before the commit leaves the lease to expire,
  so GitHub's redelivery runs it again from nothing. So make every effect idempotent, and key an external effect after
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

  A signed timestamp must be within five minutes. Slack's URL check (`url_verification`) is answered for you. A form's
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

## Private services: an image beside the application (Cloudflare)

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
  egress gate presents. An answer without `Content-Length` (or an encoded one) reaches the image whole with its length,
  up to 4 MiB; a longer one is a 502, so egress suits API calls, not large downloads.
- A credentialed procedure, a webhook or a job that calls it declares `services: ['solver']` and gets
  `ctx.services.solver.fetch(new Request('http://solver/solve', { method: 'POST', body }))`. It answers
  `{ outcome: 'ok', response }` with the service's own answer, or `unavailable` (no instance came up: a full pool, a
  cold start past 30 s) or `timeout`; it never throws. A public, link or export procedure calls none.
- An instance stays up 10 minutes after its last call. The first call to an instance waits for its cold start,
  seconds on a node without the image; a mutation holds the environment's transaction meanwhile, so a long call
  belongs in a job.
- A new image, size or cap waits for a person on a protected environment. In tests, `testKit(app, { services: { solver:
  (request) => … } })` stands in for it; without a stand-in a call answers `unavailable`. Bun does not run a service,
  and neither does the local Cloudflare run (Lopata cannot start one without network): there it answers `unavailable`.
