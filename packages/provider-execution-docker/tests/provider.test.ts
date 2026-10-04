import { ExecutionContractError, type ExecutionHandle } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDockerExecutionProvider, dockerExecutionPostgresMigrationPlan } from '../src'
import { DockerCustody } from '../src/custody'
import { hash } from '../src/schemas'
import { access, attempt, checkInput, FakeDocker, fixture, Gate, recipe, SqliteDatabase } from './harness'

const fixtures: Awaited<ReturnType<typeof fixture>>[] = []
async function setup() {
	const value = await fixture()
	fixtures.push(value)
	return value
}
afterEach(async () => {
	for (const value of fixtures.splice(0)) {
		value.sqlite.close()
		await rm(value.root, { recursive: true, force: true })
	}
})

test('prepare is local, idempotent and binds the complete attempt and approved preset', async () => {
	const f = await setup()
	const target = f.first.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference })
	expect(await f.second.runtime.prepare({ attempt: f.currentAttempt, target })).toEqual(f.handle)
	expect(f.handle.payload).toEqual({ reference: expect.any(String) })
	expect(f.fake.requests).toHaveLength(0)
	await expect(f.first.runtime.prepare({ attempt: { ...f.currentAttempt, revisionDigest: 'b'.repeat(64) }, target })).rejects.toMatchObject({
		category: 'ownership-mismatch',
	})
	await expect(f.first.runtime.prepare({ attempt: { ...f.currentAttempt, fence: 2 }, target })).rejects.toMatchObject({
		category: 'ownership-mismatch',
	})
	await expect(f.first.runtime.prepare({ attempt: attempt(), target: f.first.encodeTarget({ operatorPresetReference: crypto.randomUUID() }) })).rejects
		.toMatchObject({ category: 'denied' })
	expect(dockerExecutionPostgresMigrationPlan().ledgerTable).toBe('execution_docker_schema_migrations')
})

