// `boot` reads the framework's variables and removes them, and refuses to start when anything declared cannot be
// served: a kind whose runtime is not built or whose dependency the adapter does not supply, a handler outside the
// contract, a missing handler.

import { compileContract, defineContract, parseEncodedArtifact } from '@fabrika/app/contract'
import { boot, BootError, captureEnvironment, type ContractImplementation } from '@fabrika/app/implement'
import {
	canonicalizeArtifact,
	type ContractArtifact,
	contractDigest,
	encodedArtifactJson,
	type EndpointRow,
	FABRIKA_CONTRACT_DIGEST,
} from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { implement } from '../implement/implement'
import { notesApp } from './fixtures/implement/app'
import { echoAssets, environment, frameworkEnvFor, keepingProcessEnvironment, keySource, workloadTokensFor } from './fixtures/implement/harness'
import { noteDatabase } from './fixtures/implement/stores'
import { RecordingMembership } from './fixtures/multi-tenant/iam'

function problemsOf(start: () => unknown): readonly string[] {
	try {
		start()
	} catch (error) {
		if (error instanceof BootError) {
			return error.problems
		}
		throw error
	}
	throw new Error('expected the application not to boot')
}

const Ok = z.strictObject({ ok: z.boolean() })
const ById = z.strictObject({ id: z.string() })

describe('the framework variables', () => {
	test('a missing app id and issuer stop the boot, both named', () => {
		const problems = problemsOf(() => boot(notesApp(new Map()), { environment: environment({}), iam: keySource, assets: echoAssets }))
		expect(problems.join('\n')).toContain('FABRIKA_IAM_APP_ID')
		expect(problems.join('\n')).toContain('FABRIKA_IAM_ISSUER')
	})

	test("FABRIKA_IAM_APP_ID must be <app>@<env> of the contract's application", () => {
		const start = (iamAppId: string) => () =>
			boot(notesApp(new Map()), {
				environment: environment({ ...frameworkEnvFor(notesApp(new Map())), FABRIKA_IAM_APP_ID: iamAppId }),
				iam: keySource,
				assets: echoAssets,
			})
		expect(problemsOf(start('notes'))).toEqual(["FABRIKA_IAM_APP_ID 'notes' is not an application environment id (allowed: <app>@<env>)"])
		expect(problemsOf(start('other@prod'))).toEqual(["FABRIKA_IAM_APP_ID names the application 'other', but the contract declares 'notes'"])
	})

	test('deps get the application variables only, never a FABRIKA_ name', () => {
		let seen: Readonly<Record<string, unknown>> = {}
		const base = notesApp(new Map())
		const app: ContractImplementation = {
			...base,
			handlers: (env, runtime) => {
				seen = env
				return base.handlers(env, runtime)
			},
		}
		const captured = environment({ ...frameworkEnvFor(app), FABRIKA_TEST_SECRET: 'x', NOTES_API_URL: 'https://x.test' })
		boot(app, { environment: captured, iam: keySource, assets: echoAssets })
		expect(seen).toEqual({ NOTES_API_URL: 'https://x.test' })
	})
})

describe('the contract digest', () => {
	const app = notesApp(new Map())
	const start = (digest: string | undefined) => () => {
		const { FABRIKA_CONTRACT_DIGEST: _approved, ...rest } = frameworkEnvFor(app)
		return boot(app, {
			environment: environment(digest === undefined ? rest : { ...rest, FABRIKA_CONTRACT_DIGEST: digest }),
			iam: keySource,
			assets: echoAssets,
		})
	}

	test('a build whose contract is not the approved one does not start', () => {
		const [problem] = problemsOf(start(`sha256:${'0'.repeat(64)}`))
		expect(problem).toStartWith("the contract's digest is sha256:")
		expect(problem).toEndWith(`but FABRIKA_CONTRACT_DIGEST is sha256:${'0'.repeat(64)}: this build is not the contract the deploy was approved with`)
	})

	test('a deploy without the digest does not start', () => {
		expect(problemsOf(start(undefined))).toEqual([
			'FABRIKA_CONTRACT_DIGEST is not set; it is the digest of the contract the deploy was approved with',
		])
	})

	test("the approved contract's digest starts", () => {
		expect(() => start(frameworkEnvFor(app)['FABRIKA_CONTRACT_DIGEST'])()).not.toThrow()
	})
})

