// A new application as one request (ADR-0083 §8, `kinds/setup.ts`): an agent prepares its registration, variables,
// secrets and first deploy, a person confirms all of it once. Mostly the refusals: what one confirmation does not
// cover. Through the real RPC router and the real deploy invocation, on SQLite always and on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import { dispatchRpcRequest } from '@fabrika/app/service'
import type { AuthContext } from '@fabrika/auth'
import { permits } from '@fabrika/auth-core'
import {
	type ApprovalPolicy,
	type ApprovalSettings,
	CONTROL_ACTIONS,
	PERMISSIVE_POLICY,
	STRICT_POLICY,
	STRICT_SETTINGS,
} from '@fabrika/control-contract'
import { type DeployLocks, type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import type { ControlProvider, JsonValue } from '@fabrika/provider-contract'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { storedPolicy, storedSettings } from '../approval/categories'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { createControlRpcRouter } from '../control-rpc'
import { type ControlRepositories, createControlRepositories } from '../db'
import type { Env } from '../env'
import type { RequestedCommitInput } from '../github/source/commit-files'
import { SourceDescriptorMismatch } from '../github/source/failure'
import { appScope } from '../iam'
import { type ControlJobMessage, executeDeploy } from '../run-lifecycle'
import { appSecretPurpose, VaultSecretResolver } from '../secret-resolver'
import type { ControlRpcDeps } from '../services'
import { Vault } from '../vault'
import { memoryCommits } from './helpers/commits'
import { edited } from './helpers/contracts'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { mapRunLogs } from './helpers/run-logs'
import { unusedSourceConnection } from './helpers/source-connection'
import { testVaultKey } from './helpers/vault'

if (!hasPostgres) console.warn(`approval-request-setup.test.ts Postgres half ${skipReason}`)

const ORIGIN = 'https://control.test'
const ENVELOPE = { provider: TEST_PROVIDER_ID, version: 1, payload: { service: 'notes' } }
const COMMIT = 'c'.repeat(40)
const SECRET = 'mail-key-plaintext'
const APPLICATION = {
	id: 'notes',
	repoUrl: 'https://github.com/acme/notes',
	env: 'prod',
	domain: 'notes.example.test',
	publicOrigin: 'https://notes.example.test',
	triggerRef: 'refs/heads/deploy/prod',
	target: ENVELOPE,
	artifact: ENVELOPE,
}
const SETUP = {
	application: APPLICATION,
	variables: [{ name: 'MAIL_FROM', value: 'notes@example.test' }],
	secrets: [{ name: 'MAIL_KEY', value: SECRET }],
	deploy: { commit: COMMIT },
}

/** An endpoint anyone calls: a line a protected environment waits for a person with. */
const ANYONE = edited(
	"\thealth: c.health('/healthz'),",
	"\thealth: c.health('/healthz'),\n\tsite: c.spa('/site', { dir: 'dist/site', access: { public: true } }),",
)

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
			const fixture = await createPostgres('control_request_setup')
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
	readonly grants: readonly { readonly action: string; readonly app?: string }[]
}

/** An agent whose grant may only ask, at an application that does not exist yet. */
const ASKING: Who = { id: 'p-ada', console: false, oauth: true, grants: [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, app: 'notes' }] }
const ADMIN: Who = { id: 'p-ada', console: true, grants: [{ action: '*' }] }
const SECOND_ADMIN: Who = { id: 'p-bob', console: true, grants: [{ action: '*' }] }

const envelope = z.object({
	result: z.unknown().optional(),
	error: z.object({ type: z.string(), message: z.string(), data: z.unknown().optional() }).optional(),
})
const text = z.object({ text: z.string() })
const fact = z.object({ label: z.string(), value: text })
const requestDto = z.object({
	state: z.string(),
	error: z.string().optional(),
	approveRefusal: z.string().optional(),
	decideRefusal: z.string().optional(),
	result: z.unknown().optional(),
	description: z.object({
		facts: z.array(fact),
		steps: z.array(z.object({
			summary: z.array(text),
			facts: z.array(fact),
			access: z.array(z.object({ line: z.string() })).optional(),
			outcome: z.string().optional(),
			runId: z.string().optional(),
		})),
	}),
})