test('two adapters admit only one sender; positive completion persists artifact and allows owned cleanup', async () => {
	const f = await setup()
	f.fake.runRelease = new Gate()
	const dispatch = f.first.runtime.dispatch(f.handle, checkInput(), access())
	await f.fake.runStarted.promise
	await f.second.runtime.dispatch(f.handle, checkInput(), access())
	expect(f.fake.requests.filter((request) => request.argv[3] === 'run')).toHaveLength(1)
	expect((await f.second.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
	expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
	expect(f.fake.requests.filter((request) => request.argv[3] === 'rm')).toHaveLength(0)
	f.fake.runRelease.release()
	await dispatch
	const observation = await f.create().runtime.inspect(f.handle, access().signal)
	expect(observation.state).toBe('succeeded')
	expect(observation.artifact?.digest).toBe(hash('export const generated = 42'))
	expect(new TextDecoder().decode(await f.second.runtime.readArtifact(f.handle, access().signal))).toBe('export const generated = 42')
	expect(await f.second.runtime.stop(f.handle, access())).toBe('confirmed')
	expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('stopped')
	expect(await f.create().runtime.readArtifact(f.handle, access().signal)).toHaveLength(27)
	expect(await f.first.runtime.stop(f.handle, access())).toBe('confirmed')
})

test('stop during a paused pre-send assertion is unknown, then the sender proves not-sent', async () => {
	const f = await setup()
	const entered = new Gate()
	const resume = new Gate()
	const dispatch = f.first.runtime.dispatch(f.handle, checkInput(), {
		signal: access().signal,
		assertCurrent: async () => {
			entered.release()
			await resume.promise
		},
	})
	await entered.promise
	expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
	expect(f.fake.requests).toHaveLength(0)
	resume.release()
	await expect(dispatch).rejects.toMatchObject({ category: 'denied' })
	expect(f.fake.requests).toHaveLength(0)
	expect(await f.second.runtime.stop(f.handle, access())).toBe('confirmed')
})

test('lost response remains unresolved after restart, new clock/fence, and even observed container absence', async () => {
	const f = await setup()
	f.fake.runError = true
	await expect(f.first.runtime.dispatch(f.handle, checkInput(), access())).rejects.toMatchObject({
		category: 'transport',
		message: 'Execution contract rejected the operation',
	})
	f.fake.container = null
	const reopened = new Database(join(f.root, 'custody.sqlite'))
	try {
		const restarted = createDockerExecutionProvider({ database: new SqliteDatabase(reopened), config: f.config, processRunner: f.fake.runner })
		await restarted.runtime.dispatch(f.handle, checkInput(), access())
		expect(await restarted.runtime.stop(f.handle, access())).toBe('unknown')
		expect((await restarted.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
		await expect(
			restarted.runtime.prepare({
				attempt: { ...f.currentAttempt, fence: 99 },
				target: restarted.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
			}),
		)
			.rejects.toMatchObject({ category: 'ownership-mismatch' })
	} finally {
		reopened.close()
	}
	expect(f.fake.requests).toHaveLength(1)
	expect(f.sqlite.query('SELECT active FROM execution_docker_admissions').get()).toEqual({ active: 1 })
})

test('wrong owner cannot complete or close an admission', async () => {
	const f = await setup()
	f.fake.runRelease = new Gate()
	const dispatch = f.first.runtime.dispatch(f.handle, checkInput(), access())
	await f.fake.runStarted.promise
	const reference = f.sqlite.query<{ reference: string }, []>('SELECT reference FROM execution_docker_records').get()?.reference
	if (!reference) throw new Error('Missing reference')
	const custody = new DockerCustody(f.db, f.config.installationId, 'unused')
	expect(await custody.complete(reference, crypto.randomUUID(), { state: 'failed', health: 'unhealthy', artifact: null, failure: null }, 'completed'))
		.toBe(false)
	expect((await f.second.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
	f.fake.runRelease.release()
	await dispatch
	expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('succeeded')
})

test('unresolved admission blocks new attempts and cleanup in its durable project lane, but not other projects', async () => {
	const f = await setup()
	f.fake.runError = true
	await expect(f.first.runtime.dispatch(f.handle, checkInput(), access())).rejects.toMatchObject({ category: 'transport' })
	const reopened = new Database(join(f.root, 'custody.sqlite'))
	try {
		const restarted = createDockerExecutionProvider({ database: new SqliteDatabase(reopened), config: f.config, processRunner: f.fake.runner })
		const target = restarted.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference })
		const nextAttempt = { ...f.currentAttempt, attemptId: crypto.randomUUID(), fence: 999_999 }
		const next = await restarted.runtime.prepare({ attempt: nextAttempt, target })
		await expect(restarted.runtime.dispatch(next, checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
		expect(await restarted.runtime.stop(next, access())).toBe('unknown')
		expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
		expect(f.fake.requests).toHaveLength(1)
		expect((await restarted.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
		expect(reopened.query('SELECT installation_id, project_id, active FROM execution_docker_admissions').all()).toEqual([{
			installation_id: f.config.installationId,
			project_id: f.currentAttempt.projectId,
			active: 1,
		}])
		await expect(
			f.db.prepare(`INSERT INTO execution_docker_admissions
			(owner_token, reference, installation_id, project_id, kind, input_digest, active)
			SELECT ?, reference, installation_id, project_id, 'execute', ?, 1 FROM execution_docker_records WHERE attempt_id = ?`)
				.bind(crypto.randomUUID(), 'b'.repeat(64), nextAttempt.attemptId).run(),
		).rejects.toThrow()
		const unrelatedDocker = new FakeDocker()
		const independent = createDockerExecutionProvider({ database: f.db, config: f.config, processRunner: unrelatedDocker.runner })
		const other = await independent.runtime.prepare({ attempt: attempt(), target })
		await independent.runtime.dispatch(other, checkInput(), access())
		expect((await independent.runtime.inspect(other, access().signal)).state).toBe('succeeded')
		expect(unrelatedDocker.requests.filter((request) => request.argv[3] === 'run')).toHaveLength(1)
		expect(f.fake.requests).toHaveLength(1)
	} finally {
		reopened.close()
	}
})

test('only the admitted owner positive closure releases the lane for a new attempt', async () => {
	const f = await setup()
	const target = f.second.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference })
	const next = await f.second.runtime.prepare({ attempt: { ...f.currentAttempt, attemptId: crypto.randomUUID(), fence: 2 }, target })
	f.fake.runRelease = new Gate()
	const dispatch = f.first.runtime.dispatch(f.handle, checkInput(), access())
	await f.fake.runStarted.promise
	const row = f.sqlite.query<{ reference: string }, [string]>('SELECT reference FROM execution_docker_records WHERE attempt_id = ?').get(
		f.currentAttempt.attemptId,
	)
	if (!row) throw new Error('Missing admitted reference')
	const custody = new DockerCustody(f.db, f.config.installationId, 'unused')
	expect(
		await custody.complete(row.reference, crypto.randomUUID(), { state: 'failed', health: 'unhealthy', artifact: null, failure: null }, 'completed'),
	).toBe(false)
	await expect(f.second.runtime.dispatch(next, checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
	expect(f.fake.requests.filter((request) => request.argv[3] === 'run')).toHaveLength(1)
	f.fake.runRelease.release()
	await dispatch
	expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('succeeded')
	await f.second.runtime.dispatch(next, checkInput(), access())
	expect((await f.second.runtime.inspect(next, access().signal)).state).toBe('succeeded')
	expect(f.fake.requests.filter((request) => request.argv[3] === 'run')).toHaveLength(2)
	expect(f.sqlite.query('SELECT active, closure FROM execution_docker_admissions ORDER BY owner_token').all()).toEqual([
		{ active: 0, closure: 'completed' },
		{ active: 0, closure: 'completed' },
	])
})

test('unknown cleanup retains the project lane against new attempts', async () => {
	const f = await setup()
	await f.first.runtime.dispatch(f.handle, checkInput(), access())
	f.fake.rmError = true
	expect(await f.first.runtime.stop(f.handle, access())).toBe('unknown')
	const count = f.fake.requests.length
	const next = await f.second.runtime.prepare({
		attempt: { ...f.currentAttempt, attemptId: crypto.randomUUID(), fence: 2 },
		target: f.second.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }),
	})
	await expect(f.second.runtime.dispatch(next, checkInput(), access())).rejects.toMatchObject({ category: 'capacity' })
	expect(await f.second.runtime.stop(next, access())).toBe('unknown')
	expect(f.fake.requests).toHaveLength(count)
})

test('assertCurrent contaminated contract categories and throwing getters are sanitized without Docker calls', async () => {
	for (const mode of ['mutated', 'getter']) {
		const f = await setup()
		const contaminated = new ExecutionContractError('denied')
		if (mode === 'mutated') Object.defineProperty(contaminated, 'category', { value: 'secret category value' })
		else {Object.defineProperty(contaminated, 'category', {
				get() {
					throw new Error('secret category getter')
				},
			})}
		let failure: unknown = null
		try {
			await f.first.runtime.dispatch(f.handle, checkInput(), {
				signal: access().signal,
				assertCurrent: async () => {
					throw contaminated
				},
			})
		} catch (error) {
			failure = error
		}
		expect(failure).toBeInstanceOf(ExecutionContractError)
		expect(failure).not.toBe(contaminated)
		if (!(failure instanceof ExecutionContractError)) throw new Error('Missing sanitized contract error')
		expect(failure.category).toBe('invalid-input')
		expect(failure.message).toBe('Execution contract rejected the operation')
		expect(JSON.stringify(failure)).not.toContain('secret')
		expect(f.fake.requests).toHaveLength(0)
		expect(f.sqlite.query('SELECT active, closure FROM execution_docker_admissions').get()).toEqual({ active: 0, closure: 'not-sent' })
	}
})

test('a changed operator configuration cannot use existing custody', async () => {
	const f = await setup()
	const changed = createDockerExecutionProvider({ database: f.db, config: { ...f.config, uid: f.config.uid + 1 }, processRunner: f.fake.runner })
	await expect(changed.runtime.dispatch(f.handle, checkInput(), access())).rejects.toMatchObject({ category: 'ownership-mismatch' })
	await expect(changed.runtime.stop(f.handle, access())).rejects.toMatchObject({ category: 'ownership-mismatch' })
	expect(f.fake.requests).toHaveLength(0)
})

test('an aborted pre-send owner closes only as not-sent, while post-invocation abort stays unknown', async () => {
	const f = await setup()
	const controller = new AbortController()
	controller.abort(new Error('secret abort reason'))
	await expect(f.first.runtime.dispatch(f.handle, checkInput(), { signal: controller.signal, assertCurrent: async () => {} }))
		.rejects.toMatchObject({ message: 'Execution contract rejected the operation' })
	expect(f.fake.requests).toHaveLength(0)
	expect(f.sqlite.query('SELECT active, closure FROM execution_docker_admissions').get()).toEqual({ active: 0, closure: 'not-sent' })
	await f.second.runtime.dispatch(f.handle, checkInput(), access())
	expect(f.fake.requests).toHaveLength(0)
	const g = await setup()
	g.fake.runRelease = new Gate()
	const after = new AbortController()
	const dispatch = g.first.runtime.dispatch(g.handle, checkInput(), { signal: after.signal, assertCurrent: async () => {} })
	await g.fake.runStarted.promise
	after.abort()
	g.fake.runRelease.release()
	await expect(dispatch).rejects.toBeInstanceOf(ExecutionContractError)
	expect((await g.second.runtime.inspect(g.handle, access().signal)).state).toBe('unknown')
	expect(await g.second.runtime.stop(g.handle, access())).toBe('unknown')
})

test('input is immutably bound before mutation; recipe, UTF-8, duplicate and traversal rejects are local', async () => {
	const f = await setup()
	const original = checkInput()
	for (
		const bad of [
			{ ...original, recipe: { ...recipe, command: 'evil' } },
			{ ...original, recipeDigest: 'b'.repeat(64) },
			{ ...original, files: original.files.map(() => original.files[0]).filter((file) => file !== undefined) },
			{ ...original, files: original.files.map((file) => ({ ...file, path: '../../etc/passwd' })) },
			{ ...original, files: original.files.map((file) => ({ ...file, content: '\ud800' })) },
			{ ...original, files: original.files.map((file) => ({ ...file, content: '\0' })) },
		]
	) await expect(f.first.runtime.dispatch(f.handle, bad, access())).rejects.toMatchObject({ category: 'invalid-input' })
	expect(f.fake.requests).toHaveLength(0)
	f.fake.runRelease = new Gate()
	const dispatch = f.first.runtime.dispatch(f.handle, original, access())
	await f.fake.runStarted.promise
	await expect(f.second.runtime.dispatch(f.handle, { ...original, files: original.files.map((file) => ({ ...file, content: 'changed' })) }, access()))
		.rejects.toMatchObject({ category: 'invalid-input' })
	f.fake.runRelease.release()
	await dispatch
	expect(f.fake.requests.filter((request) => request.argv[3] === 'run')).toHaveLength(1)
})

test('approved digest preserves legacy JSON order while incoming recipe comparison is semantic', async () => {
	const f = await setup()
	const reordered = {
		format: recipe.format,
		image: recipe.image,
		command: recipe.command,
		network: recipe.network,
		uidContract: recipe.uidContract,
		memory: recipe.memory,
		cpus: recipe.cpus,
		pids: recipe.pids,
	}
	expect(hash(JSON.stringify(reordered))).not.toBe(f.config.recipeDigest)
	await f.first.runtime.dispatch(f.handle, { ...checkInput(), recipe: reordered }, access())
	expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('succeeded')
	expect(() => createDockerExecutionProvider({ database: f.db, config: { ...f.config, recipe: reordered }, processRunner: f.fake.runner }))
		.toThrow(ExecutionContractError)
})

test('all handle operations enforce provider, version, installation and reference before Docker calls', async () => {
	const f = await setup()
	const another = createDockerExecutionProvider({
		database: f.db,
		config: { ...f.config, installationId: crypto.randomUUID() },
		processRunner: f.fake.runner,
	})
	for (const runtime of [f.first.runtime, another.runtime]) {
		const handles: ExecutionHandle[] = runtime === another.runtime ? [f.handle] : [
			{ ...f.handle, provider: 'other' },
			{ ...f.handle, version: 2 },
			{ ...f.handle, payload: { reference: crypto.randomUUID() } },
			{ ...f.handle, payload: { reference: '../escape' } },
			{ ...f.handle, payload: { reference: crypto.randomUUID(), credential: 'secret' } },
		]
		for (const handle of handles) {
			await expect(runtime.inspect(handle, access().signal)).rejects.toBeInstanceOf(ExecutionContractError)
			await expect(runtime.dispatch(handle, checkInput(), access())).rejects.toBeInstanceOf(ExecutionContractError)
			await expect(runtime.stop(handle, access())).rejects.toBeInstanceOf(ExecutionContractError)
			await expect(runtime.renew(handle, access())).rejects.toBeInstanceOf(ExecutionContractError)
			await expect(runtime.readArtifact(handle, access().signal)).rejects.toBeInstanceOf(ExecutionContractError)
			await expect(runtime.forward(handle, new Request('https://example.test'), access().signal)).rejects.toBeInstanceOf(ExecutionContractError)
		}
	}
	expect(f.fake.requests).toHaveLength(0)
})

test('artifact byte corruption and symlinks are rejected; generated errors/output never escape', async () => {
	const f = await setup()
	await f.first.runtime.dispatch(f.handle, checkInput(), access())
	const row = f.sqlite.query<{ reference: string }, []>('SELECT reference FROM execution_docker_records').get()
	if (!row) throw new Error('Missing reference')
	const output = join(f.root, f.config.installationId, row.reference, 'output', 'server.js')
	await writeFile(output, 'corrupted')
	await expect(f.first.runtime.readArtifact(f.handle, access().signal)).rejects.toMatchObject({ category: 'invalid-input' })
	await rm(output)
	await symlink('/etc/passwd', output)
	await expect(f.first.runtime.readArtifact(f.handle, access().signal)).rejects.toMatchObject({ message: 'Execution contract rejected the operation' })
	await rm(dirnameForTest(output), { recursive: true })
	await symlink('/etc', dirnameForTest(output))
	await expect(f.first.runtime.readArtifact(f.handle, access().signal)).rejects.toBeInstanceOf(ExecutionContractError)
	expect(JSON.stringify(await f.first.runtime.inspect(f.handle, access().signal))).not.toContain('secret')
})
function dirnameForTest(path: string) {
	return join(path, '..')
}

test('symlinked source ancestor is rejected without sending', async () => {
	const f = await setup()
	const row = f.sqlite.query<{ reference: string }, []>('SELECT reference FROM execution_docker_records').get()
	if (!row) throw new Error('Missing reference')
	const root = join(f.root, f.config.installationId, row.reference)
	await mkdir(root, { recursive: true })
	await symlink('/etc', join(root, 'source'))
	await expect(f.first.runtime.dispatch(f.handle, checkInput(), access())).rejects.toBeInstanceOf(ExecutionContractError)
	expect(f.fake.requests).toHaveLength(0)
})

test('known failed check closes admission, cleanup ambiguity never reopens it', async () => {
	const f = await setup()
	f.fake.exitCode = 1
	await f.first.runtime.dispatch(f.handle, checkInput(), access())
	expect((await f.first.runtime.inspect(f.handle, access().signal)).failure?.category).toBe('command-failed')
	f.fake.rmError = true
	expect(await f.first.runtime.stop(f.handle, access())).toBe('unknown')
	const count = f.fake.requests.length
	expect(await f.create().runtime.stop(f.handle, access())).toBe('unknown')
	expect(f.fake.requests).toHaveLength(count)
})

test('cleanup checks labels and rejects overflow rather than treating truncated inventory as absence', async () => {
	for (const mode of ['owner', 'overflow']) {
		const f = await setup()
		await f.first.runtime.dispatch(f.handle, checkInput(), access())
		f.fake.inspectWrongOwner = mode === 'owner'
		f.fake.listOverflow = mode === 'overflow'
		expect(await f.second.runtime.stop(f.handle, access())).toBe('unknown')
		expect(f.fake.requests.some((request) => request.argv[3] === 'rm')).toBe(false)
	}
})

test('inventory is scope-bound, bounded and paginated, and preview/forward are denied', async () => {
	const f = await setup()
	await f.first.runtime.prepare({ attempt: attempt(), target: f.first.encodeTarget({ operatorPresetReference: f.config.operatorPresetReference }) })
	const one = await f.second.runtime.inventory({ installationId: f.config.installationId, limit: 1 }, access().signal)
	expect(one.items).toHaveLength(1)
	expect(one.next).not.toBeNull()
	if (!one.next) throw new Error('Missing cursor')
	const two = await f.first.runtime.inventory({ installationId: f.config.installationId, limit: 1, after: one.next }, access().signal)
	expect(two.items).toHaveLength(1)
	expect(two.next).toBeNull()
	for (const limit of [0, 101]) {
		await expect(f.first.runtime.inventory({ installationId: f.config.installationId, limit }, access().signal)).rejects.toMatchObject({
			category: 'invalid-input',
		})
	}
	await expect(f.first.runtime.inventory({ installationId: crypto.randomUUID(), limit: 1 }, access().signal)).rejects.toMatchObject({
		category: 'ownership-mismatch',
	})
	await expect(f.first.runtime.forward(f.handle, new Request('https://example.test'), access().signal)).rejects.toMatchObject({ category: 'denied' })
	await expect(f.first.runtime.dispatch(f.handle, {
		kind: 'preview',
		artifact: {
			digest: 'a'.repeat(64),
			revisionDigest: 'a'.repeat(64),
			recipeDigest: 'a'.repeat(64),
			executionProvider: 'other',
			format: 'x',
			bytes: 1,
		},
		content: new Uint8Array(1),
		placement: f.handle,
		dataAllocationId: 'unused',
	}, access())).rejects.toMatchObject({ category: 'denied' })
	expect(f.fake.requests).toHaveLength(0)
})

test('Docker argv enforces approved isolation and environment contains only operator PATH/HOME', async () => {
	const f = await setup()
	await f.first.runtime.dispatch(f.handle, checkInput(), access())
	const request = f.fake.requests[0]
	if (!request) throw new Error('Missing process invocation')
	expect(Object.keys(request.env).sort()).toEqual(['HOME', 'PATH'])
	for (
		const pair of [
			['--pull', 'never'],
			['--network', 'none'],
			['--cap-drop', 'ALL'],
			['--security-opt', 'no-new-privileges'],
			['--log-driver', 'none'],
			['--pids-limit', '64'],
		]
	) {
		const index = request.argv.indexOf(pair[0] ?? '')
		expect(request.argv[index + 1]).toBe(pair[1])
	}
	expect(request.argv).toContain('--read-only')
	expect(request.argv).toContain(recipe.image)
	const source = request.argv.find((arg) => arg.startsWith('type=bind,src=') && arg.endsWith('dst=/app,readonly'))
	if (!source) throw new Error('Missing source mount')
	const sourcePath = source.slice('type=bind,src='.length, -',dst=/app,readonly'.length)
	expect(await readFile(join(sourcePath, 'src/app.ts'), 'utf8')).toBe(checkInput().files[0]?.content ?? '')
	await chmod(join(sourcePath, 'src/app.ts'), 0o600)
})