describe('the contract the build compiled', () => {
	const app = notesApp(new Map())
	const compiled = compileContract(app.contract, app.database?.tables ?? {})
	const startWith = (approvedContract: string) => () =>
		boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource, assets: echoAssets, approvedContract })

	test('its encoding decodes to the canonical artifact boot compiles itself', () => {
		expect(parseEncodedArtifact(JSON.parse(encodedArtifactJson(compiled)))).toEqual(canonicalizeArtifact(compiled))
	})

	test('starts when its digest is the approved one', () => {
		expect(() => startWith(encodedArtifactJson(compiled))()).not.toThrow()
	})

	test("does not start with the test kit's compiled contract beside it", () => {
		const both = () =>
			boot(app, {
				environment: environment(frameworkEnvFor(app)),
				iam: keySource,
				assets: echoAssets,
				approvedContract: encodedArtifactJson(compiled),
				compiledContract: { artifact: compiled, digest: contractDigest(compiled) },
			})
		expect(problemsOf(both)).toEqual([
			'compiledContract and approvedContract are both set: the test kit passes the first, a runtime adapter the second',
		])
	})

	test('does not start when its digest is not the approved one, although the evaluated contract is', () => {
		const other = encodedArtifactJson({ ...compiled, csp: { ...compiled.csp, imgSrc: [{ origin: 'https://other.test', purpose: 'avatars' }] } })
		const [problem] = problemsOf(startWith(other))
		expect(problem).toEndWith('this build is not the contract the deploy was approved with')
	})

	test('does not start when the evaluated contract states a fact again that its approved artifact holds otherwise', () => {
		const approving = (artifact: ContractArtifact) => () =>
			boot(app, {
				environment: environment({ ...frameworkEnvFor(app), [FABRIKA_CONTRACT_DIGEST]: contractDigest(artifact) }),
				iam: keySource,
				assets: echoAssets,
				approvedContract: encodedArtifactJson(artifact),
			})
		const asQuery = (row: EndpointRow): EndpointRow => row.id === 'api.notes.create' && row.kind === 'mutation' ? { ...row, kind: 'query' } : row
		expect(problemsOf(approving({ ...compiled, endpoints: compiled.endpoints.map(asQuery) }))).toEqual([
			"procedure 'api.notes.create': its kind (mutation) is not the approved one; this build is not the contract the deploy was approved with",
		])
		const spa = compiled.mounts['spa']
		expect(spa?.kind).toBe('spa')
		const moved = spa?.kind === 'spa' ? { ...compiled, mounts: { ...compiled.mounts, spa: { ...spa, dir: 'dist/other' } } } : compiled
		expect(problemsOf(approving(moved))).toEqual([
			"mount 'spa': its prefix or directory is not the approved one; this build is not the contract the deploy was approved with",
		])
	})

	test('does not start when it is no artifact', () => {
		expect(problemsOf(startWith('{'))).toContain('the bundled contract is not JSON; rebuild the application with `fabrika app build`')
		expect(problemsOf(startWith('{}'))).toContain(
			'the bundled contract is not an encoded contract artifact; rebuild the application with `fabrika app build`',
		)
	})
})

