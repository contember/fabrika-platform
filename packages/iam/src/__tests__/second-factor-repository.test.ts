// The second-factor repository on both engines: a confirmation that replaces its recovery codes only when it confirmed,
// a code step and a recovery code accepted once, a reset recorded only when it removed something, and a re-wrap under a
// rotated data key that names its key and loses no concurrent change. Postgres runs
// when FABRIKA_TEST_POSTGRES_URL is set and skips cleanly otherwise.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { DataKeyring } from '../data-key'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories } from '../db'
import { sealedValueOf } from '../repositories/second-factors'
import { generateTotpSecret, recoveryCodeHash } from '../totp'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`second-factor-repository.test.ts ${skipReason}`)
}

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('iam_second_factor', { max: 4 })
})

afterAll(async () => {
	await postgres?.close()
})

function randomKey(): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))
}

const DATA_KEY = new DataKeyring([randomKey()])
let seq = 0

function event(principalId: string, action: string): AuditEventInput {
	return {
		requestId: `request-${action}`,
		principalId,
		principalLabel: principalId,
		app: 'propustka',
		action,
		resourceType: 'principal',
		resourceId: principalId,
	}
}

async function actions(repositories: IamRepositories, principalId: string): Promise<string[]> {
	const events = await repositories.audit.listAuditEvents({ principalId, limit: 50 })
	return events.map((row) => row.action).sort()
}

const engines: { name: string; repositories: () => IamRepositories; skip: boolean }[] = [
	{ name: 'SQLite', repositories: () => createHarness().repositories, skip: false },
	{
		name: 'Postgres',
		repositories: () => {
			if (postgres === null) throw new Error('postgres')
			return createPostgresIamRepositories(postgres.db)
		},
		skip: !hasPostgres,
	},
]

