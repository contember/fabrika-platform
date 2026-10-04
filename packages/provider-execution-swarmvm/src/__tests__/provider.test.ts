import type { ExecutionHandle } from '@fabrika/provider-contract'
import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { checkInput, executionAccess, executionAttempt, Gate, providerConfig } from '../../broker/fixtures'
import { CHUNK_BYTES, hash, parseJson, strictText, swarmVmHandleSchema } from '../broker-protocol'
import { SwarmClient } from '../client'
import { decodeBase64, encodeBase64 } from '../encoding'
import { createSwarmVmExecutionProvider } from '../provider'
import { swarmVmExecutionMigrationPlan } from '../provider-artifacts'
import { containerFixture } from './fixtures'
import { TestDatabase } from './sqlite'

const databases: TestDatabase[] = []
const wireRequestSchema = z.object({
	action: z.enum(['begin', 'putchunk', 'run', 'status', 'artifact', 'terminate']),
	jobId: z.string(),
	sourceId: z.string(),
	inputHash: z.string(),
	sourceDigest: z.string(),
	recipeDigest: z.string(),
	offset: z.number().optional(),
})
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})

class ApiFixture {
	acquires = 0
	runs = 0
	deletes = 0
	gets = 0
	renews = 0
	deleteStatus = 200
	missing = false
	artifact = new TextEncoder().encode('export const answer = 42;\n')
	requests: { method: string; url: string; body: string; authorization: string | null; lease: string | null }[] = []
	acquireEntered = new Gate()
	acquireGate: Gate | undefined
	lostAcquire = false
	lostRun = false
	knownCompletion = false
	exitCode = 0
	receiptMutation: Record<string, unknown> = {}
	getMutation: Record<string, unknown> = {}
	onRun: (() => Promise<void>) | undefined
	onDelete: (() => Promise<void>) | undefined
	async fetch(url: string, init: RequestInit): Promise<Response> {
		const body = typeof init.body === 'string' ? init.body : ''
		expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(65536)
		expect(init.redirect).toBe('manual')
		expect(init.credentials).toBe('omit')
		const headers = new Headers(init.headers)
		this.requests.push({ method: init.method ?? '', url, body, authorization: headers.get('Authorization'), lease: headers.get('X-Swarm-Lease') })
		expect(headers.get('Authorization')).toBe(`Bearer ${providerConfig.apiToken}`)
		expect(url.includes(providerConfig.apiToken)).toBe(false)
		const path = new URL(url).pathname
		if (path === '/container/acquire') {
			this.acquires++
			this.acquireEntered.release()
			await this.acquireGate?.promise
			if (this.lostAcquire) throw new Error('PRIVATE_API_TOKEN_NEVER_IN_OUTPUT acquire response lost')
			return Response.json({ ...containerFixture, lease: 'PRIVATE_LEASE_NEVER_IN_OUTPUT' })
		}
		if (path === '/container/container-one' && init.method === 'GET') {
			this.gets++
			if (this.missing) {
				return Response.json({ error: { code: 'containerAction', message: '', meta: [{ metadata: { reason: ['container-not-found'] } }] } }, {
					status: 400,
				})
			}
			return Response.json({ ...containerFixture, ...this.getMutation })
		}
		if (path === '/container/container-one' && init.method === 'DELETE') {
			this.deletes++
			expect(new URL(url).searchParams.get('wait')).toBe('true')
			await this.onDelete?.()
			if (this.deleteStatus === 200) this.missing = true
			return new Response(null, { status: this.deleteStatus })
		}
		if (path === '/container/container-one/renew') {
			this.renews++
			return Response.json(containerFixture)
		}
		if (path !== '/container/container-one/exec') throw new Error(`Unexpected path ${path}`)
		expect(headers.get('X-Swarm-Lease')).toBe('PRIVATE_LEASE_NEVER_IN_OUTPUT')
		const outer = parseJson(body)
		if (outer === null || typeof outer !== 'object' || !('command' in outer) || !Array.isArray(outer.command)) throw new Error('Missing command')
		expect(outer.command[0]).toBe('/opt/fabrika/swarmvm-broker')
		const arg: unknown = outer.command[1]
		if (typeof arg !== 'string') throw new Error('Missing argument')
		const rawRequest = parseJson(strictText(decodeBase64(arg)))
		const request = wireRequestSchema.parse(rawRequest)
		const action = request.action
		if (action === 'run') {
			this.runs++
			await this.onRun?.()
			if (this.lostRun) throw new Error('PRIVATE_LEASE_NEVER_IN_OUTPUT response lost')
		}
		const completed = action === 'run' || action === 'artifact' || action === 'status' && this.knownCompletion
		const offset = request.offset
		const receipt = {
			jobId: request.jobId,
			sourceId: request.sourceId,
			inputHash: request.inputHash,
			sourceDigest: request.sourceDigest,
			recipeDigest: request.recipeDigest,
			protocol: 1,
			action,
			requestDigest: hash(JSON.stringify(rawRequest)),
			brokerSha256: providerConfig.brokerSha256,
			image: providerConfig.recipe.image,
			uid: 2023,
			platformCredentialsAbsent: true,
			state: completed ? 'completed' : action === 'terminate' ? 'terminated' : action === 'status' ? 'unknown' : 'ready',
			workloadClosed: action !== 'status' || completed,
			exitCode: completed ? this.exitCode : null,
			artifact: completed && this.exitCode === 0 ? { digest: hash(this.artifact), bytes: this.artifact.length } : null,
			data: action === 'artifact' && typeof offset === 'number' ? encodeBase64(this.artifact.slice(offset, offset + CHUNK_BYTES)) : null,
			offset: action === 'artifact' ? offset : null,
			...this.receiptMutation,
		}
		const bytes = new TextEncoder().encode(`${JSON.stringify(receipt)}\n`)
		return new Response(`${JSON.stringify({ type: 'stdout', data: encodeBase64(bytes) })}\n${JSON.stringify({ type: 'exit', exitCode: 0 })}\n`)
	}
}

