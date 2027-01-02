// People of an application environment as one request (ADR-0083 §8, `kinds/people.ts`), end to end through IAM's own app
// in process. Mostly the refusals: who may not confirm it, what is never told to the agent, and what stops it with
// nothing done. Both halves of `iamAndControl`.

import type { AuthContext } from '@fabrika/auth'
import { type ContractArtifact, permits } from '@fabrika/auth-core'
import { type ApprovalPolicy, CONTROL_ACTIONS, STRICT_POLICY } from '@fabrika/control-contract'
import { IAM_APP_ID, IAM_APP_SCHEMA, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { PEOPLE_SCHEMA } from '../../../iam/src/__tests__/helpers/app-people'
import { adminTokenFor, CONSOLE_APP } from '../../../iam/src/__tests__/helpers/harness'
import { APP, membershipFixture, ORIGIN as IAM_ORIGIN, type Person } from '../../../iam/src/__tests__/helpers/membership'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { consoleIamApprover, iamGrantsReader } from '../approval/requests/iam'
import { peopleKind } from '../approval/requests/kinds/people'
import { appScope } from '../iam'
import { iamProvisioningClient } from '../iam-provisioning'
import { iamAndControl, iamTransport, PROVISIONING_KEY } from './helpers/iam-and-control'
import { fixtureProtect } from './helpers/lock'
import { hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'

if (!hasPostgres) console.warn(`approval-request-people.test.ts Postgres half ${skipReason}`)

const CONSOLE = 'https://console.example.test'
/** As `PEOPLE_SCHEMA` gives the roles to IAM: `staff` application-wide, `editor` in a workspace. */
const CONTRACT: ContractArtifact = {
	...notesArtifact,
	roles: {
		...notesArtifact.roles,
		staff: { grants: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'], member: null },
		support: { grants: ['notes.read', 'notes.admin'], member: null },
		manager: {
			grants: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'],
			member: { scope: 'workspace', assignableBy: ['owner'] },
		},
	},
}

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
const WS = (value: string) => ({ type: 'workspace', value })

for (const backend of iamAndControl) {
	describe.skipIf(backend.skip)(`people of an application as one request (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		afterEach(async () => {
			await closing?.()
			closing = null
		})

		async function world(policy: ApprovalPolicy = STRICT_POLICY, protectedEnv = true) {
			const now = () => Math.floor(Date.now() / 1000)
			const opened = await backend.open(now, 'request_people')
			closing = opened.close
			const { control: db, locks, iam } = opened
			const transport = iamTransport(iam)
			const fixture = await membershipFixture(iam)
			expect((await fixture.putSchema(PEOPLE_SCHEMA)).status).toBe(200)
			expect((await fixture.putSchema(IAM_APP_SCHEMA, IAM_APP_ID)).status).toBe(200)
			await iam.handoff.setReturnOrigins(CONSOLE_APP, [CONSOLE])
			const ada = await fixture.person('ada')
			await iam.grants.createGrant({ principalId: ada.id, roleKey: 'admin' })
			/** Administers the people of this application, and nothing of the installation (ADR-0058). */
			const uma = await fixture.person('uma')
			await iam.grants.createGrant({ principalId: uma.id, app: IAM_APP_ID, roleKey: USER_ADMIN_ROLE, scopeType: 'app', scopeValue: APP })
			const eve = await fixture.person('eve')
			const cy = await fixture.person('cy')
			const provisioning = iamProvisioningClient({
				origin: IAM_ORIGIN,
				provisioningKey: PROVISIONING_KEY,
				fetch: (input, init) => transport.fetch(new Request(input, init)),
			})
			const iamGrants = iamGrantsReader(provisioning)

			await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
			await db.registry.upsertAppEnv(providerEnvironment('notes', 'prod'))
			const publish = (contract: ContractArtifact) =>
				opened.controlDb.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?')
					.bind(crypto.randomUUID(), JSON.stringify({ version: 1, contract, migrations: [], checker: '0.9.0' }), 'notes', 'prod').run()
			await publish(CONTRACT)
			if (protectedEnv) await fixtureProtect(db.registry, locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy(policy))

			const shared = { repositories: db, reservedHosts: [], provider: fakeControlProvider, lock: locks, consoleOrigin: CONSOLE, iamGrants, now }
			const authOf = (id: string, action: string, scope: ReturnType<typeof appScope> | null): AuthContext => ({
				ok: true,
				principal: { id, type: 'user', label: `${id} label` },
				can: (asked, at) => permits([{ action, scope, source: 'grant' }], asked, at),
				scopedTo: () => null,
				audit: () => Promise.resolve(),
			})
			async function person(who: Person): Promise<ApprovalRequestContext> {
				const token = await adminTokenFor(iam, who.id, { issuer: IAM_ORIGIN })
				const request = new Request(`${CONSOLE}/api/rpc`, { method: 'POST', headers: { 'X-Fabrika-Token': token, 'Sec-Fetch-Site': 'same-origin' } })
				const iamApprover = consoleIamApprover(transport, request)
				return { ...shared, auth: authOf(who.id, '*', null), admission: { request }, ...(iamApprover === null ? {} : { iamApprover }) }
			}
			/** The agent of `ada`, which may only ask. */
			const agent: ApprovalRequestContext = {
				...shared,
				auth: {
					...authOf(ada.id, CONTROL_ACTIONS.ACCESS_REQUEST, appScope('notes')),
					oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'g', tokenId: 't' },
				},
				admission: { request: new Request(`${CONSOLE}/api/rpc`, { method: 'POST', headers: { Authorization: 'Bearer mcp-token' } }) },
			}
			const ask = (changes: Record<string, JsonValue>) =>
				createApprovalRequestUseCase(agent, { kind: 'people', input: { appId: 'notes', env: 'prod', ...changes } })
			async function decide(id: string, who: Person, context?: ApprovalRequestContext) {
				const { inputDigest } = await getApprovalRequestUseCase(await person(ada), id)
				return decideApprovalRequestUseCase(context ?? await person(who), { id, decision: 'approve', inputDigest })
			}
			const shownTo = async (who: Person, id: string) => getApprovalRequestUseCase(await person(who), id)
			const rolesOf = async (who: Pick<Person, 'id'>) =>
				(await iam.grants.listGrants(who.id)).filter(({ app }) => app === APP)
					.map(({ role_key, scope_value }) => scope_value === null ? role_key : `${role_key} in ${scope_value}`).sort()
			const give = (who: Pick<Person, 'id'>, roleKey: string, workspace?: string, expiresAt?: number) =>
				iam.grants.createGrant({
					principalId: who.id,
					app: APP,
					roleKey,
					...(workspace === undefined ? {} : { scopeType: 'workspace', scopeValue: workspace }),
					...(expiresAt === undefined ? {} : { expiresAt }),
				})
			/** One grant of several places (ADR-0085). */
			const giveIn = (who: Pick<Person, 'id'>, roleKey: string, scopeValues: string[]) =>
				provisioning.grants.create({ principalId: who.id, app: APP, roleKey, scopeType: 'workspace', scopeValues })
			const byEmail = (email: string) => iamGrants.personByEmail(email, APP)
			const sweep = () => sweepApprovalRequests({ repositories: db, lock: locks, iamGrants, provider: fakeControlProvider, now: () => now() + 3600 })
			return { db, iam, fixture, ada, uma, eve, cy, agent, person, publish, ask, decide, shownTo, rolesOf, give, giveIn, byEmail, sweep }
		}

		test('one confirmation invites, changes accounts, and gives, changes and takes away roles, as the approver', async () => {
			const w = await world()
			const dan = await w.fixture.person('dan')
			await w.give(w.cy, 'editor', 'ws-1')
			await w.give(w.cy, 'support')
			await w.give(dan, 'staff')
			await w.iam.principals.disablePrincipal(dan.id)
			const request = await w.ask({
				invite: [{ email: 'New@example.test', affiliation: 'internal' }],
				accounts: [{ email: 'dan@example.test', to: 'enabled' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				change: [{ email: 'cy@example.test', role: 'editor', scope: WS('ws-1'), to: { role: 'manager', scope: WS('ws-2') } }],
				remove: [{ email: 'cy@example.test', role: 'support' }],
			})
			expect(await w.byEmail('new@example.test')).toBeNull()
			expect(await w.rolesOf(w.cy)).toEqual(['editor in ws-1', 'support'])

			const { description } = await w.shownTo(w.ada, request.id)
			const shown = JSON.stringify(description)
			for (
				const part of [
					'New@example.test: a person of the organization',
					'dan@example.test: staff at notes@prod',
					'new@example.test: role staff, application-wide, without an end',
					'from role editor, in workspace ws-1, to role manager, in workspace ws-2, without an end',
					'cy@example.test: role support, application-wide',
					'notes.admin',
				]
			) expect(shown).toContain(part)
			expect(description.steps?.flatMap(({ warnings }) => warnings ?? [])).toEqual([])

			const decided = await w.decide(request.id, w.ada)
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			const invited = await w.byEmail('new@example.test')
			expect(invited).toMatchObject({ external: false, grants: [{ roleKey: 'staff', grantedBy: w.ada.id }] })
			expect((await w.byEmail('dan@example.test'))?.disabled).toBe(false)
			expect(await w.rolesOf(w.cy)).toEqual(['manager in ws-2'])
			const audited = (await w.iam.audit.listAuditEvents({ limit: 200 })).filter(({ metadata }) => metadata?.includes(request.id) === true)
			expect(audited.map(({ action }) => action).sort()).toEqual([
				'iam.grant.create',
				'iam.grant.revoke',
				'iam.grant.update',
				'iam.principal.enable',
				'iam.principal.invite',
			])
			for (const { principal_id } of audited) expect(principal_id).toBe(w.ada.id)
		})

		test('everything a person holds here is taken away by one entry, and nothing of another application', async () => {
			const w = await world()
			await w.give(w.cy, 'staff')
			await w.giveIn(w.cy, 'editor', ['ws-1', 'ws-2'])
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: 'vozka', roleKey: 'admin' })
			const request = await w.ask({ remove: [{ email: 'cy@example.test' }] })
			expect(JSON.stringify((await w.shownTo(w.ada, request.id)).description)).toContain('editor in workspace ws-1, ws-2')
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect((await w.iam.grants.listGrants(w.cy.id)).map(({ app }) => app)).toEqual(['vozka'])
		})

		test('the agent cannot confirm its own request, and one who administers nothing in IAM does not even see it', async () => {
			const w = await world()
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			expect((await status(w.decide(request.id, w.ada, w.agent))).status).toBe(403)
			expect((await status(w.shownTo(w.eve, request.id))).status).toBe(404)
			expect((await status(w.decide(request.id, w.eve))).status).toBe(404)
			expect(await w.rolesOf(w.cy)).toEqual([])
		})

		test('an administrator of the application gives no role that holds more than they do, and may once they hold it', async () => {
			const w = await world()
			await w.give(w.uma, 'support')
			const wider = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			const shown = await w.shownTo(w.uma, wider.id)
			expect(shown.approveRefusal).toContain('notes.share, notes.write')
			expect((await status(w.decide(wider.id, w.uma))).status).toBe(403)
			expect(await w.rolesOf(w.cy)).toEqual([])
			// What they hold they give, and no wider by a change.
			await w.give(w.cy, 'support')
			const change = await w.ask({ change: [{ email: 'cy@example.test', role: 'support', to: { role: 'staff' } }] })
			expect((await status(w.decide(change.id, w.uma))).status).toBe(403)
			expect((await w.decide((await w.ask({ give: [{ email: 'eve@example.test', role: 'support' }] })).id, w.uma)).state).toBe('executed')
			await w.give(w.uma, 'staff')
			expect((await w.decide(wider.id, w.ada)).state).toBe('stale')
			expect((await w.decide(change.id, w.uma)).state).toBe('executed')
			expect(await w.rolesOf(w.cy)).toEqual(['staff'])
		})

		test('a role held in one place is not enough to give it in another, nor to lengthen one; ending one sooner and taking it away are free', async () => {
			const w = await world()
			const end = Math.floor(Date.now() / 1000) + 86_400
			await w.give(w.uma, 'editor', 'ws-1')
			await w.give(w.cy, 'editor', 'ws-2', end)
			const held = { email: 'cy@example.test', role: 'editor', scope: WS('ws-2') }
			const refused: readonly Record<string, JsonValue>[] = [
				{ give: [{ email: 'eve@example.test', role: 'editor', scope: WS('ws-3') }] },
				{ change: [{ ...held, to: { role: 'editor', scope: WS('ws-2') } }] },
				{ change: [{ ...held, to: { role: 'editor', scope: WS('ws-2'), expiresAt: end + 1 } }] },
				{ change: [{ ...held, to: { role: 'editor', scope: WS('ws-3'), expiresAt: end } }] },
			]
			for (const changes of refused) expect((await status(w.decide((await w.ask(changes)).id, w.uma))).status).toBe(403)
			const given = await w.ask({ give: [{ email: 'eve@example.test', role: 'editor', scope: WS('ws-1') }] })
			expect((await w.decide(given.id, w.uma)).state).toBe('executed')
			const sooner = await w.ask({ change: [{ ...held, to: { role: 'editor', scope: WS('ws-2'), expiresAt: end - 60 } }] })
			expect((await w.decide(sooner.id, w.uma)).state).toBe('executed')
			expect((await w.decide((await w.ask({ remove: [held] })).id, w.uma)).state).toBe('executed')
			expect(await w.rolesOf(w.cy)).toEqual([])
		})

		test('only an administrator of the installation changes an account, and the page names what the person gets back everywhere', async () => {
			const w = await world()
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: 'vozka', roleKey: 'admin' })
			await w.iam.principals.disablePrincipal(w.cy.id)
			for (const to of ['enabled', 'disabled', 'internal']) {
				const request = await w.ask({ accounts: [{ email: 'cy@example.test', to }] })
				const shown = await w.shownTo(w.uma, request.id)
				expect(shown.approveRefusal).toContain('only an administrator of the installation')
				expect(JSON.stringify(shown)).not.toContain('at vozka')
				expect((await status(w.decide(request.id, w.uma))).status).toBe(403)
			}
			const request = await w.ask({ accounts: [{ email: 'cy@example.test', to: 'enabled' }] })
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('admin at vozka')
			// A grant elsewhere is part of what was approved.
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: 'other@prod', roleKey: 'admin' })
			expect((await w.decide(request.id, w.ada)).state).toBe('stale')
			expect((await w.byEmail('cy@example.test'))?.disabled).toBe(true)
		})

		test('a person from outside becomes internal and gets a role in one request; without that, the role stops it', async () => {
			const w = await world()
			const partner = await w.fixture.external('pat')
			const give = [{ email: 'pat@partner.test', role: 'staff' }]
			const alone = await w.ask({ give })
			expect(JSON.stringify(await w.shownTo(w.ada, alone.id))).toContain('from outside the organization, and the application does not declare staff')
			expect((await w.decide(alone.id, w.ada)).state).toBe('failed')
			expect(await w.rolesOf(partner)).toEqual([])
			const both = await w.ask({ accounts: [{ email: 'pat@partner.test', to: 'internal' }], give })
			expect((await w.decide(both.id, w.ada)).state).toBe('executed')
			expect(await w.rolesOf(partner)).toEqual(['staff'])
			const outsider = await w.ask({
				invite: [{ email: 'x@partner.test', affiliation: 'external' }],
				give: [{ email: 'x@partner.test', role: 'staff' }],
			})
			expect((await w.decide(outsider.id, w.ada)).state).toBe('failed')
			expect(await w.byEmail('x@partner.test')).toBeNull()
		})

		test('the agent is never told whom IAM knows or what they hold, before the decision or after it failed', async () => {
			const w = await world()
			await w.give(w.cy, 'staff')
			const request = await w.ask({
				give: [{ email: 'nobody@example.test', role: 'staff' }],
				remove: [{ email: 'cy@example.test' }],
			})
			const hidden = async () => {
				const own = JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))
				for (const part of ['IAM knows no', w.cy.id, 'Taken away', 'In IAM', 'notes.write']) expect(own).not.toContain(part)
			}
			await hidden()
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('IAM knows no person with the address nobody@example.test')
			const decided = await w.decide(request.id, w.ada)
			expect(decided).toMatchObject({ state: 'failed' })
			expect(decided.error).toContain('nothing was done')
			await hidden()
			expect(await w.rolesOf(w.cy)).toEqual(['staff'])
		})

		test('an invited address IAM knows already is not invited again and its account stays; one that appears since closes the request', async () => {
			const w = await world()
			const known = await w.ask({ invite: [{ email: 'cy@example.test', affiliation: 'external' }], give: [{ email: 'cy@example.test', role: 'staff' }] })
			expect(JSON.stringify(await w.shownTo(w.ada, known.id))).toContain('nobody is invited')
			expect((await w.decide(known.id, w.ada)).state).toBe('executed')
			expect(await w.byEmail('cy@example.test')).toMatchObject({ external: false })
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
			})
			const late = await w.fixture.person('new')
			expect((await w.decide(request.id, w.ada)).state).toBe('stale')
			expect(await w.rolesOf(late)).toEqual([])
		})

		test('a role, a grant or a mode that changed since it was asked executes nothing', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			const change = { change: [{ email: 'cy@example.test', role: 'support', to: { role: 'staff' } }] }
			const byGrant = await w.ask(change)
			await w.give(w.cy, 'editor', 'ws-1')
			expect((await w.decide(byGrant.id, w.ada)).state).toBe('stale')
			const byRole = await w.ask(change)
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, staff: { grants: ['notes.read'], member: null } } })
			expect((await w.decide(byRole.id, w.ada)).state).toBe('stale')
			const expired = await w.ask(change)
			const later = { ...await w.person(w.ada), now: () => Math.floor(Date.now() / 1000) + 25 * 3600 }
			expect((await status(w.decide(expired.id, w.ada, later))).status).toBe(410)
			const { inputDigest } = await w.shownTo(w.ada, byRole.id)
			expect(
				(await status(decideApprovalRequestUseCase(await w.person(w.ada), { id: expired.id, decision: 'approve', inputDigest: `${inputDigest}0` })))
					.status,
			).toBe(409)
			expect(await w.rolesOf(w.cy)).toEqual(['editor in ws-1', 'support'])
		})

		test('a grant of several places is changed or taken away only whole', async () => {
			const w = await world()
			await w.giveIn(w.cy, 'editor', ['ws-1', 'ws-2'])
			const one = { email: 'cy@example.test', role: 'editor', scope: WS('ws-1') }
			const partial: readonly Record<string, JsonValue>[] = [{ remove: [one] }, { change: [{ ...one, to: { role: 'manager', scope: WS('ws-1') } }] }]
			for (const changes of partial) {
				const request = await w.ask(changes)
				expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('as one grant')
				expect((await w.decide(request.id, w.ada)).state).toBe('failed')
			}
			expect(await w.rolesOf(w.cy)).toEqual(['editor in ws-1', 'editor in ws-2'])
		})

		test('a request that contradicts itself, names no declared role or nobody is refused when it is asked', async () => {
			const w = await world()
			const cy = { email: 'cy@example.test', role: 'staff' }
			const refused: readonly Record<string, JsonValue>[] = [
				{},
				{ give: [] },
				{ give: [{ email: 'cy@example.test', role: 'admin' }] },
				{ give: [{ email: 'cy@example.test', role: 'editor' }] },
				{ give: [{ ...cy, scope: WS('ws-1') }] },
				{ give: [{ ...cy, expiresAt: 1 }] },
				{ give: [cy, { ...cy, email: 'CY@example.test' }] },
				{ give: [cy], remove: [cy] },
				{ give: [cy], remove: [{ email: 'CY@example.test' }] },
				{ change: [{ email: 'cy@example.test', role: 'support', to: { role: 'staff' } }], give: [cy] },
				{ change: [{ ...cy, to: { role: 'admin' } }] },
				{ remove: [{ email: 'cy@example.test', scope: WS('ws-1') }] },
				{ accounts: [{ email: 'cy@example.test', to: 'enabled' }, { email: 'cy@example.test', to: 'disabled' }] },
				{ accounts: [{ email: 'cy@example.test', to: 'erased' }] },
				// A misspelled key would ask for more than was meant: everything removed, a role without an end.
				{ remove: [{ email: 'cy@example.test', rol: 'staff' }] },
				{ give: [{ ...cy, expiresat: 1_900_000_000 }] },
			]
			for (const changes of refused) expect({ changes, status: (await status(w.ask(changes))).status }).toEqual({ changes, status: 400 })
			expect(await w.db.approvalRequests.listPending(100)).toEqual([])
		})

		test('an environment that refuses roles to agents, or whose grants wait for a second administrator, refuses it', async () => {
			const give = { give: [{ email: 'cy@example.test', role: 'staff' }] }
			const refusing = await world({ ...STRICT_POLICY, 'agent-grants': 'refuse' })
			expect((await status(refusing.ask(give))).status).toBe(403)
			await closing?.()
			const waiting = await world({ ...STRICT_POLICY, grants: 'person' })
			expect(await status(waiting.ask(give))).toMatchObject({ status: 409 })
			// An invitation gives nothing at the environment, so nothing of it waits there.
			expect((await status(waiting.ask({ invite: [{ email: 'new@example.test', affiliation: 'internal' }] }))).status).toBe(200)
		})

		test('it waits for a person where nothing else does: an unprotected environment, and agent-grants off', async () => {
			for (const [policy, protectedEnv] of [[STRICT_POLICY, false], [{ ...STRICT_POLICY, 'agent-grants': 'off' }, true]] as const) {
				const w = await world(policy, protectedEnv)
				const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
				expect(request.state).toBe('pending')
				expect(await w.rolesOf(w.cy)).toEqual([])
				await closing?.()
				closing = null
			}
		})

		test('a failure in the middle stops the rest, says what was done, and a second approval runs nothing again', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			const request = await w.ask({
				give: [{ email: 'cy@example.test', role: 'staff' }, { email: 'eve@example.test', role: 'staff' }],
				remove: [{ email: 'cy@example.test', role: 'support' }],
			})
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			let made = 0
			const cut = {
				...ada,
				iamApprover: {
					...iamApprover,
					createGrant: (input: Parameters<typeof iamApprover.createGrant>[0]) =>
						made++ === 0 ? iamApprover.createGrant(input) : Promise.reject(new Error('IAM went away')),
				},
			}
			expect((await w.decide(request.id, w.ada, cut)).state).toBe('unknown')
			await w.sweep()
			const row = await w.db.approvalRequests.get(request.id)
			expect(row?.state).toBe('failed')
			expect(stepsSchema.parse(JSON.parse(row?.result_json ?? 'null')).steps).toEqual([
				{ step: 'give', outcome: 'failed', set: ['cy@example.test staff'] },
				{ step: 'remove', outcome: 'not-started' },
			])
			await w.decide(request.id, w.ada)
			expect(await w.rolesOf(w.cy)).toEqual(['staff', 'support'])
			expect(await w.rolesOf(w.eve)).toEqual([])
		})

		test('an execution cut off after everything was done is settled as done', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			await w.give(w.eve, 'support')
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				accounts: [{ email: 'eve@example.test', to: 'disabled' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				change: [{ email: 'cy@example.test', role: 'support', to: { role: 'staff' } }],
				remove: [{ email: 'eve@example.test', role: 'support' }],
			})
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const cut = {
				...ada,
				iamApprover: {
					...iamApprover,
					deleteGrant: async (input: Parameters<typeof iamApprover.deleteGrant>[0]) => {
						await iamApprover.deleteGrant(input)
						throw new Error('the answer was lost')
					},
				},
			}
			expect((await w.decide(request.id, w.ada, cut)).state).toBe('unknown')
			await w.sweep()
			expect((await w.db.approvalRequests.get(request.id))?.state).toBe('executed')
		})

		test('IAM not saying what the approver administers or holds is no permission', async () => {
			const w = await world()
			await w.give(w.uma, 'staff')
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			const uma = await w.person(w.uma)
			const silent = {
				...uma,
				iamApprover: consoleIamApprover({ fetch: () => Promise.reject(new Error('down')) }, uma.admission.request) ?? undefined,
			}
			if (silent.iamApprover === undefined) throw new Error('no approver')
			expect((await status(w.decide(request.id, w.uma, { ...silent, iamApprover: silent.iamApprover }))).status).toBe(503)
			expect(await w.rolesOf(w.cy)).toEqual([])
		})
	})
}

test('the page warns when an account change makes a person an administrator of the whole installation', () => {
	const warningsOf = (to: string, person: { disabled: boolean; external: boolean; bootstrap: boolean }): string => {
		const read = peopleKind.action({ appId: 'notes', env: 'prod', accounts: [{ email: 'boss@example.test', to }] })
		if (!read.ok) throw new Error(read.error)
		const { bootstrap, ...rest } = person
		const before = {
			people: [{ mailbox: 'boss@example.test', person: { id: 'p', label: 'boss', grants: [], account: { elsewhere: [], bootstrap }, ...rest } }],
			roles: [],
		}
		return JSON.stringify(read.action.describe(JSON.stringify(before), true, null).steps?.[0]?.warnings ?? [])
	}
	expect(warningsOf('internal', { disabled: false, external: true, bootstrap: true })).toContain('becomes an administrator of the whole installation')
	expect(warningsOf('enabled', { disabled: true, external: false, bootstrap: true })).toContain('becomes an administrator of the whole installation')
	expect(warningsOf('enabled', { disabled: true, external: true, bootstrap: true })).toContain('once they are internal too')
	expect(warningsOf('internal', { disabled: false, external: true, bootstrap: false })).toBe('[]')
	expect(warningsOf('disabled', { disabled: false, external: false, bootstrap: true })).toBe('[]')
})
