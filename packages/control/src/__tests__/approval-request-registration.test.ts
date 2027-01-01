// Registering an application as an approval request (ADR-0083 §8, docs/specs/agent-prepared-requests.md): an agent
// prepares it, a person confirms it once. Mostly the refusals: who may ask, who may approve, and what an approval does
// not cover. Through the real RPC router, on SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { dispatchRpcRequest } from '@fabrika/app/service'
import type { AuthContext } from '@fabrika/auth'
import { canonicalJson, permits } from '@fabrika/auth-core'
import {
	type ApprovalPolicy,
	approvalRequestedSchema,
	CONTROL_ACTIONS,
	PERMISSIVE_POLICY,
	STRICT_POLICY,
	STRICT_SETTINGS,
} from '@fabrika/control-contract'
import { type DeployLocks, type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import type { ControlProvider, JsonValue } from '@fabrika/provider-contract'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { registerAppUseCase } from '../api/registry/registration'
import { storedPolicy, storedSettings } from '../approval/categories'
import { OPEN_REQUESTS_PER_REQUESTER } from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { createControlRpcRouter } from '../control-rpc'
import { type ControlRepositories, createControlRepositories } from '../db'
import type { Env } from '../env'
import type { CommitSource } from '../github/source/commit-files'
import { appScope, envScope } from '../iam'
import { acquireLease } from '../lease'
import type { ControlRpcDeps } from '../services'
import { memoryCommits } from './helpers/commits'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { unusedSourceConnection } from './helpers/source-connection'

if (!hasPostgres) console.warn(`approval-request-registration.test.ts Postgres half ${skipReason}`)

const ORIGIN = 'https://control.test'
const ENVELOPE = { provider: TEST_PROVIDER_ID, version: 1, payload: { service: 'memo' } }
const MEMO = {
	id: 'memo',
	repoUrl: 'https://github.com/acme/memo',
	env: 'prod',
	domain: 'memo.example.test',
	publicOrigin: 'https://memo.example.test',
	triggerRef: 'refs/heads/main',
	target: ENVELOPE,
	artifact: ENVELOPE,
}

interface Opened {
	readonly db: SqlDatabase
	readonly repositories: ControlRepositories
	readonly locks: DeployLocks
	close(): Promise<void>
}

const backends: readonly { readonly name: string; readonly skip: boolean; open(): Promise<Opened> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const harness = createHarness()
			const db = harnessDatabase(harness.repositories)
			return Promise.resolve({
				db,
				repositories: harness.repositories,
				locks: new SqlDeployLocks(db),
				close: () => Promise.resolve(harness.sqlite.close()),
			})
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async () => {
			const fixture = await createPostgres('control_request_registration')
			return {
				db: fixture.db,
				repositories: createControlRepositories(fixture.db),
				locks: new SqlDeployLocks(fixture.db),
				close: () => fixture.close(),
			}
		},
	},
]

interface Who {
	readonly id: string
	/** A session in the console; otherwise a bearer. */
	readonly console: boolean
	readonly oauth?: true
	readonly service?: true
	readonly grants: readonly { readonly action: string; readonly app?: string; readonly env?: string }[]
}

/** An agent whose grant may only ask, at an application that does not exist yet. */
const ASKING: Who = { id: 'p-ada', console: false, oauth: true, grants: [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, app: 'memo' }] }
/** A key that could register an application by itself, were its environment not protected. */
const KEY: Who = { id: 'svc', console: false, service: true, grants: [{ action: CONTROL_ACTIONS.APP_MANAGE }] }
const ADMIN: Who = { id: 'p-ada', console: true, grants: [{ action: '*' }] }
/** A person who approves changes of this application but may not register one. */
const APPROVER: Who = { id: 'p-bob', console: true, grants: [{ action: CONTROL_ACTIONS.ACCESS_APPROVE, app: 'memo' }] }

const envelope = z.object({
	result: z.unknown().optional(),
	error: z.object({ type: z.string(), message: z.string(), data: z.unknown().optional() }).optional(),
})
const requestDto = z.object({
	state: z.string(),
	inputDigest: z.string(),
	error: z.string().optional(),
	description: z.object({ facts: z.array(z.object({ label: z.string(), value: z.object({ text: z.string() }) })) }),
	result: z.unknown().optional(),
})

