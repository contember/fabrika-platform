// `memberChanges` (ADR-0111): what an application's job learns about the people whose access to it ended or came back.
// Every way access ends is recorded in the transaction that ends it, and the answer names only the application's own
// people, by id. Runs on SQLite always and on Postgres when `FABRIKA_TEST_POSTGRES_URL` names one.

import { type AppSchema, MAX_MEMBER_CHANGES_PAGE, type MemberChangesResult } from '@fabrika/auth-core'
import { ERASE_AFTER_DISABLED_SECONDS } from '@fabrika/iam-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { prop } from '../json'
import { memberChanges } from '../member-changes'
import { deleteUser, saveUser } from '../scim/users'
import { bearerRpc, consoleRpc, PEOPLE_SCHEMA, result } from './helpers/app-people'
import { createHarness } from './helpers/harness'
import { APP, CALLER_ENV, type MembershipFixture, membershipFixture, type Person } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`member-changes.test.ts ${skipReason}`)
}

const JOBS: AppSchema['workloads'] = [
	{ kind: 'job', name: 'personAccess', actions: ['notes.read'], memberChanges: true },
	{ kind: 'job', name: 'nightly', actions: ['notes.read'] },
	{ kind: 'webhook', name: 'github', actions: ['notes.read'] },
]
const SCHEMA: AppSchema = { ...PEOPLE_SCHEMA, workloads: JOBS }
const OTHER = 'billing@prod'
const WORKSPACE = { type: 'workspace', value: 'w1' }

interface Fixture extends MembershipFixture {
	exec(sql: string): Promise<void>
	/** The job's answer for the window from `since`, or for everyone. */
	ask(since: number | null, page?: { after?: string; limit?: number }): Promise<MemberChangesResult>
	/** The people of one full answer or window, by id. */
	states(since: number | null): Promise<Record<string, [string, number | null]>>
}

const postgresFixtures: PostgresFixture[] = []
afterEach(async () => {
	for (const fixture of postgresFixtures.splice(0)) await fixture.close()
})

async function store(name: string): Promise<{ repositories: IamRepositories; exec(sql: string): Promise<void> }> {
	if (name === 'SQLite') {
		const harness = createHarness()
		return {
			repositories: harness.repositories,
			exec(sql) {
				harness.sqlite.exec(sql)
				return Promise.resolve()
			},
		}
	}
	const fixture = await createPostgres('iam_member_changes', { max: 4 })
	postgresFixtures.push(fixture)
	return {
		repositories: createPostgresIamRepositories(fixture.db),
		async exec(sql) {
			await fixture.db.prepare(sql).run()
		},
	}
}

let seq = 0
const now = (): number => Math.floor(Date.now() / 1000)

async function fixture(backend: string): Promise<Fixture> {
	const { repositories, exec } = await store(backend)
	const f = await membershipFixture(repositories)
	const reconciled = await f.putSchema(SCHEMA)
	if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
	const token = await (await f.workload('job', 'personAccess')).token()
	const ask: Fixture['ask'] = (since, page = {}) => {
		seq += 1
		return memberChanges(f.services, CALLER_ENV, f.ctx, { app: APP, credential: token, requestId: `req-${seq}`, since, ...page })
	}
	return {
		...f,
		exec,
		ask,
		async states(since) {
			const answer = await ask(since)
			if (!answer.ok) throw new Error(`refused: ${answer.reason}`)
			return Object.fromEntries(answer.changes.map((change) => [change.principalId, [change.state, change.changedAt]]))
		},
	}
}

async function holding(f: Fixture, name: string, roleKey = 'staff', app = APP): Promise<Person> {
	const person = await f.person(name)
	await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: person.id, app, roleKey })
	return person
}

/** Move everything this application recorded and every grant an hour into the past, so a window from now sees none of it. */
async function anHourPasses(f: Fixture): Promise<void> {
	await f.exec('UPDATE app_access_changes SET changed_at = changed_at - 3600')
	await f.exec('UPDATE grants SET created_at = created_at - 3600')
}

