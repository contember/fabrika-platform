// An application's own people: the directory over every principal holding one of its roles
// (`listAppMembers`), and the administration of its global roles by whoever holds its `members.manage` globally there,
// through IAM's administration API and audited by IAM, with no installation admin involved.

import type { AppSchema } from '@fabrika/auth-core'
import { IAM_APP_ID } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { AuditWriter, MintReadRepository, type MintSnapshot } from '../db'
import { prop } from '../json'
import { listAppMembers } from '../membership'
import { resolvePermissionsAt } from '../resolve'
import { hashToken } from '../secret'
import { mintFromKey } from '../tokens'
import { bearerRpc, consoleRpc, DelegatedBetweenCheckAndWrite, errorType, PEOPLE_SCHEMA, result, WIDENED_STAFF_SCHEMA } from './helpers/app-people'
import { CONSOLE_APP, createHarness, TEST_SIGNING_ENV, TestSqlDatabase } from './helpers/harness'
import { APP, CALLER_ENV, type MembershipFixture, membershipFixture, NOTES_SCHEMA, type Person } from './helpers/membership'

let seq = 0

async function people(schema: AppSchema = PEOPLE_SCHEMA): Promise<MembershipFixture> {
	const f = await membershipFixture(createHarness().repositories)
	expect((await f.putSchema(schema)).status).toBe(200)
	return f
}

/** `people()` whose delegated changes run `grants.between` after their check and before their write. */
async function racing(): Promise<{ f: MembershipFixture; grants: DelegatedBetweenCheckAndWrite }> {
	const h = createHarness()
	const db = new TestSqlDatabase(h.sqlite)
	const grants = new DelegatedBetweenCheckAndWrite(db, new AuditWriter(db, 'sqlite'))
	const f = await membershipFixture({ ...h.repositories, grants })
	expect((await f.putSchema(PEOPLE_SCHEMA)).status).toBe(200)
	return { f, grants }
}

/** The authority batch of `appPeople.*`, with `after` run once after it, as a concurrent writer would. */
class PeopleReadsRacing extends MintReadRepository {
	after: (() => Promise<void>) | null = null

	override async forAppPeople(...input: Parameters<MintReadRepository['forAppPeople']>): Promise<MintSnapshot> {
		const snapshot = await super.forAppPeople(...input)
		const after = this.after
		this.after = null
		await after?.()
		return snapshot
	}
}

async function holding(f: MembershipFixture, name: string, roleKey: string): Promise<Person> {
	const person = await f.person(name)
	await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: person.id, app: APP, roleKey })
	return person
}

async function directory(f: MembershipFixture, person: Person, page: { after?: string; limit?: number } = {}) {
	seq += 1
	return listAppMembers(f.services, CALLER_ENV, f.ctx, { app: APP, credential: await person.token(), requestId: `people-${seq}`, ...page })
}