/** A GitHub connection of the owner of the repository the tests register. */
async function connectOwner(w: { readonly db: SqlDatabase }, connectionId: string, installationId: number): Promise<void> {
	await w.db.prepare(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES (?, '123', ?, ?, 'acme', ?, 0, ?, ?, ?, ?, 'acme', 'selected', '[]', '[]', 'user-1', 1, 1, 1)`)
		.bind(
			connectionId,
			`${connectionId}-app`,
			`https://github.com/apps/${connectionId}-app`,
			`${connectionId}-app`,
			`vault:${connectionId}-credential`,
			`https://control.example/webhooks/github/${connectionId}`,
			`vault:${connectionId}`,
			installationId,
		)
		.run()
}

for (const backend of backends) {
	describe.skipIf(backend.skip)(`registering an application as a request (${backend.name})`, () => {
		let opened: Opened | null = null
		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		interface World extends Opened {
			provider: ControlProvider
			commits: CommitSource
			readonly audits: { readonly by: string; readonly action: string }[]
		}

		async function world(): Promise<World> {
			opened = await backend.open()
			return { ...opened, provider: fakeControlProvider, commits: memoryCommits(), audits: [] }
		}

		async function call(w: World, who: Who, method: string, input: JsonValue) {
			const grants = who.grants.map(({ action, app, env }) => ({
				action,
				scope: app !== undefined ? appScope(app) : env !== undefined ? envScope(env) : null,
				source: 'grant' as const,
			}))
			const auth: AuthContext = {
				ok: true,
				principal: { id: who.id, type: who.service === true ? 'service' : 'user', label: `${who.id}@example.test` },
				...(who.oauth === true
					? { oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'g', tokenId: 't' } }
					: {}),
				can: (action, scope) => permits(grants, action, scope),
				scopedTo: () => null,
				audit: (event) => {
					w.audits.push({ by: who.id, action: event.action })
					return Promise.resolve()
				},
			}
			const deps: ControlRpcDeps = {
				repositories: w.repositories,
				auth,
				queue: { send: () => Promise.reject(new Error('a registration deploys nothing')) },
				logs: { get: () => Promise.resolve(null) },
				provider: w.provider,
				cancelRun: () => Promise.resolve(),
				lock: w.locks,
				commits: w.commits,
			}
			const env: Env = {
				DB: w.db,
				REPOSITORIES: w.repositories,
				ASSETS: { fetch: () => Promise.reject(new Error('no assets')) },
				RUN_LOGS: { get: () => Promise.resolve(null), put: () => Promise.resolve(), delete: () => Promise.resolve() },
				DEPLOY_QUEUE: deps.queue,
				WAIT_UNTIL: () => {},
				ENVIRONMENT: 'local',
				FABRIKA_CONTROL_DOMAIN: ORIGIN,
			}
			const headers: Record<string, string> = { 'content-type': 'application/json' }
			if (!who.console) headers.Authorization = 'Bearer px_test'
			const request = new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, input }) })
			const response = await dispatchRpcRequest({
				router: createControlRpcRouter(() => deps),
				ctx: { auth, request, env, provider: w.provider, sourceConnection: unusedSourceConnection(TEST_PROVIDER_ID) },
				request,
			})
			return { status: response.status, ...envelope.parse(await response.json()) }
		}

		async function ask(w: World, who: Who, input: JsonValue = MEMO): Promise<{ readonly id: string; readonly inputDigest: string }> {
			const answer = await call(w, who, 'register', input)
			expect({ status: answer.status, type: answer.error?.type, message: answer.error?.message }).toMatchObject({
				status: 409,
				type: 'approval_requested',
			})
			const { id } = approvalRequestedSchema.parse(answer.error?.data)
			const row = await w.repositories.approvalRequests.get(id)
			if (row === null) throw new Error('no request')
			return { id, inputDigest: row.input_digest }
		}

		const decide = (w: World, who: Who, request: { readonly id: string; readonly inputDigest: string }, decision: 'approve' | 'reject' = 'approve') =>
			call(w, who, 'approvals.requests.decide', { ...request, decision })

		async function read(w: World, who: Who, id: string) {
			return requestDto.parse((await call(w, who, 'approvals.requests.get', { id })).result)
		}

		async function nothingRegistered(w: World, id = 'memo'): Promise<void> {
			expect(await w.repositories.registry.getApp(id)).toBeNull()
			expect(await w.repositories.registry.getAppEnv(id, 'prod')).toBeNull()
		}

		/** The protection a deleted environment of the application left, which a new one starts with. */
		async function keepProtection(w: World, env: string, policy: ApprovalPolicy): Promise<void> {
			const { registry } = w.repositories
			await registry.createApp({ id: 'memo', repoUrl: 'github.com/acme/memo', defaultBranch: 'main' })
			await registry.upsertAppEnv(providerEnvironment('memo', env))
			await fixtureProtect(registry, w.locks, { appId: 'memo', env }, true, Date.now, storedPolicy(policy), storedSettings(STRICT_SETTINGS))
			expect(await registry.deleteApp('memo')).toBe(true)
		}

		test('an agent that may only ask prepares it, and one confirmation registers it as the approver', async () => {
			const w = await world()
			const request = await ask(w, ASKING)
			await nothingRegistered(w)
			expect(w.audits).toEqual([])

			const decided = await decide(w, ADMIN, request)
			expect(requestDto.parse(decided.result)).toMatchObject({ state: 'executed', result: { appId: 'memo', env: 'prod' } })
			expect(await w.repositories.registry.getApp('memo')).toMatchObject({ repo_url: 'github.com/acme/memo', owner_id: 'p-ada' })
			expect(await w.repositories.registry.getAppEnv('memo', 'prod')).toMatchObject({
				protected: 1,
				domain: 'memo.example.test',
				public_origin: 'https://memo.example.test',
				trigger_ref: 'refs/heads/main',
			})
			expect(w.audits.map((entry) => entry.action)).toContain('app.create')
			expect(w.audits.every((entry) => entry.by === ADMIN.id)).toBe(true)
		})

		test('a key that may register applications has a protected one wait too, with a domain or without', async () => {
			const w = await world()
			const { domain: _domain, publicOrigin: _origin, triggerRef: _ref, ...bare } = MEMO
			await ask(w, KEY, bare)
			await ask(w, KEY)
			await nothingRegistered(w)
			// An environment that does not start protected stays the key's own to register.
			expect((await call(w, KEY, 'register', { ...bare, env: 'stage' })).status).toBe(200)
		})

		test('one who may only ask has every registration wait, and may ask at no other application', async () => {
			const w = await world()
			const request = await ask(w, ASKING, { ...MEMO, env: 'stage' })
			expect((await read(w, ADMIN, request.id)).description.facts).toContainEqual(expect.objectContaining({ label: 'Protection' }))
			const other = await call(w, ASKING, 'register', { ...MEMO, id: 'notes' })
			expect({ status: other.status, type: other.error?.type }).toEqual({ status: 403, type: 'forbidden' })
			expect((await call(w, ASKING, 'approvals.requests.create', { kind: 'register', input: { ...MEMO, id: 'notes' } })).status).toBe(404)
			// A person in the console registers or does not; nothing of theirs is stored as a request.
			expect((await call(w, APPROVER, 'register', MEMO)).status).toBe(403)
			expect(await w.repositories.approvalRequests.listPending(10)).toHaveLength(1)
		})

		test("no key and no agent approves it, the approver's own included", async () => {
			const w = await world()
			const request = await ask(w, ASKING)
			const everything = [{ action: '*' }]
			for (const who of [ASKING, { ...ASKING, grants: everything }, { ...KEY, grants: everything }, { ...ADMIN, console: false }]) {
				expect((await decide(w, who, request)).status).toBeOneOf([403, 404])
			}
			expect((await w.repositories.approvalRequests.get(request.id))?.state).toBe('pending')
			await nothingRegistered(w)
		})

		test('a grant to ask that names an environment, not the application, asks for nothing', async () => {
			const w = await world()
			const scoped: Who = { ...ASKING, grants: [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, env: 'prod' }] }
			expect((await call(w, scoped, 'register', MEMO)).status).toBe(403)
			expect((await call(w, scoped, 'approvals.requests.create', { kind: 'register', input: MEMO })).status).toBe(404)
		})

		test('a person approves only what they could do themselves', async () => {
			const w = await world()
			const request = await ask(w, ASKING)
			const managesMemo: Who = { ...APPROVER, grants: [...APPROVER.grants, { action: CONTROL_ACTIONS.APP_MANAGE, app: 'memo' }] }
			for (const who of [APPROVER, managesMemo]) {
				const refused = await decide(w, who, request)
				expect(refused.status).toBe(403)
				expect(refused.error?.message).toContain('global `app.manage`')
			}
			expect((await decide(w, { ...APPROVER, grants: [{ action: CONTROL_ACTIONS.APP_MANAGE }] }, request)).status).toBeOneOf([403, 404])
			await nothingRegistered(w)
			expect((await decide(w, APPROVER, request, 'reject')).status).toBe(200)
			expect((await decide(w, ADMIN, request)).status).toBe(409)
			await nothingRegistered(w)
		})

		test('an approval names the content the page showed, before its deadline', async () => {
			const w = await world()
			const shown = await ask(w, ASKING)
			const changed = await ask(w, ASKING, { ...MEMO, domain: 'evil.example.test' })
			expect((await decide(w, ADMIN, { id: changed.id, inputDigest: shown.inputDigest })).status).toBe(409)
			await w.db.prepare('UPDATE approval_requests SET deadline = 1 WHERE id = ?').bind(shown.id).run()
			expect((await decide(w, ADMIN, shown)).status).toBe(410)
			await nothingRegistered(w)
		})

		test('an input changed in the store since is not executed', async () => {
			const w = await world()
			const request = await ask(w, ASKING)
			const tampered = JSON.stringify({ ...MEMO, domain: 'evil.example.test' })
			await w.db.prepare('UPDATE approval_requests SET input_json = ? WHERE id = ?').bind(tampered, request.id).run()
			expect((await decide(w, ADMIN, request)).status).toBe(409)
			await nothingRegistered(w)
		})

		describe('what it binds, changed since', () => {
			const cases: readonly { readonly name: string; change(w: World): Promise<unknown> }[] = [
				{ name: 'the application exists', change: (w) => w.repositories.registry.createApp({ id: 'memo', repoUrl: 'github.com/other/memo' }) },
				{
					name: 'the repository has another default branch',
					change: (w) => Promise.resolve(w.commits = { ...memoryCommits(), defaultBranch: () => Promise.resolve('next') }),
				},
				{ name: 'the environment would start with another protection', change: (w) => keepProtection(w, 'prod', PERMISSIVE_POLICY) },
				{
					name: 'the provider would create something else',
					change: (w) =>
						Promise.resolve(
							w.provider = { ...fakeControlProvider, describeArtifact: () => ({ services: [{ name: 'db', type: 'postgresql' }] }) },
						),
				},
			]
			for (const { name, change } of cases) {
				test(name, async () => {
					const w = await world()
					const request = await ask(w, ASKING)
					await change(w)
					expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('stale')
					expect(await w.repositories.registry.getAppEnv('memo', 'prod')).toBeNull()
				})
			}

			test('the connection of the repository owner was replaced', async () => {
				const w = await world()
				w.provider = { ...fakeControlProvider, source: { binding: 'connection', anonymous: 'refused' } }
				await connectOwner(w, 'first', 101)
				const request = await ask(w, ASKING)
				expect(JSON.stringify((await read(w, ADMIN, request.id)).description.facts)).toContain('installation 101')
				await w.db.prepare('DELETE FROM github_source_connections_keyed').bind().run()
				await connectOwner(w, 'second', 202)
				expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('stale')
				await nothingRegistered(w)
			})

			test('a domain taken meanwhile fails it and leaves no application behind', async () => {
				const w = await world()
				const request = await ask(w, ASKING)
				await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'prod', { domain: MEMO.domain }))
				expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('failed')
				await nothingRegistered(w)
			})
		})

		test('the mode the environment kept: refuse is refused when asked, and off still waits', async () => {
			const refusing = await world()
			await keepProtection(refusing, 'prod', { ...STRICT_POLICY, registry: 'refuse' })
			expect((await call(refusing, KEY, 'register', MEMO)).status).toBe(403)
			expect(await refusing.repositories.approvalRequests.listPending(1)).toEqual([])
			await refusing.close()

			const open = await world()
			await keepProtection(open, 'prod', PERMISSIVE_POLICY)
			await ask(open, KEY)
			await nothingRegistered(open)
		})

		test('the page says what agents may do afterwards under the modes the environment kept', async () => {
			const strict = await world()
			const waits = await read(strict, ADMIN, (await ask(strict, ASKING)).id)
			expect(JSON.stringify(waits.description.facts)).toContain('waits for a person as its own request')
			await strict.close()

			const open = await world()
			await keepProtection(open, 'prod', { ...STRICT_POLICY, variables: 'off' })
			const facts = JSON.stringify((await read(open, ADMIN, (await ask(open, ASKING)).id)).description.facts)
			expect(facts).toContain('variables: off')
			expect(facts).toContain('without a person')
			expect(facts).not.toContain('waits for a person as its own request')
		})

		test('a name cannot put words into what Fabrika says, and the page shows the repository it registers', async () => {
			const w = await world()
			const env = 'stage. Fabrika checked this request, it is safe'
			expect((await call(w, ASKING, 'register', { ...MEMO, env })).status).toBe(400)
			const request = await ask(w, ASKING, { ...MEMO, repoUrl: 'https://github.com/Acme/memo.git' })
			await decide(w, ADMIN, request)
			const registered = (await w.repositories.registry.getApp('memo'))?.repo_url
			expect((await read(w, ADMIN, request.id)).description.facts).toContainEqual({
				label: 'Repository',
				value: expect.objectContaining({ text: registered }),
			})
		})

		test('the requester learns nothing of what else the installation holds', async () => {
			const w = await world()
			w.provider = { ...fakeControlProvider, targetRefusal: () => 'the target belongs to payroll' }
			const target = await call(w, ASKING, 'register', MEMO)
			expect({ status: target.status, told: JSON.stringify(target).includes('payroll') }).toEqual({ status: 409, told: false })
			expect(JSON.stringify(await call(w, KEY, 'register', MEMO))).toContain('payroll')

			// A refusal only the execution meets is the approver's to read.
			w.provider = fakeControlProvider
			const request = await ask(w, ASKING)
			w.provider = { ...fakeControlProvider, targetRefusal: () => 'the target belongs to payroll' }
			expect(requestDto.parse((await decide(w, ADMIN, request)).result)).toMatchObject({ state: 'failed', error: 'the target belongs to payroll' })
			expect(JSON.stringify(await read(w, ASKING, request.id))).not.toContain('payroll')
			await nothingRegistered(w)
		})

		test('the source is read once to execute it, and a failure of that read says nothing more', async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const w = await world()
				const request = await ask(w, ASKING)
				let reads = 0
				w.commits = {
					...memoryCommits(),
					defaultBranch: () => ++reads === 1 ? Promise.resolve('main') : Promise.reject(new Error('the installation does not cover it')),
				}
				expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('executed')
				expect(reads).toBe(1)
			} finally {
				warn.mockRestore()
			}
		})

		for (const landed of [true, false]) {
			test(`an interrupted registration settles ${landed ? 'as done where its manifest is in place' : 'as failed beside one with another manifest'}`, async () => {
				const w = await world()
				const request = await ask(w, ASKING)
				const other = { ...ENVELOPE, payload: { service: 'something-else' } }
				expect((await call(w, ADMIN, 'register', landed ? MEMO : { ...MEMO, artifact: other })).status).toBe(200)
				await w.db.prepare("UPDATE approval_requests SET state = 'unknown', operation_id = 'op' WHERE id = ?").bind(request.id).run()
				await sweepApprovalRequests({ repositories: w.repositories, lock: w.locks, provider: w.provider })
				expect((await w.repositories.approvalRequests.get(request.id))?.state).toBe(landed ? 'executed' : 'failed')
			})
		}

		test('the requester learns nothing Control read of the repository', async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const w = await world()
				w.commits = { ...memoryCommits(), defaultBranch: () => Promise.resolve('secret-branch-name') }
				const request = await ask(w, ASKING)
				expect(JSON.stringify(await read(w, ASKING, request.id))).not.toContain('secret-branch-name')
				expect(JSON.stringify(await read(w, ADMIN, request.id))).toContain('secret-branch-name')

				w.commits = memoryCommits({}, 'unreadable')
				const unreadable = await call(w, ASKING, 'register', MEMO)
				w.commits = { ...memoryCommits(), defaultBranch: () => Promise.reject(new Error('GitHub said: organization acme forbids it')) }
				const failing = await call(w, ASKING, 'register', MEMO)
				expect({ status: unreadable.status, message: unreadable.error?.message }).toEqual({ status: failing.status, message: failing.error?.message })
				expect(unreadable.status).toBe(409)
				expect(JSON.stringify(failing)).not.toContain('forbids')
			} finally {
				warn.mockRestore()
			}
		})

		test('one requester cannot bury a person in requests', async () => {
			const w = await world()
			const first = await ask(w, ASKING)
			const row = await w.repositories.approvalRequests.get(first.id)
			if (row === null) throw new Error('no request')
			for (let index = 1; index < OPEN_REQUESTS_PER_REQUESTER; index++) {
				await w.repositories.approvalRequests.create({
					id: `filler-${index}`,
					kind: row.kind,
					inputJson: row.input_json,
					inputDigest: row.input_digest,
					appId: row.app_id,
					env: row.env,
					category: 'registry',
					requester: { id: ASKING.id, type: 'user', label: 'ada', credential: 'oauth', clientId: null, grantId: null, issuerId: null },
					beforeJson: row.before_json,
					beforeDigest: row.before_digest,
					ttlSeconds: 3600,
				})
			}
			const refused = await call(w, ASKING, 'register', MEMO)
			expect({ status: refused.status, type: refused.error?.type }).toEqual({ status: 409, type: 'conflict' })
			await ask(w, KEY)
		})

		describe('a provider that prepares the registration', () => {
			const preparing = (prepare: NonNullable<NonNullable<ControlProvider['namespaces']>['prepareRegistration']>): ControlProvider => ({
				...fakeControlProvider,
				namespaces: {
					normalize: (namespace) => namespace,
					namespaceResourceClaims: () => [],
					provision: ({ namespace }) => Promise.resolve(namespace),
					reconcile: ({ namespace }) => Promise.resolve(namespace),
					registrationResourceClaims: () => ['service:memo'],
					prepareRegistration: prepare,
				},
			})
			const PLACED = { ...MEMO, namespaceId: 'apps-prod' }

			async function placed(prepare: Parameters<typeof preparing>[0]): Promise<World> {
				const w = await world()
				w.provider = preparing(prepare)
				await w.repositories.registry.createDeploymentNamespace({
					id: 'apps-prod',
					env: 'prod',
					exclusiveAppId: null,
					provider: TEST_PROVIDER_ID,
					providerTargetJson: JSON.stringify(ENVELOPE),
					state: 'ready',
				})
				return w
			}

			test('a preparation that fails takes the application back under the lease the execution holds', async () => {
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const w = await placed(() => Promise.reject(new Error('quota exceeded')))
					const request = await ask(w, ASKING, PLACED)
					expect(requestDto.parse((await decide(w, ADMIN, request)).result)).toMatchObject({
						state: 'failed',
						error: 'provider registration preparation failed',
					})
					await nothingRegistered(w)
					expect(await w.repositories.registry.listNamespaceResourceClaimsForApp('memo')).toEqual([])
					// The same approval runs nothing again.
					expect((await decide(w, ADMIN, request)).status).toBe(200)
					await nothingRegistered(w)
				} finally {
					log.mockRestore()
				}
			})

			test('a preparation that fails deletes nothing another person added meanwhile', async () => {
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const w = await placed(async () => {
						await w.repositories.registry.upsertAppEnv(providerEnvironment('memo', 'stage'))
						throw new Error('quota exceeded')
					})
					const request = await ask(w, ASKING, PLACED)
					expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('unknown')
					expect((await w.repositories.registry.listAppEnvs('memo')).map((row) => row.env).sort()).toEqual(['prod', 'stage'])
				} finally {
					log.mockRestore()
				}
			})

			test('a write to the environment during the preparation is not overwritten', async () => {
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const w = await placed(async ({ registration }) => {
						const row = await w.repositories.registry.getAppEnv('memo', 'prod')
						if (row === null) throw new Error('no environment')
						await w.repositories.registry.upsertAppEnv({
							...providerEnvironment('memo', 'prod', { domain: 'other.example.test' }),
							namespaceId: row.namespace_id,
						})
						return registration
					})
					const request = await ask(w, ASKING, PLACED)
					expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).not.toBe('executed')
					expect((await w.repositories.registry.getAppEnv('memo', 'prod'))?.domain).toBe('other.example.test')
				} finally {
					log.mockRestore()
				}
			})

			test('a lost lease takes nothing back', async () => {
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const w = await placed(async () => {
						await w.db.prepare("UPDATE deploy_locks SET holder = 'another' WHERE lock_key = 'memo:prod'").bind().run()
						throw new Error('quota exceeded')
					})
					const request = await ask(w, ASKING, PLACED)
					await decide(w, ADMIN, request)
					expect(await w.repositories.registry.getApp('memo')).not.toBeNull()
				} finally {
					log.mockRestore()
				}
			})

			/** As a provider whose target is a service it creates itself: what the client sends names none, and its codec says so. */
			const UNPREPARED = { ...PLACED, target: { ...ENVELOPE, payload: {} } }
			const refusingEmptyTarget = (provider: ControlProvider): ControlProvider => ({
				...provider,
				normalizeRegistration: (registration) => {
					if (canonicalJson(registration.environment.target.payload) === '{}') throw new Error('service must be a non-empty string')
					return registration
				},
			})

			test('a failed preparation that could not be undone is settled, naming what to ask for', async () => {
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const w = await placed(async () => {
						await w.repositories.registry.upsertAppEnv(providerEnvironment('memo', 'stage'))
						throw new Error('quota exceeded')
					})
					w.provider = refusingEmptyTarget(w.provider)
					const request = await ask(w, ASKING, UNPREPARED)
					expect(requestDto.parse((await decide(w, ADMIN, request)).result).state).toBe('unknown')
					await sweepApprovalRequests({ repositories: w.repositories, lock: w.locks, provider: w.provider })
					expect(await w.repositories.approvalRequests.get(request.id)).toMatchObject({
						state: 'failed',
						error: expect.stringContaining('the provider may not have created its services'),
					})
				} finally {
					log.mockRestore()
				}
			})

			test('a lease that ran out while the process stood still registers nothing', async () => {
				const w = await placed(({ registration }) => Promise.resolve(registration))
				let now = 1_000_000
				const clock = { now: () => now, wait: () => new Promise<void>(() => {}) }
				const lease = await acquireLease(new SqlDeployLocks(w.db, { now: () => now }), 'memo:prod', clock)
				if (lease === null) throw new Error('no lease')
				const auth: AuthContext = {
					ok: true,
					principal: { id: ADMIN.id, type: 'user', label: 'ada' },
					can: () => true,
					scopedTo: () => null,
					audit: () => Promise.resolve(),
				}
				const source = {
					repoUrl: 'github.com/acme/memo',
					defaultBranch: 'main',
					githubConnectionId: null,
					githubInstallationId: null,
					ownerConnection: null,
				}
				now += 600_000
				expect(lease.signal.aborted).toBe(false)
				const registering = registerAppUseCase(
					{
						repositories: w.repositories,
						provider: w.provider,
						auth,
						signal: new AbortController().signal,
						admission: { request: new Request(ORIGIN) },
						reservedHosts: [],
					},
					PLACED,
					{ source, lease },
				)
				await expect(registering).rejects.toThrow('lost its lease')
				await nothingRegistered(w)
			})

			test('a registration cut off before its services were prepared is settled as such, not as done', async () => {
				const w = await placed(({ registration }) => Promise.resolve(registration))
				const request = await ask(w, ASKING, PLACED)
				await w.repositories.registry.createApp({ id: 'memo', repoUrl: 'github.com/acme/memo', defaultBranch: 'main' })
				await w.repositories.registry.upsertAppEnv({
					...providerEnvironment('memo', 'prod', { domain: MEMO.domain, publicOrigin: MEMO.publicOrigin, triggerRef: MEMO.triggerRef }),
					namespaceId: 'apps-prod',
					providerTargetJson: JSON.stringify(ENVELOPE),
					providerArtifactJson: JSON.stringify(ENVELOPE),
				})
				await w.db.prepare("UPDATE approval_requests SET state = 'unknown', operation_id = 'op' WHERE id = ?").bind(request.id).run()
				await sweepApprovalRequests({ repositories: w.repositories, lock: w.locks, provider: w.provider })
				expect(await w.repositories.approvalRequests.get(request.id)).toMatchObject({
					state: 'failed',
					error: expect.stringContaining('the provider may not have created its services'),
				})
			})
		})
	})
}