for (const backend of backends) {
	describe.skipIf(backend.skip)(`setting up an application as one request (${backend.name})`, () => {
		let opened: Opened | null = null
		let quiet: { mockRestore(): void }[] = []
		beforeEach(() => {
			quiet = [spyOn(console, 'warn').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})]
		})
		afterEach(async () => {
			for (const spy of quiet) spy.mockRestore()
			await opened?.close()
			opened = null
		})

		interface World extends Opened {
			provider: ControlProvider
			/** The contract the commit holds when it is read next. */
			contract: string
			merged: boolean
			readonly requested: RequestedCommitInput[]
			vault: Vault
			/** What Control holds of the vault in a request; a test replaces it to cut an execution off. */
			openVault: () => Promise<Vault>
			readonly queued: string[]
			queue: { send(message: ControlJobMessage): Promise<void> }
			deploys: number
			readonly logs: Map<string, string>
		}

		async function world(): Promise<World> {
			opened = await backend.open()
			const vault = await Vault.create(opened.db, testVaultKey())
			const queued: string[] = []
			const w: World = {
				...opened,
				provider: fakeControlProvider,
				contract: ANYONE,
				merged: true,
				requested: [],
				vault,
				openVault: () => Promise.resolve(vault),
				queued,
				queue: {
					send: (message) => {
						if (message.kind === undefined) queued.push(message.runId)
						return Promise.resolve()
					},
				},
				deploys: 0,
				logs: new Map(),
			}
			w.provider = {
				...fakeControlProvider,
				applicationRoot: () => '',
				resolveSource: () => Promise.resolve({ commitSha: COMMIT }),
				declaredVariables: () => ['MAIL_FROM', 'REGION'],
				declaredSecrets: () => ['MAIL_KEY'],
				deploy: () => {
					w.deploys++
					return Promise.resolve({ state: 'succeeded' })
				},
			}
			return w
		}

		const commitsOf = (w: World) => ({
			...memoryCommits(),
			open: (input: Parameters<ReturnType<typeof memoryCommits>['open']>[0]) => memoryCommits({ 'fabrika.contract.ts': w.contract }).open(input),
			requestedCommit: (input: RequestedCommitInput) => {
				w.requested.push(input)
				return Promise.resolve({ message: 'First version', merged: input.mergedInto === null ? null : w.merged })
			},
		})

		async function call(w: World, who: Who, method: string, input: JsonValue) {
			const grants = who.grants.map(({ action, app }) => ({ action, scope: app === undefined ? null : appScope(app), source: 'grant' as const }))
			const auth: AuthContext = {
				ok: true,
				principal: { id: who.id, type: 'user', label: `${who.id}@example.test` },
				...(who.oauth === true
					? { oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'g', tokenId: 't' } }
					: {}),
				can: (action, scope) => permits(grants, action, scope),
				scopedTo: () => null,
				audit: () => Promise.resolve(),
			}
			const deps: ControlRpcDeps = {
				repositories: w.repositories,
				auth,
				queue: w.queue,
				logs: { get: () => Promise.resolve(null) },
				provider: w.provider,
				cancelRun: () => Promise.resolve(),
				lock: w.locks,
				commits: commitsOf(w),
				vault: w.openVault,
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

		const create = (w: World, input: JsonValue = SETUP, who: Who = ASKING) => call(w, who, 'approvals.requests.create', { kind: 'setup', input })

		async function ask(w: World, input: JsonValue = SETUP): Promise<{ readonly id: string; readonly inputDigest: string }> {
			const answer = await create(w, input)
			expect({ status: answer.status, message: answer.error?.message }).toEqual({ status: 200, message: undefined })
			const { id } = z.object({ id: z.string() }).parse(answer.result)
			const row = await w.repositories.approvalRequests.get(id)
			if (row === null) throw new Error('no request')
			return { id, inputDigest: row.input_digest }
		}

		const approve = (w: World, who: Who, request: { readonly id: string; readonly inputDigest: string }) =>
			call(w, who, 'approvals.requests.decide', { ...request, decision: 'approve' })

		const read = async (w: World, who: Who, id: string) => requestDto.parse((await call(w, who, 'approvals.requests.get', { id })).result)

		const sealed = async (w: World): Promise<number> =>
			Number(
				(await w.db.prepare("SELECT COUNT(*) AS n FROM vault WHERE label LIKE 'platform:approval-request:%'").bind().first<{ n: number | string }>())?.n
					?? -1,
			)

		async function nothingDone(w: World): Promise<void> {
			expect(await w.repositories.registry.getApp('notes')).toBeNull()
			expect(await w.repositories.registry.listAppVars('notes')).toEqual([])
			expect(await w.repositories.registry.listAppSecrets('notes')).toEqual([])
			expect(await w.repositories.runs.listRuns({ limit: 10 })).toEqual([])
			expect(w.queued).toEqual([])
		}

		/** Start the queued run as the queue's consumer does, and answer how it ended. */
		async function deploy(w: World, runId: string) {
			const logs = mapRunLogs(w.logs)
			await executeDeploy({
				repositories: w.repositories,
				provider: w.provider,
				secrets: new VaultSecretResolver({ vault: w.vault }),
				lock: w.locks,
				queue: w.queue,
				logs,
				runLogs: {
					put: logs.put,
					get: (key) => {
						const value = w.logs.get(key)
						return Promise.resolve(value === undefined ? null : { body: new Blob([value]).stream(), text: () => Promise.resolve(value) })
					},
				},
				commits: commitsOf(w),
			}, { runId })
			return w.repositories.runs.getRun(runId)
		}

		/** The protection a deleted environment of the application left, which a new one starts with. */
		async function keepProtection(w: World, policy: ApprovalPolicy, settings: ApprovalSettings = STRICT_SETTINGS): Promise<void> {
			const { registry } = w.repositories
			await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
			await registry.upsertAppEnv(providerEnvironment('notes', 'prod'))
			await fixtureProtect(registry, w.locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy(policy), storedSettings(settings))
			expect(await registry.deleteApp('notes')).toBe(true)
		}

		test('one confirmation registers it, sets its values and deploys it without asking again', async () => {
			const w = await world()
			const request = await ask(w)
			await nothingDone(w)
			const row = await w.repositories.approvalRequests.get(request.id)
			expect(`${row?.input_json}${row?.before_json}`).not.toContain(SECRET)
			expect(w.requested[0]?.mergedInto).toBe('refs/heads/deploy/prod')

			const decided = requestDto.parse((await approve(w, ADMIN, request)).result)
			const [runId] = w.queued
			if (runId === undefined) throw new Error('no run')
			expect(decided).toMatchObject({
				state: 'executed',
				result: {
					steps: [
						{ step: 'register', outcome: 'done' },
						{ step: 'variables', outcome: 'done' },
						{ step: 'secrets', outcome: 'done' },
						{ step: 'deploy', outcome: 'done' },
					],
					runId,
				},
			})
			expect(await w.repositories.registry.getAppEnv('notes', 'prod')).toMatchObject({ protected: 1, trigger_ref: 'refs/heads/deploy/prod' })
			expect((await w.repositories.registry.listAppVars('notes')).map(({ env, name, value }) => ({ env, name, value }))).toEqual([
				{ env: 'prod', name: 'MAIL_FROM', value: 'notes@example.test' },
			])
			const [secret] = await w.repositories.registry.listAppSecrets('notes')
			expect(await w.vault.getSecretForPurpose(secret?.value_ref ?? '', appSecretPurpose('notes', 'prod', 'MAIL_KEY'))).toBe(SECRET)
			expect(await sealed(w)).toBe(0)

			const steps = (await read(w, ADMIN, request.id)).description.steps ?? []
			expect(steps.map((step) => step.runId)).toEqual([undefined, undefined, undefined, runId])

			expect(await deploy(w, runId)).toMatchObject({ status: 'succeeded', commit_sha: COMMIT, actor: 'user:p-ada' })
			expect(w.deploys).toBe(1)
			// The same confirmation runs nothing again.
			expect((await approve(w, ADMIN, request)).status).toBe(200)
			expect(w.queued).toEqual([runId])
		})

		test('a commit that reads differently by the time it deploys waits for another approval', async () => {
			const w = await world()
			await approve(w, ADMIN, await ask(w))
			w.contract = edited("'notes.read', 'notes.write'], member", "'notes.read', 'notes.write', 'notes.delete'], member", w.contract)
			expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'awaiting_approval' })
			expect(w.deploys).toBe(0)
		})

		test('an environment that starts unprotected takes a commit of its branch only, and its page promises no second approval', async () => {
			const w = await world()
			const staging = { ...SETUP, application: { ...APPLICATION, env: 'staging' } }
			w.merged = false
			expect((await create(w, staging)).status).toBe(409)
			w.merged = true
			const request = await ask(w, staging)
			expect(w.requested.map(({ mergedInto }) => mergedInto)).toEqual(['refs/heads/deploy/prod', 'refs/heads/deploy/prod'])
			const approved = (await read(w, ADMIN, request.id)).description.steps.at(-1)?.facts.find(({ label }) => label === 'What you approve')
			expect(approved?.value.text).toContain('not protected')
			// Protected by the time it deploys: the confirmation was given for another environment.
			await approve(w, ADMIN, request)
			await fixtureProtect(w.repositories.registry, w.locks, { appId: 'notes', env: 'staging' }, true)
			expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'awaiting_approval' })
		})

		const WIDER = (contract: string) => edited("'notes.read', 'notes.write'], member", "'notes.read', 'notes.write', 'notes.delete'], member", contract)

		test('it waits even where the environment lets a person deploy such a change', async () => {
			const w = await world()
			await keepProtection(w, PERMISSIVE_POLICY)
			await approve(w, ADMIN, await ask(w))
			w.contract = WIDER(w.contract)
			expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'awaiting_approval', park_reason: 'requested' })
			expect(w.deploys).toBe(0)
		})

		test('a protection or a registration changed after the confirmation takes another approval of the same commit', async () => {
			const changes: readonly ((w: World) => Promise<unknown>)[] = [
				(w) => fixtureProtect(w.repositories.registry, w.locks, { appId: 'notes', env: 'prod' }, true),
				(w) => w.repositories.registry.updateApp('notes', { workerDir: 'apps/other' }),
				(w) => w.repositories.registry.updateApp('notes', { repoUrl: 'https://github.com/acme/other' }),
				(w) => w.repositories.registry.updateApp('notes', { defaultBranch: 'other' }),
			]
			for (const change of changes) {
				const w = await world()
				await keepProtection(w, PERMISSIVE_POLICY)
				await approve(w, ADMIN, await ask(w))
				await change(w)
				expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'awaiting_approval' })
				expect(w.deploys).toBe(0)
				expect([...w.logs.values()].join('')).toContain('the registration or the protection changed since this deploy was approved')
				await opened?.close()
				opened = null
			}
		})

		test("its parked deploy is still the requester's: their person does not approve it where that is barred", async () => {
			const w = await world()
			const barred = { ...STRICT_SETTINGS, requesterMayApprove: { ...STRICT_SETTINGS.requesterMayApprove, 'deploy-request': false } }
			await keepProtection(w, STRICT_POLICY, barred)
			const request = await ask(w)
			expect((await approve(w, ADMIN, request)).status).toBe(403)
			expect((await approve(w, SECOND_ADMIN, request)).status).toBe(200)
			w.contract = WIDER(w.contract)
			const run = await deploy(w, w.queued[0] ?? '')
			expect(run).toMatchObject({ status: 'awaiting_approval', actor: 'user:p-bob' })
			const shown = z.object({
				candidateDigest: z.string(),
				baselineDigest: z.string(),
				approval: z.object({ holds: z.literal(false) }),
				request: z.object({ principal: z.object({ id: z.string() }) }),
			}).parse((await call(w, ADMIN, 'approvals.get', { runId: run?.id ?? '' })).result)
			expect(shown.request.principal.id).toBe('p-ada')
			const decision = { runId: run?.id ?? '', candidateDigest: shown.candidateDigest, baselineDigest: shown.baselineDigest, decision: 'approve' }
			expect((await call(w, ADMIN, 'approvals.complete', decision)).status).toBe(403)
			expect((await call(w, SECOND_ADMIN, 'approvals.complete', decision)).status).toBe(200)
			// The second approval is bound as the first was: a registration changed since asks again.
			await w.repositories.registry.updateApp('notes', { workerDir: 'apps/other' })
			expect(await deploy(w, run?.id ?? '')).toMatchObject({ status: 'awaiting_approval' })
			expect((await call(w, SECOND_ADMIN, 'approvals.complete', decision)).status).toBe(200)
			expect(await deploy(w, run?.id ?? '')).toMatchObject({ status: 'succeeded' })
		})

		test('a registration or a protection changed while its parked deploy waits can no longer be approved, only refused', async () => {
			const two = { ...STRICT_SETTINGS, approvers: { ...STRICT_SETTINGS.approvers, 'deploy-request': 2 as const } }
			const changes: readonly ((w: World) => Promise<unknown>)[] = [
				(w) => w.repositories.registry.updateApp('notes', { buildCmd: 'bun run other' }),
				(w) => fixtureProtect(w.repositories.registry, w.locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy(STRICT_POLICY)),
			]
			for (const [settings, change] of [STRICT_SETTINGS, two].flatMap((settings) => changes.map((change) => [settings, change] as const))) {
				const w = await world()
				await keepProtection(w, STRICT_POLICY, settings)
				const request = await ask(w)
				await approve(w, ADMIN, request)
				if (settings === two) await approve(w, SECOND_ADMIN, request)
				w.contract = WIDER(w.contract)
				const run = await deploy(w, w.queued[0] ?? '')
				expect(run?.status).toBe('awaiting_approval')
				const { candidateDigest, baselineDigest } = z.object({ candidateDigest: z.string(), baselineDigest: z.string() })
					.parse((await call(w, ADMIN, 'approvals.get', { runId: run?.id ?? '' })).result)
				const decision = { runId: run?.id ?? '', candidateDigest, baselineDigest }
				// The first of two approved what stood before the change; the second may not complete it with what stands now.
				if (settings === two) expect((await call(w, ADMIN, 'approvals.complete', { ...decision, decision: 'approve' })).status).toBe(200)
				await change(w)
				const refused = await call(w, SECOND_ADMIN, 'approvals.complete', { ...decision, decision: 'approve' })
				expect(refused.status).toBe(409)
				expect(refused.error?.message).toContain('changed since this run began to wait')
				expect((await w.repositories.runs.getRun(decision.runId))?.status).toBe('awaiting_approval')
				expect((await call(w, SECOND_ADMIN, 'approvals.complete', { ...decision, decision: 'reject' })).status).toBe(200)
				expect(w.deploys).toBe(0)
				await opened?.close()
				opened = null
			}
		})

		test('a registration changed while the steps run stops the deploy', async () => {
			const w = await world()
			const request = await ask(w)
			w.openVault = async () => {
				await w.repositories.registry.updateApp('notes', { workerDir: 'apps/other' })
				return w.vault
			}
			const decided = requestDto.parse((await approve(w, ADMIN, request)).result)
			expect(decided.state).toBe('failed')
			expect(decided.error).toContain('no longer the one this request made')
			expect(await w.repositories.runs.listRuns({ limit: 10 })).toEqual([])
		})

		test('a commit its branch no longer holds is not deployed, unprotected or not', async () => {
			for (const env of ['prod', 'staging']) {
				const w = await world()
				await approve(w, ADMIN, await ask(w, { ...SETUP, application: { ...APPLICATION, env } }))
				w.merged = false
				expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'failed' })
				expect(w.deploys).toBe(0)
				expect([...w.logs.values()].join('\n')).toContain('reachable from `refs/heads/deploy/prod`')
				await opened?.close()
				opened = null
			}
		})

		test('a commit that builds with another descriptor than the approved manifest is not deployed', async () => {
			const w = await world()
			await approve(w, ADMIN, await ask(w))
			const artifact = (await w.repositories.registry.getAppEnv('notes', 'prod'))?.provider_artifact_json
			let asked = 0
			w.provider = {
				...w.provider,
				resolveSource: () =>
					Promise.reject(
						new SourceDescriptorMismatch('resolve', {
							path: 'build.yaml',
							commitSha: COMMIT,
							expectedSha256: 'e'.repeat(64),
							actualSha256: 'a'.repeat(64),
						}),
					),
				withSourceDescriptor: () => {
					asked++
					return Promise.resolve(ENVELOPE)
				},
			}
			expect(await deploy(w, w.queued[0] ?? '')).toMatchObject({ status: 'failed' })
			expect({ asked, deploys: w.deploys }).toEqual({ asked: 0, deploys: 0 })
			expect((await w.repositories.registry.getAppEnv('notes', 'prod'))?.provider_artifact_json).toBe(artifact ?? '')
		})

		test('a commit that reads differently before the confirmation makes the request stale, and nothing is done', async () => {
			const w = await world()
			const request = await ask(w)
			w.contract = WIDER(w.contract)
			expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('stale')
			await nothingDone(w)
			expect(await sealed(w)).toBe(0)
		})

		test('a confirmation of another content is refused', async () => {
			const w = await world()
			const first = await ask(w)
			const second = await ask(w, { ...SETUP, variables: [{ name: 'MAIL_FROM', value: 'other@example.test' }] })
			expect((await approve(w, ADMIN, { id: first.id, inputDigest: second.inputDigest })).status).toBe(409)
			await nothingDone(w)
		})

		test('an expired request is refused', async () => {
			const w = await world()
			const request = await ask(w)
			await w.db.prepare('UPDATE approval_requests SET deadline = 1 WHERE id = ?').bind(request.id).run()
			expect((await approve(w, ADMIN, request)).status).toBe(410)
			await nothingDone(w)
		})

		test('no agent and no key confirms it, its own or not, whatever it holds', async () => {
			const w = await world()
			const request = await ask(w)
			const everything = [{ action: '*' }]
			for (const who of [{ ...ASKING, grants: everything }, { id: 'p-bob', console: false, grants: everything }]) {
				expect((await approve(w, who, request)).status).toBe(403)
			}
			await nothingDone(w)
		})

		test('a person who may not carry out every step by themselves may not confirm it', async () => {
			const w = await world()
			const request = await ask(w)
			const holds: Who['grants'] = [
				{ action: CONTROL_ACTIONS.ACCESS_APPROVE },
				{ action: CONTROL_ACTIONS.APP_MANAGE },
				{ action: CONTROL_ACTIONS.SECRET_MANAGE, app: 'notes' },
				{ action: CONTROL_ACTIONS.DEPLOY_TRIGGER, app: 'notes' },
			]
			for (const missing of holds) {
				const answer = await approve(w, { id: 'p-bob', console: true, grants: holds.filter((grant) => grant !== missing) }, request)
				expect({ missing: missing.action, refused: answer.status === 403 || answer.status === 404 }).toEqual({ missing: missing.action, refused: true })
			}
			// `app.manage` of the application alone registers no application.
			const scoped = holds.map((grant) => grant.action === CONTROL_ACTIONS.APP_MANAGE ? { ...grant, app: 'notes' } : grant)
			expect((await approve(w, { id: 'p-bob', console: true, grants: scoped }, request)).status).toBe(403)
			await nothingDone(w)
			// The page says what is missing before anybody tries.
			const without: Who = { id: 'p-bob', console: true, grants: holds.filter(({ action }) => action !== CONTROL_ACTIONS.SECRET_MANAGE) }
			const refusal = (await read(w, without, request.id)).approveRefusal
			expect(refusal).toContain(CONTROL_ACTIONS.SECRET_MANAGE)
			expect(refusal).not.toContain(CONTROL_ACTIONS.DEPLOY_TRIGGER)
			expect((await read(w, { id: 'p-bob', console: true, grants: holds }, request.id)).approveRefusal).toBeUndefined()
			expect(requestDto.parse((await approve(w, { id: 'p-bob', console: true, grants: holds }, request)).result).state).toBe('executed')
		})

		test('the person behind a key that asked, without the right to decide, is offered neither button', async () => {
			const w = await world()
			const grants = [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, app: 'notes' }]
			const created = await call(w, { id: 'p-ada', console: false, grants }, 'approvals.requests.create', { kind: 'setup', input: SETUP })
			const { id } = z.object({ id: z.string() }).parse(created.result)
			const shown = await read(w, { id: 'p-ada', console: true, grants }, id)
			expect(shown.decideRefusal).toContain(CONTROL_ACTIONS.ACCESS_APPROVE)
			expect(shown.approveRefusal).toBeUndefined()
			expect(JSON.stringify(shown)).not.toContain('you may refuse')
			const approves = shown.description.steps.at(-1)?.facts.find(({ label }) => label === 'What you approve')?.value.text
			expect(approves).toBeDefined()
			expect(approves).not.toContain('protected')
			expect(approves).not.toContain('below')
			expect((await read(w, ADMIN, id)).decideRefusal).toBeUndefined()
		})

		test('one category the environment refuses to agents refuses the whole, whichever step it judges', async () => {
			for (const category of ['secrets', 'variables', 'deploy-request', 'registry'] as const) {
				const w = await world()
				await keepProtection(w, { ...STRICT_POLICY, [category]: 'refuse' })
				const answer = await create(w)
				expect({ category, status: answer.status }).toEqual({ category, status: 403 })
				expect(answer.error?.message).toContain(category)
				expect(await sealed(w)).toBe(0)
				await opened?.close()
				opened = null
			}
		})

		test('the strictest step or access line decides who confirms it: two people where either takes two', async () => {
			for (const category of ['secrets', 'public'] as const) {
				const w = await world()
				await keepProtection(w, STRICT_POLICY, { ...STRICT_SETTINGS, approvers: { ...STRICT_SETTINGS.approvers, [category]: 2 } })
				const request = await ask(w)
				expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('pending')
				// One person is one, however often they confirm.
				expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('pending')
				await nothingDone(w)
				expect(requestDto.parse((await approve(w, SECOND_ADMIN, request)).result).state).toBe('executed')
				await opened?.close()
				opened = null
			}
		})

		test('a category that takes a passkey is not confirmed without one', async () => {
			const w = await world()
			await keepProtection(w, STRICT_POLICY, { ...STRICT_SETTINGS, stepUp: { ...STRICT_SETTINGS.stepUp, public: 'webauthn' } })
			expect((await approve(w, ADMIN, await ask(w))).status).toBe(403)
			await nothingDone(w)
		})

		test('a commit no first deploy could publish is refused when it is asked for, without saying why to the agent', async () => {
			const refusals: ((w: World) => void)[] = [
				(w) => {
					w.merged = false
				},
				(w) => {
					w.contract = 'export const contract = privateRepositoryText'
				},
				(w) => {
					w.contract = edited("\tapp: 'notes',", "\tapp: 'notes',\n\tdatabase: 'owned',", w.contract)
				},
			]
			const messages = new Set<string | undefined>()
			for (const refuse of refusals) {
				const w = await world()
				refuse(w)
				const answer = await create(w)
				expect(answer.status).toBe(409)
				messages.add(answer.error?.message)
				expect(await sealed(w)).toBe(0)
				await nothingDone(w)
				await opened?.close()
				opened = null
			}
			expect(messages.size).toBe(1)
			expect([...messages][0]).not.toContain('privateRepositoryText')
		})

		test('values the application could not use are refused, and nothing stays sealed', async () => {
			const w = await world()
			const cases: readonly { readonly input: JsonValue; readonly says: string }[] = [
				{ input: { application: APPLICATION }, says: 'register' },
				{ input: { ...SETUP, secrets: [] }, says: 'MAIL_KEY' },
				{ input: { ...SETUP, variables: [{ name: 'MAIL_KEY', value: 'x' }] }, says: 'named twice' },
				{ input: { ...SETUP, variables: [{ name: 'UNKNOWN', value: 'x' }] }, says: 'not declared' },
				{ input: { ...SETUP, secrets: [...SETUP.secrets, { name: 'UNKNOWN', value: 'x' }] }, says: 'not declared' },
				{ input: { ...SETUP, secrets: [{ name: 'MAIL_KEY', value: '${RUNTIME_FABRIKA_PROXY_SECRET}' }] }, says: 'managed variable' },
				{ input: { ...SETUP, deploy: { commit: 'main' } }, says: 'full SHA' },
				{ input: { ...SETUP, deploy: { commit: COMMIT, force: true } }, says: 'does not take' },
			]
			for (const { input, says } of cases) {
				const answer = await create(w, input)
				expect({ says, status: answer.status }).toEqual({ says, status: 400 })
				expect(answer.error?.message).toContain(says)
				expect(answer.error?.message).not.toContain(SECRET)
			}
			expect(await sealed(w)).toBe(0)
			await nothingDone(w)
		})

		test('a caller who may ask for nothing there is answered as for an absent application', async () => {
			const w = await world()
			expect((await create(w, SETUP, { ...ASKING, grants: [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, app: 'other' }] })).status).toBe(404)
			expect(await sealed(w)).toBe(0)
		})

		test('the agent reads what it asked for, the person also what Control read and every value but the secret', async () => {
			const w = await world()
			const { id } = await ask(w)
			const agent = JSON.stringify(await read(w, ASKING, id))
			const person = await read(w, ADMIN, id)
			const shown = JSON.stringify(person)
			expect(shown).not.toContain(SECRET)
			expect(agent).not.toContain(SECRET)
			for (const hidden of ['First version', ', fingerprint ', 'notes@example.test']) {
				expect({ hidden, agent: agent.includes(hidden), person: shown.includes(hidden) }).toEqual({ hidden, agent: false, person: true })
			}
			const deployStep = person.description.steps.at(-1)
			expect(deployStep?.access?.length).toBeGreaterThan(3)
			const factOf = (label: string) => deployStep?.facts.find((fact) => fact.label === label)?.value.text
			expect(factOf('Who gains access')).toContain('gives no role to anyone')
			expect(factOf('Open to anyone')).toBeDefined()
			// The queue of requests leaves the lines to the request's own page.
			const listed = z.object({ items: z.array(requestDto) }).parse((await call(w, ADMIN, 'approvals.requests.list', null)).result)
			expect(listed.items.map((item) => item.description.steps.at(-1)?.access)).toEqual([undefined])
			expect((await read(w, ASKING, id)).description.steps.at(-1)?.access).toBeUndefined()
		})

		test('a step that is refused stops the rest and says what was done', async () => {
			const w = await world()
			w.provider = { ...w.provider, declaredVariables: () => ['MAIL_FROM', 'REGION'] }
			const request = await ask(w, { ...SETUP, variables: [...SETUP.variables, { name: 'REGION', value: 'eu' }] })
			// The artifact the environment stores declares one variable less than the one that was checked.
			let asked = 0
			w.provider = { ...w.provider, declaredVariables: () => ++asked <= 1 ? ['MAIL_FROM', 'REGION'] : ['MAIL_FROM'] }
			const decided = requestDto.parse((await approve(w, ADMIN, request)).result)
			expect(decided).toMatchObject({
				state: 'failed',
				error: expect.stringContaining('REGION'),
				result: {
					steps: [
						{ step: 'register', outcome: 'done' },
						{ step: 'variables', outcome: 'failed', set: ['MAIL_FROM'] },
						{ step: 'secrets', outcome: 'not-started' },
						{ step: 'deploy', outcome: 'not-started' },
					],
				},
			})
			expect(decided.description.steps.map(({ outcome }) => outcome)).toEqual(['done', 'failed', 'not-started', 'not-started'])
			expect(await w.repositories.registry.listAppSecrets('notes')).toEqual([])
			expect(w.queued).toEqual([])
			expect(await sealed(w)).toBe(0)
			expect((await read(w, ASKING, request.id)).error).not.toContain('REGION')
		})

		const sweep = (w: World) =>
			sweepApprovalRequests({ repositories: w.repositories, lock: w.locks, provider: w.provider, vault: () => Promise.resolve(w.vault) })

		test('an execution cut off before its secrets is settled by what it left, and runs nothing again', async () => {
			const w = await world()
			const request = await ask(w)
			let opens = 0
			w.openVault = () => ++opens > 0 ? Promise.reject(new Error('the vault is down')) : Promise.resolve(w.vault)
			expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('unknown')
			await sweep(w)
			expect(await read(w, ADMIN, request.id)).toMatchObject({
				state: 'failed',
				result: {
					steps: [
						{ step: 'register', outcome: 'done' },
						{ step: 'variables', outcome: 'done' },
						{ step: 'secrets', outcome: 'failed', set: [] },
						{ step: 'deploy', outcome: 'not-started' },
					],
				},
			})
			expect(w.queued).toEqual([])
			expect(await sealed(w)).toBe(0)
		})

		test('a secret somebody else set after an execution was cut off is not taken for the approved one', async () => {
			const w = await world()
			const request = await ask(w)
			w.openVault = () => Promise.reject(new Error('the vault is down'))
			expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('unknown')
			w.openVault = () => Promise.resolve(w.vault)
			expect((await call(w, SECOND_ADMIN, 'vault.set', { appId: 'notes', env: 'prod', name: 'MAIL_KEY', value: 'another value' })).status).toBe(200)
			await sweep(w)
			expect(await read(w, ADMIN, request.id)).toMatchObject({ state: 'failed', result: { steps: [{}, {}, { outcome: 'failed', set: [] }, {}] } })
		})

		test('a deploy that was recorded but never queued is not reported as started', async () => {
			const w = await world()
			const request = await ask(w)
			w.queue = { send: () => Promise.reject(new Error('the queue is down')) }
			expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('unknown')
			await sweep(w)
			const runs = await w.repositories.runs.listRuns({ limit: 10 })
			expect(runs.length).toBe(1)
			expect((await read(w, ADMIN, request.id)).state).toBe('unknown')
			await w.db.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runs[0]?.id ?? '').run()
			await sweep(w)
			expect(await read(w, ADMIN, request.id)).toMatchObject({ state: 'failed', result: { steps: [{}, {}, {}, { step: 'deploy', outcome: 'failed' }] } })
		})

		test('an execution cut off after its deploy started is settled as done, with that one run', async () => {
			const w = await world()
			const request = await ask(w)
			w.queue = {
				send: (message) => {
					if (message.kind === undefined) w.queued.push(message.runId)
					return Promise.reject(new Error('the answer was lost'))
				},
			}
			expect(requestDto.parse((await approve(w, ADMIN, request)).result).state).toBe('unknown')
			const [runId] = w.queued
			await deploy(w, runId ?? '')
			// What an earlier step wrote may have changed by the time the sweep looks; the run proves it was done.
			expect((await call(w, SECOND_ADMIN, 'vault.set', { appId: 'notes', env: 'prod', name: 'MAIL_KEY', value: 'rotated since' })).status).toBe(200)
			await w.repositories.registry.updateApp('notes', { workerDir: 'apps/other' })
			await sweep(w)
			expect(await read(w, ADMIN, request.id)).toMatchObject({
				state: 'executed',
				result: { runId, steps: [{ outcome: 'done' }, { outcome: 'done' }, { outcome: 'done' }, { outcome: 'done' }] },
			})
		})
	})
}