describe("the application's directory", () => {
	test('lists every principal holding a role of the application, global or in a value, with its roles', async () => {
		const f = await people()
		const reader = await holding(f, 'reader', 'reader')
		const staff = await holding(f, 'staff', 'staff')
		const editor = await f.person('editor')
		await f.repositories.grants.createRoleGrantUnlessHeld({
			principalId: editor.id,
			app: APP,
			roleKey: 'editor',
			scopeType: 'workspace',
			scopeValue: 'w1',
		})
		await f.person('stranger')

		const listed = await directory(f, reader)
		if (!listed.ok) throw new Error(`no directory: ${listed.reason}`)
		expect(Object.fromEntries(listed.members.map((member) => [member.principalId, member.roles]))).toEqual({
			[reader.id]: [{ role: 'reader', scope: null }],
			[staff.id]: [{ role: 'staff', scope: null }],
			[editor.id]: [{ role: 'editor', scope: { type: 'workspace', value: 'w1' } }],
		})
		// Without `directory: 'labels'` the list action sees no label, and never an address or a sign-in.
		expect(listed.members.map((member) => [member.label, member.email, member.lastSignInAt])).toEqual([[null, null, null], [null, null, null], [
			null,
			null,
			null,
		]])
		expect(listed.next).toBeNull()
	})

	test("labels under directory: 'labels'; addresses only to the application's members.manage", async () => {
		const f = await people({ ...PEOPLE_SCHEMA, directory: 'labels' })
		const reader = await holding(f, 'reader', 'reader')
		const administrator = await holding(f, 'administrator', 'administrator')
		const asReader = await directory(f, reader)
		if (!asReader.ok) throw new Error('no directory')
		expect(asReader.members.map((member) => [member.label, member.email]).sort()).toEqual([
			['administrator@example.test', null],
			['reader@example.test', null],
		])
		const asAdministrator = await directory(f, administrator)
		if (!asAdministrator.ok) throw new Error('no directory')
		expect(asAdministrator.members.map((member) => member.email).sort()).toEqual(['administrator@example.test', 'reader@example.test'])
	})

	test('pages run by principal id, at most the bound', async () => {
		const f = await people()
		const reader = await holding(f, 'reader', 'reader')
		for (const name of ['a', 'b', 'c']) await holding(f, `staff-${name}`, 'staff')
		const first = await directory(f, reader, { limit: 3 })
		if (!first.ok || first.next === null) throw new Error('expected a full first page')
		const second = await directory(f, reader, { after: first.next, limit: 3 })
		if (!second.ok) throw new Error('expected a second page')
		expect(second.next).toBeNull()
		const ids = [...first.members, ...second.members].map((member) => member.principalId)
		expect(ids).toHaveLength(4)
		expect([...ids].sort()).toEqual(ids)
		expect(await directory(f, reader, { limit: 101 })).toMatchObject({ ok: false, reason: 'invalid_request' })
	})

	test('needs the list action held globally, and an application that declares no people has no directory', async () => {
		const f = await people()
		const scopedReader = await f.person('scoped-reader')
		await f.repositories.grants.createGrant({
			principalId: scopedReader.id,
			app: APP,
			permissions: ['people.list'],
			scopeType: 'workspace',
			scopeValue: 'w1',
		})
		expect(await directory(f, scopedReader)).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await directory(f, await holding(f, 'staff', 'staff'))).toEqual({ ok: false, reason: 'not_allowed' })

		const without = await people(NOTES_SCHEMA)
		expect(await directory(without, await holding(without, 'staff', 'staff'))).toMatchObject({ ok: false, reason: 'invalid_request' })
	})

	test('the reconcile refuses a members action outside the catalog, and a directory without members', async () => {
		const f = await membershipFixture(createHarness().repositories)
		expect((await f.putSchema({ ...PEOPLE_SCHEMA, members: { manage: 'people.manage', list: 'people.everyone' } })).status).toBe(400)
		expect((await f.putSchema({ ...NOTES_SCHEMA, directory: 'labels' })).status).toBe(400)
	})
})

