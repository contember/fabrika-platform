import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runCli } from '..'
import {
	ApprovalPendingError,
	type CompiledManifest,
	MISSING_CONTROL_CREDENTIAL,
	registerCompiledManifest,
	runControlCli,
	type SecretValueInput,
} from '../control.js'

const CONTROL_ENV = { FABRIKA_CONTROL_URL: 'https://control.example', FABRIKA_CONTROL_KEY: 'px_test' } as const
const REGISTERED = { result: { app: { id: 'notes' }, env: { env: 'prod', provider: 'zerops' } } }
const authoringUrl = pathToFileURL(resolve(import.meta.dir, '../../../provider-zerops/src/authoring.ts')).href

const realFetch = globalThis.fetch
const realCwd = process.cwd()
const realInfo = console.info
const roots: string[] = []
const savedEnv = new Map<string, string | undefined>()

afterEach(async () => {
	globalThis.fetch = realFetch
	console.info = realInfo
	process.chdir(realCwd)
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name]
		else process.env[name] = value
	}
	savedEnv.clear()
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** Record each request body exactly as it went on the wire, and answer with one RPC envelope. */
const captureRawBodies = (answer: unknown, status = 200): string[] => {
	const bodies: string[] = []
	globalThis.fetch = Object.assign(
		async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			bodies.push(typeof init?.body === 'string' ? init.body : '')
			return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } })
		},
		{ preconnect: realFetch.preconnect },
	)
	return bodies
}

const silenceStdout = (): void => {
	console.info = () => {}
}

const NOTES_CONFIG = `import { defineApp } from ${
	JSON.stringify(authoringUrl)
}\nexport default defineApp({ id: 'notes', target: { platform: 'zerops', services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3' }] } })\n`

/** A Zerops app repository root with its config and, optionally, its descriptor, made the working directory. */
const appRepository = async (options: { descriptor: boolean; config?: string }): Promise<string> => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-app-register-'))
	roots.push(root)
	await writeFile(join(root, 'fabrika.config.ts'), options.config ?? NOTES_CONFIG)
	if (options.descriptor) {
		await writeFile(join(root, 'zerops.yaml'), 'zerops:\r\n  - setup: notes\r\n')
	}
	process.chdir(root)
	return root
}

/** `runCli` reads the process environment, as the real command does. */
const useControlEnv = (): void => {
	for (const [name, value] of Object.entries(CONTROL_ENV)) {
		if (!savedEnv.has(name)) savedEnv.set(name, process.env[name])
		process.env[name] = value
	}
}

const registrationFlags = ['--app=notes', '--repo=https://github.com/acme/notes', '--env=prod', '--namespace=notes-prod', '--domain=notes.example']

