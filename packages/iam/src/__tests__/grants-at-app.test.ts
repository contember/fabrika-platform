// Every grant at one application, as an earlier application of the same id left them (`grants.atApp`): one IAM has no
// schema of too, ended grants included, and only for who administers the application.

import { IAM_APP_ID, IAM_APP_SCHEMA, MAX_APP_GRANT_ROWS, MAX_REACH_INVITATIONS, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { consoleRpc } from './helpers/app-people'
import { createHarness } from './helpers/harness'
import { APP, membershipFixture } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`grants-at-app.test.ts: the Postgres half ${skipReason}`)

const GONE = 'gone@prod'
const accountsSchema = z.object({ result: z.object({ items: z.array(z.object({ reach: z.unknown() })) }) })

function grantsAtAppSuite(repositoriesOf: () => IamRepositories): void {
	test('an administrator reads who holds what, whether IAM knows the application or not; nobody else does', async () => {
		const repositories = repositoriesOf()
		const f = await membershipFixture(repositories)
		expect((await f.putSchema(IAM_APP_SCHEMA, IAM_APP_ID)).status).toBe(200)
		const { grants, principals } = repositories
		const admin = await f.person('admin')
		await grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
		const people = await f.person('people')
		await grants.createGrant({ principalId: people.id, app: IAM_APP_ID, roleKey: USER_ADMIN_ROLE, scopeType: 'app', scopeValue: GONE })
		const cy = await f.person('cy')
		await grants.createGrant({ principalId: cy.id, app: GONE, roleKey: 'staff', expiresAt: 1 })
		await grants.createGrant({ principalId: cy.id, app: APP, roleKey: 'staff' })
		await principals.disablePrincipal(cy.id)

		for (const reader of [admin, people]) {
			const { status, body } = await consoleRpc(f, reader.id, 'grants.atApp', { app: GONE })
			expect(status).toBe(200)
			expect(body).toMatchObject({
				result: {
					more: false,
					items: [{ principal: { id: cy.id, type: 'user', label: 'cy@example.test', disabled: true }, roleKey: 'staff', scopeValues: null, expiresAt: 1 }],
				},
			})
		}
		expect((await consoleRpc(f, people.id, 'grants.atApp', { app: APP })).status).toBe(403)
		expect((await consoleRpc(f, cy.id, 'grants.atApp', { app: GONE })).status).toBe(403)
	})

	test('a grant whose places end apart says when each of them does', async () => {
		const repositories = repositoriesOf()
		const f = await membershipFixture(repositories)
		const admin = await f.person('admin')
		await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
		const cy = await f.person('cy')
		const soon = Math.floor(Date.now() / 1000) + 3600
		const set = { principalId: cy.id, app: APP, roleKey: 'editor', scopeType: 'workspace', scopeValues: ['ws-2', 'ws-1'], expiresAt: soon }
		expect((await f.adminRpc('grants.create', set)).status).toBe(200)
		const read = async () => (await consoleRpc(f, admin.id, 'grants.atApp', { app: APP })).body
		expect(JSON.stringify(await read())).not.toContain('valueExpiresAt')
		setSystemTime((soon + 1) * 1000)
		try {
			await repositories.membership.grantMembershipRole({
				app: APP,
				principalId: cy.id,
				roleKey: 'editor',
				scope: { type: 'workspace', value: 'ws-2' },
				grantedBy: admin.id,
			})
			const ends = { scopeValues: ['ws-1', 'ws-2'], expiresAt: null, valueExpiresAt: [soon, null] }
			expect(await read()).toMatchObject({ result: { items: [ends] } })
			expect((await consoleRpc(f, admin.id, 'principals.get', { principalId: cy.id })).body).toMatchObject({ result: { grants: [ends] } })
		} finally {
			setSystemTime()
		}
	})

	test('what an account brings: the live keys and share links it issued, and only to an installation administrator', async () => {
		const repositories = repositoriesOf()
		const f = await membershipFixture(repositories)
		const admin = await f.person('admin')
		await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
		const [dan, eve] = [await f.person('J\u030cx'), await f.person('eve')]
		// Two mailboxes that look alike: the second spelling is what normalizing the first one twice gives.
		await f.person('\u01f0x')
		const key = (tokenHash: string, expiresAt: number | null) =>
			repositories.credentials.createCredential({ tokenHash, label: 'k', principalId: eve.id, app: APP, issuedBy: dan.id, expiresAt, grants: [] })
		const reach = async (email: string) => {
			const { result } = accountsSchema.parse((await consoleRpc(f, admin.id, 'principals.accounts', { emails: [email] })).body)
			return { result: result.items[0]?.reach }
		}
		const nothing = { bootstrap: false, issuedKeysAt: [], issuedLinksAt: [], invitationsSent: [], invitationsReceived: [], moreInvitations: false }
		await key('ended', 1)
		await key('live', null)
		await repositories.grants.createGrant({ principalId: eve.id, app: APP, roleKey: 'staff', expiresAt: 1 })
		// A key whose holder's only grant ended gives nothing back.
		expect(await reach('J\u030cx@example.test')).toMatchObject({ result: nothing })
		await repositories.grants.createGrant({ principalId: eve.id, app: APP, roleKey: 'support' })
		const link = await repositories.credentials.createLinkCredential({
			tokenHash: 'link',
			label: 'l',
			app: APP,
			issuedBy: dan.id,
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
			grants: [{ action: 'notes.read', scopeType: 'note', scopeValue: 'n-1' }],
			link: { mount: 'shared', chain: [{ type: 'note', value: 'n-1' }, { type: 'workspace', value: 'ws-1' }] },
			checked: { grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 30 },
		})
		expect(link).not.toBeNull()
		expect(await reach('J\u030cx@example.test')).toMatchObject({ result: { ...nothing, issuedKeysAt: [APP], issuedLinksAt: [APP] } })
		const invite = (email: string, token: string, expiresAt: number) =>
			repositories.membership.openInvitation({
				tokenHash: token,
				app: APP,
				scope: { type: 'workspace', value: 'ws-1' },
				roleKey: 'editor',
				email,
				invitedBy: dan.id,
				expiresAt,
			})
		const later = Math.floor(Date.now() / 1000) + 3600
		await invite('guest@example.test', 'open', later)
		await invite('late@example.test', 'ended', 1)
		const open = { app: APP, roleKey: 'editor', scopeType: 'workspace', scopeValue: 'ws-1', email: 'guest@example.test' }
		expect(await reach('J\u030cx@example.test')).toMatchObject({
			result: { invitationsSent: [{ ...open, permissions: expect.arrayContaining(['notes.write']) }], invitationsReceived: [] },
		})
		expect(await reach('Guest@example.test')).toMatchObject({ result: { invitationsSent: [], invitationsReceived: [open] } })
		for (let index = 0; index < MAX_REACH_INVITATIONS; index++) await invite(`guest-${index}@example.test`, `open-${index}`, later)
		expect(await reach('J\u030cx@example.test')).toMatchObject({ result: { moreInvitations: true } })
		for (const email of ['\u01f0x@example.test', 'nobody@example.test']) expect(await reach(email)).toMatchObject({ result: nothing })
		expect((await consoleRpc(f, eve.id, 'principals.accounts', { emails: ['eve@example.test'] })).status).toBe(403)
		// Several at once, in the order asked, with the one who asks.
		const both = await consoleRpc(f, admin.id, 'principals.accounts', {
			emails: ['nobody@example.test', 'J\u030cx@example.test'],
			principalId: eve.id,
		})
		expect(both.body).toMatchObject({
			result: { items: [{ person: null }, { person: { id: dan.id }, reach: { moreInvitations: true } }], principal: { id: eve.id } },
		})
		// The same for an invitation: the account is stored as the address is read later.
		expect((await f.adminRpc('principals.invite', { email: 'J\u030cy@example.test', affiliation: 'internal' })).status).toBe(200)
		const found = await f.adminRpc('principals.list', { type: 'user', email: 'J\u030cy@example.test' })
		expect(await found.json()).toMatchObject({ result: { items: [{ status: 'invited' }] } })
	})

	test('a grant of several places is one, and more than it answers is said', async () => {
		const repositories = repositoriesOf()
		const f = await membershipFixture(repositories)
		const admin = await f.person('admin')
		await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
		const cy = await f.person('cy')
		const set = (from: number, size: number) =>
			f.adminRpc('grants.create', {
				principalId: cy.id,
				app: APP,
				roleKey: 'editor',
				scopeType: 'workspace',
				scopeValues: Array.from({ length: size }, (_, index) => `ws-${String(from + index).padStart(4, '0')}`),
			})
		expect((await set(0, 2)).status).toBe(200)
		expect((await consoleRpc(f, admin.id, 'grants.atApp', { app: APP })).body).toMatchObject({
			result: { more: false, items: [{ roleKey: 'editor', scopeType: 'workspace', scopeValues: ['ws-0000', 'ws-0001'] }] },
		})
		for (let from = 2; from < MAX_APP_GRANT_ROWS; from += 100) expect((await set(from, 100)).status).toBe(200)
		// The last one is cut at the limit, so it is left out: a part of it would read as the whole.
		const places = (from: number, size: number) => ({
			scopeValues: Array.from({ length: size }, (_, index) => `ws-${String(from + index).padStart(4, '0')}`),
		})
		expect((await consoleRpc(f, admin.id, 'grants.atApp', { app: APP })).body).toMatchObject({
			result: { more: true, items: [places(0, 2), ...[2, 102, 202, 302].map((from) => places(from, 100))] },
		})
	})
}

describe('the grants at an application (SQLite)', () => grantsAtAppSuite(() => createHarness().repositories))

describe.skipIf(!hasPostgres)('the grants at an application (Postgres)', () => {
	let fixture: PostgresFixture
	beforeEach(async () => {
		fixture = await createPostgres('grants_at_app')
	})
	afterEach(() => fixture.close())
	grantsAtAppSuite(() => createPostgresIamRepositories(fixture.db))
})
