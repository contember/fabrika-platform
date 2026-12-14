// ADR-0083 §8: a key a person approved in Control for the agent that asked, issued by IAM with that person's console
// token, idempotent by the approval request's id, and answered only encrypted to the agent's public key. On SQLite
// always, and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import type { AppSchema } from '@fabrika/auth-core'
import { recipientKeyThumbprint, type RecipientPublicKey } from '@fabrika/iam-contract'
import { unusedDatabase } from '@fabrika/platform/testing'
import { afterEach, describe, expect, test } from 'bun:test'
import { compactDecrypt, decodeProtectedHeader, exportJWK, generateKeyPair } from 'jose'
import { createIamApp } from '../app'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { mintFromKey } from '../tokens'
import { adminTokenFor, createHarness, makeServicesFor, TEST_SIGNING_KEYS } from './helpers/harness'
import { membershipFixture, ORIGIN } from './helpers/membership'
import { migrationFile, migrationsBefore } from './helpers/migrations'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`requested-api-keys.test.ts Postgres half ${skipReason}`)

const CONSOLE = 'vozka'
const PROVISIONING_KEY = 'px_provisioning-key-of-the-requested-keys-suite'
const DAY = 24 * 3600

const CONSOLE_SCHEMA: AppSchema = {
	displayName: 'Console',
	scopes: [{ type: 'app', label: 'App' }],
	actions: [
		{ action: 'deploy.trigger', description: 'Deploy' },
		{ action: 'deploy.read', description: 'Read runs' },
		{ action: 'secret.manage', description: 'Manage secrets' },
	],
	roles: {},
}

const backends = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const h = createHarness()
			return Promise.resolve({ repositories: h.repositories, close: () => Promise.resolve(h.sqlite.close()) })
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async () => {
			const pg = await createPostgres('iam_requested_keys')
			return { repositories: createPostgresIamRepositories(pg.db), close: () => pg.close() }
		},
	},
] as const

