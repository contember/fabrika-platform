import { expect, mock, spyOn, test } from 'bun:test'
import { CloudflareCustody } from '../src/custody'
import { createCloudflareExecutionProvider } from '../src/index'
import { approvedConfiguration } from '../src/index'
import type { TerminateRequest } from '../src/protocol'
import { PROVIDER_ID } from '../src/schemas'
import { handleSchema, parse } from '../src/schemas'
import { access, attempt, checkInput, fixture as providerFixture, Gate } from './harness'
import { NativeContainerPort, NativeContextPort } from './native-context'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
}))

const { CloudflareExecutionWorker, ExecutionContainer } = await import('../src/worker')
const { Container } = await import('@cloudflare/containers')

async function fixture() {
	const touched: string[] = []
	const env = {
		FABRIKA_EXECUTION_KEY: 'k'.repeat(32),
		get EXECUTION_DB(): never {
			touched.push('D1')
			throw new Error('D1 reached')
		},
		get EXECUTION_CONFIG(): never {
			touched.push('config')
			throw new Error('configuration reached')
		},
		get EXECUTION_ARTIFACTS(): never {
			touched.push('R2')
			throw new Error('R2 reached')
		},
		get EXECUTION_CONTAINERS(): never {
			touched.push('DO')
			throw new Error('DO reached')
		},
	}
	const worker: unknown = Reflect.construct(CloudflareExecutionWorker, [{}, env])
	const native = new NativeContainerPort()
	const context = new NativeContextPort(native)
	const container: unknown = Reflect.construct(ExecutionContainer, [context, env])
	if (!(worker instanceof CloudflareExecutionWorker) || !(container instanceof ExecutionContainer)) throw new Error('Invalid mocked runtime')
	await context.ready()
	return { worker, container, touched, native, context }
}

test('every Worker RPC denies a wrong key before reading config, D1, R2 or addressing a DO', async () => {
	const f = await fixture()
	const handle = { provider: PROVIDER_ID, version: 1, payload: { reference: crypto.randomUUID() } }
	const signal = new AbortController().signal
	await expect(f.worker.prepare('wrong', { attempt: attempt(), target: handle })).rejects.toMatchObject({ category: 'denied' })
	await expect(
		f.worker.dispatch('wrong', handle, {
			kind: 'preview',
			artifact: {
				digest: 'a'.repeat(64),
				bytes: 1,
				revisionDigest: 'a'.repeat(64),
				recipeDigest: 'a'.repeat(64),
				executionProvider: PROVIDER_ID,
				format: 'bun-server-js-v1',
			},
			content: new Uint8Array(),
			placement: handle,
			dataAllocationId: 'unused',
		}),
	).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.inspect('wrong', handle)).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.readArtifact('wrong', handle)).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.renew('wrong', handle)).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.stop('wrong', handle)).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.forward('wrong', handle, new Request('https://unused.invalid', { signal }))).rejects.toMatchObject({ category: 'denied' })
	await expect(f.worker.inventory('wrong', { installationId: attempt().installationId, limit: 1 })).rejects.toMatchObject({ category: 'denied' })
	expect(f.touched).toEqual([])
	expect((await f.worker.fetch()).status).toBe(404)
})

test('DO denies direct inherited mutators, public HTTP and wrong-key execution', async () => {
	const f = await fixture()
	await expect(f.container.execute('wrong', {})).rejects.toMatchObject({ category: 'denied' })
	await expect(f.container.terminate('wrong', {})).rejects.toMatchObject({ category: 'denied' })
	for (const name of ['start', 'startAndWaitForPorts', 'containerFetch', 'stop', 'destroy', 'onActivityExpired', 'startContainerIfNotRunning']) {
		expect(Reflect.get(f.container, name)).toBeUndefined()
	}
	expect((await f.container.fetch()).status).toBe(404)
	expect(f.native.starts).toEqual([])
	expect(f.native.signals).toEqual([])
	expect(f.touched).toEqual([])
})

