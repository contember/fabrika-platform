import { ExecutionContractError } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { artifactKey, createCloudflareExecutionProvider } from '../src/index'
import { assertExecutionKey } from '../src/protocol'
import { checkSchema, configSchema, handleSchema, hash, parse } from '../src/schemas'
import { access, attempt, checkInput, fixture, Gate } from './harness'

describe('Cloudflare execution custody and native SDK port', () => {
	test('prepare is idempotent and never addresses a container', async () => {
		const f = await fixture()
		const repeated = await f.second.runtime.prepare({
			attempt: f.currentAttempt,
			target: f.second.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
		})
		expect(repeated).toEqual(f.handle)
		expect(f.sdk.starts).toHaveLength(0)
		expect(f.calls).toHaveLength(0)
		expect(Object.keys(parse(handleSchema, f.handle.payload))).toEqual(['reference'])
		expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('prepared')
	})

	test('changed preparation attempt and configuration cannot inherit custody', async () => {
		const f = await fixture()
		await expect(f.first.runtime.prepare({
			attempt: { ...f.currentAttempt, fence: 2 },
			target: f.first.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
		})).rejects.toMatchObject({ category: 'ownership-mismatch' })
		const changed = await createCloudflareExecutionProvider({
			database: f.db,
			config: { ...f.config, brokerImage: `other/broker@sha256:${'d'.repeat(64)}` },
			artifacts: f.artifacts,
			containers: { execute: async () => {}, terminate: async () => ({ terminated: true }) },
		})
		await expect(changed.runtime.inspect(f.handle, access().signal)).rejects.toMatchObject({ category: 'ownership-mismatch' })
	})

	test('check uses empty environment, no internet, pinned attestation and bounded R2 artifact', async () => {
		const f = await fixture()
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		expect(f.sdk.starts).toEqual([{
			ports: [8080],
			startOptions: { envVars: {}, enableInternet: false },
			cancellationOptions: { instanceGetTimeoutMS: 30_000, portReadyTimeoutMS: 30_000, abort: expect.any(AbortSignal) },
		}])
		const observation = await f.second.runtime.inspect(f.handle, access().signal)
		expect(observation.state).toBe('succeeded')
		expect(observation.artifact?.revisionDigest).toBe(f.currentAttempt.revisionDigest)
		expect(observation.artifact?.recipeDigest).toBe(f.config.recipeDigest)
		expect(observation.artifact?.format).toBe('bun-server-js-v1')
		expect(await f.first.runtime.readArtifact(f.handle, access().signal)).toEqual(f.sdk.artifact)
		expect(f.sdk.job).not.toHaveProperty('owner')
		expect(JSON.stringify(f.sdk.job)).not.toContain('brokerImage')
	})

	test('same immutable input cannot be dispatched twice', async () => {
		const f = await fixture()
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		await f.second.runtime.dispatch(f.handle, await checkInput(), access())
		expect(f.calls).toHaveLength(1)
		const input = await checkInput()
		await expect(f.second.runtime.dispatch(f.handle, { ...input, timeoutMs: 31_000 }, access())).rejects.toMatchObject({ category: 'invalid-input' })
	})

	test('unresolved RPC blocks a different attempt in the same lane even with a higher fence', async () => {
		const f = await fixture()
		f.sdk.lostResponse = true
		f.sdk.destroyError = true
		await expect(f.first.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toMatchObject({
			category: 'transport',
			message: 'Execution contract rejected the operation',
		})
		const other = await f.second.runtime.prepare({
			attempt: { ...attempt(), projectId: f.currentAttempt.projectId, fence: 999 },
			target: f.second.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
		})
		await expect(f.second.runtime.dispatch(other, await checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
		expect(await f.first.runtime.stop(f.handle, access())).toBe('unknown')
		await f.second.runtime.dispatch(f.handle, await checkInput(), access()).catch(() => {})
		expect(f.calls).toHaveLength(1)
		expect(f.sdk.destroys).toBe(1)
		expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
	})

	test('a lost Worker response does not erase DO-owned durable closure', async () => {
		const f = await fixture()
		f.loseRpcResponse()
		await expect(f.first.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toMatchObject({ category: 'transport' })
		expect((await f.second.runtime.inspect(f.handle, access().signal)).state).toBe('succeeded')
		await f.second.runtime.dispatch(f.handle, await checkInput(), access())
		expect(f.calls).toHaveLength(1)
	})

	test('the original executor can close a missing broker receipt only after positive whole-instance destruction', async () => {
		const f = await fixture()
		f.sdk.lostResponse = true
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		expect(f.sdk.destroys).toBe(1)
		expect(await f.second.runtime.inspect(f.handle, access().signal)).toMatchObject({ state: 'failed', failure: { category: 'provider-refused' } })
		await f.second.runtime.dispatch(f.handle, await checkInput(), access())
		expect(f.calls).toHaveLength(1)
		expect(await f.second.runtime.stop(f.handle, access())).toBe('confirmed')
	})

	test('positively closed aborted work is distinct from a normal test failure', async () => {
		const f = await fixture()
		f.sdk.outcome = 'aborted'
		f.sdk.abortReason = 'stdio-overflow'
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		expect(await f.second.runtime.inspect(f.handle, access().signal)).toMatchObject({
			state: 'failed',
			failure: { category: 'provider-refused' },
			artifact: null,
		})
		expect(f.sdk.destroys).toBe(0)
	})

	test('paused start cannot be destroyed by stop; late start goes only to cleanup', async () => {
		const f = await fixture()
		const release = new Gate()
		f.sdk.startRelease = release
		const dispatch = f.first.runtime.dispatch(f.handle, await checkInput(), access())
		await f.sdk.started.promise
		expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
		expect(f.sdk.destroys).toBe(0)
		release.release()
		await dispatch
		expect(f.sdk.requests).toHaveLength(0)
		expect(f.sdk.destroys).toBe(1)
		expect(await f.second.runtime.stop(f.handle, access())).toBe('confirmed')
	})

	test('late positive job receipt closes original admission before exclusive cleanup', async () => {
		const f = await fixture()
		const release = new Gate()
		f.sdk.jobRelease = release
		const dispatch = f.first.runtime.dispatch(f.handle, await checkInput(), access())
		await f.sdk.jobStarted.promise
		expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
		expect(f.sdk.destroys).toBe(0)
		release.release()
		await dispatch
		expect(await f.second.runtime.stop(f.handle, access())).toBe('confirmed')
		expect(f.sdk.destroys).toBe(1)
	})

	test('normal test failure is a positively closed failed check', async () => {
		const f = await fixture()
		f.sdk.exitCode = 1
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		expect(await f.second.runtime.inspect(f.handle, access().signal)).toMatchObject({ state: 'failed', failure: { category: 'command-failed' } })
		expect(await f.first.runtime.stop(f.handle, access())).toBe('confirmed')
	})

	for (const fault of ['running', 'stopped', 'unclosed', 'base-image', 'request-digest']) {
		test(`does not close on ${fault} SDK/broker evidence`, async () => {
			const f = await fixture()
			if (fault === 'running' || fault === 'stopped') f.sdk.state = fault
			if (fault === 'unclosed') f.sdk.closed = false
			if (fault === 'base-image') f.sdk.baseImage = `oven/bun@sha256:${'f'.repeat(64)}`
			if (fault === 'request-digest') f.sdk.requestDigestOverride = 'f'.repeat(64)
			f.sdk.destroyError = true
			await expect(f.first.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toBeInstanceOf(ExecutionContractError)
			expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
			expect(await f.first.runtime.stop(f.handle, access())).toBe('unknown')
			expect(f.sdk.destroys).toBe(fault === 'running' || fault === 'stopped' ? 0 : 1)
		})
	}

	test('destroy loss and absent state do not prove termination', async () => {
		const f = await fixture()
		f.sdk.state = 'stopped'
		f.sdk.destroyError = true
		expect(await f.first.runtime.stop(f.handle, access())).toBe('unknown')
		expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
		expect(f.sdk.destroys).toBe(1)
	})

	test('paused cleanup holds the project lane', async () => {
		const f = await fixture()
		const release = new Gate()
		f.sdk.destroyRelease = release
		const stopping = f.first.runtime.stop(f.handle, access())
		await f.sdk.destroyStarted.promise
		const other = await f.second.runtime.prepare({
			attempt: { ...attempt(), projectId: f.currentAttempt.projectId },
			target: f.second.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
		})
		await expect(f.second.runtime.dispatch(other, await checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
		release.release()
		expect(await stopping).toBe('confirmed')
	})

	test('rejects invalid paths, duplicated files, oversized JSON and changed image before admission', async () => {
		const f = await fixture()
		const input = await checkInput()
		const invalidFiles = input.files.map((file) => ({ ...file, path: 'src/app.ts' }))
		await expect(f.first.runtime.dispatch(f.handle, { ...input, files: invalidFiles }, access())).rejects.toMatchObject({ category: 'invalid-input' })
		await expect(f.first.runtime.dispatch(f.handle, { ...input, files: [{ path: '../escape', content: '' }, ...input.files.slice(1)] }, access()))
			.rejects.toMatchObject({ category: 'invalid-input' })
		await expect(
			f.first.runtime.dispatch(f.handle, { ...input, files: input.files.map((file) => ({ ...file, content: 'x'.repeat(70_000) })) }, access()),
		).rejects.toMatchObject({ category: 'invalid-input' })
		await expect(f.first.runtime.dispatch(f.handle, { ...input, recipe: { ...input.recipe, image: `oven/bun@sha256:${'d'.repeat(64)}` } }, access()))
			.rejects.toMatchObject({ category: 'invalid-input' })
		expect(f.calls).toHaveLength(0)
	})

	test('R2 tampering and oversized stored artifacts are rejected', async () => {
		const f = await fixture()
		await f.first.runtime.dispatch(f.handle, await checkInput(), access())
		const reference = parse(handleSchema, f.handle.payload).reference
		const key = artifactKey(f.config.installationId, reference)
		f.artifacts.values.set(key, new TextEncoder().encode('tampered'))
		await expect(f.first.runtime.readArtifact(f.handle, access().signal)).rejects.toMatchObject({ category: 'invalid-input' })
		f.artifacts.values.set(key, new Uint8Array(1_000_001))
		await expect(f.first.runtime.readArtifact(f.handle, access().signal)).rejects.toMatchObject({ category: 'invalid-input' })
	})

	test('inventory is bounded, installation-scoped, and contains no private admission tokens', async () => {
		const f = await fixture()
		await f.first.runtime.prepare({ attempt: attempt(), target: f.first.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }) })
		const page = await f.first.runtime.inventory({ installationId: f.config.installationId, limit: 1 }, access().signal)
		expect(page.items).toHaveLength(1)
		expect(page.next).not.toBeNull()
		const next = await f.first.runtime.inventory({ installationId: f.config.installationId, after: page.next ?? undefined, limit: 1 }, access().signal)
		expect(next.items).toHaveLength(1)
		expect(next.next).toBeNull()
		expect(JSON.stringify(page)).not.toMatch(/owner_token|brokerImage|brokerSourceDigest|execution-owner/)
		await expect(f.first.runtime.inventory({ installationId: crypto.randomUUID(), limit: 1 }, access().signal)).rejects.toMatchObject({
			category: 'ownership-mismatch',
		})
		await expect(f.first.runtime.inventory({ installationId: f.config.installationId, limit: 101 }, access().signal)).rejects.toMatchObject({
			category: 'invalid-input',
		})
	})

	test('wrong, missing and malformed execution keys deny before privileged composition', async () => {
		await expect(assertExecutionKey(undefined, 'secret')).rejects.toMatchObject({ category: 'denied' })
		await expect(assertExecutionKey('k'.repeat(32), 'wrong')).rejects.toMatchObject({ category: 'denied' })
		await expect(assertExecutionKey('k'.repeat(32), { key: 'k'.repeat(32) })).rejects.toMatchObject({ category: 'denied' })
		await assertExecutionKey('k'.repeat(32), 'k'.repeat(32))
	})

	test('presets and check inputs cannot inject environment, egress or arbitrary target graphs', async () => {
		const f = await fixture()
		expect(configSchema.safeParse({ ...f.config, enableInternet: true }).success).toBe(false)
		expect(configSchema.safeParse({ ...f.config, envVars: { DATABASE_URL: 'forbidden' } }).success).toBe(false)
		expect(checkSchema.safeParse({ ...await checkInput(), recipe: { ...f.config.recipe, network: 'all' } }).success).toBe(false)
		await expect(
			f.first.runtime.prepare({
				attempt: attempt(),
				target: {
					provider: 'cloudflare-execution',
					version: 1,
					payload: { operatorPresetReference: f.config.operatorPresetReference, image: f.config.brokerImage },
				},
			}),
		).rejects.toMatchObject({ category: 'invalid-input' })
	})

	test('preserves original raw JSON recipe identity, including property order', async () => {
		const f = await fixture()
		const recipe = {
			format: f.config.recipe.format,
			image: f.config.recipe.image,
			command: f.config.recipe.command,
			network: f.config.recipe.network,
			uidContract: f.config.recipe.uidContract,
			memory: f.config.recipe.memory,
			cpus: f.config.recipe.cpus,
			pids: f.config.recipe.pids,
		}
		expect(await hash(JSON.stringify(recipe))).not.toBe(f.config.recipeDigest)
		await expect(
			createCloudflareExecutionProvider({
				database: f.db,
				config: { ...f.config, recipe },
				artifacts: f.artifacts,
				containers: { execute: async () => {}, terminate: async () => ({ terminated: true }) },
			}),
		).rejects.toMatchObject({ category: 'invalid-input' })
	})
})