for (const engine of engines) {
	describe.skipIf(engine.skip)(`second factors (${engine.name})`, () => {
		test('a sign-in that waited opens a logged session only while nothing ended it, also when both happen at once', async () => {
			const repositories = engine.repositories()
			seq += 1
			const { id } = await repositories.principals.inviteUser(`waiting-${seq}@example.com`, undefined, undefined, 'external')
			const revision = async () => (await repositories.principals.getPrincipalById(id))?.sign_in_revision ?? -1
			const open = (signInRevision: number, name: string, attemptId: string | null = null) =>
				repositories.sessions.createWaitingSession({ signInRevision, attemptId }, {
					tokenHash: `waiting-${seq}-${name}`,
					principalId: id,
					authenticationMethod: 'password',
					expiresAt: Math.floor(Date.now() / 1000) + 600,
				}, { requestId: `waiting-${seq}-${name}`, app: 'propustka', kind: 'authenticate', principalId: id, decision: 'allow' })
			const logged = async () => (await repositories.audit.listAuthLog({ principalId: id, limit: 100 })).length

			const seen = await revision()
			expect(await open(seen, 'first')).not.toBeNull()
			expect(await open(seen, 'second')).not.toBeNull()
			expect(await repositories.sessions.revokeSessionsForPrincipal(id)).toBe(2)
			expect(await open(seen, 'late')).toBeNull()
			expect(await logged()).toBe(2)

			const password = { algorithm: 'test', parameters: '{}', salt: 'salt', passwordHash: 'hash' }
			const changes: (() => Promise<unknown>)[] = [
				() => repositories.sessions.revokeOtherSessions(id, 'kept', event(id, 'iam.session.revoke_all'), []),
				() => repositories.principals.refreshUserLabel(id, `moved-${seq}@example.com`),
				() => repositories.passwords.upsertCredential(id, password),
				() => repositories.passwords.disableCredential(id),
				() => repositories.secondFactors.reset(id, event(id, 'iam.second_factor.reset')),
				async () => {
					await repositories.passwords.enableEnrollment(id)
					const tokenHash = `waiting-${seq}-reset`
					await repositories.passwords.issueActionToken({ principalId: id, purpose: 'reset', tokenHash, expiresAt: Math.floor(Date.now() / 1000) + 600 })
					const completed = await repositories.passwords.completeAction({ tokenHash, purpose: 'reset', password })
					expect(completed).toEqual({ principalId: id, signInRevision: await revision() })
				},
				async () => expect(await repositories.principals.promoteToInternal(id)).toBe(true),
				async () => {
					await repositories.principals.disablePrincipal(id)
					await repositories.principals.enablePrincipal(id)
				},
			]
			for (const [index, change] of changes.entries()) {
				const before = await revision()
				await change()
				expect(await open(before, `change-${index}`)).toBeNull()
				expect(await open(await revision(), `after-${index}`)).not.toBeNull()
			}

			// The same mailbox in another spelling, and the end of signing in by mail, are no change of the account's sign-ins.
			const kept = await revision()
			expect(await repositories.principals.refreshUserLabel(id, `Moved-${seq}@example.com`)).toBe(kept)
			await repositories.principals.disableEmailSignIn({ id, email: `moved-${seq}@example.com` })
			expect(await open(kept, 'kept')).not.toBeNull()

			// A sign-in by mail also needs its attempt: each of the two ends it alone.
			const attempt = async (name: string) => {
				const attemptId = `attempt-${seq}-${name}`
				await repositories.emailSignIn.open({
					id: attemptId,
					emailHash: 'hash',
					tokenHash: `token-${attemptId}`,
					browserHash: attemptId,
					app: null,
					returnUrl: null,
					locale: 'en',
					clientLabel: null,
					ephemeral: false,
					expiresAt: Math.floor(Date.now() / 1000) + 600,
				})
				expect(await repositories.emailSignIn.bindPrincipal(attemptId, id)).toBe(true)
				expect(await repositories.emailSignIn.consume(attemptId, 'link')).toBe(true)
				return attemptId
			}
			const [stands, changed, ended] = [await attempt('stands'), await attempt('changed'), await attempt('ended')]
			expect(await open(await revision(), 'mail', stands)).not.toBeNull()
			const old = await revision()
			await repositories.passwords.upsertCredential(id, password)
			expect(await repositories.emailSignIn.stands(changed)).toBe(true)
			expect(await open(old, 'mail-changed', changed)).toBeNull()
			await repositories.principals.disableEmailSignIn({ id, email: null })
			expect(await open(await revision(), 'mail-ended', ended)).toBeNull()

			for (let round = 0; round < 20; round++) {
				const held = await revision()
				await Promise.all([open(held, `race-${round}`), repositories.sessions.revokeSessionsForPrincipal(id)])
				expect(await repositories.sessions.countUnrevokedSessions(id)).toBe(0)
			}
		})

		test('a confirmation writes its codes and record only once, and a reset removes both with one record', async () => {
			const repositories = engine.repositories()
			seq += 1
			const principal = await repositories.principals.createUser(`sf-sub-${seq}`, `sf-${seq}@example.com`)
			const id = principal.id
			const sealed = await DATA_KEY.seal(id, generateTotpSecret())
			expect(await repositories.secondFactors.begin(id, sealed)).toBe(true)
			const hashes = await Promise.all(['aaaa-bbbb-cccc-dddd', 'eeee-ffff-gggg-hhhh'].map((code) => recoveryCodeHash(id, code)))

			expect(
				await repositories.secondFactors.confirm(
					{ principalId: id, ciphertext: 'another secret', step: 1, recoveryCodeHashes: hashes },
					event(id, 'iam.second_factor.enrol'),
				),
			)
				.toBe(false)
			expect(await repositories.secondFactors.status(id)).toEqual({ confirmedAt: null, recoveryCodesLeft: 0 })

			expect(
				await repositories.secondFactors.confirm(
					{ principalId: id, ciphertext: sealed.ciphertext, step: 100, recoveryCodeHashes: hashes },
					event(id, 'iam.second_factor.enrol'),
				),
			)
				.toBe(true)
			expect(
				await repositories.secondFactors.confirm(
					{ principalId: id, ciphertext: sealed.ciphertext, step: 100, recoveryCodeHashes: hashes },
					event(id, 'iam.second_factor.enrol'),
				),
			)
				.toBe(false)
			expect((await repositories.secondFactors.status(id)).recoveryCodesLeft).toBe(2)
			// A repeated confirmation in the same second leaves the codes the first one showed.
			const repeated = await recoveryCodeHash(id, 'iiii-jjjj-kkkk-llll')
			expect(
				await repositories.secondFactors.confirm(
					{ principalId: id, ciphertext: sealed.ciphertext, step: 100, recoveryCodeHashes: [repeated] },
					event(id, 'iam.second_factor.enrol'),
				),
			)
				.toBe(false)
			expect((await repositories.secondFactors.status(id)).recoveryCodesLeft).toBe(2)
			expect(await repositories.secondFactors.spendRecoveryCode(id, repeated, event(id, 'iam.second_factor.recovery_code.use'))).toBe(false)
			// A confirmed factor is not replaced by a new start.
			expect(await repositories.secondFactors.begin(id, await DATA_KEY.seal(id, generateTotpSecret()))).toBe(false)

			expect(await repositories.secondFactors.acceptStep(id, 100)).toBe(false)
			expect(await repositories.secondFactors.acceptStep(id, 101)).toBe(true)
			expect(await repositories.secondFactors.acceptStep(id, 101)).toBe(false)

			const [first] = hashes
			if (first === undefined) throw new Error('hash')
			expect(await repositories.secondFactors.spendRecoveryCode(id, first, event(id, 'iam.second_factor.recovery_code.use'))).toBe(true)
			expect(await repositories.secondFactors.spendRecoveryCode(id, first, event(id, 'iam.second_factor.recovery_code.use'))).toBe(false)
			expect((await repositories.secondFactors.status(id)).recoveryCodesLeft).toBe(1)

			expect(await repositories.secondFactors.reset(id, event(id, 'iam.second_factor.reset'))).toBe(true)
			expect(await repositories.secondFactors.reset(id, event(id, 'iam.second_factor.reset'))).toBe(false)
			expect(await repositories.secondFactors.isConfirmed(id)).toBe(false)
			expect(await actions(repositories, id)).toEqual(['iam.second_factor.enrol', 'iam.second_factor.recovery_code.use', 'iam.second_factor.reset'])
		})

		test('a re-wrap stores the new wrapping and its key id, only over the wrapping it read, and records nothing', async () => {
			const repositories = engine.repositories()
			const [a, b] = [randomKey(), randomKey()]
			const rotated = new DataKeyring([b, a])
			const activeId = await rotated.activeId()
			const ids: string[] = []
			for (let index = 0; index < 2; index++) {
				seq += 1
				const id = (await repositories.principals.createUser(`sf-sub-${seq}`, `sf-${seq}@example.com`)).id
				expect(await repositories.secondFactors.begin(id, await new DataKeyring([a]).seal(id, generateTotpSecret()))).toBe(true)
				ids.push(id)
			}
			const mine = async () => (await repositories.secondFactors.sealedUnderOtherKeys(activeId, '', 500)).filter((row) => ids.includes(row.principal_id))
			const othersBefore = (await repositories.secondFactors.countUnderOtherKeys(activeId)) - ids.length
			expect((await mine()).map((row) => row.principal_id).sort()).toEqual([...ids].sort())
			// A page starts after the principal it names, in principal order.
			const [lower, higher] = [...ids].sort()
			if (lower === undefined || higher === undefined) throw new Error('ids')
			const nextPage = await repositories.secondFactors.sealedUnderOtherKeys(activeId, lower, 500)
			expect(nextPage.map((row) => row.principal_id)).toContain(higher)
			expect(nextPage.map((row) => row.principal_id)).not.toContain(lower)

			const [first, second] = ids
			if (first === undefined || second === undefined) throw new Error('ids')
			const read = await repositories.secondFactors.get(first)
			if (read === null) throw new Error('no factor')
			const before = sealedValueOf(read)
			const after = await rotated.rewrap(first, before)
			if (after === null) throw new Error('not re-wrapped')
			expect(await repositories.secondFactors.rewrap(first, before, after)).toBe(true)
			// The wrapping it read is gone: a second writer that read the same row changes nothing.
			expect(await repositories.secondFactors.rewrap(first, before, after)).toBe(false)
			expect(await repositories.secondFactors.rewrap(second, before, after)).toBe(false)

			const stored = await repositories.secondFactors.get(first)
			expect(stored?.key_id).toBe(activeId)
			expect(stored?.ciphertext).toBe(read.ciphertext)
			expect(stored?.wrapped_dek).toBe(after.wrappedDek)
			expect((await mine()).map((row) => row.principal_id)).toEqual([second])
			expect(await repositories.secondFactors.countUnderOtherKeys(activeId)).toBe(othersBefore + 1)
			expect(await actions(repositories, first)).toEqual([])
		})
	})
}