async function grantOf(f: Fixture, person: Person, roleKey: string): Promise<string> {
	const grant = (await f.repositories.grants.getActiveGrants(person.id)).find((row) => row.role_key === roleKey && row.app === APP)
	if (grant === undefined) throw new Error(`no grant of ${roleKey}`)
	return grant.id
}

/** When the person was first given what it holds at the application. */
async function givenAt(f: Fixture, person: Person): Promise<number> {
	return Math.min(...(await f.repositories.grants.getActiveGrants(person.id)).filter((row) => row.app === APP).map((row) => row.created_at))
}

async function erase(f: Fixture, person: Person): Promise<void> {
	await f.repositories.principals.disablePrincipal(person.id)
	await f.exec(`UPDATE principals SET disabled_at = disabled_at - ${ERASE_AFTER_DISABLED_SECONDS + 1} WHERE id = '${person.id}'`)
	expect((await f.adminRpc('principals.erase', { principalId: person.id })).status).toBe(200)
}

const ACTOR = { tokenId: 'scim-token', requestId: 'req-scim' }

/** The next version of the application, without the role `staff`, which no other role is assigned by any more. */
const NEXT: AppSchema = {
	...SCHEMA,
	roles: Object.fromEntries(
		Object.entries(SCHEMA.roles).filter(([key]) => key !== 'staff').map(([key, role]) => [
			key,
			role.member === undefined
				? role
				: { ...role, member: { ...role.member, assignableBy: (role.member.assignableBy ?? []).filter((assigner) => assigner !== 'staff') } },
		]),
	),
}

