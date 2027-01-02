// People of an application environment as one request (ADR-0083 §8, `kinds/people.ts`), end to end through IAM's own app
// in process. Mostly the refusals: who may not confirm it, what is never told to the agent, and what stops it with
// nothing done. Both halves of `iamAndControl`.

import { RpcError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { type ContractArtifact, permits, type RoleArtifact } from '@fabrika/auth-core'
import { type ApprovalPolicy, CONTROL_ACTIONS, STRICT_POLICY } from '@fabrika/control-contract'
import { IAM_APP_ID, IAM_APP_SCHEMA, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { PEOPLE_SCHEMA } from '../../../iam/src/__tests__/helpers/app-people'
import { adminTokenFor, CONSOLE_APP } from '../../../iam/src/__tests__/helpers/harness'
import {
	APP,
	CapturingEmail,
	membershipFixture,
	ONBOARDING_SCHEMA,
	ORIGIN as IAM_ORIGIN,
	type Person,
} from '../../../iam/src/__tests__/helpers/membership'
import type { Env } from '../../../iam/src/env'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import {
	consoleIamApprover,
	type IamAccount,
	type IamAppAccess,
	type IamAppRole,
	type IamGrantsReader,
	iamGrantsReader,
	IamUnreachableError,
} from '../approval/requests/iam'
import { appScope } from '../iam'
import { iamProvisioningClient } from '../iam-provisioning'
import { iamAndControl, iamTransport, PROVISIONING_KEY } from './helpers/iam-and-control'
import { fixtureProtect } from './helpers/lock'
import { hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'

if (!hasPostgres) console.warn(`approval-request-people.test.ts Postgres half ${skipReason}`)

const CONSOLE = 'https://console.example.test'
/** The roles as `PEOPLE_SCHEMA` gives them to IAM: `staff` application-wide, `editor` in a workspace. */
const CONTRACT: ContractArtifact = {
	...notesArtifact,
	...(PEOPLE_SCHEMA.members === undefined ? {} : { members: PEOPLE_SCHEMA.members }),
	roles: Object.fromEntries(
		Object.entries(PEOPLE_SCHEMA.roles).map(([role, { permissions, member, external }]): [string, RoleArtifact] => [role, {
			grants: permissions,
			member: member === undefined ? null : { scope: member.scope, assignableBy: member.assignableBy ?? [] },
			...(external === undefined ? {} : { external }),
		}]),
	),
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
/** A reader that answers what `change` makes of each account IAM answers. */
const withAccounts = (reader: IamGrantsReader, change: (account: IamAccount, email: string) => IamAccount): IamGrantsReader => ({
	...reader,
	accounts: async (emails, app, approverId) => {
		const { people, ...rest } = await reader.accounts(emails, app, approverId)
		return { people: people.map((account, index) => change(account, emails[index] ?? '')), ...rest }
	},
})
/** What IAM holds of the application, with each of its roles as `change` leaves it. */
async function changedRoles(reader: IamGrantsReader, app: string, change: (role: IamAppRole) => IamAppRole): Promise<IamAppAccess | null> {
	const access = await reader.accessAt(app)
	return access === null ? null : { ...access, roles: new Map([...access.roles].map(([key, role]) => [key, change(role)])) }
}
const WS = (value: string) => ({ type: 'workspace', value })

for (const backend of iamAndControl) {
	describe.skipIf(backend.skip)(`people of an application as one request (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		afterEach(async () => {
			await closing?.()
			closing = null
		})

		async function world(
			policy: ApprovalPolicy = STRICT_POLICY,
			protectedEnv = true,
			bootstrapAdmins: readonly string[] = [],
			iamEnv: Partial<Env> = {},
		) {
			const now = () => Math.floor(Date.now() / 1000)
			const opened = await backend.open(now, 'request_people')
			closing = opened.close
			const { control: db, locks, iam } = opened
			const iamApp = iamTransport(iam, bootstrapAdmins, iamEnv)
			const calls = { iam: 0 }
			const transport = {
				fetch: (request: Request) => {
					calls.iam++
					return iamApp.fetch(request)
				},
			}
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
			const digestOf = async (id: string) => (await getApprovalRequestUseCase(await person(ada), id)).inputDigest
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
			return {
				db,
				calls,
				iamGrants,
				locks,
				iam,
				provisioning,
				fixture,
				ada,
				uma,
				eve,
				cy,
				agent,
				person,
				publish,
				ask,
				decide,
				shownTo,
				digestOf,
				rolesOf,
				give,
				giveIn,
				byEmail,
				sweep,
			}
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
			expect((await w.byEmail('cy@example.test'))?.grants).toMatchObject([{ scopeValues: ['ws-2'], expiresAt: end - 60 }])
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

		/** Renew one place of a grant of several, as an assignment inside the application does, which leaves the rest ended. */
		async function renewIn(w: Awaited<ReturnType<typeof world>>, who: Pick<Person, 'id'>, workspace: string): Promise<void> {
			const input = { app: APP, principalId: who.id, roleKey: 'editor', scope: WS(workspace), grantedBy: w.ada.id }
			expect(await w.iam.membership.grantMembershipRole(input)).not.toBeNull()
		}

		test('a grant that ended in one place is no role there, for the approver and for the person', async () => {
			const w = await world()
			const ended = 1
			for (const who of [w.uma, w.cy]) {
				const set = { principalId: who.id, app: APP, roleKey: 'editor', scopeType: 'workspace', scopeValues: ['ws-1', 'ws-2'], expiresAt: ended }
				await w.iam.grants.createGrantSet(
					set,
					() => ({ requestId: 'r', principalId: who.id, principalLabel: 'test', app: APP, action: 'test', resourceType: 'grant', resourceId: who.id }),
				)
			}
			for (const who of [w.uma, w.cy]) await renewIn(w, who, 'ws-2')

			const beyond = await w.ask({ give: [{ email: 'eve@example.test', role: 'editor', scope: WS('ws-1') }] })
			expect((await status(w.decide(beyond.id, w.uma))).message).toContain('you cannot give more than you hold')
			const within = await w.ask({ give: [{ email: 'eve@example.test', role: 'editor', scope: WS('ws-2') }] })
			expect((await w.decide(within.id, w.uma)).state).toBe('executed')

			const there = await w.ask({ give: [{ email: 'cy@example.test', role: 'editor', scope: WS('ws-1') }] })
			expect(JSON.stringify(await w.shownTo(w.ada, there.id))).toContain(`editor in workspace ws-1 until ${new Date(ended * 1000).toISOString()}, ws-2`)
			expect((await w.decide(there.id, w.ada)).state).toBe('failed')
			const held = await w.ask({ give: [{ email: 'cy@example.test', role: 'editor', scope: WS('ws-2') }] })
			expect((await w.decide(held.id, w.ada)).state).toBe('executed')
		})

		test('a role that gives something else in IAM than the approved contract says is not given', async () => {
			const w = await world()
			await w.give(w.uma, 'support')
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, staff: { grants: ['notes.read'], member: null } } })
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('gives something else in IAM than the approved contract says')
			expect((await w.decide(request.id, w.uma)).state).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual([])

			await w.provisioning.policies.create({ app: APP, policy: { key: 'ops', name: 'Ops', permissions: ['notes.read'] } })
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, ops: { grants: ['notes.read'], member: null } } })
			const policy = await w.ask({ give: [{ email: 'cy@example.test', role: 'ops' }] })
			expect((await w.decide(policy.id, w.ada)).state).toBe('failed')
			const same = await w.ask({ give: [{ email: 'cy@example.test', role: 'support' }] })
			expect((await w.decide(same.id, w.ada)).state).toBe('executed')

			// An action given through a relation counts too.
			const iamGrants = {
				...w.iamGrants,
				accessAt: (app: string) =>
					changedRoles(w.iamGrants, app, (role) => role.key === 'support' ? { ...role, via: { author: ['notes.write'] } } : role),
			}
			const related = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, {
				kind: 'people',
				input: { appId: 'notes', env: 'prod', give: [{ email: 'eve@example.test', role: 'support' }] },
			})
			expect((await w.decide(related.id, w.ada, { ...await w.person(w.ada), iamGrants })).state).toBe('failed')
		})

		test('the largest request of each step stays within the calls to IAM a decision on Workers may make', async () => {
			const w = await world()
			await w.give(w.uma, 'staff')
			const names = Array.from({ length: 8 }, (_, index) => `p${index}`)
			const mail = (name: string) => `${name}@example.test`
			const known = await Promise.all(names.map((name) => w.fixture.person(name)))
			const calls = async (who: Person, changes: Record<string, JsonValue>) => {
				w.calls.iam = 0
				const { id } = await w.ask(changes)
				const asked = w.calls.iam
				const inputDigest = await w.digestOf(id)
				w.calls.iam = 0
				const decided = await decideApprovalRequestUseCase(await w.person(who), { id, decision: 'approve', inputDigest })
				expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
				return { asked, decided: w.calls.iam }
			}
			// 32 Workers at most, of which the proxy, Control and their own calls take up to 8; three stay free.
			const within = ({ asked, decided }: { asked: number; decided: number }) => expect(Math.max(asked, decided)).toBeLessThanOrEqual(21)
			const roles = (role: string) => names.map((name) => ({ email: mail(name), role }))
			within(await calls(w.uma, { give: roles('staff') }))
			within(await calls(w.uma, { change: roles('staff').map((held) => ({ ...held, to: { role: 'support' } })) }))
			within(await calls(w.uma, { remove: roles('support').slice(0, 5) }))
			within(await calls(w.ada, { accounts: names.map((name) => ({ email: mail(name), to: 'disabled' })) }))
			within(
				await calls(w.ada, {
					invite: names.slice(0, 4).map((name) => ({ email: `new-${name}@example.test`, affiliation: 'internal' })),
					give: names.slice(0, 4).map((name) => ({ email: mail(name), role: 'staff' })),
				}),
			)

			expect((await status(w.ask({ remove: roles('support').slice(0, 6) }))).status).toBe(400)
			expect((await status(w.ask({ give: roles('staff'), remove: [{ email: 'cy@example.test', role: 'support' }] }))).message).toContain(
				'another request',
			)
			const [first, second] = known
			if (first === undefined || second === undefined) throw new Error('nobody')
			// Each holds staff too: seven roles go in one decision, eight do not.
			for (let index = 0; index < 6; index++) await w.give(second, 'editor', `ws-${index}`)
			expect(await w.rolesOf(second)).toHaveLength(7)
			within(await calls(w.ada, { remove: [{ email: mail('p1') }] }))
			expect(await w.rolesOf(second)).toEqual([])
			for (let index = 0; index < 7; index++) await w.give(first, 'editor', `ws-${index}`)
			const everything = await w.ask({ remove: [{ email: mail('p0') }] })
			expect(JSON.stringify(await w.shownTo(w.ada, everything.id))).toContain('more roles here than one decision can take away')
			expect((await w.decide(everything.id, w.ada)).state).toBe('failed')
			expect(await w.rolesOf(first)).toHaveLength(8)
		})

		test('the page says which roles the role lets its holder give, and it is not given while IAM lets them give others', async () => {
			const w = await world()
			const told = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			const { description } = await w.shownTo(w.ada, told.id)
			expect(description.steps?.[0]?.facts).toContainEqual({
				label: 'Role staff may give others',
				value: { text: 'editor, in a workspace (may notes.read, notes.share, notes.write)', agent: true },
			})
			const editor = { grants: ['notes.read', 'notes.write', 'notes.share'], member: { scope: 'workspace', assignableBy: ['owner'] } }
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, editor } })
			const hidden = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			expect(JSON.stringify(await w.shownTo(w.ada, hidden.id))).toContain('or lets its holder give other roles')
			expect((await w.decide(hidden.id, w.ada)).state).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual([])
		})

		test('a role is not given while IAM still lets its holder manage the people and the approved contract does not', async () => {
			const w = await world()
			const give = { give: [{ email: 'cy@example.test', role: 'administrator' }] }
			const told = JSON.stringify((await w.shownTo(w.ada, (await w.ask(give)).id)).description)
			expect(told).toContain('any other application-wide role whose every action they hold')
			const { members: _members, ...without } = CONTRACT
			await w.publish(without)
			const hidden = await w.ask(give)
			expect(JSON.stringify(await w.shownTo(w.ada, hidden.id))).toContain('or lets its holder give other roles')
			expect((await w.decide(hidden.id, w.ada)).state).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual([])
		})

		test('a role is not given while IAM lets its holder create a place, or give an action held through a relation, and the contract does not', async () => {
			const w = await world()
			const asked = async (role: string, change: (access: IamAppAccess) => IamAppAccess): Promise<string> => {
				const iamGrants: IamGrantsReader = {
					...w.iamGrants,
					accessAt: async (app) => {
						const access = await w.iamGrants.accessAt(app)
						return access === null ? null : change(access)
					},
				}
				const { id } = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, {
					kind: 'people',
					input: { appId: 'notes', env: 'prod', give: [{ email: 'cy@example.test', role }] },
				})
				return (await w.decide(id, w.ada, { ...await w.person(w.ada), iamGrants })).state
			}
			expect(await asked('support', (access) => ({ ...access, creates: [{ action: 'notes.read', role: 'owner' }] }))).toBe('failed')
			expect(await asked('administrator', (access) => ({ ...access, relationOnly: ['notes.publish'] }))).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual([])
			expect(await asked('support', (access) => access)).toBe('executed')
		})

		test('a role that ends while the request waits changes nothing that was approved', async () => {
			const w = await world()
			const ends = Math.floor(Date.now() / 1000) + 1000
			await w.give(w.cy, 'administrator', undefined, ends)
			await w.iam.principals.disablePrincipal(w.cy.id)
			const request = await w.ask({ accounts: [{ email: 'cy@example.test', to: 'enabled' }] })
			setSystemTime((ends + 5) * 1000)
			try {
				expect(JSON.stringify(await w.shownTo(w.ada, request.id))).not.toContain('may give others')
				expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			} finally {
				setSystemTime()
			}
		})

		test('the page says what an enabled person may give others again here, as IAM holds it, and nothing of a role that ended', async () => {
			const w = await world()
			await w.give(w.cy, 'staff')
			await w.give(w.cy, 'administrator', undefined, 1)
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, permissions: ['people.manage', 'people.list'] })
			await w.iam.grants.createGrant({ principalId: w.cy.id, roleKey: 'admin' })
			await w.iam.principals.disablePrincipal(w.cy.id)
			const request = await w.ask({ accounts: [{ email: 'cy@example.test', to: 'enabled' }] })
			const { description } = await w.shownTo(w.ada, request.id)
			expect(description.steps?.[0]?.facts.filter(({ label }) => label.includes('may give others'))).toEqual([
				{
					label: 'Actions people.manage, people.list may give others',
					value: { text: 'reader, application-wide (may people.list); any other application-wide role whose every action they hold', agent: true },
				},
				{
					label: 'Role staff may give others',
					value: { text: 'editor, in a workspace (may notes.read, notes.share, notes.write)', agent: true },
				},
			])
			expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain('may give others')
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
		})

		test('an approver whose own role is taken while the request runs gives nothing more', async () => {
			const w = await world()
			await w.give(w.uma, 'staff')
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }, { email: 'eve@example.test', role: 'staff' }] })
			const uma = await w.person(w.uma)
			const { iamApprover } = uma
			if (iamApprover === undefined) throw new Error('no approver')
			const taken = {
				...uma,
				iamApprover: {
					...iamApprover,
					createGrant: async (input: Parameters<typeof iamApprover.createGrant>[0]) => {
						const outcome = await iamApprover.createGrant(input)
						for (const { id, role_key } of await w.iam.grants.listGrants(w.uma.id)) if (role_key === 'staff') await w.iam.grants.deleteGrant(id)
						return outcome
					},
				},
			}
			await w.decide(request.id, w.uma, taken)
			expect((await w.shownTo(w.ada, request.id)).error).toContain('you cannot give more than you hold')
			expect([await w.rolesOf(w.cy), await w.rolesOf(w.eve)]).toEqual([['staff'], []])
		})

		test('the page names an invited administrator of the installation, and the keys that work again with an enabled person', async () => {
			const w = await world(STRICT_POLICY, true, ['boss@example.test', 'dan@example.test'])
			const dan = await w.fixture.person('dan')
			await w.give(w.eve, 'staff')
			await w.give(dan, 'support', undefined, 1)
			await w.iam.credentials.createCredential({ tokenHash: 'dan-for-eve', label: 'k', principalId: w.eve.id, app: APP, issuedBy: dan.id, grants: [] })
			await w.iam.principals.disablePrincipal(dan.id)
			const warnings = async (changes: Record<string, JsonValue>): Promise<string> => {
				const request = await w.ask(changes)
				expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain('administrator of the whole installation')
				return JSON.stringify((await w.shownTo(w.ada, request.id)).description)
			}
			const becomes = 'becomes an administrator of the whole installation'
			expect(await warnings({ invite: [{ email: 'Boss@example.test', affiliation: 'internal' }] })).toContain(becomes)
			expect(await warnings({ invite: [{ email: 'boss@example.test', affiliation: 'external' }] })).toContain('once they are internal too')
			expect(await warnings({ invite: [{ email: 'new@example.test', affiliation: 'internal' }] })).not.toContain('whole installation')
			const enabled = await warnings({ accounts: [{ email: 'dan@example.test', to: 'enabled' }] })
			for (const part of [becomes, 'what dan@example.test issued for others', 'keys at notes@prod', 'no role; they hold none']) {
				expect(enabled).toContain(part)
			}
		})

		test('the page says which keys and share links gain with a person who gets a role', async () => {
			const w = await world()
			const dan = await w.fixture.person('dan')
			await w.give(w.eve, 'staff')
			await w.iam.credentials.createCredential({ tokenHash: 'dan-for-eve', label: 'k', principalId: w.eve.id, app: APP, issuedBy: dan.id, grants: [] })
			const shown = async (changes: Record<string, JsonValue>) => JSON.stringify((await w.shownTo(w.ada, (await w.ask(changes)).id)).description)
			const give = { give: [{ email: 'dan@example.test', role: 'staff' }] }
			const keys = 'what dan@example.test issued for others, as far as they may now do it themselves: keys at notes@prod'
			expect(await shown(give)).toContain(keys)
			expect(await shown({ give: [{ email: 'cy@example.test', role: 'staff' }] })).not.toContain('issued for others')
			await w.give(dan, 'support')
			expect(await shown({ change: [{ email: 'dan@example.test', role: 'support', to: { role: 'staff' } }] })).toContain(keys)
			const reach = {
				bootstrap: false,
				issuedKeysAt: [],
				issuedLinksAt: [APP, 'other@prod'],
				emailSignInFor: [],
				invitationsSent: [],
				invitationsReceived: [],
				moreInvitations: false,
			}
			const links = { ...w.agent, iamGrants: withAccounts(w.iamGrants, (account) => ({ ...account, reach })) }
			const request = await createApprovalRequestUseCase(links, { kind: 'people', input: { appId: 'notes', env: 'prod', ...give } })
			const page = JSON.stringify((await w.shownTo(w.ada, request.id)).description)
			expect(page).toContain('share links at notes@prod')
			expect(page).not.toContain('other@prod')
		})

		test('what cannot be done is refused before anything is: a configured administrator invited by another, e-mail sign-in that is off', async () => {
			const w = await world(STRICT_POLICY, true, ['boss@example.test'])
			const invite = ['new@example.test', 'boss@example.test'].map((email) => ({ email, affiliation: 'internal' }))
			const boss = await w.ask({ invite })
			expect((await status(w.decide(boss.id, w.uma))).status).toBe(403)
			expect(await w.byEmail('new@example.test')).toBeNull()
			const mail = await w.ask({
				invite: [
					{ email: 'new@example.test', affiliation: 'internal' },
					{ email: 'by-mail@example.test', affiliation: 'internal', emailSignIn: true },
				],
			})
			expect(JSON.stringify(await w.shownTo(w.ada, mail.id))).toContain('does not let by-mail@example.test sign in by e-mail')
			expect((await w.decide(mail.id, w.ada)).state).toBe('failed')
			expect(await w.byEmail('new@example.test')).toBeNull()
		})

		test('the page names what a person from outside holds elsewhere before they are made one of the organization', async () => {
			const w = await world()
			expect((await w.fixture.putSchema(ONBOARDING_SCHEMA, 'other@prod')).status).toBe(200)
			const pat = await w.iam.principals.inviteUser('pat@partner.test', 'pat@partner.test', undefined, 'external')
			await w.iam.grants.createGrant({ principalId: pat.id, app: 'other@prod', roleKey: 'partner', scopeType: 'workspace', scopeValue: 'ws-9' })
			const request = await w.ask({ accounts: [{ email: 'pat@partner.test', to: 'internal' }] })
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('partner in workspace ws-9 at other@prod (may ')
		})

		test('the page names the open invitations that come with a person, and one added since closes the request', async () => {
			const w = await world()
			const dan = await w.fixture.person('dan')
			const invited = (app: string, email: string, token: string) =>
				w.iam.membership.openInvitation({
					tokenHash: token,
					app,
					scope: WS('ws-1'),
					roleKey: 'editor',
					email,
					invitedBy: dan.id,
					expiresAt: Math.floor(Date.now() / 1000) + 3600,
				})
			await invited(APP, 'mallory@example.test', 'one')
			await invited('other@prod', 'trent@example.test', 'two')
			await w.iam.principals.disablePrincipal(dan.id)
			const page = async (id: string) => JSON.stringify((await w.shownTo(w.ada, id)).description)
			const enable = await w.ask({ accounts: [{ email: 'dan@example.test', to: 'enabled' }] })
			const enabling = await page(enable.id)
			for (const part of ['mallory@example.test to editor in workspace ws-1 at notes@prod (may ', 'trent@example.test to editor', 'their own keys']) {
				expect(enabling).toContain(part)
			}
			const give = { give: [{ email: 'dan@example.test', role: 'staff' }] }
			const giving = await page((await w.ask(give)).id)
			expect(giving).toContain('sent mallory@example.test')
			expect(giving).not.toContain('trent@example.test')
			const invite = await w.ask({ invite: [{ email: 'mallory@example.test', affiliation: 'internal' }] })
			expect(await page(invite.id)).toContain('the open invitation to editor in workspace ws-1 at notes@prod')
			expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, invite.id))).not.toContain('editor')
			await invited(APP, 'late@example.test', 'three')
			expect((await w.decide(enable.id, w.ada)).state).toBe('stale')
		})

		test('more open invitations than the page can name give nothing', async () => {
			const w = await world()
			const iamGrants = withAccounts(
				w.iamGrants,
				({ person, reach }, email) => ({ person, reach: { ...reach, moreInvitations: email.startsWith('cy@') } }),
			)
			const give = ['eve', 'cy'].map((name) => ({ email: `${name}@example.test`, role: 'staff' }))
			const request = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, { kind: 'people', input: { appId: 'notes', env: 'prod', give } })
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('more open invitations than one request can show')
			expect((await w.decide(request.id, w.ada, { ...await w.person(w.ada), iamGrants })).state).toBe('failed')
			expect(await w.rolesOf(w.eve)).toEqual([])
		})

		test('a person who changed while the request ran gets nothing of what comes after', async () => {
			type World = Awaited<ReturnType<typeof world>>
			const meanwhile: readonly {
				readonly changes: (email: string) => Record<string, JsonValue>
				readonly change: (w: World, dan: Person) => Promise<unknown>
			}[] = [
				{
					changes: (email) => ({ accounts: [{ email, to: 'enabled' }] }),
					change: (w, dan) => w.iam.grants.createGrant({ principalId: dan.id, app: 'other@prod', roleKey: 'admin' }),
				},
				{ changes: (email) => ({ give: [{ email, role: 'staff' }] }), change: (w, dan) => w.iam.principals.enablePrincipal(dan.id) },
				{ changes: (email) => ({ give: [{ email, role: 'staff' }] }), change: (w, dan) => w.give(dan, 'editor', 'ws-9') },
				// A role this request gives only later is another person's too.
				{
					changes: (email) => ({ give: [{ email, role: 'staff' }, { email, role: 'editor', scope: WS('ws-9') }] }),
					change: (w, dan) => w.give(dan, 'editor', 'ws-9'),
				},
				{
					changes: (email) => ({ change: [{ email, role: 'support', to: { role: 'staff' } }] }),
					change: (w, dan) =>
						w.iam.membership.openInvitation({
							tokenHash: 'late',
							app: APP,
							scope: WS('ws-1'),
							roleKey: 'editor',
							email: 'mallory@example.test',
							invitedBy: dan.id,
							expiresAt: Math.floor(Date.now() / 1000) + 3600,
						}),
				},
			]
			const w = await world()
			for (const [index, { changes, change }] of meanwhile.entries()) {
				const dan = await w.fixture.person(`dan-${index}`)
				await w.give(dan, 'support')
				await w.iam.principals.disablePrincipal(dan.id)
				const request = await w.ask({
					invite: [{ email: `new-${index}@example.test`, affiliation: 'internal' }],
					...changes(`dan-${index}@example.test`),
				})
				const ada = await w.person(w.ada)
				const { iamApprover } = ada
				if (iamApprover === undefined) throw new Error('no approver')
				const during: ApprovalRequestContext = {
					...ada,
					iamApprover: {
						...iamApprover,
						invite: async (input) => {
							await iamApprover.invite(input)
							await change(w, dan)
						},
					},
				}
				expect((await w.decide(request.id, w.ada, during)).state).toBe('failed')
				expect((await w.shownTo(w.ada, request.id)).error).toContain('changed in IAM since it was approved')
				expect(await w.rolesOf(dan)).not.toContain('staff')
			}
		})

		test('one person changed by several entries of a request is as the page showed them', async () => {
			const w = await world()
			const dan = await w.fixture.person('dan')
			await w.give(dan, 'support')
			await w.give(w.eve, 'support')
			await w.iam.credentials.createCredential({ tokenHash: 'dan-for-eve', label: 'k', principalId: w.eve.id, app: APP, issuedBy: dan.id, grants: [] })
			for (const { id } of [dan, w.eve]) await w.iam.principals.disablePrincipal(id)
			const request = await w.ask({
				accounts: [{ email: 'eve@example.test', to: 'enabled' }, { email: 'dan@example.test', to: 'enabled' }],
				give: [
					{ email: 'dan@example.test', role: 'editor', scope: WS('ws-1') },
					{ email: 'dan@example.test', role: 'editor', scope: WS('ws-2') },
				],
				change: [{ email: 'dan@example.test', role: 'support', to: { role: 'staff' } }],
			})
			const decided = await w.decide(request.id, w.ada)
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			expect(await w.rolesOf(dan)).toEqual(['editor in ws-1', 'editor in ws-2', 'staff'])
		})

		test('a removal and an account are settled by the person, not by the address they had', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			const sweepMoved = () =>
				sweepApprovalRequests({
					repositories: w.db,
					lock: w.locks,
					iamGrants: { ...withAccounts(w.iamGrants, ({ reach }) => ({ person: null, reach })), personByEmail: () => Promise.resolve(null) },
					provider: fakeControlProvider,
					now: () => Math.floor(Date.now() / 1000) + 3600,
				})
			const removal = await w.ask({ remove: [{ email: 'cy@example.test' }] })
			await w.decide(removal.id, w.ada, await cutFrom(w, w.ada, 0))
			await sweepMoved()
			expect((await w.shownTo(w.ada, removal.id)).state).toBe('failed')

			const disabling = await w.ask({ accounts: [{ email: 'cy@example.test', to: 'disabled' }] })
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const setDisabled = async (input: Parameters<typeof iamApprover.setDisabled>[0]) => {
				await iamApprover.setDisabled(input)
				throw new Error('the answer was lost')
			}
			await w.decide(disabling.id, w.ada, { ...ada, iamApprover: { ...iamApprover, setDisabled } })
			await sweepMoved()
			expect((await w.shownTo(w.ada, disabling.id)).state).toBe('executed')
		})

		test('a role given meanwhile is not reported as taken away', async () => {
			const w = await world()
			for (const held of ['support', null]) {
				const [who, email] = held === null ? [w.eve, 'eve@example.test'] : [w.cy, 'cy@example.test']
				if (held !== null) await w.give(who, held)
				const request = await w.ask({
					invite: [{ email: `new-${held}@example.test`, affiliation: 'internal' }],
					remove: [{ email, ...(held === null ? { role: 'staff' } : {}) }],
				})
				const ada = await w.person(w.ada)
				const { iamApprover } = ada
				if (iamApprover === undefined) throw new Error('no approver')
				const invite = async (input: Parameters<typeof iamApprover.invite>[0]) => {
					await iamApprover.invite(input)
					await w.give(who, 'staff')
				}
				expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, invite } })).state).toBe('failed')
				expect(await w.rolesOf(who)).toEqual(['staff'])
				if (held !== null) {
					expect((await w.shownTo(w.ada, request.id)).error).toContain('1 of the 1 roles it takes away are gone already')
					// The same for one that is interrupted: what it took is gone, and the new role is still there.
					await w.give(who, 'support')
					const again = await w.ask({ remove: [{ email }] })
					const deleteGrant = async (input: Parameters<typeof iamApprover.deleteGrant>[0]) => {
						await iamApprover.deleteGrant(input)
						if ((await w.rolesOf(who)).length > 0) return null
						await w.give(who, 'editor', 'ws-5')
						throw new Error('the answer was lost')
					}
					await w.decide(again.id, w.ada, { ...ada, iamApprover: { ...iamApprover, deleteGrant } })
					expect((await settled(w, again.id)).state).toBe('failed')
				}
			}
		})

		test('an interrupted change is not settled by an edit that reaches another place too', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			const request = await w.ask({
				change: [{ email: 'cy@example.test', role: 'support', to: { role: 'editor', scope: WS('ws-1') } }],
			})
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const updateGrant = () => Promise.reject(new Error('IAM went away'))
			await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, updateGrant } })
			for (const { id } of await w.iam.grants.listGrants(w.cy.id)) {
				await w.provisioning.grants.update({ id, roleKey: 'editor', scopeType: 'workspace', scopeValues: ['ws-1', 'ws-2'], expiresAt: null })
			}
			expect((await settled(w, request.id)).state).toBe('failed')
		})

		test('what was done stays without a warning once the role it gave has ended', async () => {
			const w = await world()
			const expiresAt = Math.floor(Date.now() / 1000) + 3600
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff', expiresAt }] })
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			setSystemTime((expiresAt + 1) * 1000)
			try {
				expect(JSON.stringify(await w.shownTo(w.ada, request.id))).not.toContain('nothing is done')
			} finally {
				setSystemTime()
			}
		})

		test('an account that was already so is read again, and one changed back is not reported done', async () => {
			const w = await world()
			await w.iam.principals.disablePrincipal(w.cy.id)
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				accounts: [{ email: 'cy@example.test', to: 'disabled' }],
			})
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const invite = async (input: Parameters<typeof iamApprover.invite>[0]) => {
				await iamApprover.invite(input)
				await w.iam.principals.enablePrincipal(w.cy.id)
			}
			expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, invite } })).state).toBe('failed')
		})

		test('a grant of this request that another person widens, or one they give of its later ones, stops it', async () => {
			type World = Awaited<ReturnType<typeof world>>
			const first = (email: string) => ({ email, role: 'editor', scope: WS('ws-1') })
			const widen = async (w: World, id: string) => {
				for (const grant of await w.iam.grants.listGrants(id)) {
					if (grant.role_key !== 'editor') continue
					await w.provisioning.grants.update({
						id: grant.id,
						roleKey: 'editor',
						scopeType: 'workspace',
						scopeValues: ['ws-1', 'ws-2'],
						expiresAt: null,
					})
				}
			}
			const later = (w: World, id: string) => w.give({ id }, 'staff')
			const w = await world()
			for (const who of ['known', 'invited', 'changed']) {
				for (const [index, meanwhile] of [widen, later].entries()) {
					const email = `${who}-${index}@example.test`
					const person = who === 'invited' ? null : await w.fixture.person(`${who}-${index}`)
					if (person !== null && who === 'changed') await w.give(person, 'support')
					const request = await w.ask({
						...(who === 'invited' ? { invite: [{ email, affiliation: 'internal' }] } : {}),
						...(who === 'changed'
							? { give: [first(email)], change: [{ email, role: 'support', to: { role: 'staff' } }] }
							: { give: [first(email), { email, role: 'staff' }] }),
					})
					const ada = await w.person(w.ada)
					const { iamApprover } = ada
					if (iamApprover === undefined) throw new Error('no approver')
					let given = 0
					const createGrant = async (input: Parameters<typeof iamApprover.createGrant>[0]) => {
						const outcome = await iamApprover.createGrant(input)
						if (given++ === 0) await meanwhile(w, input.principalId)
						return outcome
					}
					expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, createGrant } })).state).toBe('failed')
					expect((await w.shownTo(w.ada, request.id)).error).toMatch(/changed in IAM since it was approved|differently than the request invited them/)
				}
			}
		})

		test('a role that IAM declares otherwise than the contract stops the request before it invites anybody', async () => {
			const w = await world()
			const editor = CONTRACT.roles['editor']
			if (editor === undefined) throw new Error('no editor')
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, editor: { ...editor, external: true } } })
			const request = await w.ask({
				invite: [{ email: 'new@partner.test', affiliation: 'external' }],
				give: [{ email: 'new@partner.test', role: 'editor', scope: WS('ws-1') }],
			})
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('otherwise than the approved contract declares it')
			expect((await w.decide(request.id, w.ada)).state).toBe('failed')
			expect(await w.byEmail('new@partner.test')).toBeNull()

			await w.publish(CONTRACT)
			const accessAt = (app: string) => changedRoles(w.iamGrants, app, (role) => ({ ...role, member: { scope: 'project' } }))
			const iamGrants = { ...w.iamGrants, accessAt }
			const inside = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, {
				kind: 'people',
				input: {
					appId: 'notes',
					env: 'prod',
					invite: [{ email: 'new@example.test', affiliation: 'internal' }],
					give: [{ email: 'new@example.test', role: 'editor', scope: WS('ws-1') }],
				},
			})
			expect((await w.decide(inside.id, w.ada, { ...await w.person(w.ada), iamGrants })).state).toBe('failed')
			expect(await w.byEmail('new@example.test')).toBeNull()
		})

		test('a role that gives less in IAM than the page says is not given either', async () => {
			const w = await world()
			const support = CONTRACT.roles['support']
			if (support === undefined) throw new Error('no support')
			await w.publish({ ...CONTRACT, roles: { ...CONTRACT.roles, support: { ...support, grants: [...support.grants, 'notes.write'] } } })
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'support' }] })
			expect((await w.decide(request.id, w.ada)).state).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual([])
		})

		test('an interrupted grant is not settled by one the approver made in more places', async () => {
			const w = await world()
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'editor', scope: WS('ws-1') }] })
			await w.decide(request.id, w.ada, await cutFrom(w, w.ada, 0))
			const { iamApprover } = await w.person(w.ada)
			await iamApprover?.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'editor', scopeType: 'workspace', scopeValues: ['ws-1', 'ws-2'] })
			expect((await settled(w, request.id)).state).toBe('failed')
			expect(await w.rolesOf(w.cy)).toEqual(['editor in ws-1', 'editor in ws-2'])
		})

		test('a person the request invited who may sign in by e-mail since gets no role', async () => {
			const w = await world()
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
			})
			const iamGrants = withAccounts(w.iamGrants, ({ person, reach }) => ({ person: person === null ? null : { ...person, emailSignIn: true }, reach }))
			const ada = await w.person(w.ada)
			expect((await w.decide(request.id, w.ada, { ...ada, iamGrants })).state).toBe('failed')
			expect((await w.byEmail('new@example.test'))?.grants).toEqual([])
		})

		test('a person the request invited gets no second role once something else came with them', async () => {
			const w = await world()
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }, { email: 'new@example.test', role: 'support' }],
			})
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const createGrant = async (input: Parameters<typeof iamApprover.createGrant>[0]) => {
				const outcome = await iamApprover.createGrant(input)
				await w.iam.membership.openInvitation({
					tokenHash: 'between',
					app: APP,
					scope: WS('ws-1'),
					roleKey: 'editor',
					email: 'mallory@example.test',
					invitedBy: input.principalId,
					expiresAt: Math.floor(Date.now() / 1000) + 3600,
				})
				return outcome
			}
			expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, createGrant } })).state).toBe('failed')
			const invited = await w.byEmail('new@example.test')
			expect(invited?.grants.map(({ roleKey }) => roleKey)).toEqual(['staff'])
		})

		test('a role that gives through several relations is the same however IAM orders them', async () => {
			const w = await world()
			const dan = await w.fixture.person('dan')
			await w.give(dan, 'staff')
			await w.iam.principals.disablePrincipal(dan.id)
			const roleVia = { owner: ['notes.write'], author: ['notes.read'] }
			const iamGrants = withAccounts(w.iamGrants, ({ person, reach }) => ({
				person: person === null ? null : { ...person, everywhere: person.everywhere.map((grant) => ({ ...grant, roleVia })) },
				reach,
			}))
			const input = { appId: 'notes', env: 'prod', accounts: [{ email: 'dan@example.test', to: 'enabled' }] }
			const request = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, { kind: 'people', input })
			expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('notes.read through author')
			expect((await w.decide(request.id, w.ada, { ...await w.person(w.ada), iamGrants })).state).toBe('executed')
		})

		test('a console session that ends meanwhile is said, not read as holding nothing', async () => {
			const w = await world()
			const give = ['cy', 'eve'].map((name) => ({ email: `${name}@example.test`, role: 'staff' }))
			const request = await w.ask({ give })
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const ended = consoleIamApprover(
				{ fetch: () => Promise.resolve(Response.json({ error: { type: 'auth', message: 'invalid_token' } }, { status: 401 })) },
				new Request(`${CONSOLE}/api/rpc`, { headers: { 'X-Fabrika-Token': 'ended' } }),
			)
			if (ended === null) throw new Error('no approver')
			let given = 0
			const createGrant = (input: Parameters<typeof iamApprover.createGrant>[0]) => (given++ === 0 ? iamApprover : ended).createGrant(input)
			const decided = await w.decide(request.id, w.ada, { ...ada, iamApprover: { ...iamApprover, createGrant } })
			expect(decided.state).toBe('failed')
			expect((await w.shownTo(w.ada, request.id)).error).toContain('your console session ended meanwhile')
			expect([await w.rolesOf(w.cy), await w.rolesOf(w.eve)]).toEqual([['staff'], []])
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
			const waits = await w.ask(change)
			await fixtureProtect(w.db.registry, w.locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy({ ...STRICT_POLICY, grants: 'person' }))
			expect(['failed', 'stale']).toContain((await w.decide(waits.id, w.ada)).state)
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
				{ give: [{ email: 'cy@example.test', role: 'editor', scope: WS('ws-1\u200b') }] },
				{ give: [{ ...cy, expiresAt: 1 }] },
				{ invite: Array.from({ length: 51 }, (_, index) => ({ email: `new-${index}@example.test`, affiliation: 'internal' })) },
				// An address that reads as another one on the page.
				...['a\u200bb@example.test', 'a\u202eb@example.test', 'a\u0000b@example.test', 'a\u034fb@example.test', 'a\u3164b@example.test'].map((email) => ({
					invite: [{ email, affiliation: 'internal' }],
				})),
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

		test('an environment that refuses roles to agents refuses it', async () => {
			const w = await world({ ...STRICT_POLICY, 'agent-grants': 'refuse' })
			expect((await status(w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] }))).status).toBe(403)
		})

		test('an environment whose grants wait for a second administrator refuses it', async () => {
			const w = await world({ ...STRICT_POLICY, grants: 'person' })
			expect(await status(w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] }))).toMatchObject({ status: 409 })
			// An invitation gives nothing at the environment, so nothing of it waits there.
			expect((await status(w.ask({ invite: [{ email: 'new@example.test', affiliation: 'internal' }] }))).status).toBe(200)
		})

		for (
			const [where, policy, protectedEnv] of [
				['in an unprotected environment', STRICT_POLICY, false],
				['with agent-grants off', { ...STRICT_POLICY, 'agent-grants': 'off' }, true],
			] as const
		) {
			test(`it waits for a person where nothing else does: ${where}`, async () => {
				const w = await world(policy, protectedEnv)
				const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
				expect(request.state).toBe('pending')
				expect(await w.rolesOf(w.cy)).toEqual([])
			})
		}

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

		/** `who` deciding while IAM goes away from the write numbered `from`, before it does anything. */
		async function cutFrom(w: Awaited<ReturnType<typeof world>>, who: Person, from: number): Promise<ApprovalRequestContext> {
			const context = await w.person(who)
			const { iamApprover } = context
			if (iamApprover === undefined) throw new Error('no approver')
			let writes = 0
			const through = <T>(run: () => Promise<T>): Promise<T> => writes++ < from ? run() : Promise.reject(new Error('IAM went away'))
			return {
				...context,
				iamApprover: {
					...iamApprover,
					invite: (input) => through(() => iamApprover.invite(input)),
					createGrant: (input) => through(() => iamApprover.createGrant(input)),
					deleteGrant: (input) => through(() => iamApprover.deleteGrant(input)),
				},
			}
		}
		const settled = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
			await w.sweep()
			return getApprovalRequestUseCase(w.agent, id)
		}

		test('after an interruption the agent reads no more than what was finished, never what IAM held before', async () => {
			const w = await world()
			await w.give(w.cy, 'staff')
			const interrupted: readonly Record<string, JsonValue>[] = [
				{ give: ['eve', 'cy'].map((name) => ({ email: `${name}@example.test`, role: 'staff' })) },
				{ invite: ['new', 'cy'].map((name) => ({ email: `${name}@example.test`, affiliation: 'internal' })) },
			]
			for (const changes of interrupted) {
				const request = await w.ask(changes)
				await w.decide(request.id, w.ada, await cutFrom(w, w.ada, 0))
				expect((await settled(w, request.id)).result).toEqual({
					steps: [{ step: Object.keys(changes)[0] ?? '', outcome: 'failed', set: [] }],
				})
			}
			// Nor by which step stopped it that IAM does not know an address.
			const unknown = await w.ask({ accounts: [{ email: 'nobody@example.test', to: 'disabled' }] })
			await w.decide(unknown.id, w.ada)
			expect((await settled(w, unknown.id)).result).toEqual({ steps: [{ step: 'accounts', outcome: 'not-started' }] })
		})

		test('one write without its record settles that entry alone, and nothing after it is claimed or told', async () => {
			const w = await world()
			await w.give(w.cy, 'staff')
			for (const name of ['eve', 'cy']) {
				const request = await w.ask({
					invite: [{ email: `new-${name}@example.test`, affiliation: 'internal' }],
					give: [{ email: `${name}@example.test`, role: 'staff' }],
				})
				const ada = await w.person(w.ada)
				const { iamApprover } = ada
				if (iamApprover === undefined) throw new Error('no approver')
				const lost: ApprovalRequestContext = {
					...ada,
					iamApprover: {
						...iamApprover,
						invite: async (input) => {
							await iamApprover.invite(input)
							throw new Error('the answer was lost')
						},
					},
				}
				await w.decide(request.id, w.ada, lost)
				expect(await settled(w, request.id)).toMatchObject({
					state: 'failed',
					result: { steps: [{ step: 'invite', outcome: 'done' }, { step: 'give', outcome: 'not-started' }] },
				})
				expect((await w.shownTo(w.ada, request.id)).error).toStartWith('Control stopped before the next step')
			}
		})

		test("another person's edit of a role is not taken for the one this request gives", async () => {
			const w = await world()
			// Given by the approver, which an edit keeps: only what it was before tells it from the one asked for.
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'support', grantedBy: w.ada.id })
			const request = await w.ask({ give: [{ email: 'cy@example.test', role: 'staff' }] })
			await w.decide(request.id, w.ada, await cutFrom(w, w.ada, 0))
			for (const { id } of await w.iam.grants.listGrants(w.cy.id)) await w.provisioning.grants.update({ id, roleKey: 'staff' })
			expect((await settled(w, request.id)).state).toBe('failed')
		})

		test('a step that was done stays done, whatever another person changed before the sweep', async () => {
			const w = await world()
			await w.give(w.cy, 'support')
			const request = await w.ask({
				give: [{ email: 'eve@example.test', role: 'staff' }],
				remove: [{ email: 'cy@example.test', role: 'support' }],
			})
			await w.decide(request.id, w.ada, await cutFrom(w, w.ada, 1))
			expect((await getApprovalRequestUseCase(w.agent, request.id)).result).toBeUndefined()
			for (const { id } of await w.iam.grants.listGrants(w.eve.id)) await w.iam.grants.deleteGrant(id)
			expect((await settled(w, request.id)).result).toEqual({
				steps: [{ step: 'give', outcome: 'done' }, { step: 'remove', outcome: 'failed', set: [] }],
			})
		})

		test('everything of a person that stops halfway says how much is gone', async () => {
			const w = await world()
			for (const settling of [false, true]) {
				const [who, email] = settling ? [w.eve, 'eve@example.test'] : [w.cy, 'cy@example.test']
				await w.give(who, 'staff')
				await w.give(who, 'support')
				const request = await w.ask({ remove: [{ email }] })
				const cut = await cutFrom(w, w.ada, 1)
				const { iamApprover } = cut
				if (iamApprover === undefined) throw new Error('no approver')
				const refusing: ApprovalRequestContext = {
					...cut,
					iamApprover: {
						...iamApprover,
						deleteGrant: (input) =>
							iamApprover.deleteGrant(input).catch((cause) => {
								throw settling ? cause : new RpcError({ type: 'forbidden', message: 'refused', httpStatus: 403 })
							}),
					},
				}
				await w.decide(request.id, w.ada, refusing)
				await w.sweep()
				expect((await w.shownTo(w.ada, request.id)).error).toContain('1 of the 2 roles it takes away are gone already')
				expect(await w.rolesOf(who)).toHaveLength(1)
			}
		})

		test('an invitation is settled as done only for an account as it was asked for', async () => {
			const w = await world()
			const request = await w.ask({ invite: [{ email: 'new@example.test', affiliation: 'internal' }] })
			await w.decide(request.id, w.ada, await cutFrom(w, w.ada, 0))
			await w.provisioning.principals.invite({ email: 'new@example.test', affiliation: 'external' })
			expect((await settled(w, request.id)).state).toBe('failed')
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

		/** A world whose IAM mails links of both kinds, and knows the application's address. */
		async function mailing(email = new CapturingEmail(), env: Partial<Env> = {}) {
			const w = await world(STRICT_POLICY, true, [], {
				PASSWORD_ENABLED: 'true',
				EMAIL_SIGN_IN_ENABLED: 'true',
				EMAIL_SIGN_IN_FOR: 'everyone',
				EMAIL_CONFIG: { FABRIKA_EMAIL_PROVIDER: 'captured', FABRIKA_EMAIL_FROM: 'auth@example.test' },
				EMAIL_PROVIDERS: { captured: { variables: [], create: () => email } },
				...env,
			})
			await w.iam.handoff.setReturnOrigins(APP, ['https://notes.example.test'])
			const warned = async (id: string) =>
				((await w.shownTo(w.ada, id)).description.steps ?? []).flatMap(({ warnings }) => (warnings ?? []).map(({ text }) => text)).join('\n')
			return { ...w, email, warned }
		}
		const failureOf = (error: string | undefined) => error ?? ''

		test('one confirmation invites a person, gives them a role and mails them the link, which nobody else is told', async () => {
			const w = await mailing()
			await w.give(w.cy, 'staff')
			await w.iam.principals.enableEmailSignIn(w.cy.id, 'cy@example.test')
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				mail: [{ email: 'New@example.test', link: 'password' }, { email: 'cy@example.test', link: 'sign-in' }],
			})
			expect(w.email.messages).toEqual([])
			expect(await w.warned(request.id)).toBe('')
			const shown = JSON.stringify((await w.shownTo(w.ada, request.id)).description)
			for (
				const part of [
					'New@example.test: a link to set a password',
					'cy@example.test: a link to sign in',
					'with all they hold, at other applications too',
					'off for them now; the link turns it on',
				]
			) {
				expect(shown).toContain(part)
			}
			const decided = await w.decide(request.id, w.ada)
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			expect(w.email.messages.map(({ to }) => to)).toEqual(['new@example.test', 'cy@example.test'])
			expect(w.email.messages[0]?.text).toContain('/auth/password/enroll?app=notes%40prod')
			expect(w.email.messages[1]?.text).toContain('/auth/email/open?app=notes%40prod')
			const tokens = w.email.messages.map(({ text }) => /#token=([\w-]+)/.exec(text ?? '')?.[1] ?? '')
			expect(tokens.every((token) => token.length > 20)).toBe(true)
			const row = await w.db.approvalRequests.get(request.id)
			const audit = await w.iam.audit.listAuditEvents({ limit: 200 })
			for (const kept of [row, decided, await getApprovalRequestUseCase(w.agent, request.id), audit]) {
				expect(JSON.stringify(kept)).not.toContain('token=')
				for (const token of tokens) expect(JSON.stringify(kept)).not.toContain(token)
			}
			const mailed = audit.filter(({ action }) => ['iam.password.enrollment.issue', 'iam.email_sign_in.send'].includes(action))
			expect(mailed).toHaveLength(2)
			for (const { principal_id, metadata } of mailed) {
				expect(principal_id).toBe(w.ada.id)
				expect(metadata).toContain(request.id)
			}
			// An address that changes when it is normalized twice is the person's own all the same.
			const odd = 'J\u030cy@example.test'
			const again = await w.ask({
				invite: [{ email: odd, affiliation: 'internal' }],
				give: [{ email: odd, role: 'staff' }],
				mail: [{ email: odd, link: 'password' }],
			})
			expect((await w.decide(again.id, w.ada)).state).toBe('executed')
			expect(w.email.messages).toHaveLength(3)
			// A second approval of the same request mails nothing again.
			await status(w.decide(request.id, w.ada))
			expect(w.email.messages).toHaveLength(3)
		})

		test('a link that cannot be mailed stops the request before anything is done', async () => {
			const w = await mailing()
			for (const who of [w.cy, w.eve]) await w.give(who, 'staff')
			await w.iam.principals.disablePrincipal(w.eve.id)
			const dan = await w.fixture.person('dan')
			const fay = await w.fixture.person('fay')
			await w.give(fay, 'staff')
			await w.iam.passwords.upsertCredential(fay.id, { algorithm: 'a', parameters: '{}', salt: 's', passwordHash: 'h' })
			const cases: readonly (readonly [Record<string, JsonValue>, string])[] = [
				[{ mail: [{ email: 'nobody@example.test', link: 'password' }] }, 'IAM knows no person'],
				[{ mail: [{ email: 'eve@example.test', link: 'password' }] }, 'is disabled'],
				[{ mail: [{ email: 'dan@example.test', link: 'password' }] }, 'would hold no role'],
				[{ mail: [{ email: 'fay@example.test', link: 'password' }] }, 'has a password already'],
				[{ remove: [{ email: 'cy@example.test' }], mail: [{ email: 'cy@example.test', link: 'password' }] }, 'would hold no role'],
				[{ mail: [{ email: 'cy@example.test', link: 'sign-in' }] }, 'may not sign in by a link'],
				[
					{
						invite: [{ email: 'new@example.test', affiliation: 'internal' }],
						give: [{ email: 'new@example.test', role: 'staff' }],
						mail: [{ email: 'new@example.test', link: 'sign-in' }],
					},
					'may not sign in by a link',
				],
			]
			for (const [changes, why] of cases) {
				const request = await w.ask(changes)
				expect(await w.warned(request.id)).toContain(why)
				const decided = await w.decide(request.id, w.ada)
				expect([decided.state, failureOf(decided.error).includes('nothing was done'), failureOf(decided.error).includes(why)]).toEqual([
					'failed',
					true,
					true,
				])
				// The agent reads that it failed, never what IAM says of the person.
				expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain(why)
			}
			expect(w.email.messages).toEqual([])
			expect(await w.rolesOf(w.cy)).toEqual(['staff'])
			expect(await w.byEmail('new@example.test')).toBeNull()
			// Given the role, or enabled, in the same request, they are mailed.
			const both = await w.ask({
				accounts: [{ email: 'eve@example.test', to: 'enabled' }],
				give: [{ email: 'dan@example.test', role: 'staff' }],
				mail: [{ email: 'dan@example.test', link: 'password' }, { email: 'eve@example.test', link: 'password' }],
			})
			expect((await w.decide(both.id, w.ada)).state).toBe('executed')
			expect(w.email.messages).toHaveLength(2)
			expect(await w.rolesOf(dan)).toEqual(['staff'])
		})

		test('a person invited to sign in by mail gets that link, and one whose role changes or who keeps another is mailed too', async () => {
			const w = await mailing()
			await w.give(w.cy, 'staff')
			for (const role of ['staff', 'support']) await w.give(w.eve, role)
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal', emailSignIn: true }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				change: [{ email: 'cy@example.test', role: 'staff', to: { role: 'support' } }],
				remove: [{ email: 'eve@example.test', role: 'staff' }],
				mail: [{ email: 'new@example.test', link: 'sign-in' }, { email: 'eve@example.test', link: 'password' }],
			})
			const decided = await w.decide(request.id, w.ada)
			expect({ state: decided.state, error: decided.error }).toEqual({ state: 'executed', error: undefined })
			const changed = await w.ask({
				change: [{ email: 'cy@example.test', role: 'support', to: { role: 'staff' } }],
				mail: [{ email: 'cy@example.test', link: 'password' }],
			})
			expect((await w.decide(changed.id, w.ada)).state).toBe('executed')
			expect(w.email.messages.map(({ to }) => to)).toEqual(['new@example.test', 'eve@example.test', 'cy@example.test'])
		})

		test('an answer that confirms no mail is not one, and a person who has another address by now is mailed nothing', async () => {
			const w = await mailing()
			for (const who of [w.cy, w.eve]) await w.give(who, 'staff')
			await w.iam.principals.enableEmailSignIn(w.cy.id, 'cy@example.test')
			const request = new Request(`${CONSOLE}/api/rpc`, { headers: { 'X-Fabrika-Token': 'token' } })
			const full = { delivery: 'email', email: 'cy@example.test', expiresAt: 1 }
			const { email: _, ...nobody } = full
			const { expiresAt: _end, ...endless } = full
			for (
				const [result, told] of [[full, 'sent'], [{}, 'unconfirmed'], [nobody, 'unconfirmed'], [endless, 'unconfirmed'], [{
					...full,
					email: 'eve@example.test',
				}, 'unconfirmed']]
			) {
				const answering = consoleIamApprover({ fetch: () => Promise.resolve(Response.json({ result })) }, request)
				for (const send of [answering?.sendSignInLink, answering?.sendPasswordLink]) {
					expect(await send?.({ principalId: 'p', email: 'Cy@example.test' }).then(() => 'sent', () => 'unconfirmed')).toBe(String(told))
				}
			}
			const { iamApprover } = await w.person(w.ada)
			for (const [send, principalId] of [[iamApprover?.sendSignInLink, w.cy.id], [iamApprover?.sendPasswordLink, w.eve.id]] as const) {
				const refused = await send?.({ principalId, email: 'other@example.test' }).then(() => null, (cause: unknown) => cause)
				expect(refused instanceof RpcError ? [refused.httpStatus, refused.message] : refused).toEqual([409, 'the person has another address by now'])
			}
			expect(w.email.messages).toEqual([])
		})

		test('without a mailer no link to set a password is made, and without an address of the application none leads there', async () => {
			const none = await world(STRICT_POLICY, true, [], { PASSWORD_ENABLED: 'true' })
			await none.iam.handoff.setReturnOrigins(APP, ['https://notes.example.test'])
			await none.give(none.cy, 'staff')
			const mail = [{ email: 'cy@example.test', link: 'password' }]
			expect((await none.decide((await none.ask({ mail })).id, none.ada)).error).toContain('mails no links to set a password')
			// IAM holds it too: an administrator it would hand the link to gets none under a request.
			const { iamApprover } = await none.person(none.ada)
			const asked = iamApprover?.sendPasswordLink({
				principalId: none.cy.id,
				app: APP,
				approvalRequest: { id: 'r', requester: { id: 'agent', label: 'agent' } },
			})
			const refused = await asked?.then(() => null, (cause: unknown) => cause)
			expect(refused instanceof RpcError ? [refused.httpStatus, refused.message] : refused).toEqual([
				409,
				'no email sender is configured, so the link cannot be mailed',
			])
			expect((await none.iam.audit.listAuditEvents({ limit: 200 })).some(({ action }) => action.startsWith('iam.password.'))).toBe(false)
			await closing?.()
			const w = await mailing()
			await w.iam.handoff.setReturnOrigins(APP, [])
			await w.give(w.cy, 'staff')
			expect((await w.decide((await w.ask({ mail })).id, w.ada)).error).toContain('IAM knows no address of notes@prod')
			expect(w.email.messages).toEqual([])
		})

		test('an administrator of the application mails only one who holds nothing beyond it', async () => {
			const w = await mailing()
			for (const who of [w.cy, w.eve]) await w.give(who, 'staff')
			for (const app of ['other@prod', CONSOLE_APP, null]) {
				const grant = await w.iam.grants.createGrant({ principalId: w.eve.id, app, roleKey: 'admin' })
				const beyond = await w.ask({ mail: [{ email: 'eve@example.test', link: 'password' }] })
				expect((await w.shownTo(w.uma, beyond.id)).approveRefusal).toContain('holds access outside the applications you administer')
				expect((await status(w.decide(beyond.id, w.uma))).status).toBe(403)
				expect((await status(w.decide(beyond.id, w.ada, w.agent))).status).toBe(403)
				await w.iam.grants.deleteGrant(grant.id)
			}
			expect(w.email.messages).toEqual([])
			expect((await w.decide((await w.ask({ mail: [{ email: 'cy@example.test', link: 'password' }] })).id, w.uma)).state).toBe('executed')
			expect(w.email.messages.map(({ to }) => to)).toEqual(['cy@example.test'])
		})

		test('the most links one request mails stay within the calls to IAM a decision on Workers may make', async () => {
			const w = await mailing()
			const names = Array.from({ length: 8 }, (_, index) => `p${index}`)
			for (const name of names) await w.give(await w.fixture.person(name), 'staff')
			const { id } = await w.ask({ mail: names.map((name) => ({ email: `${name}@example.test`, link: 'password' })) })
			const inputDigest = await w.digestOf(id)
			const uma = await w.person(w.uma)
			w.calls.iam = 0
			expect((await decideApprovalRequestUseCase(uma, { id, decision: 'approve', inputDigest })).state).toBe('executed')
			expect(w.calls.iam).toBeLessThanOrEqual(21)
			expect(w.email.messages).toHaveLength(8)
		})

		test('a person whose sign-in changed since the page was shown is mailed nothing', async () => {
			const w = await mailing()
			for (const who of [w.cy, w.eve]) await w.give(who, 'staff')
			const mail = ['cy', 'eve'].map((name) => ({ email: `${name}@example.test`, link: 'password' }))
			const waited = await w.ask({ mail })
			await w.iam.passwords.enableEnrollment(w.cy.id)
			expect((await w.decide(waited.id, w.ada)).state).toBe('stale')
			expect(w.email.messages).toEqual([])
			// And between two of its own mails.
			const running = await w.ask({ mail })
			const ada = await w.person(w.ada)
			const { iamApprover } = ada
			if (iamApprover === undefined) throw new Error('no approver')
			const late: ApprovalRequestContext = {
				...ada,
				iamApprover: {
					...iamApprover,
					sendPasswordLink: async (input) => {
						await iamApprover.sendPasswordLink(input)
						await w.iam.passwords.enableEnrollment(w.eve.id)
					},
				},
			}
			const decided = await w.decide(running.id, w.ada, late)
			expect([decided.state, decided.result]).toEqual(['failed', { steps: [{ step: 'mail', outcome: 'failed', set: ['cy@example.test password'] }] }])
			expect(w.email.messages.map(({ to }) => to)).toEqual(['cy@example.test'])
			// And for a person the request invites: another administrator turned their password on after the invitation.
			const inviting = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				mail: [{ email: 'new@example.test', link: 'password' }],
			})
			const meanwhile: ApprovalRequestContext = {
				...ada,
				iamApprover: {
					...iamApprover,
					createGrant: async (input) => {
						const outcome = await iamApprover.createGrant(input)
						await w.iam.passwords.enableEnrollment(input.principalId)
						return outcome
					},
				},
			}
			const invited = await w.decide(inviting.id, w.ada, meanwhile)
			expect([invited.state, invited.error?.includes('how they may sign in, changed')]).toEqual(['failed', true])
			expect(w.email.messages).toHaveLength(1)
		})

		test('a mail IAM does not confirm is not called sent, and an interrupted one is settled without mailing again', async () => {
			const failing = await mailing(new CapturingEmail('foreign'))
			await failing.give(failing.cy, 'staff')
			const mail = [{ email: 'cy@example.test', link: 'password' }]
			const unconfirmed = await failing.decide((await failing.ask({ mail })).id, failing.ada)
			expect([unconfirmed.state, unconfirmed.result]).toEqual(['failed', { steps: [{ step: 'mail', outcome: 'failed', set: [] }] }])
			expect(unconfirmed.error).toContain('signing in with a password may be on for them already')
			await closing?.()

			const w = await mailing()
			for (const who of [w.cy, w.eve]) await w.give(who, 'staff')
			const request = await w.ask({ mail: [...mail, { email: 'eve@example.test', link: 'password' }] })
			const ada = await w.person(w.ada)
			// The first mail went out and was recorded; Control stops before it records the second.
			let recorded = 0
			const stopping: ApprovalRequestContext = {
				...ada,
				repositories: {
					...ada.repositories,
					approvalRequests: new Proxy(ada.repositories.approvalRequests, {
						get: (target, key) => {
							if (key === 'recordProgress') {
								return (...input: Parameters<typeof target.recordProgress>) =>
									recorded++ === 0 ? target.recordProgress(...input) : Promise.reject(new Error('Control stopped'))
							}
							const value: unknown = Reflect.get(target, key)
							return typeof value === 'function' ? value.bind(target) : value
						},
					}),
				},
			}
			expect((await w.decide(request.id, w.ada, stopping)).state).toBe('unknown')
			await w.sweep()
			expect((await getApprovalRequestUseCase(w.agent, request.id)).result).toEqual({
				steps: [{ step: 'mail', outcome: 'failed', set: ['cy@example.test password'] }],
			})
			expect((await w.shownTo(w.ada, request.id)).error).toContain('it may have arrived or not')
			expect(w.email.messages).toHaveLength(2)

			// Stopped once every mail was recorded, it is done.
			const last = await w.ask({ mail: [{ email: 'eve@example.test', link: 'password' }] })
			const after: ApprovalRequestContext = {
				...ada,
				repositories: {
					...ada.repositories,
					approvalRequests: new Proxy(ada.repositories.approvalRequests, {
						get: (target, key) => {
							if (key === 'recordProgress') {
								return async (...input: Parameters<typeof target.recordProgress>) => {
									await target.recordProgress(...input)
									throw new Error('Control stopped')
								}
							}
							const value: unknown = Reflect.get(target, key)
							return typeof value === 'function' ? value.bind(target) : value
						},
					}),
				},
			}
			expect((await w.decide(last.id, w.ada, after)).state).toBe('unknown')
			await w.sweep()
			expect((await getApprovalRequestUseCase(w.agent, last.id)).state).toBe('executed')
			expect(w.email.messages).toHaveLength(3)
		})

		test('a mail interrupted after the steps before it is settled with those done, and is not sent again', async () => {
			const w = await mailing()
			const request = await w.ask({
				invite: [{ email: 'new@example.test', affiliation: 'internal' }],
				give: [{ email: 'new@example.test', role: 'staff' }],
				mail: [{ email: 'new@example.test', link: 'password' }],
			})
			const ada = await w.person(w.ada)
			let recorded = 0
			const stopping: ApprovalRequestContext = {
				...ada,
				repositories: {
					...ada.repositories,
					approvalRequests: new Proxy(ada.repositories.approvalRequests, {
						get: (target, key) => {
							if (key === 'recordProgress') {
								return (...input: Parameters<typeof target.recordProgress>) =>
									recorded++ < 2 ? target.recordProgress(...input) : Promise.reject(new Error('Control stopped'))
							}
							const value: unknown = Reflect.get(target, key)
							return typeof value === 'function' ? value.bind(target) : value
						},
					}),
				},
			}
			expect((await w.decide(request.id, w.ada, stopping)).state).toBe('unknown')
			expect(w.email.messages).toHaveLength(1)
			await w.sweep()
			const settled = await getApprovalRequestUseCase(w.agent, request.id)
			expect([settled.state, settled.result]).toEqual(['failed', {
				steps: [{ step: 'invite', outcome: 'done' }, { step: 'give', outcome: 'done' }, { step: 'mail', outcome: 'failed', set: [] }],
			}])
			expect(w.email.messages).toHaveLength(1)
		})

		test('a request that mails a person twice, or ends the way the link needs, is refused when it is asked', async () => {
			const w = await mailing()
			const cy = { email: 'cy@example.test' }
			const contradicting: readonly (readonly [Record<string, JsonValue>, string])[] = [
				[{ mail: [{ ...cy, link: 'password' }, { email: 'CY@example.test', link: 'sign-in' }] }, 'mailed twice'],
				[{ accounts: [{ ...cy, to: 'disabled' }], mail: [{ ...cy, link: 'password' }] }, 'is disabled by this request'],
				[{ accounts: [{ ...cy, to: 'internal' }], mail: [{ ...cy, link: 'sign-in' }] }, 'ends their sign-in by e-mail'],
			]
			for (const [changes, why] of contradicting) {
				const refused = await status(w.ask(changes))
				expect([refused.status, refused.message.includes(why)]).toEqual([400, true])
			}
			expect((await status(w.ask({ mail: Array.from({ length: 9 }, (_, index) => ({ email: `p${index}@example.test`, link: 'password' })) }))).status)
				.toBe(400)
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
			const { iamApprover } = uma
			if (iamApprover === undefined) throw new Error('no approver')
			const half = { ...uma, iamApprover: { ...iamApprover, standingAt: () => Promise.reject(new IamUnreachableError()) } }
			expect((await status(w.decide(request.id, w.uma, half))).status).toBe(503)
			expect(await w.rolesOf(w.cy)).toEqual([])
		})
	})
}
