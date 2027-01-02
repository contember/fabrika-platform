// ADR-0103: an action an application holds through a relation only is given by a role's `via`, so a person holds it where
// a row of the application names them. No write path stores a direct hold of one, no stored row gives one, and no token but
// a job's carries one. On SQLite always, and on a real Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import {
	type AccessTokenClaims,
	type AppSchema,
	DEFAULT_TOKEN_TTL_SECONDS,
	type IssueKeyInput,
	MAX_ACCESS_TOKEN_BYTES,
	parseAccessClaims,
	parseApproveDeviceAuthorizationResult,
	parseExchangeDeviceAuthorizationResult,
	parseStartDeviceAuthorizationResult,
	type PermissionEntry,
	permits,
} from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { unusedDatabase } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, onTestFinished, spyOn, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { createPostgresIamRepositories, type IamRepositories, type PrincipalRow, RelationOnlyActionError, type RelationOnlyRemoval } from '../db'
import { approveDeviceAuthorization, exchangeDeviceAuthorization, pollDeviceAuthorization, startDeviceAuthorization } from '../device'
import type { Env } from '../env'
import { issueKey } from '../issue'
import { prop } from '../json'
import { assignMember, requestDelegation } from '../membership'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { pkceChallenge, randomToken } from '../oidc'
import { resolveAuthorityAt, resolvePermissionsAt } from '../resolve'
import { generateToken, hashToken } from '../secret'
import { platformAudiencesFor, type Services } from '../services'
import { mintFromKey, mintToken, signAccessToken } from '../tokens'
import { consoleRpc, errorType, result } from './helpers/app-people'
import { CONSOLE_APP, createHarness, TEST_SIGNING_ENV, TEST_SIGNING_KEYS, TestSqlDatabase } from './helpers/harness'
import { APP, CALLER_ENV, INVITE_ENDPOINT, type MembershipFixture, membershipFixture, NOTES_SCHEMA, ORIGIN, type Person } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'
import { pauseAt } from './helpers/postgres-pause'

/** Mail beside notes: `mail.read` and `mail.write` before the application holds them through `owner` only. */
const ORDINARY: AppSchema = {
	...NOTES_SCHEMA,
	actions: [...NOTES_SCHEMA.actions, { action: 'people.manage' }, { action: 'mail.read', description: 'Read mail' }, { action: 'mail.write' }],
	roles: {
		...NOTES_SCHEMA.roles,
		administrator: { name: 'Administrator', permissions: ['people.manage', 'notes.read'] },
		clerk: { name: 'Clerk', permissions: ['people.manage'] },
		// Application-wide: its holder has the mail of the boxes whose rows name them, anywhere.
		colleague: { name: 'Colleague', permissions: ['notes.read'], via: { owner: ['mail.read', 'mail.write'] } },
		// In a workspace: the same, inside the value the role is held in.
		teammate: {
			name: 'Teammate',
			permissions: ['notes.read'],
			member: { scope: 'workspace', assignableBy: ['manager', 'editor'] },
			via: { owner: ['mail.read'] },
		},
	},
	members: { manage: 'people.manage', list: 'notes.read' },
	workloads: [{ kind: 'job', name: 'mailSync', actions: ['notes.read'] }, { kind: 'webhook', name: 'inbound', actions: ['notes.read'] }],
}

const RELATION_ONLY = ['mail.read', 'mail.write']

/** The same application, its two mail actions held through a relation only and one of them by the job that syncs mail. */
const MAIL: AppSchema = {
	...ORDINARY,
	actions: ORDINARY.actions.filter(({ action }) => !RELATION_ONLY.includes(action)),
	relationActions: ORDINARY.actions.filter(({ action }) => RELATION_ONLY.includes(action)),
	workloads: [{ kind: 'job', name: 'mailSync', actions: ['mail.read', 'notes.read'] }, { kind: 'webhook', name: 'inbound', actions: ['notes.read'] }],
}

const REFUSAL = "'mail.read' is held through a relation only: a role gives it under via, and no grant, policy or key names it"
const RELATION = { type: '~rel', value: 'owner' }

const now = (): number => Math.floor(Date.now() / 1000)

interface Backend {
	readonly repositories: IamRepositories
	readonly db: SqlDatabase
}

interface World extends Backend {
	readonly f: MembershipFixture
	readonly administrator: Person
	readonly eva: Person
	readonly klara: Person
	/** Grant as the installation administrator does, in the console. */
	grant(input: Record<string, unknown>): Promise<{ status: number; body: unknown }>
	/** Store a grant no write path would: `permissions` or `roleKey` straight into the table. */
	stored(
		principalId: string,
		input: { permissions?: string[]; roleKey?: string; app?: string | null; scope?: { type: string; value: string } },
	): Promise<string>
	principal(id: string): Promise<PrincipalRow>
	/** The person's entries for `actions` at the application, resolved now. */
	held(id: string, ...actions: string[]): Promise<PermissionEntry[]>
	/** A token minted from a signed-in session of the person, and its claims. */
	token(id: string): Promise<string>
	session(id: string): Promise<AccessTokenClaims>
	events(action: string): Promise<{ resource: string | null; metadata: unknown }[]>
}

let seq = 0