async function setup(api = new ApiFixture()) {
	const db = new TestDatabase()
	databases.push(db)
	const plan = swarmVmExecutionMigrationPlan()
	for (const bundle of plan.bundles) for (const migration of bundle.migrations) db.sqlite.exec(migration.sql)
	const client = new SwarmClient({
		baseOrigin: providerConfig.apiOrigin,
		apiToken: providerConfig.apiToken,
		fetch: (url, init) => api.fetch(url, init),
		maxBodyBytes: 65536,
		maxLineBytes: 65536,
	})
	const module = await createSwarmVmExecutionProvider({ database: db, config: providerConfig, client })
	const attempt = executionAttempt()
	const handle = await module.runtime.prepare({ attempt, target: module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }) })
	return {
		db,
		api,
		module,
		runtime: module.runtime,
		attempt,
		handle,
		restart: () => createSwarmVmExecutionProvider({ database: db, config: providerConfig, client }),
	}
}
function reference(handle: ExecutionHandle): string {
	return swarmVmHandleSchema.parse(handle.payload).reference
}
async function rejected(operation: Promise<unknown>): Promise<void> {
	try {
		await operation
	} catch (error) {
		expect(error).toBeInstanceOf(Error)
		expect(String(error)).not.toContain('PRIVATE_')
		if (error instanceof Error) {
			expect(error.stack).not.toContain('PRIVATE_')
			expect(error.cause).toBeUndefined()
		}
		return
	}
	throw new Error('Expected rejection')
}