describe('app register', () => {
	for (
		const [label, installation] of [
			['resolved private (installation omitted)', []],
			['public (--installation-id=none)', ['--installation-id=none']],
			['explicit installation', ['--installation-id=154387356']],
		] as const
	) {
		test(`sends the byte-identical request to registering the built file: ${label}`, async () => {
			const root = await appRepository({ descriptor: true })
			useControlEnv()
			silenceStdout()
			const flags = [...registrationFlags, ...installation]

			await runCli(['app', 'build', '--env=prod'])
			const manifestPath = join(root, 'fabrika.manifest.json')
			const fromDisk = captureRawBodies(REGISTERED)
			await runControlCli('register', [...flags, `--manifest=${manifestPath}`], 'zerops', CONTROL_ENV)
			await rm(manifestPath)

			const inMemory = captureRawBodies(REGISTERED)
			await runCli(['app', 'register', ...flags])

			// The namespace lookup for the public origin, then the registration.
			expect(fromDisk).toHaveLength(2)
			expect(fromDisk[1]).toContain('setup: notes')
			expect(inMemory).toEqual(fromDisk)
			expect((await readdir(root)).sort()).toEqual(['fabrika.config.ts', 'zerops.yaml'])
		})
	}

	test('an AWS application with no config registers its contract digest and health path under --provider=aws', async () => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-app-register-aws-'))
		roots.push(root)
		await writeFile(
			join(root, 'fabrika.contract.ts'),
			"import { defineContract } from '@fabrika/app/contract'\n\nexport const contract = defineContract({ app: 'notes', dimensions: {}, actions: {}, roles: {} }, (c) => ({\n\thealth: c.health('/healthz'),\n}))\n",
		)
		process.chdir(root)
		useControlEnv()
		silenceStdout()
		const bodies = captureRawBodies(REGISTERED)

		await runCli(['app', 'register', '--provider=aws', ...registrationFlags])

		// The namespace lookup for the public origin, then the registration.
		expect(bodies).toHaveLength(2)
		expect(bodies[1]).toContain('"provider":"aws"')
		expect(bodies[1]).toMatch(/"contractDigest":"sha256:[0-9a-f]{64}"/)
		expect(bodies[1]).toContain('"healthPath":"/healthz"')
		expect(await readdir(root)).toEqual(['fabrika.contract.ts'])
	})

	test('a compile failure names the compile phase, registers nothing and writes nothing', async () => {
		const root = await appRepository({ descriptor: false })
		useControlEnv()
		const bodies = captureRawBodies(REGISTERED)

		await expect(runCli(['app', 'register', ...registrationFlags])).rejects.toThrow(
			/^Compile phase failed; nothing was registered\. Missing repository-root Zerops source descriptor/,
		)
		expect(bodies).toEqual([])
		expect((await readdir(root)).sort()).toEqual(['fabrika.config.ts'])
	})

	test('a config that throws while the provider is inferred names the compile phase and registers nothing', async () => {
		await appRepository({ descriptor: true, config: "throw new Error('config evaluation failed')\n" })
		useControlEnv()
		const bodies = captureRawBodies(REGISTERED)

		await expect(runCli(['app', 'register', '--provider=zerops', ...registrationFlags])).rejects.toThrow(
			'Compile phase failed; nothing was registered. config evaluation failed',
		)
		expect(bodies).toEqual([])
	})

	test('a compile error that quotes the control key reaches the operator without it', async () => {
		await appRepository({
			descriptor: true,
			config: 'throw new Error(`leaked ${process.env.FABRIKA_CONTROL_KEY} twice ${process.env.FABRIKA_CONTROL_KEY}`)\n',
		})
		useControlEnv()
		captureRawBodies(REGISTERED)

		const failure = await runCli(['app', 'register', ...registrationFlags]).then(
			() => undefined,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		)
		expect(failure).toBe('Compile phase failed; nothing was registered. leaked [FABRIKA_CONTROL_KEY] twice [FABRIKA_CONTROL_KEY]')
	})

	test('a Control refusal names the register phase, keeps the RPC error type and writes nothing', async () => {
		const root = await appRepository({ descriptor: true })
		useControlEnv()
		captureRawBodies({ error: { type: 'conflict', message: 'app notes already exists' } }, 409)

		await expect(runCli(['app', 'register', ...registrationFlags])).rejects.toThrow(
			'Register phase failed after a successful compile; no manifest file was written. conflict: app notes already exists',
		)
		expect((await readdir(root)).sort()).toEqual(['fabrika.config.ts', 'zerops.yaml'])
	})

	test('checks inputs and the environment-only credential before compiling', async () => {
		let compiled = 0
		const compile = async (): Promise<CompiledManifest> => {
			compiled += 1
			return { provider: 'zerops', text: '{"manifestVersion":2}\n' }
		}
		await expect(registerCompiledManifest(registrationFlags, compile, { FABRIKA_CONTROL_URL: 'https://control.example' }))
			.rejects.toThrow(MISSING_CONTROL_CREDENTIAL)
		await expect(registerCompiledManifest(['--app=notes', '--env=prod'], compile, CONTROL_ENV)).rejects.toThrow('--repo is required')
		await expect(registerCompiledManifest([...registrationFlags, '--manifest=old.json'], compile, CONTROL_ENV)).rejects.toThrow(
			'takes no --manifest',
		)
		await expect(registerCompiledManifest([...registrationFlags, '--output=out.json'], compile, CONTROL_ENV)).rejects.toThrow(
			'takes no --output',
		)
		await expect(registerCompiledManifest([...registrationFlags, '--worker-dir=app'], compile, CONTROL_ENV)).rejects.toThrow(
			'takes no --worker-dir',
		)
		expect(compiled).toBe(0)
	})

	test('takes a grant the credential helper holds instead of the key, as `control register` does', async () => {
		let compiled = 0
		const compile = async (): Promise<CompiledManifest> => {
			compiled += 1
			throw new Error('compile stopped here')
		}
		const grant = { FABRIKA_CONTROL_URL: 'https://control.example', FABRIKA_CONTROL_CREDENTIAL_HELPER: 'unused' }
		// Past the credential check to the compile, whose message comes through whole: no key to cut out of it.
		await expect(registerCompiledManifest(registrationFlags, compile, grant)).rejects.toThrow(
			/^Compile phase failed; nothing was registered\. compile stopped here$/,
		)
		expect(compiled).toBe(1)
	})

	test('a registration that waits for a person keeps the exit code of a pending change, not a failed register phase', async () => {
		silenceStdout()
		const url = 'https://control.example/approvals/requests/q1'
		const bodies = captureRawBodies({
			error: { type: 'approval_requested', message: `waits for a person: ${url}`, data: { id: 'q1', url, state: 'pending' } },
		})
		const compile = async (): Promise<CompiledManifest> => ({ provider: 'zerops', text: '{"manifestVersion":2}\n' })
		const flags = ['--app=notes', '--repo=https://github.com/acme/notes', '--env=prod', '--public-origin=https://notes.example']
		await expect(registerCompiledManifest(flags, compile, CONTROL_ENV)).rejects.toBeInstanceOf(ApprovalPendingError)
		expect(bodies).toHaveLength(1)
	})

	describe('with its values and its first deploy, one request', () => {
		const COMMIT = 'a'.repeat(40)
		const SECRET = 'correct horse battery staple'
		const url = 'https://control.example/approvals/requests/q1'
		const created = { result: { id: 'q1', url, state: 'pending' } }
		const flags = ['--app=notes', '--repo=https://github.com/acme/notes', '--env=prod', '--public-origin=https://notes.example']
		const compile = async (): Promise<CompiledManifest> => ({ provider: 'zerops', text: '{"manifestVersion":2}\n' })
		const piped = (text: string): SecretValueInput => ({ isTerminal: () => false, text: async () => text })
		const failureOf = (run: Promise<void>): Promise<unknown> => run.then(() => undefined, (error: unknown) => error)
		const realWarn = console.warn
		let warned: string[] = []
		beforeEach(() => {
			warned = []
			silenceStdout()
			console.warn = (...values: unknown[]) => void warned.push(values.join(' '))
		})
		afterEach(() => {
			console.warn = realWarn
		})

		test('sends the registration, the values and the commit together, prints its own fingerprints, and exits as pending', async () => {
			const bodies = captureRawBodies(created)
			const all = [...flags, '--variable=REGION=eu', '--variable=QUERY=a=b', '--secrets-stdin', `--deploy=${COMMIT}`]
			const failure = await failureOf(registerCompiledManifest(all, compile, CONTROL_ENV, piped(JSON.stringify({ SESSION_KEY: SECRET }))))

			expect(failure).toBeInstanceOf(ApprovalPendingError)
			expect(bodies).toHaveLength(1)
			expect(JSON.parse(bodies[0] ?? '')).toMatchObject({
				method: 'approvals.requests.create',
				input: {
					kind: 'setup',
					input: {
						application: { id: 'notes', env: 'prod', publicOrigin: 'https://notes.example', artifact: { provider: 'zerops', version: 2 } },
						variables: [{ name: 'REGION', value: 'eu' }, { name: 'QUERY', value: 'a=b' }],
						secrets: [{ name: 'SESSION_KEY', value: SECRET }],
						deploy: { commit: COMMIT },
					},
				},
			})
			const fingerprint = new Bun.CryptoHasher('sha256').update(SECRET).digest('hex').slice(0, 8)
			expect(warned.join('\n')).toContain(`SESSION_KEY: fingerprint ${fingerprint}`)
			expect(warned.join('\n')).not.toContain(SECRET)
		})

		test('`control register` asks the same way for a built manifest', async () => {
			const root = await mkdtemp(join(tmpdir(), 'fabrika-register-setup-'))
			roots.push(root)
			const manifest = join(root, 'manifest.json')
			await writeFile(manifest, '{"manifestVersion":2}')
			const bodies = captureRawBodies(created)
			const run = runControlCli('register', [...flags, `--manifest=${manifest}`, `--deploy=${COMMIT}`], 'zerops', CONTROL_ENV)
			expect(await failureOf(run)).toBeInstanceOf(ApprovalPendingError)
			expect(JSON.parse(bodies[0] ?? '')).toMatchObject({ input: { kind: 'setup', input: { deploy: { commit: COMMIT } } } })
		})

		test('names who gains which role with the first version, and where', async () => {
			const bodies = captureRawBodies(created)
			const all = [...flags, `--deploy=${COMMIT}`, '--grant=ada@example.test:staff', '--grant=cy@example.test:editor:workspace=ws-1']
			expect(await failureOf(registerCompiledManifest(all, compile, CONTROL_ENV, piped('')))).toBeInstanceOf(ApprovalPendingError)
			expect(JSON.parse(bodies[0] ?? '').input.input.grants).toEqual([
				{ email: 'ada@example.test', role: 'staff' },
				{ email: 'cy@example.test', role: 'editor', scope: { type: 'workspace', value: 'ws-1' } },
			])
		})

		test('a refusal that quotes a secret reaches nobody with it', async () => {
			captureRawBodies({ error: { type: 'validation', message: `bad value ${SECRET}` } }, 400)
			const failure = await failureOf(
				registerCompiledManifest([...flags, '--secrets-stdin'], compile, CONTROL_ENV, piped(JSON.stringify({ SESSION_KEY: SECRET }))),
			)
			expect(String(failure)).toContain('bad value [value of SESSION_KEY]')
			expect(String(failure)).not.toContain(SECRET)
		})

		for (
			const [label, extra, input, message] of [
				['a short commit', ['--deploy=abc1234'], piped(''), 'full SHA'],
				['an empty commit', ['--deploy='], piped(''), 'full SHA'],
				['a grant without a role', [`--deploy=${COMMIT}`, '--grant=ada@example.test'], piped(''), '--grant=<email>:<role>'],
				['a grant with half a scope', [`--deploy=${COMMIT}`, '--grant=ada@example.test:editor:workspace'], piped(''), '--grant=<email>:<role>'],
				['a grant without a commit', ['--grant=ada@example.test:staff'], piped(''), 'goes with --deploy'],
				['a variable with no value', ['--variable=REGION'], piped(''), '--variable=<name>=<value>'],
				['secrets that are not JSON', ['--secrets-stdin'], piped(SECRET), 'not JSON'],
				['a secret that is no text', ['--secrets-stdin'], piped('{"SESSION_KEY":1}'), 'nothing was sent'],
				['an empty secret', ['--secrets-stdin'], piped('{"SESSION_KEY":""}'), 'nothing was sent'],
				['no secret', ['--secrets-stdin'], piped('{}'), 'nothing was sent'],
				['secrets in an option', ['--secrets-stdin={"SESSION_KEY":"x"}'], piped(''), 'takes no value'],
				['a terminal', ['--secrets-stdin'], { isTerminal: () => true, text: async () => '' }, 'stdin is a terminal'],
			] as const
		) {
			test(`refuses ${label} before the compile, and sends nothing`, async () => {
				const bodies = captureRawBodies(created)
				let compiled = 0
				const counted = (): Promise<CompiledManifest> => {
					compiled += 1
					return compile()
				}
				const failure = String(await failureOf(registerCompiledManifest([...flags, ...extra], counted, CONTROL_ENV, input)))
				expect(failure).toContain(message)
				expect(failure).not.toContain(SECRET)
				expect(bodies).toEqual([])
				expect(compiled).toBe(0)
			})
		}
	})
})