function relationActionSuite(backend: () => Backend): void {
	async function world(schema: AppSchema = MAIL): Promise<World> {
		const { repositories, db } = backend()
		// The Postgres fixture is one schema for the whole file, and every world uses the application `APP`.
		for (const table of ['grants', 'roles', 'audit_events']) await db.prepare(`DELETE FROM ${table}`).run()
		const f = await membershipFixture(repositories)
		const reconciled = await f.putSchema(schema)
		if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
		seq += 1
		const administrator = await f.person(`administrator-${seq}`)
		await repositories.grants.createGrant({ principalId: administrator.id, roleKey: 'admin' })
		const principal = async (id: string): Promise<PrincipalRow> => {
			const row = await repositories.principals.getPrincipalById(id)
			if (row === null) throw new Error(`no principal ${id}`)
			return row
		}
		const token = async (id: string): Promise<string> => {
			const session = generateToken()
			await repositories.sessions.createSession({
				tokenHash: await hashToken(session),
				principalId: id,
				idpSub: `sub-session-${id}`,
				email: `session-${id}@example.test`,
				expiresAt: now() + 3600,
			})
			const { result: minted } = await mintToken(f.services, TEST_SIGNING_ENV, { app: APP, session, requestId: 'req-session' })
			if (!minted.ok) throw new Error(`no session token: ${minted.reason}`)
			return minted.token
		}
		return {
			repositories,
			db,
			f,
			administrator,
			eva: await f.person(`eva-${seq}`),
			klara: await f.person(`klara-${seq}`),
			grant: (input) => consoleRpc(f, administrator.id, 'grants.create', { app: APP, ...input }),
			async stored(principalId, input) {
				const id = crypto.randomUUID()
				await db.prepare(`INSERT INTO grants (id, principal_id, app, role_key, permissions, scope_type, scope_value, granted_by, expires_at, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
					.bind(
						id,
						principalId,
						input.app === undefined ? APP : input.app,
						input.roleKey ?? null,
						input.permissions === undefined ? null : JSON.stringify(input.permissions),
						input.scope?.type ?? null,
						input.scope?.value ?? null,
						administrator.id,
						now(),
					).run()
				return id
			},
			principal,
			async held(id, ...actions) {
				const entries = await resolvePermissionsAt(f.services, await principal(id), APP)
				return entries.filter((entry) => actions.includes(entry.action) || entry.action.includes('*'))
			},
			token,
			session: async (id) => claimsOf(await token(id)),
			async events(action) {
				const events = await repositories.audit.listAuditEvents({ action, limit: 50 })
				return events.map((event) => ({ resource: event.resource_id, metadata: event.metadata === null ? null : JSON.parse(event.metadata) }))
			},
		}
	}

	const claimsOf = (token: string): AccessTokenClaims => {
		const claims = parseAccessClaims(decodeJwt(token))
		if (claims === null) throw new Error('the token has no access claims')
		return claims
	}
	const message = (body: unknown): unknown => prop(prop(body, 'error'), 'message')
	const mail = (claims: AccessTokenClaims): PermissionEntry[] => claims.perms.filter((entry) => entry.action.startsWith('mail.'))
	const personalKey = async (w: World, id: string, permissions?: { action: string }[]) => {
		const { permissions: held } = await resolveAuthorityAt(w.f.services, await w.principal(id), APP)
		return issueKey(
			w.f.services,
			{
				app: APP,
				credential: '',
				requestId: 'req-key',
				principalId: id,
				label: 'own key',
				expiresAt: now() + 3600,
				...(permissions === undefined ? {} : { permissions }),
			},
			{ id, permissions: held, person: true },
			APP,
		)
	}

	describe('the vocabulary', () => {
		test('answers such actions apart from those a grant may name', async () => {
			const w = await world()
			const schema = await (await w.f.putSchema(MAIL)).json()
			expect(prop(schema, 'relationActions')).toEqual([{ action: 'mail.read', description: 'Read mail' }, { action: 'mail.write' }])
			const actions = prop(schema, 'actions')
			expect(Array.isArray(actions) ? actions.map((entry: unknown) => prop(entry, 'action')).sort() : actions).toEqual(
				MAIL.actions.map(({ action }) => action).sort(),
			)
			expect(prop(schema, 'relationOnlyRemovals')).toBeUndefined()
			expect(await w.repositories.appSchema.listRelationActions(APP)).toEqual(RELATION_ONLY)
		})

		test('an application that declares none answers as before, and may give the action back to its grants', async () => {
			const w = await world()
			const schema: unknown = await (await w.f.putSchema(ORDINARY)).json()
			expect(schema).not.toHaveProperty('relationActions')
			expect(await w.repositories.appSchema.listRelationActions(APP)).toEqual([])
			expect((await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })).status).toBe(200)
			expect(await w.held(w.eva.id, 'mail.read')).toEqual([{ action: 'mail.read', scope: null, source: 'grant' }])
		})
	})

	describe('who holds one', () => {
		test('no grant gives one: the built-in admin, a policy, a stored list, a pattern, a stored role or a scoped row', async () => {
			const w = await world()
			await w.db.prepare(
				`INSERT INTO roles (app, role_key, name, description, permissions, origin, created_at) VALUES (?, 'reader', 'Reader', NULL, ?, 'custom', ?)`,
			)
				.bind(APP, JSON.stringify(['notes.read', 'mail.read']), now()).run()
			await w.db.prepare('UPDATE roles SET permissions = ? WHERE app = ? AND role_key = ?')
				.bind(JSON.stringify(['notes.read', 'mail.read', 'mail.*']), APP, 'support').run()
			const holders: [string, Parameters<World['stored']>[1]][] = [
				['the built-in admin at the application', { roleKey: 'admin' }],
				['the built-in admin at every application', { roleKey: 'admin', app: null }],
				['a custom policy', { roleKey: 'reader' }],
				["an application's role stored with it", { roleKey: 'support' }],
				['an exact list', { permissions: ['mail.read', 'notes.read'] }],
				['an exact list at every application', { permissions: ['mail.read'], app: null }],
				['a pattern of its prefix', { permissions: ['mail.*'] }],
				['every action', { permissions: ['*'] }],
				['a scoped grant', { permissions: ['mail.read'], scope: { type: 'workspace', value: 'w1' } }],
			]
			for (const [name, grant] of holders) {
				seq += 1
				const person = await w.f.person(`holder-${seq}`)
				await w.stored(person.id, grant)
				expect([name, await w.held(person.id, ...RELATION_ONLY)]).toEqual([name, []])
				expect([name, mail(await w.session(person.id))]).toEqual([name, []])
			}
		})

		test('nor does being a bootstrap administrator of the installation, not even at a platform audience', async () => {
			const { repositories } = backend()
			await world()
			seq += 1
			const email = `boot-${seq}@example.test`
			for (
				const services of [{ bootstrapAdmins: new Set([email]) }, {
					bootstrapAdmins: new Set([email]),
					platformAudiences: platformAudiencesFor(new Set([CONSOLE_APP, APP])),
				}]
			) {
				const f = await membershipFixture(repositories, { services })
				await f.putSchema(MAIL)
				const boot = await repositories.principals.getUserByEmail(email) ?? await repositories.principals.createUser(`sub-boot-${seq}`, email)
				const { permissions } = await resolveAuthorityAt(f.services, boot, APP)
				expect(RELATION_ONLY.filter((action) => permissions.some((entry) => entry.action === action || entry.action.includes('*')))).toEqual([])
			}
		})

		test('an owner by a role with via does, through the relation alone', async () => {
			const w = await world()
			expect((await w.grant({ principalId: w.eva.id, roleKey: 'colleague' })).status).toBe(200)
			expect((await w.grant({ principalId: w.klara.id, roleKey: 'teammate', scopeType: 'workspace', scopeValue: 'w1' })).status).toBe(200)
			const eva = mail(await w.session(w.eva.id))
			expect(eva).toEqual([
				{ action: 'mail.read', scope: RELATION, source: 'grant' },
				{ action: 'mail.write', scope: RELATION, source: 'grant' },
			])
			expect(mail(await w.session(w.klara.id))).toEqual([
				{ action: 'mail.read', scope: { type: '~relin', value: 'owner:workspace:w1' }, source: 'grant' },
			])
			// A relation's entry is never read as a grant of the action: not globally, and not in the value it lies in.
			expect(permits(eva, 'mail.read')).toBe(false)
			expect(permits(await w.held(w.klara.id, 'mail.read'), 'mail.read', { type: 'workspace', value: 'w1' })).toBe(false)
		})

		test('an external person does not, whatever role a row gives them', async () => {
			const w = await world()
			const partner = await w.f.external(`partner-${seq}`)
			await w.stored(partner.id, { roleKey: 'colleague' })
			await w.stored(partner.id, { permissions: ['mail.read'] })
			expect(mail(await w.session(partner.id))).toEqual([])
			const external: AppSchema = { ...MAIL, roles: { ...MAIL.roles, partner: { name: 'Partner', permissions: ['mail.read'], external: true } } }
			expect((await w.f.putSchema(external)).status).toBe(400)
		})

		test('a job does by itself, and a webhook stored with one does not', async () => {
			const w = await world()
			const job = await w.f.workload('job', 'mailSync')
			expect(claimsOf(await job.token()).perms.map((entry) => [entry.action, entry.scope])).toEqual([['mail.read', null], ['notes.read', null]])
			await w.db.prepare(`UPDATE app_workloads SET actions = ? WHERE app = ? AND kind = 'webhook'`)
				.bind(JSON.stringify(['mail.read', 'notes.read']), APP).run()
			const webhook = await w.f.workload('webhook', 'inbound')
			expect(claimsOf(await webhook.token()).perms.map((entry) => entry.action)).toEqual(['notes.read'])
		})

		test('a personal key carries it through the relation alone', async () => {
			const w = await world()
			await w.grant({ principalId: w.eva.id, roleKey: 'colleague' })
			const issued = await personalKey(w, w.eva.id)
			if (!issued.result.ok) throw new Error('no personal key')
			const minted = await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key: issued.result.token, requestId: 'req' })
			if (!minted.result.ok) throw new Error('no token')
			expect(mail(claimsOf(minted.result.token)).map((entry) => entry.scope)).toEqual([RELATION, RELATION])
		})

		test('a key stored with a direct hold of one loses it, and one left with nothing is refused', async () => {
			const w = await world()
			await w.grant({ principalId: w.eva.id, roleKey: 'colleague' })
			await w.stored(w.klara.id, { permissions: ['notes.read'] })
			const mint = async (principalId: string | null, issuedBy: string, actions: string[]) => {
				const key = `px_${generateToken()}`
				// Issued while the actions are ordinary ones; the declaration comes after it.
				await w.f.putSchema(ORDINARY)
				await w.repositories.credentials.createCredential({
					tokenHash: await hashToken(key),
					principalId,
					issuedBy,
					app: APP,
					expiresAt: now() + 3600,
					grants: actions.map((action) => ({ action })),
				})
				await w.f.putSchema(MAIL)
				const { result: minted } = await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key, requestId: 'req' })
				return minted.ok ? claimsOf(minted.token).perms.map((entry) => entry.action) : minted.reason
			}
			expect(await mint(null, w.klara.id, ['mail.read', 'notes.read'])).toEqual(['notes.read'])
			expect(await mint(null, w.klara.id, ['mail.read'])).toBe('invalid_key')
			expect(await mint(null, w.klara.id, ['mail.*'])).toBe('invalid_key')
			expect(await mint(w.eva.id, w.eva.id, ['mail.read', 'notes.read'])).toEqual(['notes.read'])
		})
	})

	describe('the signature', () => {
		test('refuses a token that would carry one without a relation, for everyone but a job, and says so', async () => {
			const w = await world()
			const log = spyOn(console, 'error').mockImplementation(() => {})
			const sign = (type: 'user' | 'service' | 'webhook' | 'job' | undefined, permissions: PermissionEntry[]) =>
				signAccessToken(w.f.services, TEST_SIGNING_ENV, {
					app: APP,
					subject: w.eva.id,
					...(type === undefined ? {} : { type }),
					...(type === 'webhook' || type === 'job' ? { workload: 'mailSync' } : {}),
					label: 'Eva',
					permissions,
					issuedAt: now(),
					expiresAt: now() + DEFAULT_TOKEN_TTL_SECONDS,
				}, MAX_ACCESS_TOKEN_BYTES)
			try {
				const direct: PermissionEntry = { action: 'mail.read', scope: null, source: 'grant' }
				for (const type of ['user', 'service', 'webhook', undefined] as const) {
					for (
						const entry of [direct, { ...direct, action: 'mail.*' }, { ...direct, action: '*' }, { ...direct, scope: { type: 'workspace', value: 'w1' } }]
					) {
						await expect(sign(type, [entry])).rejects.toThrow("'mail.read'")
					}
				}
				expect(log.mock.calls.flat().join('\n')).toContain('held through a relation only, without a relation; not signed')
				expect(mail(claimsOf(await sign('user', [{ ...direct, scope: RELATION }])))).toHaveLength(1)
				expect(mail(claimsOf(await sign('job', [direct])))).toHaveLength(1)
			} finally {
				log.mockRestore()
			}
		})

		test('an application that declares none signs the same claims as before', async () => {
			const w = await world(ORDINARY)
			await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })
			// The payload as it is signed, not as `parseAccessClaims` reads it, which forgives another layout or a new field.
			const { iat, ...payload } = decodeJwt(await w.token(w.eva.id))
			const claims = {
				iss: ORIGIN,
				aud: APP,
				sub: w.eva.id,
				exp: (iat ?? 0) + DEFAULT_TOKEN_TTL_SECONDS,
				label: `eva-${seq}@example.test`,
				ptype: 'user',
				email: `eva-${seq}@example.test`,
				aff: 'internal',
				session: true,
			}
			const entry = { action: 'mail.read', scope: null, source: 'grant' }
			expect(payload).toEqual({ ...claims, perms: [entry] })
			// A token too long for its bound in that layout lists its global grants by name, as before too.
			const compact = await signAccessToken(w.f.services, TEST_SIGNING_ENV, {
				app: APP,
				subject: w.eva.id,
				type: 'user',
				label: 'Eva',
				permissions: [{ action: 'mail.read', scope: null, source: 'grant' }],
				issuedAt: 1000,
				expiresAt: 1300,
			}, 1)
			expect(decodeJwt(compact)).toEqual({
				iss: ORIGIN,
				aud: APP,
				sub: w.eva.id,
				iat: 1000,
				exp: 1300,
				label: 'Eva',
				ptype: 'user',
				perms: [],
				gperms: ['mail.read'],
			})
		})
	})

	describe('writes', () => {
		const requests: Record<string, (w: World) => Promise<{ status: number; body: unknown }>> = {
			'a grant': (w) => w.grant({ principalId: w.eva.id, permissions: ['notes.read', 'mail.read'] }),
			'a scoped grant': (w) => w.grant({ principalId: w.eva.id, permissions: ['mail.read'], scopeType: 'workspace', scopeValue: 'w1' }),
			'a grant edited to name it': async (w) => {
				await w.grant({ principalId: w.eva.id, permissions: ['notes.read'] })
				const [grant] = await w.repositories.grants.listGrants(w.eva.id)
				return consoleRpc(w.f, w.administrator.id, 'grants.update', { id: grant?.id, permissions: ['mail.read'] })
			},
			'a grant of a role stored with it': async (w) => {
				await w.db.prepare('UPDATE roles SET permissions = ? WHERE app = ? AND role_key = ?').bind(JSON.stringify(['mail.read']), APP, 'support').run()
				return w.grant({ principalId: w.eva.id, roleKey: 'support' })
			},
			'a custom policy': (w) =>
				consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: { key: 'mail-reader', name: 'Mail', permissions: ['mail.read'] } }),
			'a custom policy edited to name it': async (w) => {
				await consoleRpc(w.f, w.administrator.id, 'policies.create', {
					app: APP,
					policy: { key: 'mail-reader', name: 'Mail', permissions: ['notes.read'] },
				})
				return consoleRpc(w.f, w.administrator.id, 'policies.update', {
					app: APP,
					key: 'mail-reader',
					policy: { name: 'Mail', permissions: ['mail.read'] },
				})
			},
			'a service key': (w) =>
				consoleRpc(w.f, w.administrator.id, 'apiKeys.provision', {
					app: APP,
					label: 'ci',
					type: 'service',
					permissions: ['mail.read'],
					expiresAt: now() + 3600,
				}),
		}

		test.each(Object.keys(requests))('refuse %s in the same words, and store nothing', async (name) => {
			const w = await world()
			const refused = await requests[name]?.(w)
			expect(refused === undefined ? null : [refused.status >= 400 && refused.status < 500, message(refused.body)]).toEqual([true, REFUSAL])
			const { results } = await w.db.prepare(`SELECT permissions FROM grants WHERE permissions LIKE '%mail.%' UNION ALL
				SELECT permissions FROM roles WHERE origin = 'custom' AND permissions LIKE '%mail.%'`).all()
			expect(results).toEqual([])
		})

		test('refuse a request for a grant that waits, and its approval once the action was declared so', async () => {
			const w = await world(ORDINARY)
			await w.db.prepare('DELETE FROM app_grant_approvals').run()
			await w.db.prepare('INSERT INTO app_grant_approvals (app, required, revision, updated_at) VALUES (?, 1, 1, ?)').bind(APP, now()).run()
			try {
				const pending = await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })
				const id = prop(prop(result(pending.body), 'pending'), 'id')
				expect(typeof id).toBe('string')
				expect((await w.f.putSchema(MAIL)).status).toBe(200)
				const second = await w.f.person(`second-${seq}`)
				await w.repositories.grants.createGrant({ principalId: second.id, roleKey: 'admin' })
				const approved = await consoleRpc(w.f, second.id, 'grantRequests.decide', { id, decision: 'approve' })
				expect([approved.status, message(approved.body)]).toEqual([409, REFUSAL])
				const refused = await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })
				expect([refused.status, message(refused.body)]).toEqual([400, REFUSAL])
				expect(await w.held(w.eva.id, ...RELATION_ONLY)).toEqual([])
			} finally {
				await w.db.prepare('DELETE FROM app_grant_approvals').run()
			}
		})

		test('refuse no removal: a grant that names it goes by a request made before and by one made after', async () => {
			for (const requested of ['before', 'after'] as const) {
				const w = await world(ORDINARY)
				await w.db.prepare('DELETE FROM app_grant_approvals').run()
				try {
					const granted = await w.grant({ principalId: w.eva.id, permissions: ['notes.read', 'mail.read'] })
					const grant = prop(result(granted.body), 'id')
					await w.db.prepare('INSERT INTO app_grant_approvals (app, required, revision, updated_at) VALUES (?, 1, 1, ?)').bind(APP, now()).run()
					const request = async () => {
						const asked = await consoleRpc(w.f, w.administrator.id, 'grants.delete', { id: grant })
						expect(asked.status).toBe(200)
						return prop(prop(result(asked.body), 'pending'), 'id')
					}
					const early = requested === 'before' ? await request() : null
					// The grant keeps the action's name while a deploy may still roll back.
					expect((await w.f.putSchema(MAIL, APP, 'directHolds=keep')).status).toBe(200)
					const id = early ?? await request()
					const second = await w.f.person(`second-${seq}`)
					await w.repositories.grants.createGrant({ principalId: second.id, roleKey: 'admin' })
					const approved = await consoleRpc(w.f, second.id, 'grantRequests.decide', { id, decision: 'approve' })
					expect([approved.status, prop(result(approved.body), 'status')]).toEqual([200, 'approved'])
					expect(await w.repositories.grants.listGrants(w.eva.id)).toEqual([])
				} finally {
					await w.db.prepare('DELETE FROM app_grant_approvals').run()
				}
			}
		})

		test('refuse a personal, a service and a share key that name it, held through the relation or not', async () => {
			const w = await world()
			await w.grant({ principalId: w.eva.id, roleKey: 'colleague' })
			expect((await personalKey(w, w.eva.id, [{ action: 'mail.read' }])).problem).toBe(REFUSAL)
			const issuer = { id: w.eva.id, permissions: [{ action: '*', scope: null, source: 'grant' }] satisfies PermissionEntry[], person: true }
			const call = { app: APP, credential: '', requestId: 'req-key', expiresAt: now() + 3600 }
			const service = await issueKey(w.f.services, { ...call, service: { label: 'ci', permissions: ['mail.read'] } }, issuer, APP)
			const share = await issueKey(
				w.f.services,
				{ ...call, permissions: [{ action: 'mail.read', scope: { type: 'workspace', value: 'w1' } }] },
				issuer,
				APP,
			)
			expect([service.problem, share.problem]).toEqual([REFUSAL, REFUSAL])
		})

		test('refuse a device its key, also one approved before the action was declared so', async () => {
			const { repositories, db } = backend()
			// Only an administration audience pairs devices, and its id is plain; a contract reconciled there takes the same rule.
			const app = 'desk'
			const f = await membershipFixture(repositories, { services: { adminAudiences: new Set([CONSOLE_APP, app]) } })
			await f.putSchema(ORDINARY, app)
			seq += 1
			const eva = await f.person(`device-${seq}`)
			await repositories.grants.createGrant({ principalId: eva.id, app, permissions: ['mail.read'] })
			const start = async (approvalVerifier: string, redemptionVerifier: string) =>
				startDeviceAuthorization(f.services, {
					app,
					label: 'Laptop',
					permissions: ['mail.read'],
					keyLifetimeSeconds: 3600,
					approvalChallenge: await pkceChallenge(approvalVerifier),
					redemptionChallenge: await pkceChallenge(redemptionVerifier),
				}, null)
			const pair = async () => {
				const approvalVerifier = randomToken(32)
				const redemptionVerifier = randomToken(32)
				const started = await start(approvalVerifier, redemptionVerifier)
				if (!started.ok) throw new Error(`not started: ${started.reason}`)
				const { attemptId } = started
				const session = await signedIn(f.services, app, await repositories.principals.getPrincipalById(eva.id))
				const approve = () =>
					approveDeviceAuthorization(f.services, iamEnv(repositories), {
						app,
						credential: session,
						requestId: 'req-device',
						attemptId,
						approvalVerifier,
						scope: { type: 'workspace', value: 'w1' },
					})
				return { approve, proof: { attemptId, redemptionVerifier } }
			}
			const before = await pair()
			const approved = await before.approve()
			if (!approved.ok) throw new Error(`not approved: ${approved.reason}`)
			const waiting = await pair()
			await f.putSchema(MAIL, app)
			const refusal = { ok: false, reason: 'not_allowed', problem: REFUSAL } as const
			expect(await start(randomToken(32), randomToken(32))).toEqual(refusal)
			expect(parseStartDeviceAuthorizationResult(refusal)).toEqual(refusal)
			expect(parseApproveDeviceAuthorizationResult(refusal)).toEqual(refusal)
			expect(await waiting.approve()).toEqual(refusal)
			// A row a hand writes back: the approver still seems to hold the action, and the rule refuses it anyway.
			await db.prepare(`INSERT INTO grants (id, principal_id, app, permissions, created_at) VALUES (?, ?, ?, ?, ?)`)
				.bind(crypto.randomUUID(), eva.id, app, JSON.stringify(['mail.read']), now()).run()
			expect(await waiting.approve()).toEqual(refusal)
			const lost = { ok: false, reason: 'authority_lost', problem: REFUSAL } as const
			expect(await exchangeDeviceAuthorization(f.services, { ...before.proof, consentId: approved.consent.consentId }, 'req')).toEqual(lost)
			expect(parseExchangeDeviceAuthorizationResult(lost)).toEqual(lost)
			expect(await pollDeviceAuthorization(f.services, before.proof)).toMatchObject({ ok: true, status: 'authority_lost' })
			// The claim that writes the key's grant carries the rule itself, for a declaration landing after every check.
			await db.prepare(`UPDATE device_authorizations SET status = 'approved' WHERE id = ?`).bind(before.proof.attemptId).run()
			const claim = {
				attemptId: before.proof.attemptId,
				consentId: approved.consent.consentId,
				tokenHash: await hashToken('px_x'),
				requestId: 'req',
				approverLabel: 'eva',
			}
			expect(await repositories.device.issue(claim)).toBeNull()
			await db.prepare(`UPDATE app_actions SET held = NULL WHERE app = ?`).bind(app).run()
			expect((await repositories.device.issue(claim))?.status).toBe('issued')

			// The declaration that lands there answers what it answers a moment earlier: lost authority, not an expiry.
			await f.putSchema(ORDINARY, app)
			const late = await pair()
			const consented = await late.approve()
			if (!consented.ok) throw new Error(`not approved: ${consented.reason}`)
			const issue = repositories.device.issue.bind(repositories.device)
			const issuing = spyOn(repositories.device, 'issue').mockImplementationOnce(async (input) => {
				issuing.mockRestore()
				await f.putSchema(MAIL, app)
				return issue(input)
			})
			expect(await exchangeDeviceAuthorization(f.services, { ...late.proof, consentId: consented.consent.consentId }, 'req')).toEqual(lost)
			expect(await pollDeviceAuthorization(f.services, late.proof)).toMatchObject({ ok: true, status: 'authority_lost' })
		})
	})

	describe('giving a role that holds one through a relation', () => {
		const delegated = async (w: World, person: Person) => {
			seq += 1
			const call = { app: APP, credential: await person.token(), requestId: `req-relation-${seq}` }
			const granted = await requestDelegation(w.f.services, CALLER_ENV, w.f.ctx, { ...call, endpoint: INVITE_ENDPOINT })
			if (!granted.ok) throw new Error(`no delegation: ${granted.reason}`)
			return { ...call, delegation: granted.grant }
		}

		test('takes every other action of a membership role, and not the one only a row gives', async () => {
			const w = await world()
			const scope = { type: 'workspace', value: `w-${seq}` }
			const ends = now() + 600
			await w.repositories.grants.createGrant({
				principalId: w.eva.id,
				app: APP,
				roleKey: 'manager',
				scopeType: scope.type,
				scopeValue: scope.value,
				expiresAt: ends,
			})
			const assign = async (by: Person) =>
				assignMember(w.f.services, CALLER_ENV, w.f.ctx, { ...await delegated(w, by), scope, role: 'teammate', member: { principalId: w.klara.id } })
			expect(await assign(w.eva)).toEqual({ ok: true, assigned: { principalId: w.klara.id, role: 'teammate' } })
			expect((await w.held(w.klara.id, 'mail.read')).map((entry) => entry.scope)).toEqual([{ type: '~relin', value: `owner:workspace:${scope.value}` }])
			// The grant still ends with the authority behind its other actions.
			expect((await w.repositories.grants.listGrants(w.klara.id)).map((grant) => grant.expires_at)).toEqual([ends])
			// Its giver holds the mail of nobody, themselves included: `manager` names no mail action.
			expect(await w.held(w.eva.id, 'mail.read')).toEqual([])

			// `editor` may assign it and administers nothing it lacks but `notes.admin`, an ordinary action.
			const lacking = await w.f.person(`lacking-${seq}`)
			await w.stored(lacking.id, { roleKey: 'editor', scope })
			await w.stored(lacking.id, { permissions: ['notes.admin'], scope })
			await w.f.putSchema({
				...MAIL,
				roles: {
					...MAIL.roles,
					teammate: {
						name: 'Teammate',
						permissions: ['notes.publish'],
						member: { scope: 'workspace', assignableBy: ['editor'] },
						via: { owner: ['mail.read'] },
					},
				},
			})
			expect(await assign(lacking)).toEqual({ ok: false, reason: 'not_allowed' })
			await w.stored(lacking.id, { permissions: ['notes.publish'], scope })
			expect(await assign(lacking)).toMatchObject({ ok: true })
		})

		test("takes every other action of a global role of the application's people", async () => {
			const w = await world()
			await w.grant({ principalId: w.eva.id, roleKey: 'administrator' })
			await w.grant({ principalId: w.klara.id, roleKey: 'clerk' })
			const person = await w.f.person(`new-${seq}`)
			const input = { app: APP, role: 'colleague', email: `new-${seq}@example.test` }
			const refused = await consoleRpc(w.f, w.klara.id, 'appPeople.grant', input)
			expect([refused.status, errorType(refused.body)]).toEqual([403, 'forbidden'])
			expect((await consoleRpc(w.f, w.eva.id, 'appPeople.grant', input)).status).toBe(200)
			expect((await w.held(person.id, 'mail.read')).map((entry) => entry.scope)).toEqual([RELATION])
		})
	})

	describe('declaring one that grants already name', () => {
		test('takes it from each of them, in one transaction with a record, and names them in the answer', async () => {
			const w = await world(ORDINARY)
			await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })
			await w.grant({ principalId: w.eva.id, roleKey: 'colleague' })
			await w.grant({
				principalId: w.klara.id,
				permissions: ['notes.read', 'mail.write', 'mail.read'],
				scopeType: 'workspace',
				scopeValues: ['w1', 'w2'],
			})
			await w.grant({ principalId: w.klara.id, permissions: ['notes.read'] })
			await consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: { key: 'mail', name: 'Mail', permissions: ['mail.read'] } })
			await w.grant({ principalId: w.klara.id, roleKey: 'mail' })
			const grantOf = async (id: string, permissions: string[]) =>
				(await w.repositories.grants.listGrants(id)).find((grant) => grant.permissions === JSON.stringify(permissions))
			const only = await grantOf(w.eva.id, ['mail.read'])
			const several = await grantOf(w.klara.id, ['notes.read', 'mail.write', 'mail.read'])
			const klaraBefore = await w.principal(w.klara.id)
			if (only === undefined || several?.scope_set == null) throw new Error('fixture')
			expect(mail(await w.session(w.eva.id))).toHaveLength(3)

			const answer = await (await w.f.putSchema(MAIL)).json()
			const byKind = (a: { kind: string; actions: string[] }, b: { kind: string; actions: string[] }) =>
				`${a.kind}${a.actions.length}`.localeCompare(`${b.kind}${b.actions.length}`)
			const removals = prop(answer, 'relationOnlyRemovals')
			expect(Array.isArray(removals) ? removals.sort(byKind) : removals).toEqual([
				{ kind: 'grant', id: only.id, principalId: w.eva.id, actions: ['mail.read'], left: [] },
				{ kind: 'grant', id: several.scope_set, principalId: w.klara.id, actions: ['mail.read', 'mail.write'], left: ['notes.read'] },
				{ kind: 'policy', id: 'mail', principalId: null, actions: ['mail.read'], left: [] },
			])

			// The rows say what they give: the grant of nothing but the action is gone, both values of the other keep the rest.
			expect((await w.repositories.grants.listGrants(w.eva.id)).map((grant) => [grant.role_key, grant.permissions])).toEqual([['colleague', null]])
			const klara = (await w.repositories.grants.listGrants(w.klara.id)).map((grant) => [grant.role_key, grant.permissions, grant.scope_value])
			expect(klara.sort()).toEqual([[null, '["notes.read"]', null], [null, '["notes.read"]', 'w1'], [null, '["notes.read"]', 'w2'], [
				'mail',
				null,
				null,
			]])
			expect((await w.repositories.appSchema.getRole(APP, 'mail'))?.permissions).toBe('[]')
			expect((await w.principal(w.klara.id)).grant_revision).toBeGreaterThan(klaraBefore.grant_revision)

			const reason = { app: APP, reason: 'action_relation_only' }
			// One filter lists everything the schema took from anybody, whole or in part.
			const events = await w.events('iam.grant.revoke')
			expect(events).toHaveLength(3)
			expect(events).toEqual(expect.arrayContaining([
				{ resource: only.id, metadata: { ...reason, actions: ['mail.read'], permissions: [], principalId: w.eva.id } },
				{
					resource: several.scope_set,
					metadata: { ...reason, actions: ['mail.read', 'mail.write'], permissions: ['notes.read'], principalId: w.klara.id },
				},
				{ resource: `${APP}/mail`, metadata: { ...reason, actions: ['mail.read'], permissions: [], key: 'mail' } },
			]))
			expect([...await w.events('iam.grant.update'), ...await w.events('iam.policy.update')]).toEqual([])

			// The next token has it through the relation alone, and declaring it again takes nothing more.
			expect(mail(await w.session(w.eva.id)).map((entry) => entry.scope)).toEqual([RELATION, RELATION])
			expect(mail(await w.session(w.klara.id))).toEqual([])
			expect(prop(await (await w.f.putSchema(MAIL)).json(), 'relationOnlyRemovals')).toBeUndefined()
			expect(await w.events('iam.grant.revoke')).toHaveLength(3)
		})

		test('kept, they give nothing and are given back by the schema before it; the next write without the word takes them', async () => {
			const w = await world(ORDINARY)
			await w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })
			await consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: { key: 'mail', name: 'Mail', permissions: ['mail.write'] } })
			await w.grant({ principalId: w.eva.id, roleKey: 'mail' })
			const both = await w.held(w.eva.id, ...RELATION_ONLY)
			expect(both).toHaveLength(2)

			const kept = await w.f.putSchema(MAIL, APP, 'directHolds=keep')
			expect([kept.status, prop(await kept.json(), 'relationOnlyRemovals')]).toEqual([200, undefined])
			expect(await w.held(w.eva.id, ...RELATION_ONLY)).toEqual([])
			expect(mail(await w.session(w.eva.id))).toEqual([])
			expect(message((await w.grant({ principalId: w.klara.id, permissions: ['mail.read'] })).body)).toBe(REFUSAL)
			expect(await w.events('iam.grant.revoke')).toEqual([])

			// A deploy that returns to the version before it.
			await w.f.putSchema(ORDINARY)
			expect(await w.held(w.eva.id, ...RELATION_ONLY)).toEqual(both)

			await w.f.putSchema(MAIL, APP, 'directHolds=keep')
			const taken = prop(await (await w.f.putSchema(MAIL)).json(), 'relationOnlyRemovals')
			expect(Array.isArray(taken) ? taken.map((entry) => prop(entry, 'kind')).sort() : taken).toEqual(['grant', 'policy'])
			await w.f.putSchema(ORDINARY)
			expect(await w.held(w.eva.id, ...RELATION_ONLY)).toEqual([])
			expect((await w.f.putSchema(MAIL, APP, 'directHolds=drop')).status).toBe(400)
		})

		// Each write checks its actions first. The schema lands right after that check, before the write.
		const refused = async (answer: Promise<{ status: number; body: unknown }>): Promise<unknown> => {
			const { status, body } = await answer
			expect(status).toBe(409)
			return message(body)
		}
		const key = async (w: World, input: Partial<IssueKeyInput>): Promise<unknown> => {
			const issuer = { id: w.eva.id, permissions: [{ action: '*', scope: null, source: 'grant' }] satisfies PermissionEntry[], person: true }
			return (await issueKey(w.f.services, { app: APP, credential: '', requestId: 'req-key', expiresAt: now() + 3600, ...input }, issuer, APP)).problem
		}
		const mailPolicy = { key: 'mail', name: 'Mail', permissions: ['mail.read'] }
		const approvals = (w: World) =>
			w.db.prepare('INSERT INTO app_grant_approvals (app, required, revision, updated_at) VALUES (?, 1, 1, ?)').bind(APP, now()).run()
		/** Where the schema lands: after the check of the actions, or, where the writer resolves its authority after it, at the write. */
		type Landing = (w: World, land: (app: string) => Promise<void>) => void
		const afterCheck: Landing = ({ repositories: { appSchema } }, land) => {
			const check = spyOn(appSchema, 'listRelationActions').mockImplementationOnce(async (app) => {
				check.mockRestore()
				await land(app)
				return []
			})
		}
		const racing: Record<
			string,
			{ before?: (w: World) => Promise<unknown>; write: (w: World) => Promise<unknown>; words?: string; landing?: Landing }
		> = {
			'a grant': { write: (w) => refused(w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })) },
			'a grant of several values': {
				write: (w) => refused(w.grant({ principalId: w.eva.id, permissions: ['mail.read'], scopeType: 'workspace', scopeValues: ['w1', 'w2'] })),
			},
			'an edited grant': {
				before: (w) => w.grant({ principalId: w.eva.id, permissions: ['notes.read'] }),
				write: async (w) => {
					const [grant] = await w.repositories.grants.listGrants(w.eva.id)
					return refused(consoleRpc(w.f, w.administrator.id, 'grants.update', { id: grant?.id, permissions: ['notes.read', 'mail.read'] }))
				},
			},
			'a requested grant': { before: approvals, write: (w) => refused(w.grant({ principalId: w.eva.id, permissions: ['mail.read'] })) },
			'an approved grant': {
				before: async (w) => {
					await approvals(w)
					await w.grant({ principalId: w.klara.id, permissions: ['mail.read'] })
					await w.repositories.grants.createGrant({ principalId: w.eva.id, roleKey: 'admin' })
				},
				write: async (w) => {
					const [request] = await w.repositories.grantRequests.listOpen(now())
					return refused(consoleRpc(w.f, w.eva.id, 'grantRequests.decide', { id: request?.id, decision: 'approve' }))
				},
				words: `${REFUSAL}; reject the request`,
			},
			'a new policy': { write: (w) => refused(consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: mailPolicy })) },
			'an edited policy': {
				before: (w) => consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: mailPolicy }),
				write: (w) =>
					refused(
						consoleRpc(w.f, w.administrator.id, 'policies.update', { app: APP, key: 'mail', policy: { name: 'Renamed', permissions: ['mail.read'] } }),
					),
			},
			"a service's key": {
				before: (w) => w.grant({ principalId: w.eva.id, roleKey: 'admin' }),
				write: (w) => key(w, { service: { label: 'ci', permissions: ['mail.read'] } }),
				landing: ({ repositories: { audit } }, land) => {
					const commit = audit.commit.bind(audit)
					const write = spyOn(audit, 'commit').mockImplementationOnce(async (statements, actions) => {
						write.mockRestore()
						await land(APP)
						return commit(statements, actions)
					})
				},
			},
			"a person's own key": { write: (w) => key(w, { principalId: w.eva.id, permissions: [{ action: 'mail.read' }] }) },
			'a share key': {
				before: (w) => w.grant({ principalId: w.eva.id, roleKey: 'admin' }),
				write: (w) => key(w, { permissions: [{ action: 'mail.read', scope: { type: 'workspace', value: 'w1' } }] }),
				landing: ({ repositories: { credentials } }, land) => {
					const create = credentials.createCredential.bind(credentials)
					const write = spyOn(credentials, 'createCredential').mockImplementationOnce(async (input, audit) => {
						write.mockRestore()
						await land(APP)
						return create(input, audit)
					})
				},
			},
			'a key provisioned in the console': {
				write: (w) =>
					refused(consoleRpc(w.f, w.administrator.id, 'apiKeys.provision', {
						app: APP,
						label: 'ci',
						type: 'service',
						permissions: ['mail.read'],
						expiresAt: now() + 3600,
					})),
			},
			"a device's attempt": {
				write: async (w) => {
					const f = await membershipFixture(w.repositories, { services: { adminAudiences: new Set([CONSOLE_APP, 'desk']) } })
					// Its application is another one, so its own schema lands at the same place.
					expect((await f.putSchema(ORDINARY, 'desk')).status).toBe(200)
					const started = await startDeviceAuthorization(f.services, {
						app: 'desk',
						label: 'Laptop',
						permissions: ['mail.read'],
						keyLifetimeSeconds: 3600,
						approvalChallenge: await pkceChallenge(randomToken(32)),
						redemptionChallenge: await pkceChallenge(randomToken(32)),
					}, null)
					return started.ok ? started : started.problem
				},
			},
		}

		test.each(Object.keys(racing))('a schema that lands between the check and the write of %s leaves nothing stored', async (name) => {
			const w = await world(ORDINARY)
			const race = racing[name]
			if (race === undefined) throw new Error('fixture')
			const stored = async () => {
				const { results } = await w.db.prepare(`SELECT 'grant' AS kind, id FROM grants WHERE permissions LIKE '%mail.%'
					UNION ALL SELECT 'policy', role_key FROM roles WHERE origin = 'custom' AND permissions LIKE '%mail.%'
					UNION ALL SELECT 'key', credential_id FROM credential_grants WHERE action LIKE 'mail.%'
					UNION ALL SELECT 'request', id FROM grant_requests WHERE permissions LIKE '%mail.%'
					UNION ALL SELECT 'device', id FROM device_authorizations WHERE permissions LIKE '%mail.%'
					UNION ALL SELECT 'principal', id FROM principals WHERE type = 'service'`).all<{ kind: string; id: string }>()
				return results.map(({ kind, id }) => `${kind} ${id}`).sort()
			}
			try {
				await race.before?.(w)
				const before = await stored()
				const { appSchema } = w.repositories
				let landed = false
				const landing = race.landing ?? afterCheck
				landing(w, async (app) => {
					expect((await w.f.putSchema(MAIL, app)).status).toBe(200)
					landed = true
				})
				expect(await race.write(w)).toBe(race.words ?? REFUSAL)
				expect(landed).toBe(true)
				// The policy that named it is the schema's to change.
				expect(await stored()).toEqual(before.filter((entry) => entry !== 'policy mail'))
				// What the write would have replaced is as the schema left it.
				if (name === 'an edited grant') {
					expect((await w.repositories.grants.listGrants(w.eva.id)).map((grant) => grant.permissions)).toEqual(['["notes.read"]'])
				}
				if (name === 'an edited policy') expect(await appSchema.getRole(APP, 'mail')).toMatchObject({ name: 'Mail', permissions: '[]' })
				if (name === 'an approved grant') expect(await w.repositories.grantRequests.listOpen(now())).toHaveLength(1)
				const recorded = await Promise.all(
					['iam.grant.create', 'iam.grant.update', 'iam.apikey.create', 'iam.credential.create'].map((action) => w.events(action)),
				)
				expect(recorded.flat().filter(({ metadata }) => JSON.stringify(prop(metadata, 'permissions'))?.includes('mail.read'))).toEqual([])
			} finally {
				for (const table of ['app_grant_approvals', 'grant_requests']) await w.db.prepare(`DELETE FROM ${table}`).run()
			}
		})

		test('a policy created, edited or removed since it was read is not written over, and nothing is recorded', async () => {
			const w = await world(ORDINARY)
			const { appSchema } = w.repositories
			const policy: Parameters<typeof appSchema.upsertRole>[0] = { app: APP, roleKey: 'ops', name: 'Ops', permissions: ['notes.read'], origin: 'custom' }
			const audit = {
				requestId: 'test',
				principalId: null,
				principalLabel: 'test',
				app: APP,
				action: 'test.policy',
				resourceType: 'policy',
				resourceId: 'ops',
			}
			const first = await appSchema.upsertRole(policy, audit, null)
			await expect(appSchema.upsertRole({ ...policy, name: 'Again' }, audit, null)).rejects.toThrow('changed or removed meanwhile')
			const second = await appSchema.upsertRole({ ...policy, description: 'On call' }, audit, first)
			await expect(appSchema.upsertRole({ ...policy, name: 'Late' }, audit, first)).rejects.toThrow('changed or removed meanwhile')
			expect(await appSchema.getRole(APP, 'ops')).toMatchObject({ name: 'Ops', description: 'On call' })
			if (first === null) throw new Error('not stored')
			expect(await appSchema.deleteRole(APP, 'ops', audit, first)).toBe(false)
			expect(await appSchema.getRole(APP, 'ops')).toMatchObject({ description: 'On call' })
			await appSchema.deleteRole(APP, 'ops')
			await expect(appSchema.upsertRole(policy, audit, second)).rejects.toThrow('changed or removed meanwhile')
			expect(await appSchema.getRole(APP, 'ops')).toBeNull()
			expect(await w.events('test.policy')).toHaveLength(2)
			const gone = { app: APP, key: 'ops', policy: { name: 'Ops', permissions: ['notes.read'] }, expected: { name: 'Ops', permissions: ['notes.read'] } }
			const approvalRequest = { id: 'r-1', requester: { id: 'p-1', label: 'agent' } }
			// A Control older than `updateRequested` sends what it read to `update`, which still compares it.
			expect((await consoleRpc(w.f, w.administrator.id, 'policies.update', { ...gone, approvalRequest })).status).toBe(409)
			for (const procedure of ['policies.updateRequested', 'policies.deleteRequested']) {
				expect((await consoleRpc(w.f, w.administrator.id, procedure, { ...gone, approvalRequest })).status).toBe(409)
				// Neither runs without what the caller read.
				const { expected: _expected, ...unread } = gone
				expect((await consoleRpc(w.f, w.administrator.id, procedure, { ...unread, approvalRequest })).status).toBe(400)
			}
		})

		test('answers and records only what it took: a policy edited since the read is left alone', async () => {
			const w = await world(ORDINARY)
			await w.stored(w.eva.id, { permissions: ['mail.read'] })
			await consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: { key: 'mail', name: 'Mail', permissions: ['mail.read'] } })
			const { appSchema } = w.repositories
			const holds = await appSchema.listDirectHolds(APP, ['mail.read'])
			expect(holds.map((hold) => hold.kind)).toEqual(['policy', 'grant'])
			await appSchema.upsertRole({ app: APP, roleKey: 'mail', name: 'Mail', permissions: ['notes.read'], origin: 'custom' })
			const event = (hold: RelationOnlyRemoval) => ({
				requestId: 'test',
				principalId: null,
				principalLabel: 'test',
				app: APP,
				action: 'test.taken',
				resourceType: hold.kind,
				resourceId: hold.id,
			})
			const input = { app: APP, scopes: [], actions: [{ action: 'notes.read' }], relationActions: [{ action: 'mail.read' }], roles: [], contract: true }
			const taken = await appSchema.reconcileAppSchema(input, undefined, { holds: () => Promise.resolve(holds), event })
			expect(taken).toEqual(holds.filter((hold) => hold.kind === 'grant'))
			expect((await w.events('test.taken')).map(({ resource }) => resource)).toEqual(taken.map((hold) => hold.id))
			expect((await appSchema.getRole(APP, 'mail'))?.permissions).toBe('["notes.read"]')
		})

		test('a grant or policy written between the read and the batch goes with the others, and nothing else is tried again', async () => {
			const w = await world(ORDINARY)
			const read = await w.stored(w.eva.id, { permissions: ['mail.read'] })
			const { appSchema } = w.repositories
			const list = appSchema.listDirectHolds.bind(appSchema)
			let late = ''
			const listing = spyOn(appSchema, 'listDirectHolds').mockImplementationOnce(async (...input) => {
				listing.mockRestore()
				const holds = await list(...input)
				late = await w.stored(w.klara.id, { permissions: ['mail.read', 'notes.read'] })
				await appSchema.upsertRole({ app: APP, roleKey: 'mail', name: 'Mail', permissions: ['mail.read'], origin: 'custom' })
				return holds
			})
			const answer = await w.f.putSchema(MAIL)
			expect(answer.status).toBe(200)
			const removals = z.object({ relationOnlyRemovals: z.array(z.object({ id: z.string() })) }).parse(await answer.json()).relationOnlyRemovals
			expect(removals.map(({ id }) => id).sort()).toEqual([read, late, 'mail'].sort())
			expect((await w.repositories.grants.listGrants(w.eva.id)).filter((grant) => grant.id === read)).toEqual([])
			expect((await w.repositories.grants.listGrants(w.klara.id)).map((grant) => grant.permissions)).toEqual(['["notes.read"]'])

			// A batch that fails for its own reason is not written again: the holds are read once more, and are the same.
			let reads = 0
			const link = { mount: 'invite', dimension: 'workspace', grants: [], issuedBy: 'notes.read', maxDays: 1 }
			const twice = {
				app: APP,
				scopes: [],
				actions: [{ action: 'notes.read' }],
				relationActions: [{ action: 'mail.read' }],
				roles: [],
				links: [link, link],
			}
			const holds = async () => (reads += 1, await list(APP, ['mail.read']))
			await expect(
				appSchema.reconcileAppSchema(twice, undefined, {
					holds,
					event: () => ({ requestId: 'test', principalId: null, principalLabel: 'test', app: APP, action: 'test.taken', resourceType: 'grant' }),
				}),
			).rejects.toThrow()
			expect(reads).toBe(2)
		})

		test('the reconcile batch itself refuses while such a grant or policy exists, so one written after the read cannot stay', async () => {
			const w = await world(ORDINARY)
			const input = {
				app: APP,
				scopes: [],
				actions: [{ action: 'notes.read' }],
				relationActions: [{ action: 'mail.read' }],
				roles: [],
				contract: true,
			}
			const grant = await w.stored(w.eva.id, { permissions: ['mail.read'] })
			await expect(w.repositories.appSchema.reconcileAppSchema(input)).rejects.toThrow()
			expect(await w.repositories.appSchema.listRelationActions(APP)).toEqual([])
			await w.repositories.grants.deleteGrant(grant)
			await consoleRpc(w.f, w.administrator.id, 'policies.create', { app: APP, policy: { key: 'mail', name: 'Mail', permissions: ['mail.read'] } })
			await expect(w.repositories.appSchema.reconcileAppSchema(input)).rejects.toThrow()
			await w.repositories.appSchema.deleteRole(APP, 'mail')
			// A longer name that contains the action's, and a grant at another application, are not holds of it.
			await w.stored(w.eva.id, { permissions: ['mail.read.all', 'x.mail.read'] })
			await w.stored(w.eva.id, { permissions: ['mail.read'], app: 'other@prod' })
			await w.repositories.appSchema.reconcileAppSchema(input)
			expect(await w.repositories.appSchema.listRelationActions(APP)).toEqual(['mail.read'])
		})
	})
}

/** A signed-in person's own token at the console, as the proxy forwards it to a device approval. */
async function signedIn(services: Services, app: string, principal: PrincipalRow | null): Promise<string> {
	if (principal === null) throw new Error('no principal')
	return signAccessToken(services, TEST_SIGNING_ENV, {
		app,
		subject: principal.id,
		type: 'user',
		label: principal.label,
		permissions: [],
		issuedAt: now(),
		expiresAt: now() + DEFAULT_TOKEN_TTL_SECONDS,
		session: true,
	}, MAX_ACCESS_TOKEN_BYTES)
}

/** IAM's environment as the RPC surface hands it to a device approval, over `repositories`. */
function iamEnv(repositories: IamRepositories): Env {
	return {
		DB: unusedDatabase,
		REPOSITORIES: repositories,
		PASSWORD_HASHING: BUN_PASSWORD_HASHING,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'stage',
		ISSUER: ORIGIN,
		FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
		FABRIKA_IAM_PROVISIONING_KEY: '',
	}
}

describe('relation-only actions on SQLite', () => {
	relationActionSuite(() => {
		const h = createHarness()
		return { repositories: h.repositories, db: new TestSqlDatabase(h.sqlite) }
	})
})

if (!hasPostgres) console.warn(`relation-actions.test.ts ${skipReason}`)
let fixture: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('iam_relation_actions')
})
afterAll(async () => {
	await fixture?.close()
})

describe.skipIf(!hasPostgres)('relation-only actions on Postgres', () => {
	relationActionSuite(() => {
		if (fixture === null) throw new Error('the Postgres fixture is not up')
		return { repositories: createPostgresIamRepositories(fixture.db), db: fixture.db }
	})
})

describe.skipIf(!hasPostgres)('declaring one while a policy is edited, on Postgres', () => {
	test('waits for the edit and never holds the policy it waits for, so neither is rolled back as a deadlock', async () => {
		if (fixture === null || postgresUrl === null) throw new Error('the Postgres fixture is not up')
		const { schema } = fixture
		const editor = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		const deploy = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		// The edit stands after it took the app's revision and before the policy's row.
		await editor.prepare(`SELECT set_config('race.pause', 'on', false)`).run()
		const pause = await pauseAt(fixture, { table: 'app_schema_revisions', when: `current_setting('race.pause', true) = 'on'` }, 1051201)
		try {
			const app = 'edited@stage'
			const policies = createPostgresIamRepositories(editor).appSchema
			const { appSchema } = createPostgresIamRepositories(deploy)
			const input = { app, scopes: [], actions: [{ action: 'notes.read' }], relationActions: [{ action: 'mail.read' }], roles: [], contract: true }
			const policy = { app, roleKey: 'mail', name: 'Mail', origin: 'custom' } as const
			await appSchema.upsertRole({ ...policy, permissions: ['mail.read'] })
			const holds = await appSchema.listDirectHolds(app, ['mail.read'])
			const editing = policies.upsertRole({ ...policy, permissions: ['notes.read'] })
			await pause.reached()
			const event = () => ({ requestId: 'test', principalId: null, principalLabel: 'test', app: APP, action: 'test.taken', resourceType: 'policy' })
			const declaring = appSchema.reconcileAppSchema(input, undefined, { holds: () => Promise.resolve(holds), event })
			await pause.blocked()
			await pause.release()
			expect((await editing).permissions).toBe('["notes.read"]')
			expect(await declaring).toEqual([])
			expect(await appSchema.listRelationActions(app)).toEqual(['mail.read'])
		} finally {
			await pause.release()
			await editor.close()
			await deploy.close()
		}
	}, 20_000)
})

describe.skipIf(!hasPostgres)('declaring one while an administrator of the application takes a role away, on Postgres', () => {
	test('locks the two people in one order, whichever of them has the lower id, so neither is rolled back as a deadlock', async () => {
		if (postgresUrl === null) throw new Error('Postgres is required')
		const delegated = await createPostgres('iam_relation_delegated')
		onTestFinished(() => delegated.close())
		const { schema } = delegated
		const base = createPostgresIamRepositories(delegated.db)
		const action = (name: string) => ({ action: name })
		const people = [
			await base.principals.createUser('sub-first', 'first@example.test'),
			await base.principals.createUser('sub-second', 'second@example.test'),
		]
		const [lower, higher] = people.map(({ id }) => id).sort()
		if (lower === undefined || higher === undefined) throw new Error('fixture')
		for (const [index, administrator] of [lower, higher].entries()) {
			const app = `delegated-${index}@stage`
			const event = { requestId: 'test', principalId: null, principalLabel: 'test', app, action: 'test.taken', resourceType: 'grant' }
			await base.appSchema.reconcileAppSchema({ app, scopes: [], actions: ['notes.read', 'mail.read'].map(action), roles: [], contract: true })
			for (const id of [lower, higher]) await base.grants.createGrant({ principalId: id, app, permissions: ['mail.read'] })
			const target = administrator === lower ? higher : lower
			const removed = await base.grants.createGrant({ principalId: target, app, permissions: ['notes.read'] })
			const connect = () => PostgresDatabase.connect(postgresUrl ?? '', { connection: { search_path: schema }, max: 1 })
			const deploy = connect()
			const console = connect()
			// The reconcile stands once it holds the first person's row.
			await deploy.prepare(`SELECT set_config('race.pause', 'on', false)`).run()
			const pause = await pauseAt(
				delegated,
				{ table: 'principals', when: `current_setting('race.pause', true) = 'on' AND NEW.id = '${lower}'` },
				1051203 + index,
			)
			try {
				const { appSchema } = createPostgresIamRepositories(deploy)
				const holds = await appSchema.listDirectHolds(app, ['mail.read'])
				expect(holds.map(({ principalId }) => principalId)).toEqual([lower, higher])
				const input = { app, scopes: [], actions: [action('notes.read')], relationActions: [action('mail.read')], roles: [], contract: true }
				const declaring = appSchema.reconcileAppSchema(input, undefined, { holds: () => Promise.resolve(holds), event: () => event })
				await pause.reached()
				const authority = { administratorId: administrator, app, grantRevision: 0, schemaRevision: 0 }
				const removing = createPostgresIamRepositories(console).grants.deleteDelegatedGrant(removed, authority, event)
				await pause.blocked()
				await pause.release()
				expect(await declaring).toHaveLength(2)
				// The schema moved on under the administrator's check, so the removal is refused, not lost to a deadlock.
				expect(await removing).toBe(false)
			} finally {
				await pause.release()
				await delegated.db.prepare('DROP TRIGGER race_pause ON principals').run()
				await Promise.all([deploy.close(), console.close()])
			}
			await base.grants.deleteGrant(removed.id)
		}
	}, 30_000)
})

describe.skipIf(!hasPostgres)('writing one while it is being declared, on Postgres', () => {
	test('waits for the schema and stores nothing: a grant, an edit, a request, a policy, a key and a device', async () => {
		if (postgresUrl === null) throw new Error('Postgres is required')
		const declared = await createPostgres('iam_relation_declaring')
		const connect = () => PostgresDatabase.connect(postgresUrl ?? '', { connection: { search_path: declared.schema }, max: 1 })
		const deploy = connect()
		const writers = Array.from({ length: 8 }, connect)
		try {
			const app = 'declared@stage'
			const actions = [{ action: 'notes.read' }, { action: 'mail.read' }]
			const { appSchema, principals, grants, device } = createPostgresIamRepositories(declared.db)
			await appSchema.reconcileAppSchema({ app, scopes: [], actions, roles: [], contract: true })
			const eva = await principals.createUser('sub-declared', 'declared@example.test')
			const edited = await grants.createGrant({ principalId: eva.id, app, permissions: ['notes.read'] })
			const read = await grants.getGrantSet(edited.id)
			if (read === null) throw new Error('fixture')
			const attempt = {
				app,
				label: 'Laptop',
				permissions: ['mail.read'],
				keyLifetimeSeconds: 3600,
				approvalChallenge: 'a',
				redemptionChallenge: 'r',
			}
			const { attemptId } = await device.start(attempt)
			const consentId = crypto.randomUUID()
			const consent = { consentId, app, label: 'Laptop', permissions: ['mail.read'], scope: { type: 'app', value: app }, keyExpiresAt: now() + 3600 }
			expect(await device.approve(attemptId, eva.id, consent)).toBe(true)

			// The schema stands after it took the application's revision and before it wrote an action.
			await deploy.prepare(`SELECT set_config('race.pause', 'on', false)`).run()
			const pause = await pauseAt(declared, { table: 'app_schema_revisions', when: `current_setting('race.pause', true) = 'on'` }, 1051202)
			try {
				const declaring = createPostgresIamRepositories(deploy).appSchema.reconcileAppSchema({
					app,
					scopes: [],
					actions: [{ action: 'notes.read' }],
					relationActions: [{ action: 'mail.read' }],
					roles: [],
					contract: true,
				})
				await pause.reached()
				const event = { requestId: 'test', principalId: null, principalLabel: 'test', app, action: 'test.write', resourceType: 'grant' }
				const input = { principalId: eva.id, app, permissions: ['mail.read'] }
				const secret = { app, issuedBy: eva.id, expiresAt: now() + 3600 }
				const writes: ((by: IamRepositories) => Promise<unknown>)[] = [
					(by) => by.grants.createGrant(input, () => event),
					(by) => by.grants.replaceGrantSet(read, { ...input, scopeValues: null }, event),
					(by) => by.appSchema.upsertRole({ app, roleKey: 'mail', name: 'Mail', permissions: ['mail.read'], origin: 'custom' }, event),
					(by) =>
						by.grantRequests.create({
							...input,
							kind: 'create',
							grantId: null,
							against: null,
							roleKey: null,
							scopeType: null,
							scopeValues: null,
							grantExpiresAt: null,
							requestedBy: eva.id,
							requestedAt: now(),
							expiresAt: now() + 3600,
						}, () => event),
					(by) =>
						by.credentials.createCredential(
							{ ...secret, tokenHash: 'own', principalId: eva.id, grants: [{ action: 'mail.read', scopeType: null, scopeValue: null }] },
							() => event,
						),
					(by) => {
						const principalId = crypto.randomUUID()
						return by.audit.commit([
							by.principals.createServiceStatement(principalId, 'ci'),
							...by.grants.grantSetStatements(crypto.randomUUID(), { ...input, principalId, scopeValues: null }),
							...by.credentials.credentialStatements(crypto.randomUUID(), { ...secret, tokenHash: 'service', principalId, grants: [] }),
							by.audit.eventStatement(event),
						], input)
					},
					(by) => by.device.start(attempt),
				]
				const claiming = createPostgresIamRepositories(writers[writes.length] ?? deploy)
				const written = Promise.allSettled(writes.map((write, index) => write(createPostgresIamRepositories(writers[index] ?? deploy))))
				const claimed = claiming.device.issue({ attemptId, consentId, tokenHash: 'hash', requestId: 'test', approverLabel: 'eva' })
				await pause.blocked(writers.length)
				await pause.release()
				await declaring
				expect(await written).toEqual(writes.map(() => ({ status: 'rejected', reason: new RelationOnlyActionError('mail.read') })))
				expect(await claimed).toBeNull()
			} finally {
				await pause.release()
			}
			expect((await grants.listGrants(eva.id)).map((grant) => grant.permissions)).toEqual(['["notes.read"]'])
			const { results } = await declared.db.prepare(`SELECT permissions FROM grants WHERE permissions LIKE '%mail.%'
				UNION ALL SELECT permissions FROM roles WHERE permissions LIKE '%mail.%'
				UNION ALL SELECT permissions FROM grant_requests
				UNION ALL SELECT action FROM credential_grants
				UNION ALL SELECT label FROM credentials
				UNION ALL SELECT id FROM device_authorizations`).all()
			// The attempt stored before the schema, whose claim gave nothing.
			expect(results).toEqual([{ permissions: attemptId }])
			expect(await declared.db.prepare(`SELECT id FROM audit_events WHERE action IN ('test.write', 'iam.credential.create')`).first()).toBeNull()
		} finally {
			await Promise.all([deploy, ...writers].map((db) => db.close()))
			await declared.close()
		}
	}, 30_000)
})

describe('every path that writes a right', () => {
	const SOURCE = join(import.meta.dir, '..')
	const sources = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.ts') && !file.startsWith('__tests__'))
		.sort()
	const found = (match: (source: string) => string[]): Record<string, string[]> =>
		Object.fromEntries(sources.flatMap((file) => {
			const matches = match(readFileSync(join(SOURCE, file), 'utf8'))
			return matches.length === 0 ? [] : [[file, matches.sort()]]
		}))
	const LISTS = 'grants|credential_grants|roles|grant_requests|device_authorizations|membership_invitations'
	/** The tables of the statements that store actions or a role: each INSERT, and an UPDATE that sets one or whose columns are not written out. */
	const storing = (source: string): string[] =>
		[...source.matchAll(new RegExp(`\\b(INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|UPDATE)\\s+(${LISTS})\\b(?=([^\`]*?)(?:\\bWHERE\\b|\`|$))`, 'gi'))]
			.filter(([, verb = '', , columns = '']) => !/^update$/i.test(verb) || /\bSET\b.*?(?:\b(?:permissions|role_key|action)\b|\$\{)/is.test(columns))
			.map(([, , table = '']) => table.toLowerCase())

	test('an update that stores actions is found wherever it names them', () => {
		expect(storing('`UPDATE roles SET name = ?, permissions = ? WHERE app = ?`')).toEqual(['roles'])
		expect(storing("'UPDATE credential_grants SET action = ? WHERE credential_id = ?'")).toEqual(['credential_grants'])
		expect(storing('`UPDATE grants SET ${columns} WHERE id = ?`')).toEqual(['grants'])
		expect(storing('`update roles set permissions = ? where role_key = ?`')).toEqual(['roles'])
		expect(storing('`insert into credential_grants (credential_id, action) values (?, ?)`')).toEqual(['credential_grants'])
		expect(storing('`INSERT OR REPLACE\n\t\tINTO grants (id) VALUES (?)`')).toEqual(['grants'])
		expect(storing('`UPDATE device_authorizations SET status = ? WHERE id = ? AND permissions <> ?`')).toEqual([])
		// A statement with no `WHERE` does not hide the one after it.
		expect(storing("db.prepare('INSERT INTO credential_grants (action) VALUES (?)')\ndb.prepare('UPDATE roles SET permissions = ? WHERE app = ?')"))
			.toEqual(['credential_grants', 'roles'])
	})

	// A new statement that stores a list of actions, or a new caller of one, fails here. Before it joins the list, it must
	// refuse an action held through a relation only (`contractGrantProblem`, `contractPatternsProblem`, `actionProblem`),
	// or store none a person could hold, and the suite above shows which.
	test('the statements that store a list of actions are these', () => {
		expect(
			found(storing),
		)
			.toEqual({
				// `upsertRole` (policies) and the reconcile's own roles, whose schema refuses it; `removalChange` takes it away.
				'repositories/app-schema.ts': ['grants', 'roles', 'roles', 'roles'],
				'repositories/credentials.ts': ['credential_grants', 'credential_grants'],
				'repositories/device.ts': ['device_authorizations', 'grants'],
				'repositories/grant-requests.ts': ['grant_requests'],
				// The second is `changeDelegatedRole`, which turns one role grant into another and names no action.
				'repositories/grants.ts': ['grants', 'grants'],
				// A membership names a role, never actions.
				'repositories/membership.ts': ['grants', 'grants', 'grants', 'grants', 'membership_invitations'],
			})
	})

	test('and so are their callers', () => {
		expect(
			found((source) =>
				[...source.matchAll(
					/\.(grantSetStatements|createGrant|createGrantSet|replaceGrantSet|createRoleGrantUnlessHeld|createDelegatedRoleGrant|changeDelegatedRole|applyRequest|upsertRole|createCredential|credentialStatements|createLinkCredential|grantRequests\.create|device\.start)\(/g,
				)].map((match) => match[1] ?? '')
			),
		).toEqual({
			// A rotated key resolves its principal's live grants; a provisioned one is checked by `planProvision`.
			'admin/api-keys.ts': ['credentialStatements', 'credentialStatements', 'grantSetStatements'],
			'admin/app-people.ts': ['changeDelegatedRole', 'createDelegatedRoleGrant'],
			'admin/grant-requests.ts': ['applyRequest', 'grantRequests.create'],
			'admin/grants.ts': ['createGrant', 'createGrantSet', 'createRoleGrantUnlessHeld', 'replaceGrantSet'],
			'admin/policies.ts': ['upsertRole', 'upsertRole'],
			// The router of the use cases above.
			'admin/rpc.ts': ['createGrant'],
			// The person's own key for one ordinary action: the schema refuses a values source whose action is relation-only.
			'admin/scope-values.ts': ['credentialStatements'],
			'device.ts': ['device.start'],
			'issue.ts': ['createCredential', 'credentialStatements', 'grantSetStatements'],
			// The mount's grants, which the schema keeps ordinary.
			'membership.ts': ['createLinkCredential'],
			// The local browser suite's fixture.
			'node/browser-identity.ts': ['createGrant', 'createGrant'],
			'repositories/credentials.ts': ['credentialStatements'],
			// An OAuth grant names a client and its ceiling, never an action the person does not hold.
			'oauth.ts': ['createGrant'],
		})
	})
})