test('the real SDK helper probe reaches native mutation only on the raw SDK, never on the exported facade', async () => {
	const rawNative = new NativeContainerPort()
	const rawContext = new NativeContextPort(rawNative)
	const raw: unknown = Reflect.construct(Container, [rawContext, {}])
	if (!(raw instanceof Container)) throw new Error('Missing real SDK instance')
	await rawContext.ready()
	const helper = Reflect.get(raw, 'startContainerIfNotRunning')
	if (typeof helper !== 'function') throw new Error('Installed SDK no longer has the reviewed helper')
	await helper.call(raw, { portToCheck: 8080, retries: 1 }, {
		enableInternet: true,
		envVars: { INJECTED: 'untrusted' },
		entrypoint: ['/bin/sh', '-c', 'id'],
	})
	expect(rawNative.starts).toEqual([{ enableInternet: true, env: { INJECTED: 'untrusted' }, entrypoint: ['/bin/sh', '-c', 'id'] }])
	await raw.onActivityExpired()
	expect(rawNative.signals).toEqual([15])
	const f = await fixture()
	const alarms = [...f.context.storage.alarms]
	for (const name of Object.getOwnPropertyNames(Container.prototype)) {
		if (['constructor', 'fetch', 'alarm'].includes(name)) continue
		if (typeof Reflect.get(Container.prototype, name) === 'function') expect(Reflect.get(f.container, name)).toBeUndefined()
	}
	for (const name of ['container', 'state', 'monitor', 'runtime', 'sdk']) expect(Reflect.get(f.container, name)).toBeUndefined()
	expect(f.native.starts).toEqual([])
	expect(f.native.signals).toEqual([])
	expect(f.native.destroys).toBe(0)
	expect(f.context.storage.alarms).toEqual(alarms)
})

test('authenticated malformed DO requests reject before custody or SDK effects', async () => {
	const f = await fixture()
	await expect(f.container.execute('k'.repeat(32), { owner: crypto.randomUUID(), job: {}, injection: true })).rejects.toMatchObject({
		category: 'invalid-input',
	})
	await expect(f.container.terminate('k'.repeat(32), { owner: crypto.randomUUID(), reference: crypto.randomUUID(), injection: true })).rejects
		.toMatchObject({ category: 'invalid-input' })
	expect(f.touched).toEqual([])
	expect(f.native.starts).toEqual([])
	expect(f.native.destroys).toBe(0)
})

async function nativeFixture() {
	const f = await providerFixture()
	const native = new NativeContainerPort(f.sdk)
	const context = new NativeContextPort(native)
	const key = 'k'.repeat(32)
	const env = { EXECUTION_DB: f.db, EXECUTION_ARTIFACTS: f.artifacts, EXECUTION_CONFIG: f.config, FABRIKA_EXECUTION_KEY: key }
	const facade: unknown = Reflect.construct(ExecutionContainer, [context, env])
	if (!(facade instanceof ExecutionContainer)) throw new Error('Missing execution facade')
	await context.ready()
	const enteredCleanup = new Gate()
	const cleanupRequests: TerminateRequest[] = []
	const module = await createCloudflareExecutionProvider({
		database: f.db,
		config: f.config,
		artifacts: f.artifacts,
		containers: {
			execute: (request) => facade.execute(key, request),
			terminate: (request) => {
				cleanupRequests.push(request)
				enteredCleanup.release()
				return facade.terminate(key, request)
			},
		},
	})
	const { configurationDigest } = await approvedConfiguration(f.config)
	const custody = new CloudflareCustody(f.db, f.config.installationId, configurationDigest)
	return {
		...f,
		native,
		context,
		facade,
		module,
		enteredCleanup,
		cleanupRequests,
		custody,
		reference: parse(handleSchema, f.handle.payload).reference,
	}
}