/** Every way access ends or comes back that writes something, with the state it leaves. */
const WAYS: Record<string, { state: string; role?: string; run(f: Fixture, person: Person): Promise<unknown> }> = {
	'the console removes the grant': {
		state: 'no_access',
		run: async (f, person) => f.repositories.grants.deleteGrant(await grantOf(f, person, 'staff')),
	},
	'the console removes the grant set': {
		state: 'no_access',
		run: async (f, person) => f.repositories.grants.deleteGrantSet(await grantOf(f, person, 'staff'), person.id, event(person.id)),
	},
	'every grant of the person is removed': {
		state: 'no_access',
		run: (f, person) => f.repositories.grants.deleteGrantsForPrincipal(person.id),
	},
	'the console moves the grant to another application': {
		state: 'no_access',
		async run(f, person) {
			const read = await f.repositories.grants.getGrantSet(await grantOf(f, person, 'staff'))
			if (read === null) throw new Error('no grant')
			const moved = { principalId: person.id, app: OTHER, permissions: ['x.read'], scopeType: null, scopeValues: [] }
			expect(await f.repositories.grants.replaceGrantSet(read, moved, event(person.id))).toHaveLength(1)
		},
	},
	'an approved request removes the grant': {
		state: 'no_access',
		async run(f, person) {
			const provisioning = 'px_provisioning-key-of-this-suite'
			const gate = { app: APP, required: true, revision: 1 }
			expect((await bearerRpc(f, provisioning, 'grantApproval.set', gate, { FABRIKA_IAM_PROVISIONING_KEY: provisioning })).status).toBe(200)
			const [asker, approver] = [await f.person('asker'), await f.person('approver')]
			for (const administrator of [asker, approver]) await f.repositories.grants.createGrant({ principalId: administrator.id, roleKey: 'admin' })
			const asked = await consoleRpc(f, asker.id, 'grants.delete', { id: await grantOf(f, person, 'staff') })
			const id = prop(prop(result(asked.body), 'pending'), 'id')
			expect((await f.states(now()))[person.id]).toBeUndefined()
			expect((await consoleRpc(f, approver.id, 'grantRequests.decide', { id, decision: 'approve' })).status).toBe(200)
		},
	},
	"the application's own administrator removes the role": {
		state: 'no_access',
		async run(f, person) {
			const administrator = await f.person('app-administrator')
			await f.repositories.grants.createGrant({ principalId: administrator.id, app: APP, roleKey: 'administrator' })
			await f.exec("UPDATE grants SET created_at = created_at - 3600 WHERE role_key = 'administrator'")
			const removed = await consoleRpc(f, administrator.id, 'appPeople.revoke', { app: APP, role: 'staff', principalId: person.id })
			expect(removed).toMatchObject({ status: 200 })
		},
	},
	'a member manager revokes every role of the member': {
		state: 'no_access',
		role: 'editor',
		run: (f, person) =>
			f.repositories.membership.revokeMemberRoles(
				{ app: APP, principalId: person.id, scope: WORKSPACE, roles: ['editor', 'owner'], creatorRole: 'owner' },
				() => event(person.id),
			),
	},
	'a creator leaves a workspace another one holds': {
		state: 'no_access',
		role: 'owner',
		async run(f, person) {
			const other = await f.person('other-owner')
			const grant = { principalId: other.id, app: APP, roleKey: 'owner', scopeType: WORKSPACE.type, scopeValue: WORKSPACE.value }
			await f.repositories.grants.createRoleGrantUnlessHeld(grant)
			await f.exec(`UPDATE grants SET created_at = created_at - 3600 WHERE principal_id = '${other.id}'`)
			expect(await f.repositories.membership.deleteCreatorGrantUnlessLast(APP, person.id, 'owner', WORKSPACE)).toBe(true)
		},
	},
	'a member manager revokes the membership role': {
		state: 'no_access',
		role: 'editor',
		run: (f, person) => f.repositories.membership.deleteRoleGrant(APP, person.id, 'editor', WORKSPACE),
	},
	'an administrator disables the account': {
		state: 'disabled',
		run: async (f, person) => f.adminRpc('principals.update', { principalId: person.id, disabled: true }),
	},
	'the identity provider deactivates the account': {
		state: 'disabled',
		async run(f, person) {
			const record = await f.repositories.scim.getRecord(person.id)
			if (record === null) throw new Error('no record')
			await saveUser(f.services, ACTOR, record, {
				userName: record.email ?? '',
				externalId: null,
				displayName: null,
				givenName: null,
				familyName: null,
				email: record.email ?? '',
				active: false,
			})
		},
	},
	'the identity provider deletes the account': {
		state: 'disabled',
		async run(f, person) {
			const record = await f.repositories.scim.getRecord(person.id)
			if (record === null) throw new Error('no record')
			await deleteUser(f.services, ACTOR, record)
		},
	},
	'a new version of the application drops the role': {
		state: 'no_access',
		run: async (f) => expect((await f.putSchema(NEXT)).status).toBe(200),
	},
	'the policy the grant names is deleted': {
		state: 'no_access',
		run: (f) => f.repositories.appSchema.deleteRole(APP, 'staff'),
	},
	'the person is erased': { state: 'erased', run: erase },
	'the person is deleted': { state: 'erased', run: (f, person) => f.repositories.principals.deletePrincipal(person.id) },
}

/** Its grant stopped counting two hours ago, and no write says so. */
async function expired(f: Fixture, person: Person): Promise<void> {
	await f.exec(`UPDATE grants SET expires_at = ${now() - 7200} WHERE principal_id = '${person.id}'`)
}

/** The id of the person's one grant, expired or not. */
async function onlyGrant(f: Fixture, person: Person): Promise<string> {
	const [grant, ...more] = await f.repositories.grants.listGrants(person.id)
	if (grant === undefined || more.length > 0) throw new Error('expected one grant')
	return grant.id
}

