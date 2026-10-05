import { uuidv7 } from '@fabrika/auth-core'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { BuilderBinding } from '../src/bindings'
import { BuilderExecutionRuntime } from '../src/execution-coordinator'
import { createBuilderHandler } from '../src/handler'
import type { HostedBuilderLifecycle } from '../src/hosted-lifecycle'
import { projectSchema } from '../src/model'
import { sha256 } from '../src/persistence/contracts'
import { SqlBuilderStore } from '../src/persistence/repository'
import { MemoryBlobs, sqliteHarness } from '../src/persistence/test-harness'
import { BuilderService } from '../src/service'
import { connectedAuth, type ConnectedAuthOptions } from './connected-auth'
import { ConnectedExecution } from './connected-execution'

export const connectedProjectSchema = z.object({ project: projectSchema, revision: z.object({ id: z.string().uuid(), digest: z.string() }) })

export async function connectedBuilder(authOptions: (binding: BuilderBinding) => ConnectedAuthOptions = () => ({})) {
	let now = Date.now()
	const sql = sqliteHarness({}, () => now)
	sql.sqlite.exec(readFileSync(`${import.meta.dir}/../src/persistence/migrations/0003_project_bindings.sql`, 'utf8'))
	sql.sqlite.exec(readFileSync(`${import.meta.dir}/../src/persistence/migrations/0004_hosted_lifecycle.sql`, 'utf8'))
	const execution = new ConnectedExecution()
	const blobs = new MemoryBlobs()
	const binding: BuilderBinding = {
		id: uuidv7(),
		organizationId: 'acceptance-organization',
		repository: { owner: 'example', name: 'acceptance-app', baseBranch: 'main', connectionId: 'acceptance-connection' },
		application: { appId: 'acceptance-app', environment: 'preview' },
		sourceBindingId: uuidv7(),
		executionTarget: { provider: execution.id, version: 1, payload: { preset: 'acceptance' } },
		dataRegistrationId: 'acceptance-data',
		dataConstraintsDigest: sha256('acceptance-operator-ceiling'),
	}
	let handler: (request: Request) => Promise<Response> = async () => new Response('Starting', { status: 503 })
	let trustedHandler: (request: Request) => Promise<Response> = handler
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler(request) })
	const auth = await connectedAuth(`${server.url.origin}/mcp`, [
		{ action: 'project.create', scope: { type: 'binding', value: binding.id } },
		...['project.read', 'project.write', 'project.review', 'project.pull-request.create', 'project.pull-request.merge', 'project.deploy'].map(
			action => ({
				action,
				scope: { type: 'binding', value: binding.id },
			}),
		),
	], authOptions(binding))
	const options = { store: sql.store, blobs, execution, installationId: uuidv7(), target: binding.executionTarget, leaseMs: 3000 }
	let runtime = new BuilderExecutionRuntime(options)
	let lifecycleFactory: ((store: SqlBuilderStore) => HostedBuilderLifecycle) | undefined
	let defaultRoot:
		| (() => { store: SqlBuilderStore; runtime: BuilderExecutionRuntime; service: BuilderService; handler(request: Request): Promise<Response> })
		| undefined
	let service = new BuilderService(sql.store, runtime, { bindings: [binding] }, server.url.origin)
	function mount() {
		const application = createBuilderHandler({
			service,
			builderIam: auth.builderIam,
			mcpIam: auth.mcpIam,
			runtimeIam: auth.runtimeIam,
			previewOrigins: [],
			assets: { fetch: async () => new Response('Asset') },
		})
		trustedHandler = application
		handler = request => auth.proxy(request, application)
	}
	mount()
	const issued = await auth.approve()
	let client = new Client({ name: 'connected-acceptance', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${server.url.origin}/mcp`), {
				requestInit: { headers: { authorization: `Bearer ${issued.access_token}` } },
			}),
		)
	} catch (error) {
		await client.close()
		await server.stop(true)
		await auth.close()
		sql.sqlite.close()
		throw error
	}
	async function call(name: string, input: object) {
		return client.callTool({ name, arguments: { ...input } })
	}
	return {
		...sql,
		get store() {
			return service.store
		},
		auth,
		binding,
		blobs,
		execution,
		server,
		get client() {
			return client
		},
		issued,
		call,
		async reconnect(accessToken: string) {
			await client.close()
			client = new Client({ name: 'connected-acceptance', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
			await client.connect(
				new StreamableHTTPClientTransport(new URL(`${server.url.origin}/mcp`), {
					requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
				}),
			)
		},
		attachLifecycle(factory: (store: SqlBuilderStore) => HostedBuilderLifecycle) {
			lifecycleFactory = factory
			service = new BuilderService(service.store, runtime, { bindings: [binding], lifecycle: factory(service.store) }, server.url.origin)
			mount()
		},
		mountDefaultRoot(factory: NonNullable<typeof defaultRoot>) {
			defaultRoot = factory
			const root = factory()
			runtime = root.runtime
			service = root.service
			trustedHandler = root.handler
			handler = request => auth.proxy(request, root.handler)
		},
		handleTrustedRequest(request: Request) {
			return trustedHandler(request)
		},
		get runtime() {
			return runtime
		},
		get service() {
			return service
		},
		restart() {
			now = Math.max(now + 3001, Date.now())
			if (defaultRoot) {
				const root = defaultRoot()
				runtime = root.runtime
				service = root.service
				trustedHandler = root.handler
				handler = request => auth.proxy(request, root.handler)
				return
			}
			const store = new SqlBuilderStore(sql.db, {}, () => now)
			runtime = new BuilderExecutionRuntime({ ...options, store })
			service = new BuilderService(store, runtime, { bindings: [binding], lifecycle: lifecycleFactory?.(store) }, server.url.origin)
			mount()
		},
		async drain() {
			await service.store.dispatch({ send: message => runtime.execute(message) })
		},
		async close() {
			await client.close()
			await server.stop(true)
			await auth.close()
			sql.sqlite.close()
		},
	}
}