for (const backend of backends) {
	describe.skipIf(backend.skip)(`a requested key (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		afterEach(async () => {
			const close = closing
			closing = null
			await close?.()
		})

		async function world() {
			const opened = await backend.open()
			closing = opened.close
			const repositories: IamRepositories = opened.repositories
			const f = await membershipFixture(repositories)
			expect((await f.putSchema(CONSOLE_SCHEMA, CONSOLE)).status).toBe(200)
			const ada = await f.person('ada')
			await repositories.grants.createGrant({ principalId: ada.id, roleKey: 'admin' })
			const pair = await generateKeyPair('ECDH-ES', { crv: 'P-256', extractable: true })
			const jwk = await exportJWK(pair.publicKey)
			if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error('no public key')
			const recipient: RecipientPublicKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }

			async function rpc(bearer: string, method: string, input: unknown): Promise<{ status: number; result: unknown; message: string }> {
				const response = await createIamApp().fetch(
					new Request(`${ORIGIN}/admin/rpc`, {
						method: 'POST',
						headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
						body: JSON.stringify({ method, input }),
					}),
					{
						DB: unusedDatabase,
						REPOSITORIES: repositories,
						PASSWORD_HASHING: BUN_PASSWORD_HASHING,
						HUMAN_EMAIL_DOMAINS: '[]',
						HUMAN_EMAILS: '[]',
						IAM_BOOTSTRAP_ADMINS: '[]',
						ENVIRONMENT: 'stage',
						ISSUER: ORIGIN,
						FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
						FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
						OIDC_ISSUER: 'https://idp.test',
						OIDC_CLIENT_ID: 'client',
						OIDC_CLIENT_SECRET: 'secret',
						OIDC_SCOPES: '',
						OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
					},
					{ waitUntil() {} },
				)
				const body: { result?: unknown; error?: { message?: string } } = await response.json()
				return { status: response.status, result: body.result, message: body.error?.message ?? '' }
			}

			// One expiry per world: a repeat of the ask must be the same ask, also across a second boundary.
			const expiresAt = Math.floor(Date.now() / 1000) + 7 * DAY
			const ask = (overrides: Record<string, unknown> = {}) => ({
				label: 'ci deploys',
				app: CONSOLE,
				permissions: ['deploy.trigger', 'deploy.read'],
				scopeType: 'app',
				scopeValue: 'notes',
				expiresAt,
				recipient,
				approvalRequest: { id: 'request-1', requester: { id: 'kim', label: 'kim via agent', clientId: 'https://agent.test/client.json' } },
				...overrides,
			})

			const asAda = async (method: string, input: unknown) => rpc(await adminTokenFor(repositories, ada.id, { issuer: ORIGIN }), method, input)

			async function open(jwe: string): Promise<string> {
				return new TextDecoder().decode((await compactDecrypt(jwe, pair.privateKey)).plaintext)
			}

			const services = async () => (await repositories.principals.listPrincipals({ type: 'service', limit: 100 })).length
			const before = await services()
			/** The service principals issued since the world was set up. */
			const serviceKeys = async (): Promise<number> => (await services()) - before

			return { repositories, ada, recipient, ask, asAda, rpc, open, serviceKeys }
		}

		test('issued by the approver in a session, encrypted to the recipient: only its private key opens it, and the key mints', async () => {
			const w = await world()
			const issued = await w.asAda('apiKeys.provisionRequested', w.ask())
			expect(issued.status).toBe(200)
			const key = issued.result
			if (typeof key !== 'object' || key === null || !('jwe' in key) || typeof key.jwe !== 'string') throw new Error('no key')
			expect(key.jwe).not.toContain('px_')
			expect(decodeProtectedHeader(key.jwe)).toEqual({
				alg: 'ECDH-ES',
				enc: 'A256GCM',
				kid: recipientKeyThumbprint(w.recipient),
				epk: expect.any(Object),
			})

			const plaintext = await w.open(key.jwe)
			expect(plaintext.startsWith('px_')).toBe(true)
			const minted = await mintFromKey(makeServicesFor(w.repositories, { environment: 'stage', issuer: ORIGIN }), {
				FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
				ENVIRONMENT: 'stage',
			}, { app: CONSOLE, key: plaintext, requestId: 'r' })
			expect(minted.result.ok).toBe(true)
			const audit = await w.repositories.audit.listAuditEvents({ limit: 50 })
			const created = audit.find((row) => row.action === 'iam.apikey.create')
			expect(created?.principal_id).toBe(w.ada.id)
			expect(JSON.parse(created?.metadata ?? 'null')).toMatchObject({
				label: 'ci deploys',
				approvalRequest: { id: 'request-1', requester: { id: 'kim', label: 'kim via agent', clientId: 'https://agent.test/client.json' } },
			})
			// No record holds the plaintext or the JWE.
			expect(JSON.stringify(audit)).not.toContain(plaintext)
			expect(JSON.stringify(audit)).not.toContain(key.jwe)
		})

		test('a repeat under the same request id answers the same key and issues no second; another ask under it is a 409', async () => {
			const w = await world()
			const first = await w.asAda('apiKeys.provisionRequested', w.ask())
			const again = await w.asAda('apiKeys.provisionRequested', w.ask())
			expect(again).toEqual(first)
			expect(await w.serviceKeys()).toBe(1)
			const different = await w.asAda('apiKeys.provisionRequested', w.ask({ permissions: ['secret.manage'] }))
			expect(different.status).toBe(409)
			expect(await w.serviceKeys()).toBe(1)

			const followed = await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-1' })
			expect(followed.result).toEqual({ key: first.result })
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-2' })).result).toEqual({ key: null })
		})

		test('encrypted to an X25519 recipient: its private key opens it, and the key mints', async () => {
			const w = await world()
			const pair = await generateKeyPair('ECDH-ES', { crv: 'X25519', extractable: true })
			const jwk = await exportJWK(pair.publicKey)
			if (typeof jwk.x !== 'string') throw new Error('no public key')
			const recipient: RecipientPublicKey = { kty: 'OKP', crv: 'X25519', x: jwk.x }
			const issued = await w.asAda('apiKeys.provisionRequested', w.ask({ recipient }))
			expect(issued.status).toBe(200)
			const key = issued.result
			if (typeof key !== 'object' || key === null || !('jwe' in key) || typeof key.jwe !== 'string') throw new Error('no key')
			expect(decodeProtectedHeader(key.jwe)).toMatchObject({ alg: 'ECDH-ES', enc: 'A256GCM', kid: recipientKeyThumbprint(recipient) })

			const plaintext = new TextDecoder().decode((await compactDecrypt(key.jwe, pair.privateKey)).plaintext)
			expect(plaintext.startsWith('px_')).toBe(true)
			expect(await w.open(key.jwe).then(() => 'opened', () => 'refused')).toBe('refused')
			const minted = await mintFromKey(makeServicesFor(w.repositories, { environment: 'stage', issuer: ORIGIN }), {
				FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
				ENVIRONMENT: 'stage',
			}, { app: CONSOLE, key: plaintext, requestId: 'r' })
			expect(minted.result.ok).toBe(true)
		})

		test('two concurrent repeats under one request id issue one key, and both answer it', async () => {
			const w = await world()
			const [first, second] = await Promise.all([w.asAda('apiKeys.provisionRequested', w.ask()), w.asAda('apiKeys.provisionRequested', w.ask())])
			expect(first?.status).toBe(200)
			expect(second).toEqual(first)
			expect(await w.serviceKeys()).toBe(1)
			const followed = await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-1' })
			expect(followed.result).toEqual({ key: first?.result })
		})

		test('a px_ key holding iam.admin is refused: only a signed-in person issues a requested key', async () => {
			const w = await world()
			const provisioned = await w.asAda('apiKeys.provision', { label: 'admin key', type: 'service', roleKey: 'admin', expiresAt: w.ask().expiresAt })
			const adminKey = provisioned.result
			if (typeof adminKey !== 'object' || adminKey === null || !('apiKey' in adminKey) || typeof adminKey.apiKey !== 'string') {
				throw new Error('no admin key')
			}
			expect(adminKey.apiKey.startsWith('px_')).toBe(true)
			// It administers IAM, so the refusal is the session rule, not a missing right.
			expect((await w.rpc(adminKey.apiKey, 'principals.list', {})).status).toBe(200)

			const refused = await w.rpc(adminKey.apiKey, 'apiKeys.provisionRequested', w.ask())
			expect(refused.status).toBe(403)
			expect(await w.serviceKeys()).toBe(1)
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-1' })).result).toEqual({ key: null })
		})

		test('refused, issuing nothing: a key caller, an expiry past 30 days, a wildcard, a private JWK, another curve', async () => {
			const w = await world()
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.provisionRequested', w.ask())).status).toBe(403)
			const now = Math.floor(Date.now() / 1000)
			expect((await w.asAda('apiKeys.provisionRequested', w.ask({ expiresAt: now + 31 * DAY }))).status).toBe(400)
			expect((await w.asAda('apiKeys.provisionRequested', w.ask({ permissions: ['deploy.*'] }))).status).toBe(400)
			expect((await w.asAda('apiKeys.provisionRequested', w.ask({ recipient: { ...w.recipient, d: w.recipient.x } }))).status).toBe(400)
			const other = await w.asAda('apiKeys.provisionRequested', w.ask({ recipient: { kty: 'EC', crv: 'P-384', x: 'a', y: 'b' } }))
			expect(other.status).toBe(400)
			expect(await w.serviceKeys()).toBe(0)
		})

		test('IAM drops its copy once Control reports it fetched: the provisioning key only, and the request id still issues no second key', async () => {
			const w = await world()
			const issued = await w.asAda('apiKeys.provisionRequested', w.ask())
			const key = issued.result
			if (typeof key !== 'object' || key === null || !('principalId' in key) || typeof key.principalId !== 'string') throw new Error('no key')
			expect((await w.asAda('apiKeys.requestedFetched', { approvalRequestId: 'request-1' })).status).toBe(403)
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-1' })).result).toEqual({ key: issued.result })

			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requestedFetched', { approvalRequestId: 'request-1' })).status).toBe(200)
			expect((await w.repositories.credentials.getRequestedKey('request-1'))?.jwe).toBeNull()
			const followed = await w.rpc(PROVISIONING_KEY, 'apiKeys.requested', { approvalRequestId: 'request-1' })
			expect(followed.result).toEqual({ key: { principalId: key.principalId, jwe: null, expiresAt: w.ask().expiresAt } })
			const again = await w.asAda('apiKeys.provisionRequested', w.ask())
			expect(again.status).toBe(409)
			expect(await w.serviceKeys()).toBe(1)
			// Reporting it twice, or for a request that issued nothing, changes nothing.
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requestedFetched', { approvalRequestId: 'request-1' })).status).toBe(200)
			expect((await w.rpc(PROVISIONING_KEY, 'apiKeys.requestedFetched', { approvalRequestId: 'request-2' })).status).toBe(200)
		})

		test("the maintenance drops IAM's copy of an expired, revoked or rotated key and keeps a live one's", async () => {
			const w = await world()
			const principalOf = (result: unknown): string => {
				if (typeof result !== 'object' || result === null || !('principalId' in result) || typeof result.principalId !== 'string') {
					throw new Error('no key')
				}
				return result.principalId
			}
			const requested = (id: string) => w.ask({ approvalRequest: { id, requester: { id: 'kim', label: 'kim' } } })
			const live = await w.asAda('apiKeys.provisionRequested', w.ask())
			const revoked = principalOf((await w.asAda('apiKeys.provisionRequested', requested('request-2'))).result)
			const rotated = principalOf((await w.asAda('apiKeys.provisionRequested', requested('request-3'))).result)
			// The row names the credential the JWE holds, the principal's first.
			const [original] = await w.repositories.credentials.listCredentialsForPrincipal(rotated)
			expect((await w.repositories.credentials.getRequestedKey('request-3'))?.credential_id).toBe(original?.id ?? 'none')
			expect((await w.asAda('apiKeys.revoke', { principalId: revoked })).status).toBe(200)
			// A rotation leaves the principal a live credential under a new secret: the copy of the old one opens nothing.
			expect((await w.asAda('apiKeys.rotate', { principalId: rotated })).status).toBe(200)

			const now = Math.floor(Date.now() / 1000)
			expect(await w.repositories.credentials.clearDeadRequestedKeys(now)).toBe(2)
			expect((await w.repositories.credentials.getRequestedKey('request-2'))?.jwe).toBeNull()
			expect((await w.repositories.credentials.getRequestedKey('request-3'))?.jwe).toBeNull()
			const kept = await w.repositories.credentials.getRequestedKey('request-1')
			expect(kept?.jwe).toEqual(expect.any(String))
			expect(live.result).toMatchObject({ jwe: kept?.jwe })

			expect(await w.repositories.credentials.clearDeadRequestedKeys(w.ask().expiresAt)).toBe(1)
			expect((await w.repositories.credentials.getRequestedKey('request-1'))?.jwe).toBeNull()
		})

		test('the key holds exactly the actions asked, in the scope asked', async () => {
			const w = await world()
			const issued = await w.asAda('apiKeys.provisionRequested', w.ask())
			const key = issued.result
			if (typeof key !== 'object' || key === null || !('principalId' in key) || typeof key.principalId !== 'string') throw new Error('no key')
			const grants = await w.repositories.grants.listGrants(key.principalId)
			expect(grants).toHaveLength(1)
			expect(JSON.parse(grants[0]?.permissions ?? 'null')).toEqual(['deploy.trigger', 'deploy.read'])
			expect(grants[0]).toMatchObject({ app: CONSOLE, scope_type: 'app', scope_value: 'notes', granted_by: w.ada.id })
		})
	})
}

describe('an installation upgraded to clearable requested keys', () => {
	test("migration 0056 keeps every requested key and its JWE, names its principal's first credential, and lets IAM clear it", async () => {
		const h = createHarness(migrationsBefore('0056_requested_key_jwe_cleared.sql'))
		const principalId = '0190a000-0000-7000-8000-0000000000aa'
		const first = '0190a000-0000-7000-8000-0000000000b1'
		const second = '0190a000-0000-7000-8000-0000000000b2'
		h.sqlite.run(
			`INSERT INTO principals (id, type, external_id, email, label, activated_at, created_at) VALUES (?, 'service', NULL, NULL, 'ci', 1, 1)`,
			[principalId],
		)
		const credential =
			`INSERT INTO credentials (id, token_hash, label, principal_id, app, issued_by, expires_at, created_at) VALUES (?, ?, 'ci', ?, NULL, NULL, 5, ?)`
		h.sqlite.run(credential, [second, 'hash-second', principalId, 2])
		h.sqlite.run(credential, [first, 'hash-first', principalId, 1])
		h.sqlite.run(
			`INSERT INTO requested_api_keys (approval_request_id, principal_id, input_digest, jwe, expires_at, created_at) VALUES ('request-1', ?, 'sha256:aa', 'jwe-1', 5, 1)`,
			[principalId],
		)
		h.sqlite.exec(migrationFile('0056_requested_key_jwe_cleared.sql'))
		expect(await h.repositories.credentials.getRequestedKey('request-1')).toEqual({
			approval_request_id: 'request-1',
			principal_id: principalId,
			credential_id: first,
			input_digest: 'sha256:aa',
			jwe: 'jwe-1',
			expires_at: 5,
			created_at: 1,
		})
		expect(await h.repositories.credentials.clearRequestedKey('request-1')).toBe(true)
		expect((await h.repositories.credentials.getRequestedKey('request-1'))?.jwe).toBeNull()
	})
})
