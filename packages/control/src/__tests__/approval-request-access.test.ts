// The first access of a new application as a step of its setup request (ADR-0083 §8, `kinds/access.ts`), end to end
// through IAM's own app in process: one confirmation registers the application, teaches IAM its roles, gives people
// theirs as the approver's console grants, and deploys. Mostly the refusals: who may not confirm it, and what of the
// people or the commit stops it with nothing done. Both halves of `iamAndControl`.

import { RpcError } from '@fabrika/app'
import { type AuthContext, ReconcileSchemaError } from '@fabrika/auth'
import { permits } from '@fabrika/auth-core'
import { type ApprovalPolicy, CONTROL_ACTIONS, PERMISSIVE_POLICY, STRICT_POLICY } from '@fabrika/control-contract'
import { IAM_APP_ID, IAM_APP_SCHEMA, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import type { ControlProvider, JsonValue } from '@fabrika/provider-contract'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { adminTokenFor, CONSOLE_APP } from '../../../iam/src/__tests__/helpers/harness'
import { membershipFixture, ORIGIN as IAM_ORIGIN, type Person } from '../../../iam/src/__tests__/helpers/membership'
import { ControlApiError } from '../api/domain'
import { completeApprovalUseCase, type GrantApprovalPort } from '../approval/api'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
	toApprovalRequestDto,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { consoleIamApprover, iamGrantsReader } from '../approval/requests/iam'
import { appScope } from '../iam'
import { iamProvisioningClient } from '../iam-provisioning'
import type { IamSchemaPort } from '../iam-schema'
import { executeDeploy } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { edited } from './helpers/contracts'
import { iamAndControl, iamTransport, PROVISIONING_KEY } from './helpers/iam-and-control'
import { fixtureProtect } from './helpers/lock'
import { hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { mapRunLogs } from './helpers/run-logs'

if (!hasPostgres) console.warn(`approval-request-access.test.ts Postgres half ${skipReason}`)

const CONSOLE = 'https://console.example.test'
const COMMIT = 'c'.repeat(40)
const APP = 'notes@prod'
const ENVELOPE = { provider: TEST_PROVIDER_ID, version: 1, payload: { service: 'notes' } }

const STAFF = (actions: string) => edited('	roles: {\n', `	roles: {\n		staff: { grants: [${actions}] },\n`)
/** The commit's contract: `staff` is application-wide, `editor` a role in a workspace. */
const CONTRACT = STAFF("'notes.read', 'notes.write'")

const SETUP = (grants: JsonValue, env = 'prod') => ({
	application: {
		id: 'notes',
		repoUrl: 'https://github.com/acme/notes',
		env,
		triggerRef: 'refs/heads/main',
		target: ENVELOPE,
		artifact: ENVELOPE,
	},
	grants,
	deploy: { commit: COMMIT },
})

const status = async (promise: Promise<unknown>): Promise<{ status: number; message: string }> => {
	try {
		await promise
		return { status: 200, message: '' }
	} catch (error) {
		if (error instanceof ControlApiError) return { status: error.httpStatus, message: error.message }
		throw error
	}
}

const stepsSchema = z.object({ steps: z.array(z.object({ step: z.string(), outcome: z.string(), set: z.array(z.string()).optional() })) })

for (const backend of iamAndControl) {
	describe.skipIf(backend.skip)(`the first access of a new application (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		let quiet: { mockRestore(): void }[] = []
		beforeEach(() => {
			quiet = [spyOn(console, 'warn').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})]
		})
		afterEach(async () => {
			for (const spy of quiet) spy.mockRestore()
			await closing?.()
			closing = null
		})

		async function world() {
			const now = () => Math.floor(Date.now() / 1000)
			const opened = await backend.open(now, 'request_access')
			closing = opened.close
			const { control: db, locks, iam } = opened
			const iamApp = iamTransport(iam)
			/** Calls that leave Control for IAM's Worker, its audit rows included. */
			const calls = { iam: 0 }
			const transport = {
				fetch: (request: Request) => {
					calls.iam++
					return iamApp.fetch(request)
				},
			}
			const people = await membershipFixture(iam)
			await iam.handoff.setReturnOrigins(CONSOLE_APP, [CONSOLE])
			const administrator = async (name: string): Promise<Person> => {
				const person = await people.person(name)
				await iam.grants.createGrant({ principalId: person.id, roleKey: 'admin' })
				return person
			}
			const ada = await administrator('ada')
			const eve = await people.person('eve')
			const cy = await people.person('cy')
			const iamAdmin = iamProvisioningClient({
				origin: IAM_ORIGIN,
				provisioningKey: PROVISIONING_KEY,
				fetch: (input, init) => transport.fetch(new Request(input, init)),
			})
			const iamGrants = iamGrantsReader(iamAdmin)
			const state = {
				writesBeforeDeploy: 0,
				contract: CONTRACT,
				queued: new Array<string>(),
				deploys: 0,
				schemaWrites: new Array<readonly string[]>(),
			}
			const iamSchema: IamSchemaPort = {
				apply: async ({ app, schema, signal }) => {
					const response = await transport.fetch(
						new Request(`${IAM_ORIGIN}/admin/apps/${encodeURIComponent(app)}/schema`, {
							method: 'PUT',
							headers: { authorization: `Bearer ${PROVISIONING_KEY}`, 'content-type': 'application/json' },
							body: JSON.stringify(schema),
							signal,
						}),
					)
					if (!response.ok) throw new ReconcileSchemaError(`schema: ${await response.text()}`, response.status)
					state.schemaWrites.push(schema.roles?.['staff']?.permissions ?? [])
				},
			}
			const provider: ControlProvider = {
				...fakeControlProvider,
				applicationRoot: () => '',
				resolveSource: () => Promise.resolve({ commitSha: COMMIT }),
				deploy: () => {
					state.deploys++
					state.writesBeforeDeploy = state.schemaWrites.length
					return Promise.resolve({ state: 'succeeded' })
				},
			}
			const commits = {
				...memoryCommits(),
				open: (input: Parameters<ReturnType<typeof memoryCommits>['open']>[0]) => memoryCommits({ 'fabrika.contract.ts': state.contract }).open(input),
				requestedCommit: () => Promise.resolve({ message: 'First version', merged: true }),
			}
			const queue = {
				send: (message: { readonly kind?: unknown; readonly runId?: string }) => {
					if (message.kind === undefined && message.runId !== undefined) state.queued.push(message.runId)
					return Promise.resolve()
				},
			}
			const shared = { repositories: db, reservedHosts: [], provider, lock: locks, consoleOrigin: CONSOLE, iamGrants, iamSchema, commits, queue, now }
			const authOf = (id: string, grants: readonly { action: string; scope: ReturnType<typeof appScope> | null }[]): AuthContext => ({
				ok: true,
				principal: { id, type: 'user', label: `${id} label` },
				can: (action, scope) => permits(grants.map((grant) => ({ ...grant, source: 'grant' as const })), action, scope),
				scopedTo: () => null,
				audit: () => {
					calls.iam++
					return Promise.resolve()
				},
			})
			/** A person in the console who may do everything in Control; what they administer in IAM is IAM's to say. */
			async function person(who: Person): Promise<ApprovalRequestContext> {
				const token = await adminTokenFor(iam, who.id, { issuer: IAM_ORIGIN })
				const request = new Request(`${CONSOLE}/api/rpc`, { method: 'POST', headers: { 'X-Fabrika-Token': token, 'Sec-Fetch-Site': 'same-origin' } })
				const iamApprover = consoleIamApprover(transport, request)
				return {
					...shared,
					auth: authOf(who.id, [{ action: '*', scope: null }]),
					admission: { request },
					...(iamApprover === null ? {} : { iamApprover }),
				}
			}
			/** An agent that may only ask, at an application that does not exist yet. */
			const agent: ApprovalRequestContext = {
				...shared,
				auth: {
					...authOf('kim', [{ action: CONTROL_ACTIONS.ACCESS_REQUEST, scope: appScope('notes') }]),
					oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'g', tokenId: 't' },
				},
				admission: { request: new Request(`${CONSOLE}/api/rpc`, { method: 'POST', headers: { Authorization: 'Bearer mcp-token' } }) },
			}
			const ask = (grants: JsonValue, env?: string) => createApprovalRequestUseCase(agent, { kind: 'setup', input: SETUP(grants, env) })
			async function decide(id: string, who: Person, context?: ApprovalRequestContext) {
				const { inputDigest } = await getApprovalRequestUseCase(await person(who), id)
				return decideApprovalRequestUseCase(context ?? await person(who), { id, decision: 'approve', inputDigest })
			}
			const rolesAt = async (who: Person) =>
				(await iam.grants.listGrants(who.id)).filter(({ app }) => app === APP).map(({ role_key, scope_value, granted_by }) => ({
					role: role_key,
					in: scope_value,
					by: granted_by,
				}))
			async function nothingDone(): Promise<void> {
				expect(await db.registry.getApp('notes')).toBeNull()
				expect(await rolesAt(cy)).toEqual([])
				expect(state).toMatchObject({ queued: [], schemaWrites: [] })
			}
			async function keepProtection(policy: ApprovalPolicy): Promise<void> {
				await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
				await db.registry.upsertAppEnv(providerEnvironment('notes', 'prod'))
				await fixtureProtect(db.registry, locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy(policy))
				expect(await db.registry.deleteApp('notes')).toBe(true)
			}
			async function deploy(runId: string) {
				const logs = mapRunLogs(new Map())
				await executeDeploy({
					repositories: db,
					provider,
					secrets: new VaultSecretResolver({}),
					lock: locks,
					queue,
					logs,
					iamSchema,
					commits,
				}, { runId })
				return db.runs.getRun(runId)
			}
			/** A person in the console approves the parked run as the page shows it. */
			async function approveRun(runId: string): Promise<void> {
				const shown = z.object({ candidateDigest: z.string(), baselineDigest: z.string() })
					.parse(JSON.parse((await db.runs.getRun(runId))?.classification_json ?? 'null'))
				const { auth, admission } = await person(ada)
				await completeApprovalUseCase({ repositories: db, auth, queue, lock: locks, request: admission.request }, {
					runId,
					decision: 'approve',
					candidateDigest: shown.candidateDigest,
					baselineDigest: shown.baselineDigest,
				})
			}
			return {
				approveRun,
				calls,
				iamAdmin,
				db,
				locks,
				iam,
				iamGrants,
				iamSchema,
				provider,
				state,
				ada,
				eve,
				cy,
				people,
				person,
				agent,
				ask,
				decide,
				rolesAt,
				nothingDone,
				keepProtection,
				deploy,
			}
		}

		/** A schema another application of the name, or another tool, gave IAM. */
		const schemaOf = (permissions: string[]) => ({
			scopes: [],
			actions: permissions.map((action) => ({ action })),
			roles: { staff: { name: 'Staff', permissions } },
		})
		const GRANTS: JsonValue[] = [
			{ email: 'Cy@Example.test', role: 'staff' },
			{ email: 'cy@example.test', role: 'editor', scope: { type: 'workspace', value: 'ws-1' } },
		]

		test('one confirmation gives the people their roles, as the approver, and deploys; the page says who gains what', async () => {
			const w = await world()
			const request = await w.ask(GRANTS)
			await w.nothingDone()

			const shown = JSON.stringify((await getApprovalRequestUseCase(await w.person(w.ada), request.id)).description)
			for (
				const part of ['role staff, application-wide, without an end', 'role editor, in workspace ws-1', 'notes.read, notes.write', 'holds nothing at']
			) {
				expect(shown).toContain(part)
			}
			expect((await w.db.approvalRequests.get(request.id))?.category).toBe('registry')

			const decided = await w.decide(request.id, w.ada)
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			expect(stepsSchema.parse(decided.result).steps).toEqual(['register', 'access', 'deploy'].map((step) => ({ step, outcome: 'done' })))
			expect((await w.rolesAt(w.cy)).sort((a, b) => String(a.role).localeCompare(String(b.role)))).toEqual([
				{ role: 'editor', in: 'ws-1', by: w.ada.id },
				{ role: 'staff', in: null, by: w.ada.id },
			])
			const audited = (await w.iam.audit.listAuditEvents({ limit: 100 })).filter(({ action }) => action === 'iam.grant.create')
			expect(audited.map(({ principal_id }) => principal_id)).toEqual([w.ada.id, w.ada.id])
			for (const { metadata } of audited) expect(metadata).toContain(request.id)

			expect(await w.deploy(w.state.queued[0] ?? '')).toMatchObject({ status: 'succeeded' })
			expect(await w.rolesAt(w.cy)).toHaveLength(2)
		})

		test('the largest request stays within the calls to IAM a decision on Workers may make', async () => {
			const w = await world()
			const names = Array.from({ length: 5 }, (_, index) => `p${index}`)
			for (const name of names) await w.people.person(name)
			const grants = names.map((name) => ({ email: `${name}@example.test`, role: 'staff' }))
			const variables = names.map((_, index) => ({ name: `V${index}`, value: 'v', notSecret: true }))
			const grantApproval: GrantApprovalPort = {
				set: (_app, { credentials, agentWrite }, revision) => {
					w.calls.iam++
					return Promise.resolve({ revision, credentials, agentWrite })
				},
			}
			const setup = (input: Record<string, JsonValue>) =>
				createApprovalRequestUseCase({ ...w.agent, grantApproval }, { kind: 'setup', input: { ...SETUP(grants), ...input } })
			w.calls.iam = 0
			const request = await setup({ variables })
			const asked = w.calls.iam
			// A context of its own for each call, as each HTTP request has: one remembers what the approver administers.
			const ada = async () => ({ ...await w.person(w.ada), grantApproval })
			const { inputDigest } = await getApprovalRequestUseCase(await ada(), request.id)
			const approver = await ada()
			w.calls.iam = 0
			const decided = await decideApprovalRequestUseCase(approver, { id: request.id, decision: 'approve', inputDigest })
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			// 32 Workers at most, of which the proxy, Control, their own calls, the passkey and Operations' catalog take up to 9.
			expect(Math.max(asked, w.calls.iam)).toBeLessThanOrEqual(22)
			const many = (length: number) => ({ variables: Array.from({ length }, (_, index) => ({ name: `V${index}`, value: 'v', notSecret: true })) })
			for (const length of [6, 60]) expect((await status(setup(many(length)))).message).toContain('at most 10 variables, secrets and roles')
		})

		test('a person who administers nothing in IAM may not confirm it, whatever they hold in Control, and the page says so', async () => {
			const w = await world()
			const request = await w.ask(GRANTS)
			expect((await getApprovalRequestUseCase(await w.person(w.eve), request.id)).approveRefusal).toContain('do not administer notes@prod')
			expect((await status(w.decide(request.id, w.eve))).status).toBe(403)
			// One who administers another application only, neither.
			expect((await w.people.putSchema(IAM_APP_SCHEMA, IAM_APP_ID)).status).toBe(200)
			await w.iam.grants.createGrant({ principalId: w.eve.id, app: IAM_APP_ID, roleKey: USER_ADMIN_ROLE, scopeType: 'app', scopeValue: 'other@prod' })
			expect((await status(w.decide(request.id, w.eve))).status).toBe(403)
			await w.nothingDone()
			// Without a role to give, the same person may.
			const bare = await createApprovalRequestUseCase(w.agent, { kind: 'setup', input: { ...SETUP([]), variables: [] } })
			expect((await w.decide(bare.id, w.eve)).state).toBe('executed')
		})

		test('IAM not saying what the approver administers is no permission', async () => {
			const w = await world()
			const request = await w.ask(GRANTS)
			const ada = await w.person(w.ada)
			if (ada.iamApprover === undefined) throw new Error('no approver')
			const silent = {
				...ada,
				iamApprover: consoleIamApprover({ fetch: () => Promise.reject(new Error('down')) }, ada.admission.request) ?? ada.iamApprover,
			}
			expect((await status(w.decide(request.id, w.ada, silent))).status).toBe(503)
			const shown = await getApprovalRequestUseCase(silent, request.id)
			expect(shown.approveRefusal).toContain('cannot reach IAM')
			expect(JSON.stringify(shown)).not.toContain('holds nothing at')
			await w.nothingDone()
		})

		test('an address IAM does not know is never told to the agent, warned of on the page, and stops it before anything is done', async () => {
			const w = await world()
			const unknown = [...GRANTS, { email: 'nobody@example.test', role: 'staff' }]
			const request = await w.ask(unknown)
			const own = JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))
			expect(own).not.toContain('IAM knows no')
			expect(own).not.toContain(w.cy.id)
			expect(JSON.stringify((await getApprovalRequestUseCase(await w.person(w.ada), request.id)).description)).toContain(
				'IAM knows no person with the address nobody@example.test',
			)
			const decided = await w.decide(request.id, w.ada)
			expect(decided.state).toBe('failed')
			expect(decided.error).toContain('nothing was done')
			expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain('IAM knows no')
			await w.nothingDone()
		})

		test('whoever may not approve it reads nothing of whom IAM knows, whatever they may do in Control', async () => {
			const w = await world()
			const everything = { ...w.agent, auth: { ...w.agent.auth, can: () => true } }
			const grants = [...GRANTS, { email: 'nobody@example.test', role: 'staff' }]
			const { id } = await createApprovalRequestUseCase(everything, { kind: 'setup', input: SETUP(grants) })
			for (const reader of [everything, await w.person(w.eve)]) {
				const shown = JSON.stringify(await getApprovalRequestUseCase(reader, id))
				for (const hidden of ['IAM knows no', 'holds nothing at', w.cy.id, 'notes.write']) expect(shown).not.toContain(hidden)
			}
		})

		test('what IAM holds of a person changed while the steps before ran gives nobody a role, and deploys nothing', async () => {
			const w = await world()
			const request = await w.ask(GRANTS)
			const ada = await w.person(w.ada)
			const registry = new Proxy(w.db.registry, {
				get: (target, name, receiver) =>
					name === 'createApp'
						? async (input: Parameters<typeof target.createApp>[0]) => {
							await w.iamAdmin.principals.update({ principalId: w.cy.id, disabled: true })
							return target.createApp(input)
						}
						: Reflect.get(target, name, receiver),
			})
			const decided = await w.decide(request.id, w.ada, { ...ada, repositories: { ...w.db, registry } })
			expect(decided.state).toBe('failed')
			expect(stepsSchema.parse(decided.result).steps).toEqual([
				{ step: 'register', outcome: 'done' },
				{ step: 'access', outcome: 'failed', set: [] },
				{ step: 'deploy', outcome: 'not-started' },
			])
			expect(await w.rolesAt(w.cy)).toEqual([])
			expect(w.state).toMatchObject({ queued: [], schemaWrites: [] })
			// A Control that cannot read the input tells the reason to nobody, whatever they may do in Control.
			const everything = { ...w.agent, auth: { ...w.agent.auth, can: () => true } }
			const reason = 'what IAM holds of the people'
			expect((await getApprovalRequestUseCase(ada, request.id)).error).toContain(reason)
			for (const reader of [everything, await w.person(w.eve)]) {
				expect((await getApprovalRequestUseCase(reader, request.id)).error).not.toContain(reason)
			}
			const row = await w.db.approvalRequests.get(request.id)
			if (row === null) throw new Error('no request')
			for (const unread of [{ ...row, input_json: '{}' }, { ...row, kind: 'later' }]) {
				expect((await toApprovalRequestDto(everything, unread)).error).not.toContain(reason)
			}
		})

		test('a role the person held when it was approved, and lost before it was given, is no role given', async () => {
			const w = await world()
			await w.iamSchema.apply({ app: APP, schema: schemaOf(['notes.read', 'notes.write']), signal: AbortSignal.timeout(5000) })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'staff' })
			const [held] = (await w.iam.grants.listGrants(w.cy.id)).filter(({ app }) => app === APP)
			if (held === undefined) throw new Error('no grant')
			const request = await w.ask([GRANTS[0] ?? null])
			const ada = await w.person(w.ada)
			const iamSchema: IamSchemaPort = {
				apply: async (input) => {
					await w.iamSchema.apply(input)
					await w.iamAdmin.grants.delete({ id: held.id })
				},
			}
			const decided = await w.decide(request.id, w.ada, { ...ada, iamSchema })
			expect(decided.state).toBe('failed')
			expect((await getApprovalRequestUseCase(ada, request.id)).error).toContain('no longer holds the role')
			expect(stepsSchema.parse(decided.result).steps[1]).toEqual({ step: 'access', outcome: 'failed', set: [] })
			expect(w.state.queued).toEqual([])
		})

		test('a person is found by the whole address alone, and an IAM that cannot look one up says nothing of the address', async () => {
			const w = await world()
			for (let index = 0; index < 60; index++) await w.people.person(`x${index}cy`)
			expect((await w.iamGrants.personByEmail('CY@example.test', APP))?.id).toBe(w.cy.id)
			for (const pattern of ['_y@example.test', '%@example.test', 'y@example.test']) expect(await w.iamGrants.personByEmail(pattern, APP)).toBeNull()
			// Two mailboxes that look alike: the second spelling is what normalizing the first one twice gives.
			const decomposed = await w.people.person('J\u030cx')
			const composed = await w.people.person('\u01f0x')
			expect((await w.iamGrants.personByEmail('J\u030cx@example.test', APP))?.id).toBe(decomposed.id)
			expect((await w.iamGrants.personByEmail('\u01f0x@example.test', APP))?.id).toBe(composed.id)
			// An IAM released before it refuses a procedure it does not know.
			const earlier = iamGrantsReader({
				...w.iamAdmin,
				grants: w.iamAdmin.grants,
				roles: w.iamAdmin.roles,
				principals: new Proxy(w.iamAdmin.principals, {
					get: (target, name, receiver) =>
						name === 'accounts'
							? () => Promise.reject(new RpcError({ type: 'not_found', message: 'unknown method', httpStatus: 404 }))
							: Reflect.get(target, name, receiver),
				}),
			})
			const asked = createApprovalRequestUseCase({ ...w.agent, iamGrants: earlier }, { kind: 'setup', input: SETUP(GRANTS) })
			const failure = await asked.then(() => null, (cause: unknown) => cause)
			expect(failure).toMatchObject({ message: 'unknown method' })
			expect(failure).not.toBeInstanceOf(ControlApiError)
		})

		test('of two people whose addresses look alike, a role goes to the one the request names', async () => {
			const w = await world()
			const named = await w.people.person('J\u030cx')
			const lookalike = await w.people.person('\u01f0x')
			const request = await w.ask([{ email: 'J\u030cx@example.test', role: 'staff' }])
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect((await w.rolesAt(named)).map(({ role }) => role)).toEqual(['staff'])
			expect(await w.rolesAt(lookalike)).toEqual([])
		})

		test('a held role whose end passed meanwhile is no role given', async () => {
			const w = await world()
			await w.iamSchema.apply({ app: APP, schema: schemaOf(['notes.read', 'notes.write']), signal: AbortSignal.timeout(5000) })
			const expiresAt = Math.floor(Date.now() / 1000) + 3600
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'staff', expiresAt })
			const request = await w.ask([{ email: 'cy@example.test', role: 'staff', expiresAt }])
			const ada = await w.person(w.ada)
			let clock: { mockRestore(): void } | null = null
			const iamSchema: IamSchemaPort = {
				apply: async (input) => {
					await w.iamSchema.apply(input)
					const passed = expiresAt * 1000
					clock = spyOn(Date, 'now').mockImplementation(() => passed)
				},
			}
			const decided = await w.decide(request.id, w.ada, { ...ada, iamSchema }).finally(() => clock?.mockRestore())
			expect(decided.state).toBe('failed')
			expect((await getApprovalRequestUseCase(ada, request.id)).error).toContain('would already have ended')
			expect(w.state.queued).toEqual([])
		})

		test("a change of the person's access, or of a role, since it was asked closes it with nothing done", async () => {
			const w = await world()
			const first = await w.ask(GRANTS)
			await w.iamAdmin.principals.update({ principalId: w.cy.id, disabled: true })
			expect((await w.decide(first.id, w.ada)).state).toBe('stale')
			const second = await w.ask(GRANTS)
			w.state.contract = STAFF("'notes.read', 'notes.write', 'notes.delete'")
			expect((await w.decide(second.id, w.ada)).state).toBe('stale')
			await w.nothingDone()
		})

		test('a role the commit does not declare, another scope, an ended or a repeated one is refused when it is asked', async () => {
			const w = await world()
			const refused: readonly (readonly [JsonValue, number])[] = [
				[[{ email: 'cy@example.test', role: 'admin' }], 409],
				[[{ email: 'cy@example.test', role: 'editor' }], 409],
				[[{ email: 'cy@example.test', role: 'staff', scope: { type: 'workspace', value: 'ws-1' } }], 409],
				[[{ email: 'cy@example.test', role: 'staff', expiresAt: 1 }], 400],
				[[{ email: 'cy@example.test', role: 'staff' }, { email: 'CY@example.test', role: 'staff' }], 400],
				[[{ email: 'cy', role: 'staff' }], 400],
				[[{ email: 'cy@example.test', role: 'staff', expiresAt: 2_147_483_648 }], 400],
			]
			for (const [grants, expected] of refused) expect({ grants, status: (await status(w.ask(grants))).status }).toEqual({ grants, status: expected })
			expect(
				(await status(createApprovalRequestUseCase(w.agent, { kind: 'setup', input: { application: SETUP([]).application, grants: GRANTS } }))).status,
			).toBe(400)
			expect(await w.db.approvalRequests.listPending(100)).toEqual([])
		})

		test('an environment that refuses a role to agents, or whose grants wait for a second administrator, refuses the whole', async () => {
			for (
				const [policy, expected, names] of [
					[{ ...PERMISSIVE_POLICY, 'agent-grants': 'refuse' }, 403, 'agent-grants'],
					[{ ...STRICT_POLICY, grants: 'person' }, 409, 'grants: person'],
				] satisfies readonly (readonly [ApprovalPolicy, number, string])[]
			) {
				const w = await world()
				await w.keepProtection(policy)
				const refused = await status(w.ask(GRANTS))
				expect(refused.status).toBe(expected)
				expect(refused.message).toContain(names)
				await closing?.()
				closing = null
			}
		})

		/** What an application of the name leaves in IAM once it is deleted: the grants, whatever became of its schema. */
		async function earlierHolder(w: Awaited<ReturnType<typeof world>>, who: Person, roleKey = 'staff', expiresAt?: number): Promise<void> {
			await w.iam.grants.createGrant({ principalId: who.id, app: APP, roleKey, ...(expiresAt === undefined ? {} : { expiresAt }) })
		}

		test('the page names who holds a role again from an earlier application, and one who appears since closes the request', async () => {
			const w = await world()
			await earlierHolder(w, w.eve)
			await earlierHolder(w, w.cy, 'retired')
			const zoe = await w.people.person('zoe')
			await earlierHolder(w, zoe, 'staff', 1)
			const request = await w.ask([])
			const shown = JSON.stringify((await getApprovalRequestUseCase(await w.person(w.ada), request.id)).description)
			expect(shown).toContain('eve@example.test: staff, from an earlier application of this name')
			// Neither a role the commit no longer declares, nor one that ended, reaches anybody.
			for (const unreached of ['cy@example.test', 'zoe@example.test']) expect(shown).not.toContain(unreached)
			expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain('eve@example.test')

			await earlierHolder(w, w.cy)
			expect((await w.decide(request.id, w.ada)).state).toBe('stale')
			expect(await w.db.registry.getApp('notes')).toBeNull()
			const again = await w.ask([])
			expect((await w.decide(again.id, w.ada)).state).toBe('executed')
		})

		test('a role held again that lets its holder give others says so, though the request gives none', async () => {
			const w = await world()
			await earlierHolder(w, w.cy, 'owner')
			const request = await w.ask([])
			const shown = await getApprovalRequestUseCase(await w.person(w.ada), request.id)
			expect(shown.description.steps?.flatMap(({ facts }) => facts)).toContainEqual({
				label: 'Role owner may give others',
				value: {
					text: 'editor, in a workspace (may notes.read, notes.write); owner, in a workspace (may notes.delete, notes.read, notes.write)',
					agent: true,
				},
			})
		})

		test('one who does not administer the application in IAM neither confirms a role given back nor reads to whom', async () => {
			const w = await world()
			await earlierHolder(w, w.cy)
			const request = await w.ask([])
			const shown = await getApprovalRequestUseCase(await w.person(w.eve), request.id)
			expect(shown.approveRefusal).toContain('their roles again')
			expect(JSON.stringify(shown)).not.toContain('cy@example.test')
			expect((await status(w.decide(request.id, w.eve))).status).toBe(403)
			expect(await w.db.registry.getApp('notes')).toBeNull()
		})

		test('a named policy an earlier application left counts as a role does: the page says what it gives and who holds it', async () => {
			const w = await world()
			await w.iamSchema.apply({ app: APP, schema: schemaOf(['notes.read']), signal: AbortSignal.timeout(5000) })
			await w.iamAdmin.policies.create({ app: APP, policy: { key: 'ops', name: 'Ops', permissions: ['notes.read'] } })
			await earlierHolder(w, w.cy, 'ops')
			const request = await w.ask([])
			const shown = JSON.stringify((await getApprovalRequestUseCase(await w.person(w.ada), request.id)).description)
			for (const part of ['cy@example.test: ops, from an earlier application', 'Policy ops may', 'notes.read']) expect(shown).toContain(part)
			expect((await status(w.decide(request.id, w.eve))).status).toBe(403)
		})

		test('an agent that may carry out a setup itself does not read whether anybody holds a role from before', async () => {
			const descriptions: string[] = []
			for (const held of [false, true]) {
				const w = await world()
				if (held) await earlierHolder(w, w.cy)
				const request = await w.ask([])
				const own = await getApprovalRequestUseCase({ ...w.agent, auth: (await w.person(w.eve)).auth }, request.id)
				descriptions.push(JSON.stringify(own.description).replaceAll(request.id, 'request'))
				await closing?.()
				closing = null
			}
			expect(descriptions[1]).toBe(descriptions[0])
			expect(descriptions[0]).not.toContain('nobody holds a role')
		})

		test('more earlier grants than IAM answers are warned of, and approved they do nothing', async () => {
			const w = await world()
			const iamGrants = { ...w.iamGrants, grantsAt: () => Promise.resolve({ items: [], more: true }) }
			const request = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, { kind: 'setup', input: SETUP([]) })
			const ada = { ...await w.person(w.ada), iamGrants }
			expect(JSON.stringify((await getApprovalRequestUseCase(ada, request.id)).description)).toContain('more grants in IAM than one request can show')
			expect((await w.decide(request.id, w.ada, ada)).state).toBe('failed')
			await w.nothingDone()
		})

		test('an execution cut off after the first grant is settled by what IAM holds, and gives nothing more', async () => {
			const w = await world()
			const request = await w.ask(GRANTS)
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			let made = 0
			const cut: ApprovalRequestContext = {
				...ada,
				iamApprover: {
					...iamApprover,
					createGrant: (input) => made++ === 0 ? iamApprover.createGrant(input) : Promise.reject(new Error('IAM went away')),
				},
			}
			expect((await w.decide(request.id, w.ada, cut)).state).toBe('unknown')
			await sweepApprovalRequests({
				repositories: w.db,
				lock: w.locks,
				iamGrants: w.iamGrants,
				provider: w.provider,
				now: () => Math.floor(Date.now() / 1000) + 3600,
			})
			const row = await w.db.approvalRequests.get(request.id)
			expect(row?.state).toBe('failed')
			expect(stepsSchema.parse(JSON.parse(row?.result_json ?? 'null')).steps).toEqual([
				{ step: 'register', outcome: 'done' },
				{ step: 'access', outcome: 'failed', set: ['Cy@Example.test staff'] },
				{ step: 'deploy', outcome: 'not-started' },
			])
			expect(await w.rolesAt(w.cy)).toHaveLength(1)
			expect(w.state.queued).toEqual([])
		})

		test('an execution cut off before it gave a role never claims one an earlier application of the name left', async () => {
			const w = await world()
			await w.iamSchema.apply({
				app: APP,
				schema: schemaOf(['notes.read']),
				signal: AbortSignal.timeout(5000),
			})
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'staff' })
			const request = await w.ask(GRANTS)
			const ada = await w.person(w.ada)
			const registry = new Proxy(w.db.registry, {
				get: (target, name, receiver) =>
					name === 'recordAppEnvIamDigest' ? () => Promise.reject(new Error('Control went away')) : Reflect.get(target, name, receiver),
			})
			expect((await w.decide(request.id, w.ada, { ...ada, repositories: { ...w.db, registry } })).state).toBe('unknown')
			await sweepApprovalRequests({
				repositories: w.db,
				lock: w.locks,
				iamGrants: w.iamGrants,
				provider: w.provider,
				now: () => Math.floor(Date.now() / 1000) + 3600,
			})
			const row = await w.db.approvalRequests.get(request.id)
			expect(stepsSchema.parse(JSON.parse(row?.result_json ?? 'null')).steps).toEqual([
				{ step: 'register', outcome: 'done' },
				{ step: 'access', outcome: 'failed', set: [] },
				{ step: 'deploy', outcome: 'not-started' },
			])
		})

		test('a schema IAM took from elsewhere since the roles were given is written over before the first version serves', async () => {
			const w = await world()
			await w.decide((await w.ask(GRANTS)).id, w.ada)
			await w.iamSchema.apply({
				app: APP,
				schema: schemaOf(['notes.read', 'notes.write', 'notes.delete']),
				signal: AbortSignal.timeout(5000),
			})
			expect((await w.deploy(w.state.queued[0] ?? ''))?.status).toBe('succeeded')
			expect(w.state.schemaWrites.slice(2)).toEqual([['notes.read', 'notes.write'], ['notes.read', 'notes.write']])
			expect(w.state.writesBeforeDeploy).toBe(3)
		})

		test('a first version with narrower roles than the ones people were given reaches IAM before it serves', async () => {
			const w = await world()
			await w.decide((await w.ask(GRANTS)).id, w.ada)
			w.state.contract = STAFF("'notes.read'")
			const runId = w.state.queued[0] ?? ''
			// The commit reads otherwise than approved, so it waits again, and its approval is the ordinary one.
			const parked = await w.deploy(runId)
			expect(parked?.status).toBe('awaiting_approval')
			expect(w.state.schemaWrites).toEqual([['notes.read', 'notes.write']])
			await w.approveRun(runId)
			expect((await w.deploy(runId))?.status).toBe('succeeded')
			// Once before the version is published, when nothing had run yet, and once with every deploy.
			expect(w.state.schemaWrites.slice(1)).toEqual([['notes.read'], ['notes.read']])
			expect(w.state.writesBeforeDeploy).toBe(2)
		})
	})
}