describe("the application's administrator grants and revokes its global roles in IAM", () => {
	test('a grant by address writes the role and its audit row under the application; repeating it answers the same', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const newcomer = await f.person('newcomer')

		const apps = await consoleRpc(f, administrator.id, 'appPeople.apps', null)
		expect(apps.status).toBe(200)
		expect(prop(result(apps.body), 'items')).toEqual([{
			app: APP,
			displayName: null,
			// `auditor` and `starter` grant what the administrator lacks; `editor` and `publisher` are membership roles.
			roles: [
				{
					key: 'administrator',
					name: 'Administrator',
					permissions: ['people.manage', 'people.list', 'notes.read', 'notes.write', 'notes.share', 'notes.admin'],
				},
				{ key: 'reader', name: 'Reader', permissions: ['people.list'] },
				{ key: 'staff', name: 'Staff', permissions: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'] },
				{ key: 'support', name: 'Support', permissions: ['notes.read', 'notes.admin'] },
			],
			// The names of what a person may hold and the administrator cannot give: no permissions, and never a way to give it.
			otherRoles: [
				{ key: 'auditor', name: 'Auditor', scope: null },
				{ key: 'editor', name: 'Editor', scope: 'workspace' },
				{ key: 'manager', name: 'Manager', scope: 'workspace' },
				{ key: 'owner', name: 'Owner', scope: 'workspace' },
				{ key: 'publisher', name: 'Publisher', scope: 'workspace' },
				{ key: 'starter', name: 'Starter', scope: null },
				{ key: 'admin', name: 'Admin', scope: null },
			],
		}])

		const granted = await consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'Newcomer@Example.test' })
		expect(granted).toEqual({ status: 200, body: { result: { principalId: newcomer.id, role: 'staff', granted: true } } })
		const principal = await f.repositories.principals.getPrincipalById(newcomer.id)
		if (principal === null) throw new Error('fixture')
		expect((await resolvePermissionsAt(f.services, principal, APP)).map((entry) => entry.action).sort()).toEqual([
			'notes.admin',
			'notes.read',
			'notes.share',
			'notes.write',
		])
		const events = await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })
		expect(events.map((event) => [event.app, event.principal_id, event.resource_type])).toEqual([[APP, administrator.id, 'grant']])
		expect(JSON.stringify(events)).not.toContain('newcomer@example.test')

		expect(await consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'newcomer@example.test' })).toEqual({
			status: 200,
			body: { result: { principalId: newcomer.id, role: 'staff', granted: false } },
		})
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })).toHaveLength(1)

		const listed = await consoleRpc(f, administrator.id, 'appPeople.list', { app: APP })
		expect(prop(result(listed.body), 'members')).toContainEqual(expect.objectContaining({ principalId: newcomer.id, email: 'newcomer@example.test' }))
	})

	test('a grant ends no later than the administrator grants behind it (S8)', async () => {
		const f = await people()
		const administrator = await f.person('administrator')
		const until = Math.floor(Date.now() / 1000) + 3600
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: administrator.id, app: APP, roleKey: 'administrator', expiresAt: until })
		const newcomer = await f.person('newcomer')
		const granted = await consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'newcomer@example.test' })
		expect(granted.status).toBe(200)
		const grants = (await f.repositories.grants.listGrants(newcomer.id)).filter((grant) => grant.role_key === 'staff')
		expect(grants.map((grant) => grant.expires_at)).toEqual([until])
	})

	test('a grant over an expired one renews it in place with its audit row; an unexpired one stays', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const newcomer = await f.person('newcomer')
		const lapsed = await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: newcomer.id, app: APP, roleKey: 'staff', expiresAt: 1 })
		if (lapsed === null) throw new Error('fixture')
		const grant = () => consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'newcomer@example.test' })

		expect(await grant()).toEqual({ status: 200, body: { result: { principalId: newcomer.id, role: 'staff', granted: true } } })
		const staff = (await f.repositories.grants.listGrants(newcomer.id)).filter((row) => row.role_key === 'staff')
		expect(staff.map((row) => [row.id, row.expires_at, row.granted_by])).toEqual([[lapsed.id, null, administrator.id]])
		const events = await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })
		expect(events.map((event) => event.resource_id)).toEqual([lapsed.id])

		expect(await grant()).toEqual({ status: 200, body: { result: { principalId: newcomer.id, role: 'staff', granted: false } } })
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })).toHaveLength(1)
	})

	test('a revoke removes the global grant with its audit row; repeating it answers the same', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const staff = await holding(f, 'staff', 'staff')
		expect(await consoleRpc(f, administrator.id, 'appPeople.revoke', { app: APP, role: 'staff', principalId: staff.id })).toEqual({
			status: 200,
			body: { result: { revoked: true } },
		})
		expect((await f.repositories.grants.listGrants(staff.id)).map((grant) => grant.role_key)).toEqual([])
		const events = await f.repositories.audit.listAuditEvents({ action: 'iam.grant.revoke', limit: 10 })
		expect(events.map((event) => [event.app, event.principal_id])).toEqual([[APP, administrator.id]])
		expect(await consoleRpc(f, administrator.id, 'appPeople.revoke', { app: APP, role: 'staff', principalId: staff.id })).toEqual({
			status: 200,
			body: { result: { revoked: false } },
		})
	})

	test('it gives no role it could not hold, no membership role or built-in, no unknown person, and no external one', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await f.person('target')
		const grant = (role: string, email = 'target@example.test') => consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role, email })

		for (const role of ['auditor', 'editor', 'admin', 'nonexistent']) {
			const refused = await grant(role)
			expect([role, refused.status, errorType(refused.body)]).toEqual([role, 403, 'forbidden'])
		}
		const unknown = await grant('staff', 'nobody@example.test')
		expect([unknown.status, errorType(unknown.body)]).toEqual([404, 'not_found'])
		await f.external('partner')
		const refused = await grant('staff', 'partner@partner.test')
		expect([refused.status, errorType(refused.body)]).toEqual([409, 'conflict'])
		expect((await f.repositories.grants.listGrants(target.id)).length).toBe(0)
	})

	test('it gives no role whose relation actions (via) it does not hold globally', async () => {
		const f = await people({
			...PEOPLE_SCHEMA,
			actions: [...PEOPLE_SCHEMA.actions, { action: 'notes.secret' }],
			roles: {
				...PEOPLE_SCHEMA.roles,
				assistant: { name: 'Assistant', permissions: [], via: { author: ['notes.secret'] } },
				helper: { name: 'Helper', permissions: [], via: { author: ['notes.read'] } },
			},
		})
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await f.person('target')
		const grant = (role: string) => consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role, email: 'target@example.test' })

		const refused = await grant('assistant')
		expect([refused.status, errorType(refused.body)]).toEqual([403, 'forbidden'])
		expect((await f.repositories.grants.listGrants(target.id)).length).toBe(0)
		expect((await grant('helper')).status).toBe(200)
	})

	test('a person without the application members.manage administers nothing, and gets the answer of an unknown application', async () => {
		const f = await people()
		const staff = await holding(f, 'staff', 'staff')
		await f.person('target')
		expect(prop(result((await consoleRpc(f, staff.id, 'appPeople.apps', null)).body), 'items')).toEqual([])
		for (const app of [APP, 'nowhere@prod']) {
			const refused = await consoleRpc(f, staff.id, 'appPeople.grant', { app, role: 'staff', email: 'target@example.test' })
			expect([app, refused.status, errorType(refused.body)]).toEqual([app, 404, 'not_found'])
		}
		// The administrator of the application holds no authority over another one's people.
		const administrator = await holding(f, 'administrator', 'administrator')
		const elsewhere = await consoleRpc(f, administrator.id, 'appPeople.list', { app: 'notes@stage' })
		expect([elsewhere.status, errorType(elsewhere.body)]).toEqual([404, 'not_found'])
		for (const app of [APP, 'notes@stage']) {
			const caller = app === APP ? staff : administrator
			const refused = await consoleRpc(f, caller.id, 'appPeople.holders', { app })
			expect([app, refused.status, errorType(refused.body)]).toEqual([app, 404, 'not_found'])
		}
		// A refused read records nothing: it read nothing.
		for (const caller of [staff, administrator]) {
			expect(await f.repositories.audit.listAuditEvents({ action: 'iam.admin.access', principalId: caller.id, limit: 10 })).toEqual([])
		}
	})

	test('a user key the proxy exchanged for a console token administers nothing: only a signed-in session does', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await f.person('target')
		const key = 'px_console-bound-key'
		await f.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			principalId: administrator.id,
			app: CONSOLE_APP,
			issuedBy: administrator.id,
			grants: [{ action: 'iam.principals.read' }],
		})
		// What the proxy does with a `px_` bearer at the console: mint a token of the console's audience from the key.
		const minted = await mintFromKey(f.services, TEST_SIGNING_ENV, { app: CONSOLE_APP, key, requestId: 'proxy-mint' })
		if (!minted.result.ok) throw new Error(`no token: ${minted.result.reason}`)
		const bearer = minted.result.token
		for (
			const [method, input] of [
				['appPeople.apps', null],
				['appPeople.list', { app: APP }],
				['appPeople.holders', { app: APP }],
				['appPeople.grant', { app: APP, role: 'staff', email: 'target@example.test' }],
				['appPeople.revoke', { app: APP, role: 'administrator', principalId: administrator.id }],
				['appPeople.change', { app: APP, principalId: administrator.id, from: 'administrator', to: 'staff' }],
			] as const
		) {
			const refused = await bearerRpc(f, bearer, method, input)
			expect([method, refused.status, errorType(refused.body)]).toEqual([method, 403, 'forbidden'])
		}
		expect((await f.repositories.grants.listGrants(target.id)).length).toBe(0)
		expect((await f.repositories.grants.listGrants(administrator.id)).map((grant) => grant.role_key)).toEqual(['administrator'])
	})

	test('a reconcile widening the role between the check and the write: the grant writes nothing and records nothing', async () => {
		const { f, grants } = await racing()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await f.person('target')
		grants.between = async () => expect((await f.putSchema(WIDENED_STAFF_SCHEMA)).status).toBe(200)
		const refused = await consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'target@example.test' })
		expect([refused.status, errorType(refused.body)]).toEqual([409, 'conflict'])
		expect(await f.repositories.grants.listGrants(target.id)).toEqual([])
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })).toEqual([])
	})

	test('a reconcile widening the role between the authority read and the role check: nothing waits for approval', async () => {
		const h = createHarness()
		const db = new TestSqlDatabase(h.sqlite)
		const mintReads = new PeopleReadsRacing(db, 'sqlite')
		const f = await membershipFixture({ ...h.repositories, mintReads })
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await f.person('target')
		const staff = await holding(f, 'staff', 'staff')
		for (
			const [method, input] of [
				['appPeople.grant', { app: APP, role: 'staff', email: 'target@example.test' }],
				['appPeople.revoke', { app: APP, role: 'staff', principalId: staff.id }],
			] as const
		) {
			expect((await f.putSchema(PEOPLE_SCHEMA)).status).toBe(200)
			await db.prepare('INSERT INTO app_grant_approvals (app, required, revision, updated_at) VALUES (?, 1, 1, 1) ON CONFLICT DO NOTHING').bind(APP)
				.run()
			let widened = false
			mintReads.after = async () => {
				expect((await f.putSchema(WIDENED_STAFF_SCHEMA)).status).toBe(200)
				widened = true
			}
			const refused = await consoleRpc(f, administrator.id, method, input)
			expect([method, widened, refused.status, errorType(refused.body)]).toEqual([method, true, 403, 'forbidden'])
		}
		expect(await f.repositories.grantRequests.listOpen(0)).toEqual([])
		expect(await f.repositories.grants.listGrants(target.id)).toEqual([])
		expect((await f.repositories.grants.listGrants(staff.id)).map((grant) => grant.role_key)).toEqual(['staff'])
		for (const action of ['iam.grant.request', 'iam.grant.create', 'iam.grant.revoke']) {
			expect(await f.repositories.audit.listAuditEvents({ action, limit: 10 })).toEqual([])
		}
	})

	test("the administrator's role removed between the check and the write: neither a grant nor a revoke lands", async () => {
		const { f, grants } = await racing()
		const administrator = await holding(f, 'administrator', 'administrator')
		const [managing] = await f.repositories.grants.listGrants(administrator.id)
		if (managing === undefined) throw new Error('fixture')
		const supplement = await f.repositories.grants.createGrant({ principalId: administrator.id, app: APP, roleKey: 'support' })
		const target = await f.person('target')
		const staff = await holding(f, 'staff', 'staff')

		// A removal of another grant of the administrator moves its revision as surely as one of the managing grant.
		grants.between = () => f.repositories.grants.deleteGrant(supplement.id)
		const granted = await consoleRpc(f, administrator.id, 'appPeople.grant', { app: APP, role: 'staff', email: 'target@example.test' })
		expect([granted.status, errorType(granted.body)]).toEqual([409, 'conflict'])
		expect(await f.repositories.grants.listGrants(target.id)).toEqual([])

		grants.between = () => f.repositories.grants.deleteGrant(managing.id)
		const revoked = await consoleRpc(f, administrator.id, 'appPeople.revoke', { app: APP, role: 'staff', principalId: staff.id })
		expect([revoked.status, errorType(revoked.body)]).toEqual([409, 'conflict'])
		expect((await f.repositories.grants.listGrants(staff.id)).map((grant) => grant.role_key)).toEqual(['staff'])
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.create', limit: 10 })).toEqual([])
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.revoke', limit: 10 })).toEqual([])
	})

	test('an administrator revokes its own role, which moves the revision the guard reads', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		expect(await consoleRpc(f, administrator.id, 'appPeople.revoke', { app: APP, role: 'administrator', principalId: administrator.id })).toEqual({
			status: 200,
			body: { result: { revoked: true } },
		})
		expect(await f.repositories.grants.listGrants(administrator.id)).toEqual([])
		expect(await f.repositories.audit.listAuditEvents({ action: 'iam.grant.revoke', limit: 10 })).toHaveLength(1)
	})

	test('a disabled administrator administers nothing', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		await f.repositories.principals.disablePrincipal(administrator.id)
		const refused = await consoleRpc(f, administrator.id, 'appPeople.apps', null)
		expect(refused.status).toBe(403)
	})
})

