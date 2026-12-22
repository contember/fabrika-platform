// Erasing a disabled user (`principals.erase`): what goes with it, what stays without it, and what is refused. Runs on
// SQLite always and on Postgres when `FABRIKA_TEST_POSTGRES_URL` names one.

import { ERASE_AFTER_DISABLED_SECONDS } from '@fabrika/iam-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { createHarness } from './helpers/harness'
import { APP, type MembershipFixture, membershipFixture } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`erase-principal.test.ts ${skipReason}`)
}

interface Backend {
	readonly name: string
	readonly skip: boolean
	store(): Promise<{ repositories: IamRepositories; exec(sql: string): Promise<void> }>
}

const postgresFixtures: PostgresFixture[] = []
afterEach(async () => {
	for (const fixture of postgresFixtures.splice(0)) await fixture.close()
})

const BACKENDS: Backend[] = [
	{
		name: 'SQLite',
		skip: false,
		store() {
			const harness = createHarness()
			return Promise.resolve({
				repositories: harness.repositories,
				exec(sql) {
					harness.sqlite.exec(sql)
					return Promise.resolve()
				},
			})
		},
	},
	{
		name: 'Postgres',
		skip: !hasPostgres,
		async store() {
			const fixture = await createPostgres('iam_erase')
			postgresFixtures.push(fixture)
			return {
				repositories: createPostgresIamRepositories(fixture.db),
				async exec(sql) {
					await fixture.db.prepare(sql).run()
				},
			}
		},
	},
]

type Fixture = MembershipFixture & { exec(sql: string): Promise<void> }

async function fixture(backend: Backend, options: Parameters<typeof membershipFixture>[1] = {}): Promise<Fixture> {
	const store = await backend.store()
	return { ...(await membershipFixture(store.repositories, options)), exec: store.exec }
}

/** Move a disabling back past the wait erasure keeps, as if it happened long ago. */
async function disabledLongAgo(f: Fixture, id: string): Promise<void> {
	await f.exec(`UPDATE principals SET disabled_at = disabled_at - ${ERASE_AFTER_DISABLED_SECONDS + 1} WHERE id = '${id}'`)
}

const CLIENT = { ip: '192.0.2.7', userAgent: 'TestAgent/1.0' }
const LATER = Math.floor(Date.now() / 1000) + 3600

async function disabled(f: Fixture, name: string): Promise<string> {
	const person = await f.person(name)
	const response = await f.adminRpc('principals.update', { principalId: person.id, disabled: true })
	if (response.status !== 200) throw new Error(`not disabled: ${await response.text()}`)
	await disabledLongAgo(f, person.id)
	return person.id
}