/** Every way access comes back to a grant that is older than its loss: what loses it, and what returns it. */
const RETURNS: Record<string, { loses(f: Fixture, person: Person): Promise<unknown>; returns(f: Fixture, person: Person): Promise<unknown> }> = {
	'an expired grant is extended': {
		loses: expired,
		returns: async (f, person) => {
			const updated = await f.adminRpc('grants.update', { id: await onlyGrant(f, person), roleKey: 'staff', expiresAt: now() + 3600 })
			expect(updated.status).toBe(200)
		},
	},
	'an approved request extends an expired grant': {
		loses: expired,
		async returns(f, person) {
			const provisioning = 'px_provisioning-key-of-this-suite'
			const gate = { app: APP, required: true, revision: 1 }
			expect((await bearerRpc(f, provisioning, 'grantApproval.set', gate, { FABRIKA_IAM_PROVISIONING_KEY: provisioning })).status).toBe(200)
			const [asker, approver] = [await f.person('asker'), await f.person('approver')]
			for (const administrator of [asker, approver]) await f.repositories.grants.createGrant({ principalId: administrator.id, roleKey: 'admin' })
			const extended = { id: await onlyGrant(f, person), roleKey: 'staff', expiresAt: now() + 3600 }
			const asked = await consoleRpc(f, asker.id, 'grants.update', extended)
			const id = prop(prop(result(asked.body), 'pending'), 'id')
			expect((await consoleRpc(f, approver.id, 'grantRequests.decide', { id, decision: 'approve' })).status).toBe(200)
		},
	},
	'a grant of another application is moved here': {
		async loses(f, person) {
			await f.repositories.grants.createGrant({ principalId: person.id, app: OTHER, permissions: ['x.read'] })
			await f.repositories.grants.deleteGrant(await grantOf(f, person, 'staff'))
		},
		async returns(f, person) {
			const other = (await f.repositories.grants.getActiveGrants(person.id)).find((row) => row.app === OTHER)
			const read = await f.repositories.grants.getGrantSet(other?.id ?? '')
			if (read === null) throw new Error('no grant')
			const createdAt = Math.min(...read.rows.map((row) => row.created_at))
			const moved = { principalId: person.id, app: APP, roleKey: 'staff', scopeType: null, scopeValues: [], createdAt }
			expect(await f.repositories.grants.replaceGrantSet(read, moved, event(person.id))).toHaveLength(1)
		},
	},
	'a new version of the application has the role again': {
		loses: async (f) => expect((await f.putSchema(NEXT)).status).toBe(200),
		returns: async (f) => expect((await f.putSchema(SCHEMA)).status).toBe(200),
	},
	'the policy the grant names is made again': {
		loses: (f) => f.repositories.appSchema.deleteRole(APP, 'staff'),
		returns: (f) => f.repositories.appSchema.upsertRole({ app: APP, roleKey: 'staff', name: 'staff', permissions: ['notes.read'], origin: 'custom' }),
	},
}