describe('the administrator changes one role of a person for another in one step', () => {
	const grantsOf = async (f: MembershipFixture, person: Person) =>
		(await f.repositories.grants.listGrants(person.id)).map((grant) => [grant.role_key, grant.scope_value]).sort()
	const change = (f: MembershipFixture, by: Person, person: Person, from: string, to: string) =>
		consoleRpc(f, by.id, 'appPeople.change', { app: APP, principalId: person.id, from, to })
	const records = async (f: MembershipFixture) =>
		(await f.repositories.audit.listAuditEvents({ limit: 50 })).filter((event) => event.action.startsWith('iam.grant.'))

	test('the grant keeps its id, one record says both roles, and every other role stays', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await holding(f, 'target', 'staff')
		const [before] = await f.repositories.grants.listGrants(target.id)
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: target.id, app: APP, roleKey: 'support' })
		await f.repositories.grants.createRoleGrantUnlessHeld({
			principalId: target.id,
			app: APP,
			roleKey: 'editor',
			scopeType: 'workspace',
			scopeValue: 'w1',
		})

		expect(await change(f, administrator, target, 'staff', 'reader')).toEqual({
			status: 200,
			body: { result: { principalId: target.id, from: 'staff', to: 'reader', changed: true } },
		})
		expect(await grantsOf(f, target)).toEqual([['editor', 'w1'], ['reader', null], ['support', null]])
		const after = (await f.repositories.grants.listGrants(target.id)).find((grant) => grant.role_key === 'reader')
		expect([after?.id, after?.created_at, after?.granted_by]).toEqual([before?.id, before?.created_at, before?.granted_by])
		const written = await records(f)
		expect(written.map((event) => [event.action, event.app, event.principal_id, event.resource_id])).toEqual([
			['iam.grant.update', APP, administrator.id, before?.id ?? null],
		])
		const diff: unknown = JSON.parse(written[0]?.diff ?? 'null')
		expect([prop(prop(diff, 'before'), 'roleKey'), prop(prop(diff, 'after'), 'roleKey')]).toEqual(['staff', 'reader'])

		// Asked again, it answers what holds already and records nothing.
		expect(result((await change(f, administrator, target, 'staff', 'reader')).body)).toMatchObject({ changed: false })
		expect(await records(f)).toHaveLength(1)
	})

	test('it gives no role a grant could not, and takes none a revoke could not', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await holding(f, 'target', 'staff')
		for (const to of ['auditor', 'editor', 'admin', 'nonexistent']) {
			expect([to, (await change(f, administrator, target, 'staff', to)).status]).toEqual([to, 403])
		}
		const auditor = await holding(f, 'auditor', 'auditor')
		expect((await change(f, administrator, auditor, 'auditor', 'reader')).status).toBe(403)
		const stranger = await holding(f, 'stranger', 'staff')
		expect((await change(f, stranger, target, 'staff', 'reader')).status).toBe(404)
		expect((await change(f, administrator, target, 'staff', 'staff')).status).toBe(400)
		expect((await change(f, administrator, target, 'reader', 'support')).status).toBe(409)
		// A person IAM has no address of gets no role by `appPeople.grant`, so none this way either.
		const { id } = await f.repositories.principals.createService('machine')
		await f.repositories.grants.createGrant({ principalId: id, app: APP, roleKey: 'staff' })
		expect((await consoleRpc(f, administrator.id, 'appPeople.change', { app: APP, principalId: id, from: 'staff', to: 'reader' })).status).toBe(409)
		expect([await grantsOf(f, target), await grantsOf(f, auditor)]).toEqual([[['staff', null]], [['auditor', null]]])
		expect(await records(f)).toEqual([])
	})

	test('a person who holds both keeps both: the one to drop is removed instead', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await holding(f, 'target', 'staff')
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: target.id, app: APP, roleKey: 'reader' })
		expect((await change(f, administrator, target, 'staff', 'reader')).status).toBe(409)
		expect(await grantsOf(f, target)).toEqual([['reader', null], ['staff', null]])
	})

	test("a role given for a time stays one, also past an expired grant of the new role; the administrator's own end bounds it (S8)", async () => {
		const f = await people()
		const now = Math.floor(Date.now() / 1000)
		const administrator = await f.person('administrator')
		await f.repositories.grants.createRoleGrantUnlessHeld({
			principalId: administrator.id,
			app: APP,
			roleKey: 'administrator',
			expiresAt: now + 3600,
		})
		const ends = async (person: Person) => (await f.repositories.grants.listGrants(person.id)).map((grant) => [grant.role_key, grant.expires_at])
		const sooner = await f.person('sooner')
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: sooner.id, app: APP, roleKey: 'staff', expiresAt: now + 600 })
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: sooner.id, app: APP, roleKey: 'reader', expiresAt: 1 })
		expect((await change(f, administrator, sooner, 'staff', 'reader')).status).toBe(200)
		expect(await ends(sooner)).toEqual([['reader', now + 600]])

		const lasting = await holding(f, 'lasting', 'staff')
		expect((await change(f, administrator, lasting, 'staff', 'reader')).status).toBe(200)
		expect(await ends(lasting)).toEqual([['reader', now + 3600]])

		// An expired role is not held, so nothing turns it into a live one.
		const lapsed = await f.person('lapsed')
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: lapsed.id, app: APP, roleKey: 'staff', expiresAt: 1 })
		expect((await change(f, administrator, lapsed, 'staff', 'reader')).status).toBe(409)
	})

	test('an administrator changes its own role', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		expect((await change(f, administrator, administrator, 'administrator', 'staff')).status).toBe(200)
		expect(await grantsOf(f, administrator)).toEqual([['staff', null]])
		expect((await change(f, administrator, administrator, 'staff', 'administrator')).status).toBe(404)
	})

	test('a change made between the check and the write leaves the old role, and records nothing', async () => {
		const { f, grants } = await racing()
		const administrator = await holding(f, 'administrator', 'administrator')
		const target = await holding(f, 'target', 'reader')
		grants.between = async () => expect((await f.putSchema(WIDENED_STAFF_SCHEMA)).status).toBe(200)
		expect((await change(f, administrator, target, 'reader', 'staff')).status).toBe(409)
		expect((await f.putSchema(PEOPLE_SCHEMA)).status).toBe(200)

		// Somebody else gives the new role meanwhile: nothing is taken, and the person is not left with one grant of two.
		grants.between = () => f.repositories.grants.createRoleGrantUnlessHeld({ principalId: target.id, app: APP, roleKey: 'staff' })
		expect((await change(f, administrator, target, 'reader', 'staff')).status).toBe(409)
		expect(await grantsOf(f, target)).toEqual([['reader', null], ['staff', null]])

		const [managing] = await f.repositories.grants.listGrants(administrator.id)
		if (managing === undefined) throw new Error('fixture')
		grants.between = () => f.repositories.grants.deleteGrant(managing.id)
		expect((await change(f, administrator, target, 'reader', 'support')).status).toBe(409)
		expect(await grantsOf(f, target)).toEqual([['reader', null], ['staff', null]])
		expect(await records(f)).toEqual([])
	})
})

