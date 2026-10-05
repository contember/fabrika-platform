import { dataRequestSchema, dataResultSchema } from '@fabrika/data-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { NativeHTTPTransport } from '../../provider-cloudflare/src/runtime-rollout-contract'

const metadataSchema = z.object({
	annotations: z.record(z.string(), z.unknown()),
	bindings: z.array(z.unknown()),
	compatibility_date: z.string(),
	compatibility_flags: z.array(z.string()),
})

export class ConnectedNativeCloud {
	readonly calls: { path: string; method: string }[] = []
	readonly runtimeCalls: { name: string; path: string; status: number | null; error: string | null }[] = []
	readonly apiToken = 'connected-private-cloudflare-api-token'
	private readonly active = new Map<string, string>()
	private readonly versions = new Map<
		string,
		{
			name: string
			metadata: z.infer<typeof metadataSchema>
			source: string
			module: string
			environment?: Record<string, unknown>
			handler?: NativeHandler
			data?: NativeData
		}
	>()
	private readonly existing = new Set<string>()
	private readonly privateWorkers = new Set<string>()
	private readonly datasets = new Map<string, { id: string; database: SqlDatabase; query(sql: string, params: unknown[]): Promise<unknown> }>()
	private readonly server: Bun.Server<undefined>
	loseSelectedRead: (() => boolean | Promise<boolean>) | null = null
	lostSelectedReads = 0
	private readonly workspaces: string[] = []
	constructor(
		private readonly createDatabase: (name: string) => { database: SqlDatabase; query(sql: string, params: unknown[]): Promise<unknown> },
		private readonly services: Record<string, unknown> = {},
	) {
		this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => this.handle(request) })
	}
	readonly transport: NativeHTTPTransport = async (url, init) => {
		const parsed = new URL(url)
		if (parsed.origin !== 'https://api.cloudflare.com') throw new Error('Unexpected external Cloudflare origin')
		if (parsed.pathname.endsWith('/deployments') && (!init?.method || init.method === 'GET') && await this.loseSelectedRead?.()) {
			this.loseSelectedRead = null
			this.lostSelectedReads++
			throw new Error('External cloud read response lost after selection')
		}
		return fetch(new Request(`${this.server.url.origin}${parsed.pathname}${parsed.search}`, init))
	}
	seedWorker(name: string, version: string, artifact: { source: string; metadata: z.infer<typeof metadataSchema> }) {
		this.existing.add(name)
		this.active.set(name, version)
		this.versions.set(version, { name, module: 'index.js', ...artifact })
	}
	selectedVersion(name: string) {
		return this.active.get(name) ?? null
	}
	restartWorkers() {
		for (const version of this.versions.values()) {
			delete version.handler
			delete version.environment
			delete version.data
		}
	}
	async activateVersion(accountId: string, name: string, version: string) {
		const receipt = this.versions.get(version)
		if (!receipt || receipt.name !== name) throw new Error('External version does not belong to this Worker')
		const response = await this.transport(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${name}/deployments`, {
			method: 'POST',
			headers: { authorization: `Bearer ${this.apiToken}`, 'content-type': 'application/json' },
			body: JSON.stringify({ versions: [{ version_id: version, percentage: 100 }] }),
		})
		if (!response.ok) throw new Error('External native version activation refused')
	}
	workerVersions(name: string) {
		return [...this.versions].filter(([, version]) => version.name === name).map(([id]) => id)
	}
	async workerFetch(name: string, request: Request): Promise<Response> {
		try {
			const runtime = await this.runtime(name)
			const response = await runtime.handler.fetch(request, runtime.environment)
			this.runtimeCalls.push({ name, path: new URL(request.url).pathname, status: response.status, error: null })
			return response
		} catch (error) {
			this.runtimeCalls.push({ name, path: new URL(request.url).pathname, status: null, error: error instanceof Error ? error.message : 'unavailable' })
			throw error
		}
	}
	private async runtime(name: string) {
		const version = this.active.get(name), entry = version ? this.versions.get(version) : undefined
		if (!entry || !version) throw new Error('External Worker runtime missing')
		if (!entry.handler || !entry.environment) {
			const workspace = await mkdtemp('/tmp/opencode/fabrika-connected-native-worker-')
			this.workspaces.push(workspace)
			const path = join(workspace, 'index.mjs')
			await writeFile(path, entry.source)
			const module: unknown = await import(path)
			if (typeof module !== 'object' || module === null || !('default' in module) || !isHandler(module.default)) {
				throw new Error('Uploaded Worker handler missing')
			}
			const environment: Record<string, unknown> = {}
			for (const raw of entry.metadata.bindings) {
				const binding = z.object({
					name: z.string(),
					type: z.string(),
					service: z.string().optional(),
					entrypoint: z.string().optional(),
					text: z.string().optional(),
					id: z.string().optional(),
				}).parse(raw)
				if (binding.type === 'plain_text' || binding.type === 'secret_text') environment[binding.name] = binding.text
				else if (binding.type === 'version_metadata') {
					environment[binding.name] = {
						id: version,
						tag: z.object({ 'workers/tag': z.string() }).parse(entry.metadata.annotations)['workers/tag'],
						timestamp: new Date().toISOString(),
					}
				} else if (binding.type === 'd1') {
					const dataset = [...this.datasets.values()].find(dataset => dataset.id === binding.id)
					if (!dataset) throw new Error('External D1 binding missing')
					environment[binding.name] = dataset.database
				} else if (binding.type === 'service' && binding.service) {
					const service = binding.service
					environment[binding.name] = this.services[`${service}:${binding.entrypoint ?? 'default'}`] ?? {
						fetch: (request: Request) => this.workerFetch(service, request),
						execute: async (request: unknown) => {
							const runtime = await this.runtime(service)
							if (!runtime.data) throw new Error('External Data entrypoint missing')
							return dataResultSchema.parse(await runtime.data.execute(dataRequestSchema.parse(request)))
						},
					}
				} else throw new Error(`Unsupported external Worker binding: ${binding.type}`)
			}
			entry.handler = module.default
			entry.environment = environment
			if ('Data' in module && typeof module.Data === 'function') {
				const data: unknown = Reflect.construct(module.Data, [{}, environment])
				if (!isData(data)) throw new Error('Uploaded Data entrypoint invalid')
				entry.data = data
			}
		}
		return { handler: entry.handler, environment: entry.environment, data: entry.data }
	}
	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url), path = url.pathname, method = request.method
		this.calls.push({ path, method })
		if (request.headers.get('authorization') !== `Bearer ${this.apiToken}`) return new Response(null, { status: 401 })
		const ok = (result: unknown) => Response.json({ success: true, result })
		if (path.endsWith('/zones')) {
			return Response.json({
				success: true,
				result: [{ id: 'connected-zone', account: { id: 'a'.repeat(32) } }],
				result_info: { page: 1, total_pages: 1 },
			})
		}
		if (path.endsWith('/d1/database')) {
			if (method === 'GET') return ok([...this.datasets].map(([name, value]) => ({ name, uuid: value.id })))
			const { name } = z.object({ name: z.string() }).parse(await request.json()), uuid = crypto.randomUUID()
			this.datasets.set(name, { id: uuid, ...this.createDatabase(name) })
			return ok({ name, uuid })
		}
		const dataset = /\/d1\/database\/([^/]+)(?:\/query)?$/.exec(path)
		if (dataset) {
			const entry = [...this.datasets].find(([, value]) => value.id === dataset[1])
			if (!entry) throw new Error('Cloud D1 resource missing')
			if (!path.endsWith('/query')) return ok({ name: entry[0], uuid: entry[1].id })
			const { sql, params } = z.object({ sql: z.string(), params: z.array(z.unknown()).optional() }).parse(await request.json())
			return ok([await entry[1].query(sql, params ?? [])])
		}
		if (path.endsWith('/workers/domains') || path.endsWith('/workers/routes')) return ok([])
		const match = /\/workers\/scripts\/([^/]+)(?:\/(.+))?$/.exec(path), name = match?.[1], route = match?.[2] ?? ''
		if (!name) throw new Error(`Unexpected mock Cloudflare request ${method} ${path}`)
		if (route === 'settings') return this.existing.has(name) ? ok({}) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 })
		if ((route === '' && method === 'PUT') || (route === 'versions' && method === 'POST')) {
			const form = await request.formData(), metadata = form.get('metadata')
			if (typeof metadata !== 'string') throw new Error('Invalid native multipart metadata')
			const parsed = z.object({ main_module: z.string() }).parse(JSON.parse(metadata)), source = form.get(parsed.main_module)
			if (!(source instanceof Blob)) throw new Error('Invalid native multipart module')
			const version = crypto.randomUUID()
			this.versions.set(version, { name, metadata: metadataSchema.parse(JSON.parse(metadata)), source: await source.text(), module: parsed.main_module })
			this.existing.add(name)
			if (route === '') this.active.set(name, version)
			return ok({ id: version })
		}
		if (route === 'subdomain') {
			if (method === 'POST') this.privateWorkers.add(name)
			return ok({ enabled: !this.privateWorkers.has(name), previews_enabled: !this.privateWorkers.has(name) })
		}
		if (route === 'deployments') {
			if (method === 'POST') {
				const body = z.object({ versions: z.array(z.object({ version_id: z.string(), percentage: z.literal(100) })).length(1) }).parse(
					await request.json(),
				)
				const version = body.versions[0]
				if (!version) throw new Error('Native deployment version missing')
				this.active.set(name, version.version_id)
			}
			return ok({ deployments: [{ versions: [{ version_id: this.active.get(name), percentage: 100 }] }] })
		}
		const version = route.startsWith('versions/') ? route.slice('versions/'.length) : url.searchParams.get('version') ?? '',
			entry = this.versions.get(version)
		if (!entry || entry.name !== name) throw new Error('Native immutable cloud version missing')
		if (route === 'content/v2') {
			const form = new FormData()
			form.set(entry.module, new Blob([entry.source]), entry.module)
			return new Response(form, { headers: { 'cf-entrypoint': entry.module } })
		}
		if (route.startsWith('versions/')) {
			return ok({
				id: version,
				annotations: entry.metadata.annotations,
				resources: {
					bindings: entry.metadata.bindings,
					script_runtime: { compatibility_date: entry.metadata.compatibility_date, compatibility_flags: entry.metadata.compatibility_flags },
				},
			})
		}
		throw new Error(`Unexpected mock Cloudflare request ${method} ${path}`)
	}
	async close() {
		await this.server.stop(true)
		for (const workspace of this.workspaces) await rm(workspace, { recursive: true, force: true })
	}
}

interface NativeHandler {
	fetch(request: Request, environment: Record<string, unknown>): Promise<Response>
}
interface NativeData {
	execute(request: unknown): Promise<unknown>
}
function isHandler(value: unknown): value is NativeHandler {
	return typeof value === 'object' && value !== null && 'fetch' in value && typeof value.fetch === 'function'
}
function isData(value: unknown): value is NativeData {
	return typeof value === 'object' && value !== null && 'execute' in value && typeof value.execute === 'function'
}
