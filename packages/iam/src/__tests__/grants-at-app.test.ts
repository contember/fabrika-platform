// Every grant at one application, as an earlier application of the same id left them (`grants.atApp`): one IAM has no
// schema of too, ended grants included, and only for who administers the application.

import { IAM_APP_ID, IAM_APP_SCHEMA, MAX_APP_GRANT_ROWS, USER_ADMIN_ROLE } from '@fabrika/iam-contract'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { consoleRpc } from './helpers/app-people'
import { createHarness } from './helpers/harness'
import { APP, membershipFixture } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`grants-at-app.test.ts: the Postgres half ${skipReason}`)

const GONE = 'gone@prod'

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
		expect((await consoleRpc(f, admin.id, 'grants.atApp', { app: APP })).body).toMatchObject({ result: { more: true } })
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