for (const backend of ['SQLite', 'Postgres']) {
	describe.skipIf(backend === 'Postgres' && !hasPostgres)(`memberChanges on ${backend}`, () => {
		for (const [way, { loses, returns }] of Object.entries(RETURNS)) {
			test(`${way}: the person is active in the next window, at the time it is again, and nobody else is in it`, async () => {
				const f = await fixture(backend)
				const person = await holding(f, 'returner')
				await holding(f, 'colleague', 'support')
				await loses(f, person)
				await anHourPasses(f)
				const before = now()
				expect(await f.states(before)).toEqual({})
				expect((await f.states(null))[person.id]?.[0]).toBe('no_access')
				await returns(f, person)
				const window = await f.states(before)
				expect(Object.keys(window)).toEqual([person.id])
				expect(window[person.id]?.[0]).toBe('active')
				expect(window[person.id]?.[1]).toBeGreaterThanOrEqual(before)
			}, 30_000)
		}

		for (const [way, { state, role = 'staff', run }] of Object.entries(WAYS)) {
			test(`${way}: the person is ${state} in the next window, and nobody else is in it`, async () => {
				const f = await fixture(backend)
				const person = await f.person('leaver')
				await f.repositories.grants.createRoleGrantUnlessHeld({
					principalId: person.id,
					app: APP,
					roleKey: role,
					...(role !== 'staff' ? { scopeType: WORKSPACE.type, scopeValue: WORKSPACE.value } : {}),
				})
				await holding(f, 'colleague', 'support')
				await anHourPasses(f)
				const before = now()
				expect(await f.states(before)).toEqual({})
				await run(f, person)
				const window = await f.states(before)
				expect(Object.keys(window)).toEqual([person.id])
				expect(window[person.id]?.[0]).toBe(state)
				// An erased person was disabled long before; its record is the erasure's.
				expect(window[person.id]?.[1]).toBeGreaterThanOrEqual(before)
			}, 30_000)
		}

		test(
			'a version that holds an action through a relation only: whose grant named nothing else loses access, whose grant keeps an action does not',
			async () => {
				const f = await fixture(backend)
				const mail = { action: 'mail.read' }
				expect((await f.putSchema({ ...SCHEMA, actions: [...SCHEMA.actions, mail] })).status).toBe(200)
				const [emptied, shortened] = [await f.person('emptied'), await f.person('shortened')]
				await f.repositories.grants.createGrant({ principalId: emptied.id, app: APP, permissions: ['mail.read'] })
				await f.repositories.grants.createGrant({ principalId: shortened.id, app: APP, permissions: ['mail.read', 'notes.read'] })
				await anHourPasses(f)
				const before = now()
				expect((await f.putSchema({ ...SCHEMA, relationActions: [mail] })).status).toBe(200)
				expect((await f.repositories.grants.getActiveGrants(emptied.id)).filter(({ app }) => app === APP)).toEqual([])
				expect((await f.repositories.grants.getActiveGrants(shortened.id)).map(({ permissions }) => permissions)).toEqual(['["notes.read"]'])
				const window = await f.states(before)
				expect(Object.keys(window)).toEqual([emptied.id])
				expect(window[emptied.id]?.[0]).toBe('no_access')
				expect((await f.states(null))[shortened.id]?.[0]).toBe('active')
			},
			30_000,
		)

		test('removing one of two roles, or a grant at another application, leaves the person active', async () => {
			const f = await fixture(backend)
			const two = await holding(f, 'two-roles')
			await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: two.id, app: APP, roleKey: 'support' })
			const elsewhere = await holding(f, 'elsewhere')
			await f.repositories.grants.createGrant({ principalId: elsewhere.id, app: OTHER, permissions: ['x.read'] })
			await anHourPasses(f)
			const since = now()
			await f.repositories.grants.deleteGrant(await grantOf(f, two, 'support'))
			const other = (await f.repositories.grants.getActiveGrants(elsewhere.id)).find((row) => row.app === OTHER)
			await f.repositories.grants.deleteGrant(other?.id ?? '')
			expect((await f.states(since))[two.id]?.[0]).toBe('active')
			// What happened at the other application is not this one's to know, not even that something did.
			expect((await f.states(since))[elsewhere.id]).toBeUndefined()
			expect((await f.states(null))[elsewhere.id]).toEqual(['active', await givenAt(f, elsewhere)])
			expect(await givenAt(f, elsewhere)).toBeLessThan(since)
		}, 30_000)

		test('an account enabled again and a role given back arrive as active', async () => {
			const f = await fixture(backend)
			const back = await holding(f, 'back')
			const regranted = await holding(f, 'regranted')
			await f.repositories.principals.disablePrincipal(back.id)
			await f.repositories.grants.deleteGrant(await grantOf(f, regranted, 'staff'))
			await anHourPasses(f)
			const since = now()
			await f.adminRpc('principals.update', { principalId: back.id, disabled: false })
			await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: regranted.id, app: APP, roleKey: 'staff' })
			const window = await f.states(since)
			// At the time the access came back, not the one it had ended an hour before.
			expect(window[back.id]).toEqual(['active', expect.any(Number)])
			expect(window[back.id]?.[1]).toBeGreaterThanOrEqual(since)
			expect(window[regranted.id]).toEqual(['active', expect.any(Number)])
			expect(window[regranted.id]?.[1]).toBeGreaterThanOrEqual(since)
			// Another role of a person that has access is no change of it.
			const held = window[regranted.id]
			await f.exec(`UPDATE grants SET created_at = created_at - 60 WHERE principal_id = '${regranted.id}'`)
			await f.exec(`UPDATE app_access_changes SET changed_at = changed_at - 60 WHERE principal_id = '${regranted.id}'`)
			await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: regranted.id, app: APP, roleKey: 'support' })
			expect((await f.states(since - 120))[regranted.id]).toEqual(['active', (held?.[1] ?? 0) - 60])
		}, 30_000)

		test('an expired grant arrives by itself, at the time it expired, and an unexpired one does not', async () => {
			const f = await fixture(backend)
			const temporary = await f.person('temporary')
			await f.repositories.grants.createGrant({ principalId: temporary.id, app: APP, roleKey: 'staff', expiresAt: now() + 3600 })
			await anHourPasses(f)
			const since = now()
			expect(await f.states(since)).toEqual({})
			expect((await f.states(null))[temporary.id]).toEqual(['active', await givenAt(f, temporary)])
			await f.exec(`UPDATE grants SET expires_at = ${since - 5} WHERE principal_id = '${temporary.id}'`)
			expect(await f.states(since)).toEqual({ [temporary.id]: ['no_access', since - 5] })
			// Removing the grant that had expired changes nothing: the access had already ended.
			await f.repositories.grants.deleteGrantsForPrincipal(temporary.id)
			expect(await f.states(since)).toEqual({ [temporary.id]: ['no_access', since - 5] })
		}, 30_000)

		test('an administrator of the application and an inline grant count, a grant of every application makes nobody its person', async () => {
			const f = await fixture(backend)
			const admin = await f.person('installation-admin')
			await f.repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
			const local = await f.person('app-admin')
			await f.repositories.grants.createGrant({ principalId: local.id, app: APP, roleKey: 'admin' })
			const inline = await f.person('inline')
			await f.repositories.grants.createGrant({ principalId: inline.id, app: APP, permissions: ['notes.read'] })
			const all = await f.states(null)
			// The installation's administrator is not a person of the application: it is told nothing about it.
			expect(all[admin.id]).toBeUndefined()
			expect(all[local.id]).toEqual(['active', await givenAt(f, local)])
			expect(all[inline.id]).toEqual(['active', await givenAt(f, inline)])
		}, 30_000)

		test('a person that only signed in is one of its people, with no change to tell', async () => {
			const f = await fixture(backend)
			const visitor = await f.person('visitor')
			await f.exec(`INSERT INTO app_sign_ins (app, principal_id, signed_in_at) VALUES ('${APP}', '${visitor.id}', 1)`)
			expect(await f.states(null)).toEqual({ [visitor.id]: ['no_access', null] })
			const since = now()
			await f.repositories.principals.disablePrincipal(visitor.id)
			expect((await f.states(since))[visitor.id]?.[0]).toBe('disabled')
		}, 30_000)

		test('no answer ever names a person that has nothing to do with the application, not even its id', async () => {
			const f = await fixture(backend)
			const own = await holding(f, 'own')
			const strangers = [await f.person('never-here'), await f.person('other-app'), await f.person('erased-stranger')]
			await f.repositories.grants.createGrant({ principalId: strangers[1]?.id ?? '', app: OTHER, permissions: ['x.read'] })
			await f.repositories.grants.createGrant({ principalId: strangers[2]?.id ?? '', app: OTHER, permissions: ['x.read'] })
			await f.repositories.principals.disablePrincipal(strangers[0]?.id ?? '')
			await f.repositories.principals.disablePrincipal(strangers[1]?.id ?? '')
			await f.repositories.grants.deleteGrantsForPrincipal(strangers[1]?.id ?? '')
			if (strangers[2] !== undefined) await erase(f, strangers[2])
			// A key's own principal holds a grant here and is nobody: neither named, nor where a page ends.
			for (const id of ['00000000-key', 'zzzzzzzz-key']) {
				await f.exec(`INSERT INTO principals (id, type, label, created_at) VALUES ('${id}', 'service', 'key', 1)`)
				await f.repositories.grants.createGrant({ principalId: id, app: APP, permissions: ['notes.read'] })
			}
			for (const since of [null, 0, now() - 10]) {
				for (const limit of [1, 2, 500]) {
					const answer = await f.ask(since, { limit })
					expect(answer).toMatchObject({ ok: true, changes: [{ principalId: own.id }], next: null })
					const text = JSON.stringify(answer)
					for (const stranger of strangers) expect(text).not.toContain(stranger.id)
				}
			}
			// An answer is the id, the state and the time: no address, no name, no role.
			const answer = await f.ask(null)
			if (!answer.ok) throw new Error('refused')
			expect(answer.changes.map((change) => Object.keys(change).sort())).toEqual([['changedAt', 'principalId', 'state']])
		}, 30_000)

		test('pages run by principal id, cover everyone once and are bounded', async () => {
			const f = await fixture(backend)
			const people = await Promise.all(Array.from({ length: 7 }, (_, index) => holding(f, `page-${index}`)))
			const seen: string[] = []
			let after: string | undefined
			for (let page = 0; page < 10; page += 1) {
				const answer = await f.ask(null, { limit: 3, ...(after === undefined ? {} : { after }) })
				if (!answer.ok) throw new Error('refused')
				expect(answer.changes.length).toBeLessThanOrEqual(3)
				seen.push(...answer.changes.map((change) => change.principalId))
				if (answer.next === null) break
				after = answer.next
			}
			expect(seen).toEqual(people.map((person) => person.id).sort())
			for (const limit of [0, 1.5, MAX_MEMBER_CHANGES_PAGE + 1]) {
				expect(await f.ask(null, { limit })).toMatchObject({ ok: false, reason: 'invalid_request' })
			}
			expect(await f.ask(null, { after: '' })).toMatchObject({ ok: false, reason: 'invalid_request' })
		}, 30_000)

		test('the window reaches two minutes before the time it is asked from', async () => {
			const f = await fixture(backend)
			const person = await holding(f, 'overlap')
			await f.repositories.grants.deleteGrant(await grantOf(f, person, 'staff'))
			const at = now() - 600
			await f.exec(`UPDATE app_access_changes SET changed_at = ${at}`)
			expect(Object.keys(await f.states(at + 120))).toEqual([person.id])
			expect(await f.states(at + 121)).toEqual({})
		}, 30_000)

		test('what is left of an erased person goes 30 days later, a living person stays one of the people for good', async () => {
			const f = await fixture(backend)
			const erased = await holding(f, 'erased')
			const left = await holding(f, 'left')
			await erase(f, erased)
			await f.repositories.grants.deleteGrant(await grantOf(f, left, 'staff'))
			const day = 24 * 60 * 60
			const recordedAt = now()
			await f.repositories.accessChanges.pruneErased(recordedAt - 1)
			expect(Object.keys(await f.states(null)).sort()).toEqual([erased.id, left.id].sort())
			await f.exec(`UPDATE app_access_changes SET changed_at = changed_at - ${31 * day}`)
			expect(await f.repositories.accessChanges.pruneErased(now() - 30 * day)).toBe(1)
			expect(Object.keys(await f.states(null))).toEqual([left.id])
		}, 30_000)

		test('disabling a disabled account, or enabling an enabled one, records nothing', async () => {
			const f = await fixture(backend)
			const person = await holding(f, 'steady')
			await f.repositories.principals.disablePrincipal(person.id)
			await anHourPasses(f)
			const since = now()
			// Disabled already; and enabling somebody who is not disabled.
			const events = await f.repositories.audit.listAuditEvents({ limit: 100 })
			expect(await f.repositories.principals.disablePrincipal(person.id, event(person.id))).toBe(false)
			const active = await holding(f, 'enabled')
			await f.exec('UPDATE grants SET created_at = created_at - 7200')
			expect(await f.repositories.principals.enablePrincipal(active.id, event(active.id))).toBe(false)
			expect(await f.repositories.audit.listAuditEvents({ limit: 100 })).toHaveLength(events.length)
			expect(await f.states(since)).toEqual({})
		}, 30_000)
	})
}