test('local preparation and immutable source binding precede acquire; success persists artifact across stop and restart', async () => {
	const f = await setup()
	expect(f.api.requests).toHaveLength(0)
	expect(await f.runtime.prepare({ attempt: f.attempt, target: f.module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }) }))
		.toEqual(f.handle)
	expect(JSON.stringify(f.handle)).not.toContain('PRIVATE_')
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(f.api.acquires).toBe(1)
	expect(f.api.runs).toBe(1)
	expect((await f.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('succeeded')
	expect(await f.runtime.readArtifact(f.handle, executionAccess().signal)).toEqual(f.api.artifact)
	expect(await f.runtime.renew(f.handle, executionAccess())).toBe('not-required')
	f.api.onDelete = async () => {
		expect((await f.runtime.readArtifact(f.handle, executionAccess().signal)).length).toBe(f.api.artifact.length)
	}
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
	expect(f.api.deletes).toBe(1)
	const restarted = await f.restart()
	expect((await restarted.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('stopped')
	expect(await restarted.runtime.readArtifact(f.handle, executionAccess().signal)).toEqual(f.api.artifact)
	await rejected(restarted.runtime.dispatch(f.handle, checkInput(), executionAccess()))
	const databaseText = JSON.stringify(f.db.sqlite.query('SELECT * FROM execution_swarmvm_custody').all())
	expect(databaseText).not.toContain('PRIVATE_LEASE')
})

test('lost acquire permanently blocks new references and higher fences, including cleanup and restart', async () => {
	const api = new ApiFixture()
	api.lostAcquire = true
	const f = await setup(api)
	await rejected(f.runtime.dispatch(f.handle, checkInput(), executionAccess()))
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	const restarted = await f.restart()
	const replacement = await restarted.runtime.prepare({
		attempt: { ...f.attempt, attemptId: crypto.randomUUID(), fence: 1000 },
		target: f.module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }),
	})
	await rejected(restarted.runtime.dispatch(replacement, checkInput(), executionAccess()))
	expect(await restarted.runtime.stop(replacement, executionAccess())).toBe('unknown')
	expect(api.acquires).toBe(1)
	expect(api.runs).toBe(0)
	expect(api.deletes).toBe(0)
	expect((await restarted.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('unknown')
})

test('stop during sent allocation returns unknown; late positive allocation is privately recorded and cleaned without source execution', async () => {
	const api = new ApiFixture()
	api.acquireGate = new Gate()
	const f = await setup(api)
	const dispatched = f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	await api.acquireEntered.promise
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	api.acquireGate.release()
	await dispatched
	expect(api.runs).toBe(0)
	expect(api.deletes).toBe(1)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
})

test('lost run never redispatches; only original live sender may positively reconcile known completion', async () => {
	const api = new ApiFixture()
	api.lostRun = true
	const f = await setup(api)
	await rejected(f.runtime.dispatch(f.handle, checkInput(), executionAccess()))
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(api.runs).toBe(1)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	api.knownCompletion = true
	const restarted = await f.restart()
	expect((await restarted.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('unknown')
	expect(api.deletes).toBe(0)
	await f.runtime.inspect(f.handle, executionAccess().signal)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
	expect(api.runs).toBe(1)
	expect(await restarted.runtime.readArtifact(f.handle, executionAccess().signal)).toEqual(api.artifact)
})

test('literal known nonzero completion closes execution as failed without fabricating an artifact', async () => {
	const api = new ApiFixture()
	api.exitCode = 1
	const f = await setup(api)
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect((await f.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('failed')
	await rejected(f.runtime.readArtifact(f.handle, executionAccess().signal))
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
})

test('false broker attestations fail before generated run and retain unresolved admission', async () => {
	for (
		const mutation of [
			{ brokerSha256: 'c'.repeat(64) },
			{ inputHash: 'c'.repeat(64) },
			{ image: providerConfig.recipe.image.replace('e105', 'a105') },
			{ platformCredentialsAbsent: false },
			{ rawLog: 'PRIVATE_TOKEN' },
		]
	) {
		const api = new ApiFixture()
		api.receiptMutation = mutation
		const f = await setup(api)
		await rejected(f.runtime.dispatch(f.handle, checkInput(), executionAccess()))
		expect(api.runs).toBe(0)
		expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	}
})

test('compatibility of a known owned outer VM is verified before broker execution', async () => {
	for (const mutation of [{ current: false }, { dirty: true }, { lockState: 'running' }, { status: 'INACTIVE' }]) {
		const api = new ApiFixture()
		api.getMutation = mutation
		const f = await setup(api)
		await rejected(f.runtime.dispatch(f.handle, checkInput(), executionAccess()))
		expect(api.runs).toBe(0)
		expect(api.requests.some((request) => request.url.endsWith('/exec'))).toBe(false)
	}
})

test('source and artifact larger than 64 KiB use real bounded transport fragments', async () => {
	const f = await setup()
	const input = checkInput()
	input.files[0] = { path: 'src/app.ts', content: '// x\n'.repeat(30000) }
	f.api.artifact = new TextEncoder().encode('// y\n'.repeat(30000))
	await f.runtime.dispatch(f.handle, input, executionAccess())
	expect(await f.runtime.readArtifact(f.handle, executionAccess().signal)).toEqual(f.api.artifact)
	expect(f.api.requests.filter((request) => request.url.endsWith('/exec')).length).toBeGreaterThan(20)
})

test('delete 202 is never confirmation or safe to retry; delete 200 still needs positive GET absence', async () => {
	const api = new ApiFixture()
	api.deleteStatus = 202
	const f = await setup(api)
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	expect(api.deletes).toBe(1)
	const next = await setup()
	await next.runtime.dispatch(next.handle, checkInput(), executionAccess())
	next.api.onDelete = async () => {
		next.api.missing = false
	}
	const original = next.api.fetch.bind(next.api)
	next.api.fetch = async (url, init) => {
		const response = await original(url, init)
		if (init.method === 'DELETE') next.api.missing = false
		return response
	}
	expect(await next.runtime.stop(next.handle, executionAccess())).toBe('unknown')
	expect(next.api.deletes).toBe(1)
})

test('corrupt retained artifact content or metadata fails closed, including after confirmed stop', async () => {
	for (const column of ['content_base64', 'digest', 'input_hash', 'revision_digest', 'bytes']) {
		const f = await setup()
		await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
		expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
		const value = column === 'bytes' ? 999 : column === 'content_base64' ? 'AB==' : 'c'.repeat(64)
		f.db.sqlite.query(`UPDATE execution_swarmvm_artifacts SET ${column} = ? WHERE reference = ?`).run(value, reference(f.handle))
		await rejected(f.runtime.readArtifact(f.handle, executionAccess().signal))
		await rejected(f.runtime.inspect(f.handle, executionAccess().signal))
	}
})

test('invalid sources, recipe bytes, changed frozen input, preview, and forwarding cannot create external effects', async () => {
	const f = await setup()
	const input = checkInput()
	await rejected(f.runtime.dispatch(f.handle, { ...input, files: [{ path: '../escape', content: 'x' }, ...input.files.slice(1)] }, executionAccess()))
	const { format, ...recipeFields } = input.recipe
	await rejected(f.runtime.dispatch(f.handle, { ...input, recipe: { format, ...recipeFields } }, executionAccess()))
	expect(f.api.acquires).toBe(0)
	await f.runtime.dispatch(f.handle, input, executionAccess())
	await rejected(f.runtime.dispatch(f.handle, { ...input, files: input.files.map((file) => ({ ...file, content: 'changed' })) }, executionAccess()))
	const before = f.api.requests.length
	await rejected(f.runtime.forward(f.handle, new Request('https://example.invalid'), executionAccess().signal))
	await rejected(
		f.runtime.dispatch(f.handle, {
			kind: 'preview',
			artifact: {
				bytes: 1,
				digest: 'a'.repeat(64),
				revisionDigest: 'a'.repeat(64),
				recipeDigest: input.recipeDigest,
				format: 'bun-server-js-v1',
				executionProvider: 'swarmvm-execution',
			},
			content: new Uint8Array(1),
			placement: f.handle,
			dataAllocationId: 'data-id',
		}, executionAccess()),
	)
	expect(f.api.requests.length).toBe(before)
})

test('inventory is installation-scoped SQL custody with strict pagination and no global pool call', async () => {
	const f = await setup()
	await f.runtime.prepare({
		attempt: executionAttempt(),
		target: f.module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }),
	})
	const first = await f.runtime.inventory({ installationId: providerConfig.installationId, limit: 1 }, executionAccess().signal)
	expect(first.items).toHaveLength(1)
	expect(first.next).not.toBeNull()
	if (first.next === null) throw new Error('Missing cursor')
	expect((await f.runtime.inventory({ installationId: providerConfig.installationId, limit: 1, after: first.next }, executionAccess().signal)).items)
		.toHaveLength(1)
	for (const limit of [0, 101]) await rejected(f.runtime.inventory({ installationId: providerConfig.installationId, limit }, executionAccess().signal))
	await rejected(f.runtime.inventory({ installationId: crypto.randomUUID(), limit: 1 }, executionAccess().signal))
	expect(f.api.requests).toHaveLength(0)
})

test('independent process sends allocate, concurrent stop tombstones it, and late owned response cleans without running', async () => {
	const directory = join(import.meta.dir, '../../broker/.work', `process-${crypto.randomUUID()}`)
	await mkdir(directory, { recursive: true })
	const db = new TestDatabase(join(directory, 'custody.sqlite'))
	const api = new ApiFixture()
	api.acquireGate = new Gate()
	for (const bundle of swarmVmExecutionMigrationPlan().bundles) for (const migration of bundle.migrations) db.sqlite.exec(migration.sql)
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async (request) =>
			api.fetch(request.url, {
				method: request.method,
				headers: request.headers,
				body: request.method === 'GET' ? undefined : await request.text(),
				redirect: 'manual',
				credentials: 'omit',
			}),
	})
	const origin = `http://127.0.0.1:${server.port}`
	const module = await createSwarmVmExecutionProvider({ database: db, config: { ...providerConfig, apiOrigin: origin } })
	const attempt = executionAttempt()
	const target = module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference })
	const handle = await module.runtime.prepare({ attempt, target })
	const child = spawn(process.execPath, [
		join(import.meta.dir, '../../broker/provider-worker.ts'),
		JSON.stringify({ database: join(directory, 'custody.sqlite'), apiOrigin: origin, attempt }),
	], { stdio: ['ignore', 'pipe', 'pipe'] })
	const output: Buffer[] = []
	child.stdout.on('data', (data: Buffer) => output.push(data))
	child.stderr.resume()
	const ended = new Promise<number>((resolve, reject) => {
		child.once('error', reject)
		child.once('close', (code) => resolve(code ?? 255))
	})
	try {
		await Promise.race([
			api.acquireEntered.promise,
			ended.then(() => {
				throw new Error('Worker exited before allocate')
			}),
		])
		expect(await module.runtime.stop(handle, executionAccess())).toBe('unknown')
		const newer = await module.runtime.prepare({ attempt: { ...attempt, attemptId: crypto.randomUUID(), fence: 99 }, target })
		await rejected(module.runtime.dispatch(newer, checkInput(), executionAccess()))
		expect(await module.runtime.stop(newer, executionAccess())).toBe('unknown')
		api.acquireGate.release()
		expect(await ended).toBe(0)
		expect(Buffer.concat(output).toString('utf8')).toBe('{"state":"finished"}\n')
		expect(api.acquires).toBe(1)
		expect(api.runs).toBe(0)
		expect(api.deletes).toBe(1)
		expect(await module.runtime.stop(handle, executionAccess())).toBe('confirmed')
	} finally {
		api.acquireGate.release()
		child.kill()
		await ended.catch(() => {})
		await server.stop(true)
		db.sqlite.close()
		await rm(directory, { recursive: true, force: true })
	}
}, 15000)