describe('captureEnvironment', () => {
	test('splits the variables and scrubs every FABRIKA_ name from process.env and Bun.env', async () => {
		await keepingProcessEnvironment(async () => {
			process.env['FABRIKA_TEST_SECRET'] = 'database-password'
			const captured = captureEnvironment({ FABRIKA_IAM_APP_ID: 'notes@prod', FABRIKA_TEST_SECRET: 'database-password', PORT: '3000' })
			expect(captured.framework).toEqual({ FABRIKA_IAM_APP_ID: 'notes@prod', FABRIKA_TEST_SECRET: 'database-password' })
			expect(captured.application).toEqual({ PORT: '3000' })
			expect(process.env['FABRIKA_TEST_SECRET']).toBeUndefined()
			expect(Bun.env['FABRIKA_TEST_SECRET']).toBeUndefined()
			expect(Object.isFrozen(captured.framework)).toBe(true)
		})
	})

	test("takes the container credentials endpoint's variables too, so application code never reads the task's path", async () => {
		await keepingProcessEnvironment(async () => {
			process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = '/v2/credentials/task-id'
			const captured = captureEnvironment({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/task-id', AWS_REGION: 'eu-central-1' })
			expect(captured.framework).toEqual({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/task-id' })
			expect(captured.application).toEqual({ AWS_REGION: 'eu-central-1' })
			expect(process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']).toBeUndefined()
			expect(Bun.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']).toBeUndefined()
		})
	})

	test("takes a managed identity's endpoint and its header too, so application code asks for no token with them", async () => {
		await keepingProcessEnvironment(async () => {
			const endpoint = 'http://localhost:42356/msi/token'
			const header = 'identity-header-0123456789'
			// Under the older names too, or a copy of them opens the same endpoint.
			const identity = { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: header, MSI_ENDPOINT: endpoint, MSI_SECRET: header }
			Object.assign(process.env, identity)
			const captured = captureEnvironment({ ...identity, GREETING: 'hello' })
			expect(captured.framework).toEqual(identity)
			expect(captured.application).toEqual({ GREETING: 'hello' })
			for (const name of Object.keys(identity)) expect([process.env[name], Bun.env[name]]).toEqual([undefined, undefined])
		})
	})
})

describe('what this version does not serve yet stops the boot', () => {
	const unserved = defineContract({
		app: 'notes',
		dimensions: { workspace: { creator: 'owner' }, note: { in: 'workspace' } },
		actions: { 'notes.read': 'Read', 'notes.write': 'Write', 'notes.delete': 'Delete', 'notes.share': 'Share', 'workspaces.create': 'Start' },
		roles: { owner: { grants: ['notes.read', 'notes.share'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
	}, (c) => ({
		api: c.rpc('/api', { callers: ['human'] }, {
			start: c.mutation({ output: Ok, access: { action: 'workspaces.create', creates: 'workspace' } }),
		}),
		shared: c.link('/s', {
			spa: 'dist/share',
			dimension: 'note',
			grants: ['notes.read'],
			issuedBy: 'notes.share',
			maxDays: 7,
			procedures: (l) => ({ note: l.query({ output: Ok, access: { action: 'notes.read' } }) }),
		}),
		spa: c.spa('/', { dir: 'dist/app', access: { member: true } }),
	}))
	const handlers = () => ({ api: { start: () => ({ ok: true }) }, shared: { note: () => ({ ok: true }) } })

	test('an SPA or a share SPA without assets, and a link whose object no table locates', () => {
		const app = implement(unserved, { database: null, deps: () => null, handlers })
		const problems = problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource }))
		expect(problems).toEqual([
			"mount 'shared' serves an SPA, and the runtime adapter supplies no asset server",
			"link mount 'shared' shares a 'note', but no table in src/db/tables.ts owns that dimension to locate it",
			"mount 'spa' serves an SPA, and the runtime adapter supplies no asset server",
		])
	})

	test('creates and link mounts boot once the adapter supplies IAM membership, assets and a table that locates the object', () => {
		const app = implement(unserved, { database: noteDatabase(new Map()), deps: () => null, handlers })
		const options = { environment: environment(frameworkEnvFor(app)), iam: keySource, assets: echoAssets }
		expect(problemsOf(() => boot(app, options))).toEqual([
			"'api.start' asks IAM to create a scope, manage members, issue a link or sign a person out, and the runtime adapter supplies no IAM membership transport (the IAM binding on Cloudflare; FABRIKA_IAM_RPC_URL and FABRIKA_IAM_RPC_KEY on Bun)",
		])
		expect(() => boot(app, { ...options, membership: new RecordingMembership() })).not.toThrow()
	})

	test('a webhook writes through @fabrika/db', () => {
		const anonymous = defineContract({
			app: 'notes',
			dimensions: { note: {} },
			actions: { 'notes.write': 'Write' },
			roles: { writer: { grants: ['notes.write'] } },
		}, (c) => ({
			hook: c.webhook('/hooks/github', { scheme: 'github-sha256', boundTo: 'app', actions: ['notes.write'], input: ById }),
		}))
		const app = implement(anonymous, {
			database: { tables: {}, locate: () => Promise.resolve(null) },
			deps: () => null,
			handlers: () => ({ hook: () => undefined }),
		})
		expect(problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource, workloadTokens: workloadTokensFor(app) })))
			.toEqual([
				"mount 'hook' is a webhook, which writes through @fabrika/db: pass serve(contract, { database: scoped(tables) })",
			])
	})
})

describe('an access form the framework cannot resolve stops the boot', () => {
	test('on, when no table owns the dimension', () => {
		const app: ContractImplementation = { ...notesApp(new Map()), database: null }
		expect(problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource, assets: echoAssets }))).toEqual([
			"'api.notes.get' acts on a 'note', but no table in src/db/tables.ts owns that dimension to locate it",
			"'api.notes.remove' acts on a 'note', but no table in src/db/tables.ts owns that dimension to locate it",
		])
	})

	test('in, over and on, when a container the dimension lies in cannot be located', () => {
		const nested = defineContract({
			app: 'notes',
			dimensions: { organization: {}, workspace: { in: 'organization' }, note: { in: 'workspace' } },
			actions: { 'notes.read': 'Read', 'notes.write': 'Write', 'notes.delete': 'Delete' },
			roles: { reader: { grants: ['notes.read'] } },
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				list: c.query({ output: Ok, access: { action: 'notes.read', over: 'workspace' } }),
				add: c.mutation({
					input: z.strictObject({ workspaceId: z.string() }),
					output: Ok,
					access: { action: 'notes.read', in: 'workspace', from: 'workspaceId' },
				}),
				get: c.query({ input: ById, output: Ok, access: { action: 'notes.read', on: 'note', from: 'id' } }),
			}),
		}))
		// The note's table is owned, its workspace's is not: a grant on the organization would reach nothing.
		const app = implement(nested, {
			database: noteDatabase(new Map()),
			deps: () => null,
			handlers: () => ({ api: { list: () => ({ ok: true }), add: () => ({ ok: true }), get: () => ({ ok: true }) } }),
		})
		expect(problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource }))).toEqual([
			"'api.add' reaches a 'workspace'; 'workspace' lies in 'organization', but no table in src/db/tables.ts owns 'workspace' to locate it",
			"'api.get' reaches a 'note'; 'workspace' lies in 'organization', but no table in src/db/tables.ts owns 'workspace' to locate it",
			"'api.list' reaches a 'workspace'; 'workspace' lies in 'organization', but no table in src/db/tables.ts owns 'workspace' to locate it",
		])
	})
})