function event(principalId: string) {
	return {
		requestId: 'req',
		principalId,
		principalLabel: 'x',
		app: APP,
		action: 'iam.principal.test',
		resourceType: 'principal',
	}
}

describe.skipIf(!hasPostgres)('memberChanges beside concurrent writers on Postgres', () => {
	test('two disablings at once disable once, record once and leave one audit row', async () => {
		const f = await fixture('Postgres')
		const person = await holding(f, 'raced')
		const answers = await Promise.all(Array.from({ length: 6 }, () => f.repositories.principals.disablePrincipal(person.id, event(person.id))))
		expect(answers.filter(Boolean)).toHaveLength(1)
		const events = await f.repositories.audit.listAuditEvents({ action: 'iam.principal.test', limit: 10 })
		expect(events).toHaveLength(1)
	}, 30_000)

	test('reconciles that drop a role and disablings of its holders do not wait for each other', async () => {
		const f = await fixture('Postgres')
		const people = await Promise.all(Array.from({ length: 12 }, (_, index) => holding(f, `crowd-${index}`)))
		for (const person of people) await f.repositories.grants.createGrant({ principalId: person.id, app: OTHER, permissions: ['x.read'] })
		await Promise.all([
			...people.map((person, index) =>
				index % 2 === 0 ? f.repositories.principals.disablePrincipal(person.id) : f.repositories.grants.deleteGrantsForPrincipal(person.id)
			),
			f.putSchema(NEXT),
			f.repositories.appSchema.deleteRole(OTHER, 'gone'),
		])
		const states = await f.states(null)
		for (const [index, person] of people.entries()) expect(states[person.id]?.[0]).toBe(index % 2 === 0 ? 'disabled' : 'no_access')
	}, 30_000)
})