test('a paused sender can prove no request sent, close its own admission, and refuse run after a tombstone', async () => {
	const f = await setup()
	const paused = new Gate()
	const resume = new Gate()
	const access = executionAccess()
	access.assertCurrent = async () => {
		paused.release()
		await resume.promise
	}
	const dispatch = f.runtime.dispatch(f.handle, checkInput(), access)
	await paused.promise
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	resume.release()
	await dispatch
	expect(f.api.acquires).toBe(0)
	expect(f.api.runs).toBe(0)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
})

test('stop during running execution keeps the lane closed until the original sender records completion and cleanup', async () => {
	const f = await setup()
	f.api.onRun = async () => {
		expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
		const newHandle = await f.runtime.prepare({
			attempt: { ...f.attempt, attemptId: crypto.randomUUID(), fence: 2 },
			target: f.module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }),
		})
		await rejected(f.runtime.dispatch(newHandle, checkInput(), executionAccess()))
	}
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(f.api.runs).toBe(1)
	expect(f.api.deletes).toBe(1)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
	expect(await f.runtime.readArtifact(f.handle, executionAccess().signal)).toEqual(f.api.artifact)
})

test('renew requires a live claim and its own project admission; positive response closes only that renewal', async () => {
	const f = await setup()
	let claims = 0
	await rejected(f.runtime.dispatch(f.handle, checkInput(), {
		signal: executionAccess().signal,
		assertCurrent: async () => {
			claims++
			if (claims === 2) throw new Error('PRIVATE_OWNERSHIP_ERROR')
		},
	}))
	expect(f.api.acquires).toBe(1)
	expect(f.api.runs).toBe(0)
	await rejected(f.runtime.renew(f.handle, {
		signal: executionAccess().signal,
		assertCurrent: async () => {
			throw new Error('PRIVATE_OWNERSHIP_ERROR')
		},
	}))
	expect(f.api.renews).toBe(0)
	expect(await f.runtime.renew(f.handle, executionAccess())).toBe('renewed')
	expect(f.api.renews).toBe(1)
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(f.api.acquires).toBe(1)
	expect(f.api.runs).toBe(1)
})

