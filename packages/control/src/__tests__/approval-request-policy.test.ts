// A named policy an agent asks for (ADR-0083 §8): what the page shows of whom it reaches, who may confirm it, and that
// exactly the confirmed policy is written, on both databases.

import { RpcError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { type ContractArtifact, permits, type RoleArtifact } from '@fabrika/auth-core'
import { CONTROL_ACTIONS, STRICT_POLICY } from '@fabrika/control-contract'
import { IAM_APP_ID, IAM_APP_SCHEMA, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { consoleRpc, PEOPLE_SCHEMA } from '../../../iam/src/__tests__/helpers/app-people'
import { adminTokenFor, CONSOLE_APP } from '../../../iam/src/__tests__/helpers/harness'
import { APP, CREATE_ENDPOINT, membershipFixture, ORIGIN as IAM_ORIGIN, type Person } from '../../../iam/src/__tests__/helpers/membership'
import { acceptInvitation } from '../../../iam/src/membership'
import { generateToken, hashToken } from '../../../iam/src/secret'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	challengeApprovalRequestUseCase,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { consoleIamApprover, iamGrantsReader } from '../approval/requests/iam'
import { iamPasskeyStepUp } from '../approval/step-up'
import { appScope } from '../iam'
import { iamProvisioningClient } from '../iam-provisioning'
import { iamAndControl, iamTransport, PROVISIONING_KEY } from './helpers/iam-and-control'
import { fixtureProtect } from './helpers/lock'
import { answerChallenge, consoleTokenHeaders, fakePasskeyIam } from './helpers/passkeys'
import { hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'

if (!hasPostgres) console.warn(`approval-request-policy.test.ts Postgres half ${skipReason}`)

const CONSOLE = 'https://console.example.test'
const CONTRACT: ContractArtifact = {
	...notesArtifact,
	...(PEOPLE_SCHEMA.members === undefined ? {} : { members: PEOPLE_SCHEMA.members }),
	actions: Object.fromEntries(PEOPLE_SCHEMA.actions.map(({ action }) => [action, action])),
	roles: Object.fromEntries(
		Object.entries(PEOPLE_SCHEMA.roles).map(([role, { permissions, member, external }]): [string, RoleArtifact] => [role, {
			grants: permissions,
			member: member === undefined ? null : { scope: member.scope, assignableBy: member.assignableBy ?? [] },
			...(external === undefined ? {} : { external }),
		}]),
	),
}
const OPS = { key: 'ops', name: 'Ops', permissions: ['notes.read', 'notes.write'] }

const status = async (promise: Promise<unknown>): Promise<{ status: number; message: string }> => {
	try {
		await promise
		return { status: 200, message: '' }
	} catch (error) {
		if (error instanceof ControlApiError) return { status: error.httpStatus, message: error.message }
		throw error
	}
}

for (const backend of iamAndControl) {
	describe.skipIf(backend.skip)(`a named policy as a request (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		afterEach(async () => {
			await closing?.()
			closing = null
		})

		async function world() {
			const now = () => Math.floor(Date.now() / 1000)
			const opened = await backend.open(now, 'request_policy')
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
			const cy = await fixture.person('cy')
			const provisioning = iamProvisioningClient({
				origin: IAM_ORIGIN,
				provisioningKey: PROVISIONING_KEY,
				fetch: (input, init) => transport.fetch(new Request(input, init)),
			})
			const iamGrants = iamGrantsReader(provisioning)
			await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
			await db.registry.upsertAppEnv(providerEnvironment('notes', 'prod'))
			await opened.controlDb.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?')
				.bind(crypto.randomUUID(), JSON.stringify({ version: 1, contract: CONTRACT, migrations: [], checker: '0.9.0' }), 'notes', 'prod').run()
			await fixtureProtect(db.registry, locks, { appId: 'notes', env: 'prod' }, true, Date.now, storedPolicy(STRICT_POLICY))

			const passkeys = fakePasskeyIam([ada.id, uma.id])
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
				const stepUp = iamPasskeyStepUp(passkeys.gateway, new Request(request.url, { headers: consoleTokenHeaders(who.id) }))
				return {
					...shared,
					auth: authOf(who.id, '*', null),
					admission: { request },
					...(iamApprover === null ? {} : { iamApprover }),
					...(stepUp === null ? {} : { stepUp }),
				}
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
			const ask = (input: Record<string, JsonValue>) =>
				createApprovalRequestUseCase(agent, { kind: 'policy', input: { appId: 'notes', env: 'prod', ...input } })
			const shownTo = async (who: Person, id: string) => getApprovalRequestUseCase(await person(who), id)
			async function decide(id: string, who: Person, context?: ApprovalRequestContext) {
				const { inputDigest } = await shownTo(ada, id)
				return decideApprovalRequestUseCase(context ?? await person(who), { id, decision: 'approve', inputDigest })
			}
			const askDelete = (key = 'ops') => createApprovalRequestUseCase(agent, { kind: 'policy.delete', input: { appId: 'notes', env: 'prod', key } })
			/** Approve with the passkey of `who`, answered for exactly this decision. */
			async function confirm(id: string, who: Person, changed: Partial<ApprovalRequestContext> = {}) {
				const context = { ...await person(who), ...changed }
				const { inputDigest } = await shownTo(ada, id)
				const input = { id, decision: 'approve' as const, inputDigest }
				const stepUp = answerChallenge(await challengeApprovalRequestUseCase(context, input), who.id)
				return decideApprovalRequestUseCase(context, { ...input, stepUp })
			}
			const policies = async () =>
				(await provisioning.policies.list({ app: APP })).items.map(({ key, name, description, permissions }) => ({
					key,
					name,
					...(description === undefined ? {} : { description }),
					permissions,
				}))
			const factsOf = async (id: string) => {
				const { description } = await shownTo(ada, id)
				return description.facts.map(({ label, value }) => `${label}: ${Array.isArray(value) ? '' : value.text}`)
			}
			const publish = async (contract: ContractArtifact) => {
				await opened.controlDb.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?')
					.bind(crypto.randomUUID(), JSON.stringify({ version: 1, contract, migrations: [], checker: '0.9.0' }), 'notes', 'prod').run()
			}
			/** What IAM answers `who` giving the role `auditor` to somebody. */
			const auditorBy = async (who: Person) =>
				(await consoleRpc(fixture, who.id, 'appPeople.grant', { app: APP, email: 'uma@example.test', role: 'auditor' })).status
			const sweep = () => sweepApprovalRequests({ repositories: db, lock: locks, iamGrants, provider: fakeControlProvider, now: () => now() + 3600 })
			return {
				iam,
				provisioning,
				iamGrants,
				ada,
				uma,
				cy,
				agent,
				person,
				ask,
				askDelete,
				shownTo,
				decide,
				confirm,
				policies,
				factsOf,
				publish,
				fixture,
				auditorBy,
				sweep,
			}
		}

		test('neither the agent nor one who only administers the people of the application may confirm a policy, and nobody else reads whom it reaches', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			const request = await w.ask(OPS)
			expect((await status(w.decide(request.id, w.ada, w.agent))).status).toBe(403)
			// A request one may not decide is not there for them.
			expect((await status(w.decide(request.id, w.uma))).status).toBe(404)
			expect((await status(w.shownTo(w.uma, request.id))).status).toBe(404)
			const shown = JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))
			for (const hidden of ['cy@example.test', 'is there', 'Gains', 'Holds it']) expect(shown).not.toContain(hidden)
			expect(await w.policies()).toEqual([{ ...OPS, permissions: ['notes.read'] }])
		})

		test('a new policy is written as confirmed, as the approver, with the request in the audit record', async () => {
			const w = await world()
			const request = await w.ask({ ...OPS, description: 'On call' })
			expect(await w.policies()).toEqual([])
			expect(await w.factsOf(request.id)).toEqual(expect.arrayContaining([
				'Allows: notes.read, notes.write',
				'In IAM: no policy of the key ops at notes@prod: it is new',
				'Who holds it: nobody',
			]))
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect(await w.policies()).toEqual([{ ...OPS, description: 'On call' }])
			const { items } = await w.provisioning.audit.list({ action: 'iam.policy.create' })
			expect([items[0]?.principalId, items[0]?.actorId]).toEqual([w.ada.id, null])
			expect(JSON.stringify(items[0])).toContain(request.id)
		})

		test('a change says what it gains and loses, who holds it, and what they may then give others', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read', 'notes.share'] } })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			const gone = await w.iam.grants.createGrant({ principalId: w.uma.id, app: APP, roleKey: 'ops', expiresAt: 1 })
			expect(gone).toBeDefined()
			const request = await w.ask({ ...OPS, permissions: ['notes.read', 'people.manage', 'people.list'] })
			const facts = await w.factsOf(request.id)
			expect(facts).toEqual(expect.arrayContaining([
				'In IAM: a policy of the key ops is there and is replaced',
				'Gains: people.list, people.manage',
				'Loses: notes.share',
				'Holds it: cy@example.test: ops',
				'Given application-wide, it lets its holder give others: reader, application-wide (may people.list); any other application-wide role whose every action they hold',
				'cy@example.test may newly give others, with what else they hold: reader application-wide (may people.list)',
			]))
			expect(facts.join('\n')).not.toContain('uma@example.test')
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect((await w.policies())[0]?.permissions).toEqual(['notes.read', 'people.manage', 'people.list'])
		})

		test('an action gained that completes what a holder may give with their other role is named and bound', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			const wider = { ...OPS, permissions: ['notes.read', 'notes.publish'] }
			const early = await w.ask(wider)
			expect((await w.factsOf(early.id)).join('\n')).not.toContain('may newly give')
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'administrator' })
			expect((await w.decide(early.id, w.ada)).state).toBe('stale')

			expect(await w.auditorBy(w.cy)).toBe(403)
			const request = await w.ask(wider)
			const facts = (await w.factsOf(request.id)).join('\n')
			expect(facts).toContain(
				'cy@example.test may newly give others, with what else they hold: auditor application-wide (may notes.publish, notes.read)',
			)
			// Nobody is invited to a role of the whole application.
			expect(facts).not.toContain('Open invitations')
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect(await w.auditorBy(w.cy)).toBe(200)
		})

		test('a wildcard that counts for nothing at a contract application hides nothing, and a key gives nobody anything', async () => {
			for (const stored of ['inline', 'policy'] as const) {
				const w = await world()
				const permissions = stored === 'policy' ? ['notes.*'] : ['notes.read']
				await w.iam.appSchema.upsertRole({ app: APP, roleKey: 'ops', name: 'Ops', permissions, origin: 'custom' })
				if (stored === 'inline') await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, permissions: ['notes.*'] })
				const robot = await w.iam.principals.createService('robot')
				for (const principalId of [w.cy.id, robot.id]) {
					for (const roleKey of ['ops', 'administrator']) await w.iam.grants.createGrant({ principalId, app: APP, roleKey })
				}
				expect(await w.auditorBy(w.cy)).toBe(403)
				const request = await w.ask({ ...OPS, permissions: ['notes.read', 'notes.publish'] })
				const facts = (await w.factsOf(request.id)).join('\n')
				expect(facts).toContain('cy@example.test may newly give others, with what else they hold: auditor application-wide')
				expect(facts).toContain('Holds it: robot')
				expect(facts).not.toContain('robot may newly give')
				await closing?.()
				closing = null
			}
		})

		test('the administrator of the application holds no action of a public procedure, so one gained counts', async () => {
			const w = await world()
			const auditor = { name: 'Auditor', permissions: ['notes.read'], via: { author: ['form.submit'] } }
			const schema = {
				...PEOPLE_SCHEMA,
				actions: [...PEOPLE_SCHEMA.actions, { action: 'form.submit' }],
				roles: { ...PEOPLE_SCHEMA.roles, auditor },
				workloads: [{ kind: 'public' as const, name: 'site.forms.submit', actions: ['form.submit'] }],
			}
			expect((await w.fixture.putSchema(schema)).status).toBe(200)
			await w.publish({ ...CONTRACT, actions: { ...CONTRACT.actions, 'form.submit': 'form.submit' } })
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			for (const roleKey of ['ops', 'admin']) await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey })
			expect(await w.auditorBy(w.cy)).toBe(403)
			const request = await w.ask({ ...OPS, permissions: ['notes.read', 'form.submit'] })
			expect((await w.factsOf(request.id)).join('\n')).toContain(
				'cy@example.test may newly give others, with what else they hold: auditor application-wide',
			)
			expect((await w.decide(request.id, w.ada)).state).toBe('executed')
			expect(await w.auditorBy(w.cy)).toBe(200)
		})

		test('a share link that an action gained counts towards is named', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.write'] } })
			const gaining = await w.ask({ ...OPS, permissions: ['notes.write', 'notes.read'] })
			expect((await w.factsOf(gaining.id)).join('\n')).toContain(
				'Share link shared: whoever holds all it takes makes one for a note, which lets anybody who has the link notes.read',
			)
			const other = await w.ask({ ...OPS, permissions: ['notes.write', 'notes.publish'] })
			expect((await w.factsOf(other.id)).join('\n')).not.toContain('Share link')
		})

		test('a share link is named for the action that issues one, too', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.write'] } })
			const request = await w.ask({ ...OPS, permissions: ['notes.write', 'notes.share'] })
			expect((await w.factsOf(request.id)).join('\n')).toContain('Share link shared')
		})

		test('a holder whose role ended while the request waited is no longer what the page showed', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			const end = Math.floor(Date.now() / 1000) + 600
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'administrator' })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops', expiresAt: end })
			const request = await w.ask({ ...OPS, permissions: ['notes.read', 'notes.publish'] })
			expect((await w.factsOf(request.id)).join('\n')).toContain('may newly give')
			setSystemTime(new Date((end + 1) * 1000))
			try {
				expect((await w.decide(request.id, w.ada)).state).toBe('stale')
			} finally {
				setSystemTime()
			}
			expect((await w.policies())[0]?.permissions).toEqual(['notes.read'])
		})

		test('what a holder could give only until sooner is named', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			for (const roleKey of ['ops', 'administrator']) await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, permissions: ['notes.publish'], expiresAt: Math.floor(Date.now() / 1000) + 3600 })
			const request = await w.ask({ ...OPS, permissions: ['notes.read', 'notes.publish'] })
			expect((await w.factsOf(request.id)).join('\n')).toContain('auditor application-wide, longer than now, without an end')
		})

		test('an open invitation that the change makes acceptable is named, also where nothing gives its role any more', async () => {
			for (const endpoint of [true, false]) {
				const w = await world()
				const { delegations, roles, ...rest } = PEOPLE_SCHEMA
				const editor = { name: 'Editor', permissions: ['notes.write'], member: { scope: 'workspace', assignableBy: ['support'] } }
				const schema = { ...rest, roles: { ...roles, editor } }
				expect((await w.fixture.putSchema({ ...schema, ...(delegations === undefined ? {} : { delegations }) })).status).toBe(200)
				await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
				for (const roleKey of ['ops', 'support']) await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey })
				const token = generateToken()
				await w.iam.membership.openInvitation({
					tokenHash: await hashToken(token),
					app: APP,
					scope: { type: 'workspace', value: 'ws-1' },
					roleKey: 'editor',
					email: 'ivy@example.test',
					invitedBy: w.cy.id,
					expiresAt: Math.floor(Date.now() / 1000) + 3600,
				})
				if (!endpoint) expect((await w.fixture.putSchema(schema)).status).toBe(200)
				const ivy = await w.iam.principals.getPrincipalById((await w.fixture.person('ivy')).id)
				if (ivy === null) throw new Error('nobody')
				const accept = async () => (await acceptInvitation(w.fixture.services, ivy, token, 'accept')).ok
				expect(await accept()).toBe(false)

				const request = await w.ask({ ...OPS, permissions: ['notes.read', 'notes.write'] })
				const facts = (await w.factsOf(request.id)).join('\n')
				expect(facts).toContain('Open invitations: one that cy@example.test sent can be accepted: editor in any workspace (may notes.write)')
				expect(facts.includes('cy@example.test may newly give others')).toBe(endpoint)
				await w.iam.principals.disablePrincipal(w.cy.id)
				const disabled = await w.ask({ ...OPS, permissions: ['notes.read', 'notes.write'] })
				expect((await w.factsOf(disabled.id)).join('\n')).toContain('one that cy@example.test (once enabled again) sent can be accepted')
				await w.iam.principals.enablePrincipal(w.cy.id)
				expect((await w.decide(request.id, w.ada)).state).toBe('executed')
				expect(await accept()).toBe(true)
				await closing?.()
				closing = null
			}
		})

		test('creating a place names no role there that nothing gives, and says what an old invitation still does', async () => {
			const w = await world()
			const { delegations = {}, ...rest } = PEOPLE_SCHEMA
			const create = delegations[CREATE_ENDPOINT]
			if (create === undefined) throw new Error('no endpoint creates a workspace')
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			for (const [given, schema] of [[true, PEOPLE_SCHEMA], [false, { ...rest, delegations: { [CREATE_ENDPOINT]: create } }]] as const) {
				expect((await w.fixture.putSchema(schema)).status).toBe(200)
				const facts = await w.factsOf((await w.ask({ ...OPS, permissions: ['notes.read', 'workspaces.create'] })).id)
				const gives = facts.filter((fact) => fact.includes('give others'))
				expect(gives).toHaveLength(2)
				for (const fact of gives) expect([fact.includes('owner'), fact.includes('manager')]).toEqual([true, given])
				expect(facts.filter((fact) => fact.startsWith('Roles in a workspace'))).toEqual(
					given ? [] : [
						'Roles in a workspace: no endpoint gives them now, but an invitation sent while one did can still be accepted; '
						+ 'whoever accepts one may make the invitations they sent themselves count again',
					],
				)
			}
		})

		test('a holder in one place newly gives nothing application-wide', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops', scopeType: 'workspace', scopeValue: 'ws-1' })
			const request = await w.ask({ ...OPS, permissions: ['notes.read', 'people.manage', 'people.list'] })
			expect((await w.factsOf(request.id)).join('\n')).not.toContain('may newly give')
		})

		test('a replacement renames the policy, removes a description it leaves out, and is recorded with the request', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, name: 'Old', description: 'On call' } })
			const request = await w.ask(OPS)
			expect(await w.factsOf(request.id)).toEqual(expect.arrayContaining([
				'Name in IAM: Old',
				'Description in IAM, removed: On call',
			]))
			// Whoever wrote the stored text, it is not Fabrika's own.
			const stored = (await w.shownTo(w.ada, request.id)).description.facts.filter(({ label }) => label.includes('in IAM') && label !== 'In IAM')
			expect(JSON.stringify(stored).match(/"agent":true/g)).toHaveLength(2)
			const decided = await w.decide(request.id, w.ada)
			expect([decided.state, decided.result]).toEqual(['executed', { key: 'ops' }])
			expect(await w.policies()).toEqual([OPS])
			expect(JSON.stringify((await w.provisioning.audit.list({ action: 'iam.policy.update' })).items[0])).toContain(request.id)
		})

		test('a contract that stops declaring an action before the approval closes the request', async () => {
			const w = await world()
			const request = await w.ask(OPS)
			const { 'notes.write': _, ...actions } = CONTRACT.actions
			await w.publish({ ...CONTRACT, actions })
			expect((await w.decide(request.id, w.ada)).state).toBe('stale')
			expect(await w.policies()).toEqual([])
		})

		test('a policy another administrator writes in the last moment is not overwritten', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			const theirs = { name: 'Theirs', permissions: ['notes.share'] }
			for (const key of ['ops', 'fresh']) {
				const request = await w.ask({ ...OPS, key })
				const ada = await w.person(w.ada)
				const { iamApprover } = ada
				if (iamApprover === undefined) throw new Error('no approver')
				const late: typeof iamApprover = {
					...iamApprover,
					createPolicy: async (input) => {
						await w.provisioning.policies.create({ app: APP, policy: { key, ...theirs } })
						await iamApprover.createPolicy(input)
					},
					updatePolicy: async (input) => {
						await w.provisioning.policies.update({ app: APP, key, policy: theirs })
						await iamApprover.updatePolicy(input)
					},
				}
				expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: late })).state).toBe('failed')
			}
			expect(await w.policies()).toEqual(expect.arrayContaining([{ key: 'ops', ...theirs }, { key: 'fresh', ...theirs }]))
		})

		test('a grant left from a deleted policy of the same key is named, since it counts at once', async () => {
			const w = await world()
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			const request = await w.ask(OPS)
			expect(await w.factsOf(request.id)).toContain(
				'Holds it at once: cy@example.test: ops, by a grant left from a policy or role of this key that is gone',
			)
		})

		test('a policy changed, or given to somebody, after the page was shown is not overwritten', async () => {
			const w = await world()
			await w.provisioning.policies.create({ app: APP, policy: { ...OPS, permissions: ['notes.read'] } })
			const edited = await w.ask(OPS)
			await w.provisioning.policies.update({ app: APP, key: 'ops', policy: { name: 'Ops', permissions: ['notes.share'] } })
			expect((await w.decide(edited.id, w.ada)).state).toBe('stale')
			const given = await w.ask(OPS)
			await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
			expect((await w.decide(given.id, w.ada)).state).toBe('stale')
			expect((await w.policies())[0]?.permissions).toEqual(['notes.share'])
		})

		test('a key of a role is warned of and never taken, and more grants than the page can name change nothing', async () => {
			const w = await world()
			for (const key of ['staff', 'admin']) {
				const request = await w.ask({ ...OPS, key })
				expect(JSON.stringify(await w.shownTo(w.ada, request.id))).toContain('no policy takes its key')
				// The requester is not told why, here or in the answer.
				expect(JSON.stringify(await getApprovalRequestUseCase(w.agent, request.id))).not.toContain('takes its key')
				expect((await w.decide(request.id, w.ada)).state).toBe('failed')
			}
			const iamGrants = { ...w.iamGrants, grantsAt: () => Promise.resolve({ items: [], more: true }) }
			const many = await createApprovalRequestUseCase({ ...w.agent, iamGrants }, { kind: 'policy', input: { appId: 'notes', env: 'prod', ...OPS } })
			expect((await w.decide(many.id, w.ada, { ...await w.person(w.ada), iamGrants })).state).toBe('failed')
			expect(await w.policies()).toEqual([])
		})

		test('only exact actions of the approved contract are asked for, each once', async () => {
			const w = await world()
			for (const permissions of [['*'], ['notes.*'], ['notes.read', 'unknown.action'], ['notes.read', 'notes.read'], []]) {
				expect((await status(w.ask({ ...OPS, permissions }))).status).toBe(400)
			}
			expect((await status(w.ask({ ...OPS, key: 'two words' }))).status).toBe(400)
			// One an agent's consent must name is still a grant's to give.
			await w.publish({ ...CONTRACT, consentActions: ['notes.publish'] })
			expect((await w.ask({ ...OPS, permissions: ['notes.publish'] })).state).toBe('pending')
		})

		test('an execution cut off is settled by what IAM holds, and writes nothing again', async () => {
			const w = await world()
			const old = { key: 'third', name: 'Third', permissions: ['notes.share'] }
			for (const policy of [old, { ...old, key: 'fourth' }]) await w.provisioning.policies.create({ app: APP, policy })
			for (const [key, written] of [['first', true], ['second', false], ['third', true], ['fourth', false]] as const) {
				const request = await w.ask({ ...OPS, key })
				const ada = await w.person(w.ada)
				const { iamApprover } = ada
				if (iamApprover === undefined) throw new Error('no approver')
				let writes = 0
				const cut = <T>(write: (input: T) => Promise<void>) => async (input: T) => {
					writes++
					if (written) await write(input)
					throw new Error('the connection was lost')
				}
				const lost = { ...iamApprover, createPolicy: cut(iamApprover.createPolicy), updatePolicy: cut(iamApprover.updatePolicy) }
				expect((await w.decide(request.id, w.ada, { ...ada, iamApprover: lost })).state).toBe('unknown')
				await w.sweep()
				const settled = await w.shownTo(w.ada, request.id)
				expect([settled.state, settled.result ?? null]).toEqual(written ? ['executed', { key }] : ['failed', null])
				expect(writes).toBe(1)
			}
			const held = new Map((await w.policies()).map(({ key, permissions }) => [key, permissions]))
			expect([held.get('first'), held.get('second'), held.get('third'), held.get('fourth')]).toEqual([
				OPS.permissions,
				undefined,
				OPS.permissions,
				old.permissions,
			])
		})

		describe('its deletion', () => {
			const KEPT = { key: 'kept', name: 'Kept', permissions: ['notes.read'] }
			async function seeded() {
				const w = await world()
				for (const policy of [OPS, KEPT]) await w.provisioning.policies.create({ app: APP, policy })
				await w.iam.grants.createGrant({ principalId: w.cy.id, app: APP, roleKey: 'ops' })
				return w
			}
			const keys = async (w: Awaited<ReturnType<typeof world>>) => (await w.policies()).map(({ key }) => key).sort()

			test('only an administrator of the installation confirms it, with a passkey, and whoever asked learns nothing of it', async () => {
				const w = await seeded()
				const { id } = await w.askDelete()
				expect((await w.shownTo(w.ada, id)).stepUp).toBe('webauthn')
				expect((await status(w.decide(id, w.ada, w.agent))).status).toBe(403)
				const without = await status(w.decide(id, w.ada))
				expect([without.status, without.message]).toEqual([403, expect.stringContaining('passkey')])
				expect((await status(w.confirm(id, w.uma))).status).toBe(404)
				expect((await status(w.shownTo(w.uma, id))).status).toBe(404)
				const shown = JSON.stringify(await getApprovalRequestUseCase(w.agent, id))
				for (const hidden of ['cy@example.test', 'Loses it', 'notes.write']) expect(shown).not.toContain(hidden)
				const missing = JSON.stringify(await getApprovalRequestUseCase(w.agent, (await w.askDelete('nothing')).id))
				expect(missing).not.toContain('nothing to delete')
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test('it says what goes and who loses it, and deletes that one policy, with the request in the audit record', async () => {
				const w = await seeded()
				const { id } = await w.askDelete()
				expect(await w.factsOf(id)).toEqual(expect.arrayContaining([
					'Name: Ops',
					'Allowed: notes.read, notes.write',
					'Loses it: cy@example.test: ops',
				]))
				expect((await w.confirm(id, w.ada)).state).toBe('executed')
				expect(await keys(w)).toEqual(['kept'])
				const { items } = await w.provisioning.audit.list({ action: 'iam.policy.delete' })
				expect(items[0]?.principalId).toBe(w.ada.id)
				expect(JSON.stringify(items[0])).toContain(id)
			})

			test('a policy, or who holds it, that changed since the page was drawn is not deleted', async () => {
				const w = await seeded()
				const changed = await w.askDelete()
				await w.provisioning.policies.update({ app: APP, key: 'ops', policy: { name: 'Ops', permissions: ['notes.read'] } })
				expect((await w.confirm(changed.id, w.ada)).state).toBe('stale')
				const held = await w.askDelete()
				await w.iam.grants.createGrant({ principalId: w.uma.id, app: APP, roleKey: 'ops' })
				expect((await w.confirm(held.id, w.ada)).state).toBe('stale')
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test('IAM refuses one that changed after Control read it', async () => {
				const w = await seeded()
				const { id } = await w.askDelete()
				const { iamApprover } = await w.person(w.ada)
				if (iamApprover === undefined) throw new Error('no approver')
				const late = {
					...iamApprover,
					deletePolicy: async (input: Parameters<typeof iamApprover.deletePolicy>[0]) => {
						await w.provisioning.policies.update({ app: APP, key: 'ops', policy: { name: 'Ops', permissions: ['notes.read'] } })
						await iamApprover.deletePolicy(input)
					},
				}
				expect((await w.confirm(id, w.ada, { iamApprover: late })).state).toBe('failed')
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test("a key IAM has no policy of, a role of the application's own included, deletes nothing", async () => {
				const w = await seeded()
				for (const key of ['nothing', 'staff']) {
					const { id } = await w.askDelete(key)
					expect(JSON.stringify((await w.shownTo(w.ada, id)).description)).toContain('There is nothing to delete')
					expect(await w.confirm(id, w.ada)).toMatchObject({ state: 'executed', result: { key, deleted: false } })
					// Whoever asked reads the same as of one that was there.
					const shown = await getApprovalRequestUseCase(w.agent, id)
					expect([shown.state, shown.result, JSON.stringify(shown).includes('no policy')]).toEqual(['executed', undefined, false])
				}
				expect((await status(w.askDelete('two words'))).status).toBe(400)
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test('one that appears after a person confirmed there is none stays', async () => {
				const w = await seeded()
				const { id } = await w.askDelete('late')
				const { iamApprover } = await w.person(w.ada)
				if (iamApprover === undefined) throw new Error('no approver')
				const asked: string[] = []
				const watched = { ...iamApprover, deletePolicy: async (input: Parameters<typeof iamApprover.deletePolicy>[0]) => void asked.push(input.key) }
				expect(await w.confirm(id, w.ada, { iamApprover: watched })).toMatchObject({ state: 'executed', result: { deleted: false } })
				expect(asked).toEqual([])
			})

			test('an IAM that does not know the procedure deletes nothing', async () => {
				const w = await seeded()
				const { id } = await w.askDelete()
				const { iamApprover } = await w.person(w.ada)
				if (iamApprover === undefined) throw new Error('no approver')
				const unknown = new RpcError({ type: 'not_found', message: 'unknown procedure', httpStatus: 404 })
				expect((await w.confirm(id, w.ada, { iamApprover: { ...iamApprover, deletePolicy: () => Promise.reject(unknown) } })).state).toBe('failed')
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test('one with more grants than the page can name is not deleted', async () => {
				const w = await seeded()
				const iamGrants = { ...w.iamGrants, grantsAt: () => Promise.resolve({ items: [], more: true }) }
				const asked = async (key: string) =>
					(await createApprovalRequestUseCase({ ...w.agent, iamGrants }, { kind: 'policy.delete', input: { appId: 'notes', env: 'prod', key } })).id
				const id = await asked('ops')
				expect((await w.shownTo(w.ada, id)).description.warnings?.map(({ text }) => text).join()).toContain('cannot name everyone who loses')
				expect((await w.confirm(id, w.ada, { iamGrants })).state).toBe('failed')
				expect(JSON.stringify((await w.shownTo(w.ada, id)).description)).not.toContain('nobody holds it')
				expect((await w.confirm(await asked('absent'), w.ada, { iamGrants })).state).toBe('failed')
				expect(await keys(w)).toEqual(['kept', 'ops'])
			})

			test('a deletion cut off is settled by what IAM holds', async () => {
				const w = await seeded()
				for (const [key, written] of [['ops', true], ['kept', false]] as const) {
					const { id } = await w.askDelete(key)
					const { iamApprover } = await w.person(w.ada)
					if (iamApprover === undefined) throw new Error('no approver')
					const lost = {
						...iamApprover,
						deletePolicy: async (input: Parameters<typeof iamApprover.deletePolicy>[0]) => {
							if (written) await iamApprover.deletePolicy(input)
							throw new Error('the connection was lost')
						},
					}
					expect((await w.confirm(id, w.ada, { iamApprover: lost })).state).toBe('unknown')
					await w.sweep()
					expect((await w.shownTo(w.ada, id)).state).toBe(written ? 'executed' : 'failed')
				}
				expect(await keys(w)).toEqual(['kept'])
			})
		})
	})
}
