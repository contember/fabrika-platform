// A device approval a passkey confirms, against that passkey's removal or reset on a REAL Postgres (ADR-0090 §5): the
// approval holds the passkey row `FOR SHARE` and the removal and the reset lock it first, so whichever commits second
// sees the first. A redemption committed between a removal's read of the grants and its batch is revoked too, with
// its own record. A trigger pauses one transaction before its commit (`helpers/postgres-pause.ts`) and the other runs
// on a second connection. SQLite and D1 run one writer at a time, so there the approval's single statement and the
// removal's batch never interleave. Skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { AGENT_CLIENT_ID } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, describe, expect, test } from 'bun:test'
import { IAM_APP } from '../admin/router'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories, type OAuthGrantRow } from '../db'
import { prop } from '../json'
import { unixNow } from '../repositories/sql'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'
import { audited, pauseAt } from './helpers/postgres-pause'

if (!hasPostgres) {
	console.warn(`passkey-approval-postgres.test.ts ${skipReason}`)
}

/** An approval's write of its attempt, the last write before its commit. */
const APPROVAL = { table: 'oauth_device_authorizations', when: `NEW.status = 'approved'` }

const open: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of open.splice(0).reverse()) await close()
})

function event(action: string, principalId: string, requestId = `req-${action}`): AuditEventInput {
	return { requestId, principalId, principalLabel: principalId, app: IAM_APP, action, resourceType: 'principal', resourceId: principalId }
}

interface Race {
	readonly repositories: IamRepositories
	readonly concurrent: IamRepositories
	readonly fixture: PostgresFixture
	readonly person: string
	readonly sessionId: string
	readonly passkey: { id: string; credentialId: string }
	/** A pending device attempt of the person, by its hashes. */
	attempt(): Promise<{ deviceCodeHash: string; userCodeHash: string }>
	/** Approve `userCodeHash` as confirmed by the person's passkey, on `on`. */
	approve(on: IamRepositories, userCodeHash: string): Promise<boolean>
	status(deviceCodeHash: string): Promise<string | undefined>
}

async function race(): Promise<Race> {
	if (postgresUrl === null) throw new Error('Postgres is required')
	const fixture = await createPostgres('iam_passkey_race')
	const second = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 1 })
	open.push(() => fixture.close(), () => second.close())
	const repositories = createPostgresIamRepositories(fixture.db)
	const now = unixNow()
	const person = (await repositories.principals.createUser(uuidv7(), `${uuidv7()}@race.test`)).id
	const sessionId = await repositories.sessions.createSession({
		tokenHash: uuidv7(),
		principalId: person,
		authenticationMethod: 'password',
		expiresAt: now + 3600,
	})
	const passkey = { id: uuidv7(), credentialId: `credential-${uuidv7()}` }
	const inserted = await repositories.passkeys.insert(
		{
			id: passkey.id,
			principalId: person,
			credentialId: passkey.credentialId,
			publicKey: 'key',
			signCount: 0,
			transports: [],
			label: 'Laptop',
			createdAt: now,
		},
		{ steppedUp: false, max: 10 },
		event('iam.passkey.register', person),
	)
	if (typeof inserted === 'string') throw new Error(inserted)
	return {
		repositories,
		concurrent: createPostgresIamRepositories(second),
		fixture,
		person,
		sessionId,
		passkey,
		async attempt() {
			const id = uuidv7()
			const attempt = {
				device_code_hash: `device-${id}`,
				user_code_hash: `user-${id}`,
				client_id: AGENT_CLIENT_ID,
				app: 'notes@prod',
				resources: '["https://notes.example.test"]',
				scopes: '["write"]',
				interval_seconds: 5,
				agent_label: null,
				requested_lifetime_seconds: null,
				created_at: now,
				expires_at: now + 300,
			}
			expect(await repositories.oauth.startDeviceAuthorization(attempt)).toBe(true)
			return { deviceCodeHash: attempt.device_code_hash, userCodeHash: attempt.user_code_hash }
		},
		approve(on, userCodeHash) {
			const approval = { principalId: person, sessionId, grantExpiresAt: now + 3600, passkey: { at: now, credentialId: passkey.credentialId } }
			return on.oauth.approveDeviceAuthorization(userCodeHash, approval, unixNow())
		},
		async status(deviceCodeHash) {
			return (await repositories.oauth.deviceAuthorization(deviceCodeHash))?.status
		},
	}
}

function removalRecords(r: Race): { removal: AuditEventInput; revocation: (grant: OAuthGrantRow) => AuditEventInput } {
	return {
		removal: event('iam.passkey.remove', r.person, 'req-removal'),
		revocation: (grant) => ({
			...event('iam.oauth.grant.revoke', r.person, 'req-removal'),
			resourceType: 'oauth_grant',
			resourceId: grant.id,
			metadata: { reason: 'passkey_removed', passkeyId: r.passkey.id },
		}),
	}
}

function resetRecords(r: Race): { reset: AuditEventInput; revocation: (grant: OAuthGrantRow) => AuditEventInput } {
	return {
		reset: event('iam.passkey.reset', r.person, 'req-reset'),
		revocation: (grant) => ({
			...event('iam.oauth.grant.revoke', r.person, 'req-reset'),
			resourceType: 'oauth_grant',
			resourceId: grant.id,
			metadata: { reason: 'passkey_reset' },
		}),
	}
}