test('closure storage failure retains the active lane despite durable artifact bytes', async () => {
	const f = await setup()
	f.api.onRun = async () => {
		f.db.beforeCommit = () => {
			throw new Error('PRIVATE_DATABASE_CLOSURE_ERROR')
		}
	}
	await rejected(f.runtime.dispatch(f.handle, checkInput(), executionAccess()))
	f.db.beforeCommit = undefined
	const restarted = await f.restart()
	expect((await restarted.runtime.inspect(f.handle, executionAccess().signal)).state).toBe('unknown')
	expect(await restarted.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	expect(f.api.deletes).toBe(0)
	f.api.knownCompletion = true
	await f.runtime.inspect(f.handle, executionAccess().signal)
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('confirmed')
})

test('abort after run submission is unknown and cannot admit an automatic second run', async () => {
	const f = await setup()
	const controller = new AbortController()
	f.api.onRun = async () => {
		controller.abort()
	}
	await rejected(f.runtime.dispatch(f.handle, checkInput(), { signal: controller.signal, assertCurrent: async () => {} }))
	await f.runtime.dispatch(f.handle, checkInput(), executionAccess())
	expect(await f.runtime.stop(f.handle, executionAccess())).toBe('unknown')
	expect(f.api.runs).toBe(1)
	expect(f.api.deletes).toBe(0)
})