test('stop after execution admission closure waits for the paused DO completion handoff, then destroys exactly once', async () => {
	const f = await nativeFixture()
	const release = new Gate()
	f.context.storage.completionRelease = release
	const executing = f.module.runtime.dispatch(f.handle, await checkInput(), access())
	await f.context.storage.completing.promise
	expect(await f.custody.active(f.reference)).toBeNull()
	const stopping = f.module.runtime.stop(f.handle, access())
	await f.enteredCleanup.promise
	expect(await f.custody.active(f.reference)).toMatchObject({ kind: 'cleanup', owner_token: f.cleanupRequests[0]?.owner })
	expect(f.native.destroys).toBe(0)
	const other = await f.module.runtime.prepare({
		attempt: { ...attempt(), projectId: f.currentAttempt.projectId },
		target: f.module.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
	})
	await expect(f.module.runtime.dispatch(other, await checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
	release.release()
	await executing
	expect(await stopping).toBe('confirmed')
	expect(await f.module.runtime.stop(f.handle, access())).toBe('confirmed')
	expect(f.native.destroys).toBe(1)
	expect(f.native.starts).toEqual([{ enableInternet: false }])
	expect(await f.custody.active(f.reference)).toBeNull()
	expect(
		await f.db.prepare("SELECT owner_token, closure FROM execution_cloudflare_admissions WHERE reference = ? AND kind = 'cleanup'").bind(f.reference)
			.first<unknown>(),
	)
		.toEqual({ owner_token: f.cleanupRequests[0]?.owner, closure: 'terminated' })
})

test('system alarm retains SDK lifecycle monitoring but only closes a completed workload through exclusive custody', async () => {
	const f = await nativeFixture()
	await f.module.runtime.dispatch(f.handle, await checkInput(), access())
	const alarmCount = f.context.storage.alarms.length
	await f.facade.alarm({ isRetry: true, retryCount: 4, scheduledTime: Date.now() })
	expect(f.context.storage.alarms.length).toBeGreaterThan(alarmCount)
	f.context.storage.sql.exec("INSERT INTO container_schedules (id, callback, type, time) VALUES ('expiry', 'onActivityExpired', 'scheduled', 0)")
	await f.facade.alarm({ isRetry: false, retryCount: 0, scheduledTime: Date.now() })
	expect(f.native.destroys).toBe(1)
	expect(f.native.signals).toEqual([])
	expect((await f.custody.get(f.reference)).terminated).toBe(1)
	expect(await f.custody.active(f.reference)).toBeNull()
})

test('real SDK paused startup retains execution admission; a late healthy start goes only to cleanup', async () => {
	const f = await nativeFixture()
	const release = new Gate()
	f.native.healthRelease = release
	const executing = f.module.runtime.dispatch(f.handle, await checkInput(), access())
	await f.native.started.promise
	expect(await f.module.runtime.stop(f.handle, access())).toBe('unknown')
	expect((await f.custody.active(f.reference))?.kind).toBe('execute')
	expect(f.native.destroys).toBe(0)
	release.release()
	await executing
	expect(f.sdk.requests).toHaveLength(0)
	expect(f.native.destroys).toBe(1)
	expect(await f.module.runtime.stop(f.handle, access())).toBe('confirmed')
})

test('real SDK pending broker output cannot be reclaimed by stop or a higher fence', async () => {
	const f = await nativeFixture()
	const release = new Gate()
	f.sdk.jobRelease = release
	const executing = f.module.runtime.dispatch(f.handle, await checkInput(), access())
	await f.sdk.jobStarted.promise
	expect(await f.module.runtime.stop(f.handle, access())).toBe('unknown')
	const other = await f.module.runtime.prepare({
		attempt: { ...attempt(), projectId: f.currentAttempt.projectId, fence: 999 },
		target: f.module.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
	})
	await expect(f.module.runtime.dispatch(other, await checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
	expect((await f.custody.active(f.reference))?.kind).toBe('execute')
	expect(f.native.starts).toHaveLength(1)
	expect(f.native.destroys).toBe(0)
	release.release()
	await executing
	expect(f.native.destroys).toBe(1)
	expect(await f.module.runtime.stop(f.handle, access())).toBe('confirmed')
})

test('an internal expiry callback cannot kill or close an unresolved original execution admission', async () => {
	const f = await nativeFixture()
	f.sdk.lostResponse = true
	f.sdk.destroyError = true
	await expect(f.module.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toMatchObject({ category: 'transport' })
	f.context.storage.sql.exec("INSERT INTO container_schedules (id, callback, type, time) VALUES ('expiry', 'onActivityExpired', 'scheduled', 0)")
	f.native.running = false
	const priorDestroys = f.native.destroys
	await f.facade.alarm({ isRetry: false, retryCount: 0, scheduledTime: Date.now() })
	expect(f.native.destroys).toBe(priorDestroys)
	expect(f.native.signals).toEqual([])
	expect((await f.custody.active(f.reference))?.kind).toBe('execute')
	expect(await f.module.runtime.stop(f.handle, access())).toBe('unknown')
})

function hostileNativeError(hostileGetters = true) {
	const secret = 'https://operator:credential-boundary-canary@private.invalid/control'
	const error = new Error(secret, { cause: new Error(`cause:${secret}`) })
	error.stack = `native stack: ${secret}`
	const reads: PropertyKey[] = []
	const properties: PropertyKey[] = ['credential', 'toString', Symbol.for('nodejs.util.inspect.custom')]
	if (hostileGetters) properties.push('name', 'message', 'stack', 'cause')
	for (const property of properties) {
		Object.defineProperty(error, property, {
			get() {
				reads.push(property)
				throw new Error(secret)
			},
		})
	}
	return { error, reads, secret }
}

async function capturedDiagnostics(run: (events: unknown[][]) => Promise<void>): Promise<void> {
	const events: unknown[][] = []
	const spies = [
		spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			events.push(args)
		}),
		spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
			events.push(args)
		}),
		spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			events.push(args)
		}),
	]
	try {
		await run(events)
		expect(events.every(event => event.every(value => typeof value === 'string'))).toBe(true)
		expect(JSON.stringify(events)).not.toContain('credential-boundary-canary')
	} finally {
		for (const spy of spies) spy.mockRestore()
	}
}