describe.skipIf(!hasPostgres)('a passkey-confirmed device approval against the passkey ending, on Postgres', () => {
	test('a removal first: the approval waits for it and approves nothing', async () => {
		const r = await race()
		const { deviceCodeHash, userCodeHash } = await r.attempt()
		const pause = await pauseAt(r.fixture, audited('iam.passkey.remove'), 1057201)
		open.push(() => pause.release())
		const removing = r.repositories.passkeys.remove(r.person, r.passkey.id, removalRecords(r), unixNow())
		await pause.reached()
		const approving = r.approve(r.concurrent, userCodeHash)
		await pause.blocked()
		await pause.release()

		expect(await removing).toBe(true)
		expect(await approving).toBe(false)
		expect(await r.status(deviceCodeHash)).toBe('pending')
	}, 20000)

	test('an approval first: the removal waits for it and denies the approval', async () => {
		const r = await race()
		const { deviceCodeHash, userCodeHash } = await r.attempt()
		const pause = await pauseAt(r.fixture, APPROVAL, 1057202)
		open.push(() => pause.release())
		const approving = r.approve(r.repositories, userCodeHash)
		await pause.reached()
		const removing = r.concurrent.passkeys.remove(r.person, r.passkey.id, removalRecords(r), unixNow())
		await pause.blocked()
		await pause.release()

		expect(await approving).toBe(true)
		expect(await removing).toBe(true)
		expect(await r.status(deviceCodeHash)).toBe('denied')
	}, 20000)

	test('an approval first: the reset waits for it and denies the approval', async () => {
		const r = await race()
		const { deviceCodeHash, userCodeHash } = await r.attempt()
		const pause = await pauseAt(r.fixture, APPROVAL, 1057203)
		open.push(() => pause.release())
		const approving = r.approve(r.repositories, userCodeHash)
		await pause.reached()
		const resetting = r.concurrent.passkeys.reset(r.person, resetRecords(r), unixNow())
		await pause.blocked()
		await pause.release()

		expect(await approving).toBe(true)
		expect(await resetting).toEqual({ removed: 1, revoked: 0 })
		expect(await r.status(deviceCodeHash)).toBe('denied')
	}, 20000)

	test('a reset first: the approval waits for it and approves nothing', async () => {
		const r = await race()
		const { deviceCodeHash, userCodeHash } = await r.attempt()
		const pause = await pauseAt(r.fixture, audited('iam.passkey.reset'), 1057204)
		open.push(() => pause.release())
		const resetting = r.repositories.passkeys.reset(r.person, resetRecords(r), unixNow())
		await pause.reached()
		const approving = r.approve(r.concurrent, userCodeHash)
		await pause.blocked()
		await pause.release()

		expect(await resetting).toEqual({ removed: 1, revoked: 0 })
		expect(await approving).toBe(false)
		expect(await r.status(deviceCodeHash)).toBe('pending')
	}, 20000)

	test('a redemption committed after the removal read the grants is revoked too, with its own record', async () => {
		const r = await race()
		const { deviceCodeHash, userCodeHash } = await r.attempt()
		expect(await r.approve(r.repositories, userCodeHash)).toBe(true)
		const now = unixNow()
		const grant: OAuthGrantRow = {
			id: uuidv7(),
			principal_id: r.person,
			session_id: r.sessionId,
			client_id: AGENT_CLIENT_ID,
			app: 'notes@prod',
			resource: 'https://notes.example.test',
			resources: null,
			scopes: '["write"]',
			created_at: now,
			expires_at: now + 3600,
			revoked_at: null,
			agent_label: null,
			passkey_confirmed_at: now,
			passkey_credential_id: r.passkey.credentialId,
			named_actions: null,
			withheld_actions: null,
		}
		const pause = await pauseAt(r.fixture, audited('race.redeem'), 1057205)
		open.push(() => pause.release())
		const redeeming = r.repositories.oauth.redeemDeviceAuthorization(
			deviceCodeHash,
			grant,
			`refresh-${grant.id}`,
			{ ...event('race.redeem', r.person), resourceType: 'oauth_grant', resourceId: grant.id },
			now,
		)
		await pause.reached()
		// The removal reads no live grant: the redemption has not committed. Its batch waits on the claimed attempt.
		const removing = r.concurrent.passkeys.remove(r.person, r.passkey.id, removalRecords(r), unixNow())
		await pause.blocked()
		await pause.release()

		expect((await redeeming)?.grant_id).toBe(grant.id)
		expect(await removing).toBe(true)
		expect((await r.repositories.oauth.grant(grant.id))?.revoked_at).toBeNumber()
		const history = await r.repositories.audit.listAuditEvents({
			resourceType: 'oauth_grant',
			resourceId: grant.id,
			action: 'iam.oauth.grant.revoke',
			limit: 5,
		})
		expect(history.map((record) => [record.request_id, prop(JSON.parse(record.metadata ?? 'null'), 'reason')])).toEqual([[
			'req-removal',
			'passkey_removed',
		]])
		expect(await r.repositories.passkeys.list(r.person)).toEqual([])
	}, 20000)
})
