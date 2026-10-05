import { uuidv7 } from '@fabrika/auth-core'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { HostedCandidate, HostedPreviewInput, HostedPreviewPort } from '../src/hosted-lifecycle-contracts'
import { sha256 } from '../src/persistence/contracts'

export class ConnectedPreview implements HostedPreviewPort {
	readonly candidates = new Map<string, HostedCandidate>()
	readonly states = new Map<string, 'healthy' | 'unhealthy' | 'pending'>()
	readonly compilations = new Map<string, HostedPreviewInput['compilation']>()
	readonly preparationFailures: { operationId: string; message: string; details: string[] }[] = []
	prepares = 0
	nextState: 'healthy' | 'unhealthy' | 'pending' = 'healthy'
	loseNextResponse = false
	private readonly resources = new Map<string, { origin: string; close(): Promise<void> }>()
	constructor(
		private readonly options: {
			provider: 'cloudflare' | 'zerops'
			iamOrigin: string
			rpcKey: string
			dataKey: string
			enroll(input: HostedPreviewInput): Promise<void>
		},
	) {}
	async prepare(input: HostedPreviewInput): Promise<HostedCandidate> {
		try {
			return await this.prepareCandidate(input)
		} catch (error) {
			const details = error instanceof AggregateError
				? error.errors.map((entry: unknown) => {
					const parsed = z.object({ message: z.string() }).safeParse(entry)
					return parsed.success ? parsed.data.message : 'Unknown aggregate preparation error'
				})
				: []
			this.preparationFailures.push({
				operationId: input.identity.operationId,
				message: error instanceof Error ? error.message : 'Unknown preview preparation error',
				details,
			})
			throw error
		}
	}
	private async prepareCandidate(input: HostedPreviewInput): Promise<HostedCandidate> {
		input.signal.throwIfAborted()
		const previous = this.candidates.get(input.identity.operationId)
		if (previous) return previous
		this.prepares++
		await this.options.enroll(input)
		const workspace = await mkdtemp('/tmp/opencode/fabrika-connected-preview-')
		await symlink(join(import.meta.dir, '../node_modules'), join(workspace, 'node_modules'))
		for (const file of [...input.compilation.compiledFiles, ...input.compilation.revision.files]) {
			const path = join(workspace, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
		let generatedVersion: { id: string; tag: string; timestamp: string } | null = null
		if (this.options.provider === 'cloudflare') {
			const build = await Bun.build({ entrypoints: [join(workspace, '.fabrika/runtime/generated-entry.ts')], target: 'bun' })
			const artifact = build.outputs[0]
			if (!build.success || build.outputs.length !== 1 || !artifact) {
				await rm(workspace, { recursive: true, force: true })
				throw new Error(`Generated cloud backend compilation failed: ${build.logs.map(log => log.message).join('\n')}`)
			}
			const source = await artifact.text()
			await writeFile(join(workspace, 'generated-worker.mjs'), source)
			generatedVersion = { id: uuidv7(), tag: sha256(source), timestamp: new Date().toISOString() }
		}
		await writeFile(join(workspace, 'generated.ts'), generatedSource(this.options.provider, generatedVersion))
		await writeFile(join(workspace, 'trusted.ts'), trustedSource(this.options.provider))
		const child = Bun.spawn([process.execPath, 'trusted.ts'], {
			cwd: workspace,
			env: {
				IAM_ORIGIN: this.options.iamOrigin,
				IAM_RPC_KEY: this.options.rpcKey,
				DATA_KEY: this.options.dataKey,
			},
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const reader = child.stdout.getReader()
		const first = await reader.read()
		reader.releaseLock()
		if (!first.value) {
			const errors = await new Response(child.stderr).text()
			await rm(workspace, { recursive: true, force: true })
			throw new Error(`Trusted preview startup failed: ${errors}`)
		}
		const origin = z.url().parse(new TextDecoder().decode(first.value).trim())
		const candidate: HostedCandidate = {
			...input.identity,
			reference: uuidv7(),
			url: 'https://workshop.example.test/',
			runtime: 'trusted-generated-data-v1',
		}
		this.candidates.set(input.identity.operationId, candidate)
		this.states.set(input.identity.operationId, this.nextState)
		this.compilations.set(input.identity.operationId, input.compilation)
		this.resources.set(candidate.reference, {
			origin,
			close: async () => {
				await fetch(`${origin}/__acceptance/stop`, { method: 'POST' })
				await child.exited
				await rm(workspace, { recursive: true, force: true })
			},
		})
		if (this.loseNextResponse) {
			this.loseNextResponse = false
			throw new Error('Preview allocation response lost')
		}
		return candidate
	}
	async inspect(identity: HostedPreviewInput['identity']): ReturnType<HostedPreviewPort['inspect']> {
		return { state: this.states.get(identity.operationId) ?? 'unknown', candidate: this.candidates.get(identity.operationId) ?? null }
	}
	async stop(candidate: HostedCandidate) {
		await this.resources.get(candidate.reference)?.close()
		this.resources.delete(candidate.reference)
	}
	async forward(candidate: HostedCandidate, request: Request): Promise<Response> {
		const resource = this.resources.get(candidate.reference)
		if (!resource) throw new Error('Preview resource missing')
		const url = new URL(request.url)
		return fetch(`${resource.origin}${url.pathname}${url.search}`, {
			method: request.method,
			headers: request.headers,
			body: request.body,
			redirect: 'manual',
		})
	}
	async restart(candidate: HostedCandidate) {
		const resource = this.resources.get(candidate.reference)
		if (!resource) throw new Error('Preview resource missing')
		const response = await fetch(`${resource.origin}/__acceptance/restart`, { method: 'POST' })
		if (response.status !== 204) throw new Error('Trusted runtime restart failed')
	}
	async close() {
		for (const resource of this.resources.values()) await resource.close()
		this.resources.clear()
	}
}

function generatedSource(provider: 'cloudflare' | 'zerops', version: { id: string; tag: string; timestamp: string } | null): string {
	if (provider === 'cloudflare' && version === null) throw new Error('Generated cloud backend version missing')
	return `import { createGeneratedDataHttpTransport } from '@fabrika/data-core'
${
		provider === 'cloudflare'
			? "import entry from './generated-worker.mjs'"
			: "import { generatedHandler } from './.fabrika/runtime/generated'"
	}
const endpoint = process.env['FABRIKA_DATA_ENDPOINT']
if (!endpoint || Object.keys(process.env).some(name => name !== 'FABRIKA_DATA_ENDPOINT')) throw new Error('Generated credential custody failed')
const data = createGeneratedDataHttpTransport({ endpoint })
${
		provider === 'cloudflare'
			? `const handler = { fetch: (request: Request) => entry.fetch(request, { DATA: data, FABRIKA_VERSION: ${JSON.stringify(version)} }) }`
			: 'const handler = generatedHandler(data)'
	}
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler.fetch(request) })
console.log(server.url.origin)
`
}

function trustedSource(provider: 'cloudflare' | 'zerops'): string {
	const databaseModule = join(import.meta.dir, '../src/persistence/test-harness')
	return `import { Database } from 'bun:sqlite'
import { HttpIamRpc, HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { compileDefinitionInstall, createDataHttp, createGeneratedDataEntrypoint, createGeneratedRuntimeService, createGeneratedRuntimeHttp } from '@fabrika/data-core'
import { SqliteTestDatabase } from ${JSON.stringify(databaseModule)}
import { createTrustedRuntime } from './.fabrika/runtime/trusted'
import { binding, definition, dataIamRegistrationId } from './.fabrika/runtime/config'
const iamOrigin = process.env['IAM_ORIGIN'], rpcKey = process.env['IAM_RPC_KEY'], dataKey = process.env['DATA_KEY']
if (!iamOrigin || !rpcKey || !dataKey) throw new Error('Private IAM composition missing')
const sqlite = new Database(':memory:')
sqlite.exec('PRAGMA foreign_keys = ON')
const db = new SqliteTestDatabase(sqlite)
const install = await compileDefinitionInstall({ definition, dialect: 'sqlite', datasetId: binding.datasetId, revisionId: binding.revisionId, generation: binding.generation, executionFence: binding.executionFence })
await db.batch(install.statements.map(statement => db.prepare(statement.text).bind(...statement.values)))
let executor: ReturnType<typeof createGeneratedDataEntrypoint> | undefined
const data = createDataHttp({ execute: request => { if (!executor) throw new Error('Data unavailable'); return executor.execute(request) } })
const dataServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => data.fetch(request) })
const generated = Bun.spawn([process.execPath, 'generated.ts'], { env: { FABRIKA_DATA_ENDPOINT: dataServer.url + 'data' }, stdout: 'pipe', stderr: 'pipe' })
const reader = generated.stdout.getReader(), first = await reader.read()
reader.releaseLock()
if (!first.value) throw new Error('Generated child failed: ' + await new Response(generated.stderr).text())
const generatedOrigin = new TextDecoder().decode(first.value).trim()
const runtime = ${
		provider === 'cloudflare'
			? 'createGeneratedRuntimeService({ fetch: request => fetch(generatedOrigin + new URL(request.url).pathname, request) })'
			: 'createGeneratedRuntimeHttp({ origin: generatedOrigin })'
	}
const iam = new HttpIamRpc({ origin: iamOrigin, key: rpcKey })
const authority = new HttpIamDataAuthorityRpc({ origin: iamOrigin })
const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
async function initialize() {
	const created = await createTrustedRuntime(db, iam, authority, dataKey, cursorKey, runtime)
	executor = createGeneratedDataEntrypoint(created.data)
	return created
}
let trusted = await initialize()
const stop = Promise.withResolvers<void>()
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
	const path = new URL(request.url).pathname
	if (path === '/__acceptance/restart') { trusted = await initialize(); return new Response(null, { status: 204 }) }
	if (path === '/__acceptance/stop') { stop.resolve(); return new Response(null, { status: 204 }) }
	return trusted.frontdoor.fetch(request)
} })
console.log(server.url.origin)
await stop.promise
await server.stop(false)
generated.kill()
await generated.exited
await dataServer.stop(true)
sqlite.close()
`
}