describe('who may ask', () => {
	const refused = { ok: false, reason: 'not_allowed' } as const

	async function call(f: Fixture, credential: string | null, app = APP): Promise<MemberChangesResult> {
		return memberChanges(f.services, CALLER_ENV, f.ctx, { app, credential, requestId: 'req-who', since: null })
	}

	test('the declaring job alone: by its token and by its key', async () => {
		const f = await fixture('SQLite')
		await holding(f, 'person')
		const job = await f.workload('job', 'personAccess')
		expect((await call(f, await job.token())).ok).toBe(true)
		expect((await call(f, job.key)).ok).toBe(true)
	})

	test('a job without the declaration, and one whose declaration was withdrawn, are refused', async () => {
		const f = await fixture('SQLite')
		const nightly = await f.workload('job', 'nightly')
		expect(await call(f, await nightly.token())).toEqual(refused)
		const job = await f.workload('job', 'personAccess')
		const token = await job.token()
		const stripped = (JOBS ?? []).map((workload) => ({ ...workload, memberChanges: undefined }))
		expect((await f.putSchema({ ...SCHEMA, workloads: stripped })).status).toBe(200)
		expect(await call(f, token)).toEqual(refused)
	})

	test('a webhook, a person, an administrator, a provisioning key and nobody are refused', async () => {
		const f = await fixture('SQLite')
		const admin = await f.person('admin')
		await f.repositories.grants.createGrant({ principalId: admin.id, app: APP, roleKey: 'admin' })
		const webhook = await f.workload('webhook', 'github')
		for (const credential of [await webhook.token(), webhook.key, await admin.token()]) {
			expect(await call(f, credential)).toEqual({ ok: false, reason: 'invalid_token' })
		}
		expect(await call(f, null)).toEqual({ ok: false, reason: 'missing_token' })
		const key = `px_${'p'.repeat(43)}`
		expect(
			await memberChanges(f.services, { ...CALLER_ENV, FABRIKA_IAM_PROVISIONING_KEY: key }, f.ctx, {
				app: APP,
				credential: key,
				requestId: 'req-provisioning',
				since: null,
			}),
		).toEqual({ ok: false, reason: 'invalid_token' })
	})

	test("a job's token and key reach no other application, whatever the call names", async () => {
		const f = await fixture('SQLite')
		expect((await f.putSchema({ ...SCHEMA, workloads: [] }, OTHER)).status).toBe(200)
		await holding(f, 'theirs', 'staff', OTHER)
		const job = await f.workload('job', 'personAccess')
		expect(await call(f, await job.token(), OTHER)).toEqual({ ok: false, reason: 'invalid_token' })
		expect(await call(f, job.key, OTHER)).toEqual({ ok: false, reason: 'invalid_token' })
	})

	test('a schema where two jobs declare it is refused', async () => {
		const f = await fixture('SQLite')
		const both = (JOBS ?? []).map((workload) => (workload.kind === 'job' ? { ...workload, memberChanges: true as const } : workload))
		const response = await f.putSchema({ ...SCHEMA, workloads: both })
		expect(response.status).toBe(400)
	})
})