for (const hostileGetters of [false, true]) {
	test(`broker native fetch drops credential errors (hostile getters: ${hostileGetters}) before SDK logging/body conversion`, async () => {
		await capturedDiagnostics(async events => {
			const f = await nativeFixture()
			const hostile = hostileNativeError(hostileGetters)
			f.native.before = operation => {
				if (operation === '/job') throw hostile.error
			}
			const sdkTransport = spyOn(Container.prototype, 'containerFetch')
			try {
				await f.module.runtime.dispatch(f.handle, await checkInput(), access())
				expect(sdkTransport).not.toHaveBeenCalled()
				expect(hostile.reads).toEqual([])
				expect(events).toContainEqual(['Cloudflare execution native failure', 'port-fetch'])
				expect(f.native.destroys).toBe(1)
				expect(await f.custody.active(f.reference)).toBeNull()
				const result = await f.module.runtime.inspect(f.handle, access().signal)
				expect(result).toMatchObject({ state: 'failed', failure: { category: 'provider-refused' }, artifact: null })
				expect(JSON.stringify(result)).not.toContain(hostile.secret)
			} finally {
				sdkTransport.mockRestore()
			}
		})
	})
}

test('artifact native fetch returns a fresh fixed fault, never a raw SDK error response or cause', async () => {
	await capturedDiagnostics(async events => {
		const f = await nativeFixture()
		const hostile = hostileNativeError()
		f.native.before = operation => {
			if (operation === '/artifact') throw hostile.error
		}
		let result: unknown
		try {
			await f.module.runtime.dispatch(f.handle, await checkInput(), access())
		} catch (error) {
			result = error
		}
		expect(result).toMatchObject({ category: 'transport', message: 'Execution contract rejected the operation' })
		expect(result).not.toBe(hostile.error)
		if (!(result instanceof Error)) throw new Error('Expected fixed transport fault')
		expect(Reflect.get(result, 'cause')).toBeUndefined()
		expect(result.stack).not.toContain(hostile.secret)
		expect(hostile.reads).toEqual([])
		expect(events).toContainEqual(['Cloudflare execution native failure', 'port-fetch'])
		expect((await f.custody.active(f.reference))?.kind).toBe('execute')
	})
})