describe('the handler tree is checked again at boot', () => {
	const small = defineContract({
		app: 'notes',
		dimensions: { note: {} },
		actions: { 'notes.read': 'Read' },
		roles: { reader: { grants: ['notes.read'] } },
	}, (c) => ({
		api: c.rpc('/api', { callers: ['human'] }, {
			get: c.query({ input: ById, output: Ok, access: { action: 'notes.read', in: 'note', from: 'id' } }),
		}),
	}))

	test('a handler outside the contract and a missing handler stop the boot', () => {
		const app: ContractImplementation = {
			contract: small,
			database: null,
			handlers: () => ({ api: { dump: () => ({ everything: true }) }, admin: { reset: () => null } }),
		}
		expect(problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource }))).toEqual([
			"procedure 'api.get' has no handler; add it to handlers",
			"handler 'api.dump' is not in the contract; declare the endpoint in fabrika.contract.ts first",
			"handler 'admin.reset' is not in the contract; declare the endpoint in fabrika.contract.ts first",
		])
	})

	test('a prototype member is never a handler', () => {
		const app: ContractImplementation = { contract: small, database: null, handlers: () => ({ api: {} }) }
		expect(problemsOf(() => boot(app, { environment: environment(frameworkEnvFor(app)), iam: keySource }))).toEqual([
			"procedure 'api.get' has no handler; add it to handlers",
		])
	})
})
