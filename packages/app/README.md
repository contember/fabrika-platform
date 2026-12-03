# `@fabrika/app`

The server framework for Fabrika applications: the contract, the runtime that
serves it, typed RPC, structural errors, and a typed browser client.

An application declares its whole access surface in `fabrika.contract.ts` and
serves it through `serve`. The platform builds the proxy's endpoint table from
the same contract, and the proxy is the only enforcement point. The application
receives a verified Fabrika token and checks application-owned objects through the
access form of each endpoint.

## Installation

```bash
bun add @fabrika/app
```

## Entrypoints

| Entrypoint                | What it is                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `@fabrika/app`            | Typed RPC (`initRpc`, `createRpcClient`), structural errors, `FetchService` type.   |
| `@fabrika/app/contract`   | `defineVocabulary`, `defineApp` and the `c.*` kit; browser-safe.                    |
| `@fabrika/app/implement`  | `serve`: the contract with its handlers, ready for boot.                            |
| `@fabrika/app/client`     | `createClient`: the typed browser client of a contract mount.                       |
| `@fabrika/app/build`      | The generated entrypoint `fabrika app build` writes.                                |
| `@fabrika/app/bun`        | `createBunHandler`, `serveContract`.                                                |
| `@fabrika/app/cloudflare` | `createCloudflareWorker`, `createContractWorker`.                                   |
| `@fabrika/app/service`    | The installation's own services only: `defineServiceContract`, `serveService`.      |
| `@fabrika/app/testing`    | `testKit`: the application behind the production proxy decision and a stand-in IAM. |

## A contract application

An application declares its vocabulary once, builds its kit from it with `defineApp`, and declares the contract
with that kit. Each endpoint carries its handler.

```ts
// src/vocabulary.ts
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: {} },
	actions: { 'notes.read': 'Read notes' },
	roles: { reader: { grants: ['notes.read'] } },
})
```

```ts
// src/app-kit.ts
import { defineApp } from '@fabrika/app/contract'
import { vocabulary } from './vocabulary'

// With tables: defineApp(vocabulary, tables), and serve(contract, { database: scoped(tables) }).
export const app = defineApp(vocabulary)
```

```ts
// src/notes/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'

export const notes = app.group({ callers: ['human'] }, (r) => ({
	readable: r.query({
		output: z.strictObject({ all: z.boolean() }),
		access: { action: 'notes.read', over: 'workspace' },
	})
		.handle(({ ctx }) => ({ all: ctx.within.values === 'all' })),
}))
```

```ts
// fabrika.contract.ts
import { app } from './src/app-kit'
import { notes } from './src/notes/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { notes }),
	health: c.health('/healthz'),
}))
```

```ts
// src/app.ts
import { serve } from '@fabrika/app/implement'
import { contract } from '../fabrika.contract'

export default serve(contract, { database: null })
```

`serve` takes only the object `app.contract(…)` returned. `defineContract` builds the same declaration without a kit
and is the framework's own form: `serve` refuses its contract, and `fabrika app build` fails on it.

An application has no middleware, no raw routes and no custom server.
`fabrika app build` writes the generated entrypoint, which boots the
implementation with `serveContract` on Bun or `createContractWorker` on Cloudflare.
See `examples/zerops-app` and the `fabrika-app` agent skill (`skill/SKILL.md`).

## Portable RPC contracts

The RPC library serves the `{ method, input }` wire protocol. Put only DTOs and
type-only procedure declarations in a browser-safe contract package. The browser
does not need to import the server router, its validators, or its context:

```ts
import type { RpcProcedureContract } from '@fabrika/app'

export interface AppRpcContract {
	projects: {
		list: RpcProcedureContract<
			{ ownerId: string },
			{ id: string; name: string }[]
		>
	}
}
```

The server verifies that its router implements the contract, while the browser
uses the same contract directly:

```ts
import type { AppRpcContract } from '@example/app-contract'
import { createRpcClient, initRpc, type RpcRouterFor } from '@fabrika/app'

const rpc = initRpc<Ctx>()

export const appRouter = rpc.router({
	projects: rpc.router({
		list: rpc.procedure.input(listInput).output(projectList).query(listProjects),
	}),
}) satisfies RpcRouterFor<Ctx, AppRpcContract>

export const api = createRpcClient<AppRpcContract>({ baseUrl: '/api/rpc' })
```

Input and output validators may use any Standard Schema implementation. A row
handler of an installation service serves such a router with `dispatchRpcRequest`
from `@fabrika/app/service`.

## Runtime adapters

Both adapters serve a `FetchService<Env>`: an object with
`fetch(request, env, exec)`. `serveService` returns one for a service contract.

A Cloudflare Worker module imports `@fabrika/app/cloudflare`:

```ts
import { createCloudflareWorker } from '@fabrika/app/cloudflare'
import { service } from './app'

export default createCloudflareWorker(service)
```

A long-running Bun process wraps the service with `createBunHandler()`:

```ts
import { createBunHandler } from '@fabrika/app/bun'
import { service } from './app'

const handler = createBunHandler(service, env, {
	onBackgroundError: () => console.error('background task failed'),
})

const server = Bun.serve({ fetch: handler.fetch })

const shutdown = async (): Promise<void> => {
	await server.stop(false)
	await handler.drain()
	await closeApplicationResources()
}
```

`drain()` waits for every task registered through the request execution context's
`waitUntil()`. Stop accepting requests before draining, then close databases and
other process resources.