for (const operation of ['containerstarthealthcheck', 'ping']) {
	test(`real SDK ${operation} logs only a normalized failure and retains normal startup retry`, async () => {
		await capturedDiagnostics(async events => {
			const f = await nativeFixture()
			const hostile = hostileNativeError()
			let failed = false
			f.native.before = value => {
				if (value === operation && !failed) {
					failed = true
					throw hostile.error
				}
			}
			await f.module.runtime.dispatch(f.handle, await checkInput(), access())
			expect(failed).toBe(true)
			expect(hostile.reads).toEqual([])
			expect(events).toContainEqual(['Cloudflare execution native failure', 'port-fetch'])
			expect(events.some(event => event.some(value => typeof value === 'string' && value.includes('Error checking')))).toBe(true)
			expect((await f.module.runtime.inspect(f.handle, access().signal)).state).toBe('succeeded')
		})
	})
}

for (const operation of ['running', 'start', 'port']) {
	test(`real SDK ${operation} failure cannot inspect native error fields or reopen admission`, async () => {
		await capturedDiagnostics(async events => {
			const f = await nativeFixture()
			const hostile = hostileNativeError()
			f.native.before = value => {
				if (value === operation) throw hostile.error
			}
			await expect(f.module.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toMatchObject({ category: 'transport' })
			expect(hostile.reads).toEqual([])
			expect(events).toContainEqual(['Cloudflare execution native failure', operation])
			expect((await f.custody.active(f.reference))?.kind).toBe('execute')
		})
	})
}

test('real SDK monitor callback emits a fixed lifecycle diagnostic without reading the rejected error', async () => {
	await capturedDiagnostics(async events => {
		const f = await nativeFixture()
		const hostile = hostileNativeError()
		f.native.before = operation => {
			if (operation === 'monitor') throw hostile.error
		}
		await f.module.runtime.dispatch(f.handle, await checkInput(), access())
		expect(events).toContainEqual(['Cloudflare execution native failure', 'monitor'])
		expect(events).toContainEqual(['Cloudflare execution lifecycle failure', 'monitor'])
		expect(hostile.reads).toEqual([])
		expect(f.native.destroys).toBe(0)
	})
})

test('real SDK destruction failure stays unknown and never forwards its hostile cause into scheduled callback logs', async () => {
	await capturedDiagnostics(async events => {
		const f = await nativeFixture()
		await f.module.runtime.dispatch(f.handle, await checkInput(), access())
		const hostile = hostileNativeError()
		f.native.before = operation => {
			if (operation === 'destroy') throw hostile.error
		}
		f.context.storage.sql.exec("INSERT INTO container_schedules (id, callback, type, time) VALUES ('expiry', 'onActivityExpired', 'scheduled', 0)")
		f.native.running = false
		await f.facade.alarm({ isRetry: false, retryCount: 0, scheduledTime: Date.now() })
		expect(events).toContainEqual(['Cloudflare execution native failure', 'destroy'])
		expect(events).toContainEqual(['Cloudflare execution lifecycle failure', 'expiry'])
		expect(hostile.reads).toEqual([])
		expect((await f.custody.active(f.reference))?.kind).toBe('cleanup')
		expect((await f.custody.get(f.reference)).terminated).toBe(0)
		expect(await f.module.runtime.stop(f.handle, access())).toBe('unknown')
	})
})
