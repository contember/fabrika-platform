// What IAM does with a schema and grants written before an environment's first deploy, and with the schema of the commit
// that deploys after them. Control writes a schema only once a version is live, so these states are reachable today only
// when an earlier version ran. On SQLite always, and on a real Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import type { AppSchema } from '@fabrika/auth-core'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { prop } from '../json'
import { resolvePermissionsAt } from '../resolve'
import { bearerRpc, consoleRpc, errorType, result } from './helpers/app-people'
import { createHarness } from './helpers/harness'
import { type MembershipFixture, membershipFixture, type Person } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

const PROVISIONING_KEY = 'px_provisioning-key-of-this-suite'

const FIRST: AppSchema = {
	contract: true,
	scopes: [{ type: 'workspace' }],
	actions: [{ action: 'note.read' }, { action: 'note.write' }],
	roles: {
		editor: { name: 'Editor', permissions: ['note.read', 'note.write'] },
		reader: { name: 'Reader', permissions: ['note.read'] },
	},
}

/** `FIRST` as a later commit declares it without `editor`. */
const WITHOUT_EDITOR: AppSchema = { ...FIRST, roles: { reader: { name: 'Reader', permissions: ['note.read'] } } }

let seq = 0

interface World {
	readonly f: MembershipFixture
	readonly app: string
	readonly approver: Person
	readonly grantee: Person
	grant(principalId?: string, roleKey?: string): Promise<{ status: number; body: unknown }>
	permissions(principalId?: string): Promise<string[]>
}

function suite(repositories: () => IamRepositories): void {
	/** An application environment IAM has never heard of, and the person who would approve its registration. */
	async function world(): Promise<World> {
		const f = await membershipFixture(repositories())
		seq += 1
		const app = `fresh-${seq}@prod`
		const approver = await f.person(`approver-${seq}`)
		await f.repositories.grants.createGrant({ principalId: approver.id, roleKey: 'admin' })
		const grantee = await f.person(`grantee-${seq}`)
		return {
			f,
			app,
			approver,
			grantee,
			grant: (principalId = grantee.id, roleKey = 'editor') => consoleRpc(f, approver.id, 'grants.create', { principalId, app, roleKey }),
			permissions: async (principalId = grantee.id) => {
				const principal = await f.repositories.principals.getPrincipalById(principalId)
				if (principal === null) throw new Error(`no principal ${principalId}`)
				return (await resolvePermissionsAt(f.services, principal, app)).map((entry) => entry.action).sort()
			},
		}
	}

	test('a grant needs the schema first, and then outlives the same schema written again by the deploy', async () => {
		const w = await world()
		const early = await w.grant()
		expect([early.status, JSON.stringify(early.body).includes('unknown app')]).toEqual([400, true])

		expect((await w.f.putSchema(FIRST, w.app)).status).toBe(200)
		expect((await w.grant()).status).toBe(200)
		expect(await w.permissions()).toEqual(['note.read', 'note.write'])

		expect((await w.f.putSchema(FIRST, w.app)).status).toBe(200)
		expect(await w.permissions()).toEqual(['note.read', 'note.write'])
	})

	test('a grant of a role the deployed commit drops gives nothing, and counts again when a later commit declares the role', async () => {
		const w = await world()
		await w.f.putSchema(FIRST, w.app)
		await w.grant()
		expect((await w.f.putSchema(WITHOUT_EDITOR, w.app)).status).toBe(200)
		expect(await w.permissions()).toEqual([])
		expect((await w.f.putSchema(FIRST, w.app)).status).toBe(200)
		expect(await w.permissions()).toEqual(['note.read', 'note.write'])
	})

	test('a commit that ties the granted role to a scope is refused, naming the grant', async () => {
		const w = await world()
		await w.f.putSchema(FIRST, w.app)
		const id = prop(result((await w.grant()).body), 'id')
		const scoped: AppSchema = {
			...FIRST,
			roles: { ...FIRST.roles, editor: { name: 'Editor', permissions: ['note.read'], member: { scope: 'workspace' } } },
		}
		const refused = await w.f.putSchema(scoped, w.app)
		expect(refused.status).toBe(409)
		expect(await refused.text()).toContain(String(id))
		expect(await w.permissions()).toEqual(['note.read', 'note.write'])
	})

	test("where the environment's grants wait, the approver's grant is a request that another administrator decides", async () => {
		const w = await world()
		const gated = await bearerRpc(w.f, PROVISIONING_KEY, 'grantApproval.set', { app: w.app, required: true, revision: 1 }, {
			FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
		})
		expect(gated.status).toBe(200)
		await w.f.putSchema(FIRST, w.app)
		const id = prop(prop(result((await w.grant()).body), 'pending'), 'id')
		expect(typeof id).toBe('string')
		expect(await w.permissions()).toEqual([])
		const own = await consoleRpc(w.f, w.approver.id, 'grantRequests.decide', { id, decision: 'approve' })
		expect([own.status, errorType(own.body)]).toEqual([403, 'forbidden'])
		expect(await w.permissions()).toEqual([])
	})
}

describe('a schema and grants written before the first deploy', () => {
	const harness = createHarness()
	suite(() => harness.repositories)
})

if (!hasPostgres) console.warn(`schema-before-deploy.test.ts ${skipReason}`)
let fixture: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('iam_schema_before_deploy')
})
afterAll(async () => {
	await fixture?.close()
})

describe.skipIf(!hasPostgres)('a schema and grants written before the first deploy, on Postgres', () => {
	suite(() => {
		if (fixture === null) throw new Error('the Postgres fixture is not up')
		return createPostgresIamRepositories(fixture.db)
	})
})