describe('how many hold each role of the application', () => {
	test('one read answers every role: active grants, global or in a value, of principals not disabled, at this environment only', async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		await holding(f, 'staff-a', 'staff')
		await holding(f, 'staff-b', 'staff')
		const disabled = await holding(f, 'staff-disabled', 'staff')
		await f.repositories.principals.disablePrincipal(disabled.id)
		const lapsed = await f.person('lapsed')
		await f.repositories.grants.createGrant({ principalId: lapsed.id, app: APP, roleKey: 'staff', expiresAt: 1 })
		// One editor in two workspaces counts once; another in a third counts too.
		const editor = await f.person('editor')
		for (const value of ['w1', 'w2']) {
			await f.repositories.grants.createRoleGrantUnlessHeld({
				principalId: editor.id,
				app: APP,
				roleKey: 'editor',
				scopeType: 'workspace',
				scopeValue: value,
			})
		}
		const other = await f.person('other-editor')
		await f.repositories.grants.createRoleGrantUnlessHeld({
			principalId: other.id,
			app: APP,
			roleKey: 'editor',
			scopeType: 'workspace',
			scopeValue: 'w3',
		})
		// The same application's other environment is another IAM application.
		expect((await f.putSchema(PEOPLE_SCHEMA, 'notes@stage')).status).toBe(200)
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: (await f.person('stage-staff')).id, app: 'notes@stage', roleKey: 'staff' })

		const read = await consoleRpc(f, administrator.id, 'appPeople.holders', { app: APP })
		expect(read.status).toBe(200)
		expect(result(read.body)).toEqual({
			app: APP,
			roles: [{ role: 'administrator', holders: 1 }, { role: 'editor', holders: 2 }, { role: 'staff', holders: 2 }],
		})
	})

	test("each read is recorded once, an application's own administrator's as much as an IAM administrator's", async () => {
		const f = await people()
		const administrator = await holding(f, 'administrator', 'administrator')
		expect((await consoleRpc(f, administrator.id, 'appPeople.holders', { app: APP })).status).toBe(200)
		const own = await f.repositories.audit.listAuditEvents({ action: 'iam.admin.access', principalId: administrator.id, limit: 10 })
		expect(own.map((row) => [row.principal_id, row.app, row.resource_id])).toEqual([[administrator.id, CONSOLE_APP, '/admin/rpc#appPeople.holders']])

		// An IAM administrator is recorded by the admin gateway before the procedure runs, and not a second time.
		const both = await holding(f, 'both', 'administrator')
		await f.repositories.grants.createGrant({ principalId: both.id, roleKey: 'admin' })
		expect((await consoleRpc(f, both.id, 'appPeople.holders', { app: APP })).status).toBe(200)
		const rows = await f.repositories.audit.listAuditEvents({ action: 'iam.admin.access', principalId: both.id, limit: 10 })
		expect(rows.map((row) => row.resource_id)).toEqual(['/admin/rpc#appPeople.holders'])
	})

	test('an IAM administration reads the counts of an application it manages, whose people it need not administer', async () => {
		const f = await people(NOTES_SCHEMA)
		const iamAdmin = await f.person('iam-admin')
		await f.repositories.grants.createGrant({ principalId: iamAdmin.id, roleKey: 'admin' })
		await holding(f, 'staff', 'staff')
		const read = await consoleRpc(f, iamAdmin.id, 'appPeople.holders', { app: APP })
		expect([read.status, result(read.body)]).toEqual([200, { app: APP, roles: [{ role: 'staff', holders: 1 }] }])
		// A `px_` key holding `iam.admin`, presented to IAM directly, reads them as `principals.get` reads grants.
		const key = 'px_iam-admin-key'
		await f.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			principalId: iamAdmin.id,
			app: IAM_APP_ID,
			issuedBy: iamAdmin.id,
			grants: [],
		})
		expect((await bearerRpc(f, key, 'appPeople.holders', { app: APP })).status).toBe(200)
		const rows = await f.repositories.audit.listAuditEvents({ action: 'iam.admin.access', principalId: iamAdmin.id, limit: 10 })
		expect(rows.map((row) => [row.app, row.resource_id]).sort()).toEqual([
			[IAM_APP_ID, '/admin/rpc#appPeople.holders'],
			[CONSOLE_APP, '/admin/rpc#appPeople.holders'],
		])

		// A user administrator reads them only in its scope; elsewhere it gets the 404 of an application it does not manage.
		const userAdmin = async (name: string, scope: string) => {
			const person = await f.person(name)
			await f.repositories.grants.createGrant({
				principalId: person.id,
				app: IAM_APP_ID,
				permissions: ['iam.users.manage'],
				scopeType: 'app',
				scopeValue: scope,
			})
			return person
		}
		const inScope = await userAdmin('user-admin-notes', APP)
		expect((await consoleRpc(f, inScope.id, 'appPeople.holders', { app: APP })).status).toBe(200)
		const elsewhere = await userAdmin('user-admin-other', 'other@prod')
		const refused = await consoleRpc(f, elsewhere.id, 'appPeople.holders', { app: APP })
		expect([refused.status, errorType(refused.body)]).toEqual([404, 'not_found'])
		// The gateway recorded each call once, the refused one too, as it records every request of an administrator.
		for (const caller of [inScope, elsewhere]) {
			const recorded = await f.repositories.audit.listAuditEvents({ action: 'iam.admin.access', principalId: caller.id, limit: 10 })
			expect(recorded.map((row) => row.resource_id)).toEqual(['/admin/rpc#appPeople.holders'])
		}
	})
})