for (const backend of BACKENDS) {
	describe.skipIf(backend.skip)(`erasing a disabled user on ${backend.name}`, () => {
		test('its own rows go, what it issued for others stays without it, and its records lose their client', async () => {
			const f = await fixture(backend)
			const tag = crypto.randomUUID()
			const keeper = await f.person(`keeper-${tag}`)
			const gone = await f.person(`gone-${tag}`)

			// What the person issued for someone else, recorded with the client it came from.
			const issued = await f.repositories.grants.createGrant(
				{ principalId: keeper.id, app: APP, permissions: ['notes.read'], grantedBy: gone.id },
				(grantId) => ({
					requestId: `req-grant-${tag}`,
					principalId: gone.id,
					// As an application's `ctx.audit()` writes it: the token's label, the person's mailbox.
					principalLabel: `gone-${tag}@example.test`,
					app: APP,
					action: 'iam.grant.create',
					resourceType: 'grant',
					resourceId: grantId,
					client: CLIENT,
				}),
			)
			const key = await f.repositories.credentials.createCredential({
				tokenHash: `key-${tag}`,
				principalId: keeper.id,
				app: APP,
				issuedBy: gone.id,
				grants: [],
			})
			await f.repositories.audit.writeAuthLog({
				requestId: `req-login-${tag}`,
				app: APP,
				kind: 'authenticate',
				principalId: gone.id,
				decision: 'allow',
				client: CLIENT,
			})
			// What is the person's own.
			const own = await f.repositories.grants.createGrant({ principalId: gone.id, app: APP, permissions: ['notes.read'] })
			await f.repositories.sessions.createSession({
				tokenHash: `session-${tag}`,
				principalId: gone.id,
				email: `gone-${tag}@example.test`,
				authenticationMethod: 'password',
				expiresAt: LATER,
			})

			await f.adminRpc('principals.update', { principalId: gone.id, disabled: true })
			// Too soon: a proxy may not have read the disabling from the revocation feed yet.
			const early = await f.adminRpc('principals.erase', { principalId: gone.id })
			expect(early.status).toBe(409)
			expect(await early.json()).toMatchObject({ error: { type: 'erase_too_soon' } })
			expect(await f.repositories.principals.getPrincipalById(gone.id)).not.toBeNull()
			await disabledLongAgo(f, gone.id)
			const erased = await f.adminRpc('principals.erase', { principalId: gone.id })
			expect(erased.status).toBe(200)
			expect(await erased.json()).toMatchObject({ result: { principalId: gone.id } })

			expect(await f.repositories.principals.getPrincipalById(gone.id)).toBeNull()
			expect(await f.repositories.grants.getGrantById(own.id)).toBeNull()
			expect(await f.repositories.sessions.getActiveSessionByHash(`session-${tag}`)).toBeNull()

			expect(await f.repositories.grants.getGrantById(issued.id)).toMatchObject({ principal_id: keeper.id, granted_by: null })
			// A key it issued is revoked, never left to resolve as self-issued with no issuer cap.
			const revoked = await f.repositories.credentials.getCredentialById(key)
			expect(revoked).toMatchObject({ principal_id: keeper.id, issued_by: null })
			expect(revoked?.revoked_at).not.toBeNull()
			expect(await f.repositories.credentials.getActiveCredentialByHash(`key-${tag}`)).toBeNull()

			const [record] = await f.repositories.audit.listAuditEvents({ resourceId: issued.id, limit: 10 })
			expect(record).toMatchObject({ principal_id: null, principal_label: gone.id, client_ip: null, user_agent: null })
			const [login] = await f.repositories.audit.listAuthLog({ requestId: `req-login-${tag}`, limit: 10 })
			expect(login).toMatchObject({ principal_id: null, client_ip: null, user_agent: null })

			const [erasure] = await f.repositories.audit.listAuditEvents({ resourceId: gone.id, action: 'iam.principal.erase', limit: 10 })
			expect(erasure).toMatchObject({ action: 'iam.principal.erase', resource_type: 'principal', resource_id: gone.id, metadata: null })

			expect((await f.adminRpc('principals.erase', { principalId: gone.id })).status).toBe(404)
		})

		test('no invitation sent to the mailbox survives, and a later sign-in starts from nothing', async () => {
			const f = await fixture(backend)
			const tag = crypto.randomUUID()
			const inviter = await f.person(`inviter-${tag}`)
			const id = await disabled(f, `gone-${tag}`)
			const mailbox = `gone-${tag}@example.test`
			// Sent while the account existed: it offered `sign_in`, which a disabled person cannot do. Left behind, the same
			// link would offer `create`, a new account with the invited role.
			const { invitation } = await f.repositories.membership.openInvitation({
				tokenHash: `invitation-${tag}`,
				app: APP,
				scope: { type: 'workspace', value: `workspace-${tag}` },
				roleKey: 'assistant',
				email: mailbox,
				invitedBy: inviter.id,
				expiresAt: LATER,
			})
			await f.repositories.grants.createGrant({ principalId: id, app: APP, permissions: ['notes.read'] })

			expect((await f.adminRpc('principals.erase', { principalId: id })).status).toBe(200)
			expect(await f.repositories.membership.getInvitationById(invitation.id)).toBeNull()
			expect(await f.repositories.membership.getInvitationByHash(`invitation-${tag}`)).toBeNull()

			// Single sign-on that still admits the person creates a principal as for any newcomer: nothing of the old one.
			const again = await f.repositories.principals.createUser(`sub-gone-${tag}`, mailbox)
			expect(again.id).not.toBe(id)
			expect(again.disabled_at).toBeNull()
			expect(await f.repositories.grants.listGrants(again.id)).toEqual([])
		})

		test('an enabled user and a service are refused and keep every row', async () => {
			const f = await fixture(backend)
			const tag = crypto.randomUUID()
			const enabled = await f.person(`enabled-${tag}`)
			const refused = await f.adminRpc('principals.erase', { principalId: enabled.id })
			expect(refused.status).toBe(409)
			expect(await f.repositories.principals.getPrincipalById(enabled.id)).not.toBeNull()

			const service = await f.workload('job', `job-${tag}`)
			await f.adminRpc('principals.update', { principalId: service.id, disabled: true })
			expect((await f.adminRpc('principals.erase', { principalId: service.id })).status).toBe(409)
			expect(await f.repositories.principals.getPrincipalById(service.id)).not.toBeNull()
		})

		test('the repository erases nothing once the user is enabled again', async () => {
			const f = await fixture(backend)
			const tag = crypto.randomUUID()
			const keeper = await f.person(`keeper-${tag}`)
			const id = await disabled(f, `back-${tag}`)
			const issued = await f.repositories.grants.createGrant({ principalId: keeper.id, app: APP, permissions: ['notes.read'], grantedBy: id })
			await f.repositories.principals.enablePrincipal(id)

			expect(await f.repositories.principals.erasePrincipal(id, Math.floor(Date.now() / 1000))).toBe(false)
			expect(await f.repositories.principals.getPrincipalById(id)).not.toBeNull()
			expect(await f.repositories.grants.getGrantById(issued.id)).toMatchObject({ granted_by: id })
		})

		test('a bootstrap mailbox is refused', async () => {
			const tag = crypto.randomUUID()
			const f = await fixture(backend, {
				adminEnv: { IAM_BOOTSTRAP_ADMINS: JSON.stringify([`boot-${tag}@example.test`]) },
			})
			const id = await disabled(f, `boot-${tag}`)
			expect((await f.adminRpc('principals.erase', { principalId: id })).status).toBe(409)
			expect(await f.repositories.principals.getPrincipalById(id)).not.toBeNull()
		})
	})
}
