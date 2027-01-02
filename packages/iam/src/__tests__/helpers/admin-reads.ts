// An installation with enough of everything the console's pages read that a read per row shows: applications with people
// of their own, external applications, API keys, grant requests, and a person with every kind of grant.

import { buildResourceAccessClaims, OAUTH_CLI_CLIENT_ID } from '@fabrika/auth-core'
import { IAM_ADMIN_OAUTH_SCOPE, IAM_ADMIN_RPC_PATH, IAM_APP_ID } from '@fabrika/iam-contract'
import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import type { AuditEventInput, IamRepositories } from '../../db'
import type { Env } from '../../env'
import { BUN_PASSWORD_HASHING } from '../../node/password-hashing'
import { getSigner } from '../../signing'
import { adminTokenFor, TEST_SIGNING_ENV, TEST_SIGNING_KEYS } from './harness'
import { ORIGIN } from './membership'

const now = (): number => Math.floor(Date.now() / 1000)

const event = (action: string): AuditEventInput => ({
	requestId: uuidv7(),
	principalId: null,
	principalLabel: 'seed',
	app: 'propustka',
	action,
	resourceType: 'seed',
	resourceId: null,
})

export type AdminReadsWorld = Awaited<ReturnType<typeof adminReadsWorld>>

/** Seed one installation through `repositories` and, where no writer fits, `db`. Every id is unique to the world. */
export async function adminReadsWorld(repositories: IamRepositories, db: SqlDatabase) {
	const tag = uuidv7().slice(-8)
	const app = (name: string): string => `${name}-${tag}@prod`
	const apps = { alpha: app('alpha'), beta: app('beta'), gamma: app('gamma'), legacy: app('legacy'), forgotten: app('forgotten') }
	const { principals, grants, appSchema, grantRequests, credentials, oauthRegistry } = repositories

	const roles = [
		{ roleKey: 'administrator', name: 'Administrator', permissions: ['people.manage', 'people.list', 'notes.read', 'notes.write'] },
		{ roleKey: 'staff', name: 'Staff', permissions: ['notes.read', 'notes.write'], via: { owner: ['notes.own'] } },
		{ roleKey: 'Reader', name: 'Reader', permissions: ['notes.read'] },
		{ roleKey: 'publisher', name: 'Publisher', permissions: ['notes.publish'] },
		{ roleKey: 'owner', name: 'Owner', permissions: ['notes.own'] },
		{ roleKey: 'guest', name: 'Guest', permissions: ['notes.read'], memberScope: 'workspace', external: true },
	]
	for (const id of [apps.alpha, apps.beta, apps.gamma]) {
		await appSchema.reconcileAppSchema({
			app: id,
			contract: true,
			scopes: [{ scopeType: 'workspace', label: 'Workspace' }],
			actions: ['people.manage', 'people.list', 'notes.read', 'notes.write', 'notes.publish', 'notes.public'].map((action) => ({ action })),
			relationActions: [{ action: 'notes.own' }],
			roles,
			workloads: [{ kind: 'public', name: 'feed', actions: ['notes.public'] }],
			members: { manage: 'people.manage', list: 'people.list', directory: null, signOut: null },
			...(id === apps.gamma ? {} : { presentation: { locale: 'en', displayName: id === apps.alpha ? 'Alpha' : null } }),
		})
		await appSchema.upsertRole({ app: id, roleKey: 'custom', name: 'Custom', permissions: ['notes.publish'], origin: 'custom' })
		await appSchema.upsertRole({ app: id, roleKey: 'held-policy', name: 'Held policy', permissions: ['notes.read'], origin: 'custom' })
	}
	await appSchema.upsertRole({ app: apps.beta, roleKey: 'beta-only', name: 'Beta only', permissions: ['notes.read'], origin: 'custom' })
	await appSchema.reconcileAppSchema({
		app: apps.legacy,
		scopes: [],
		actions: [{ action: 'legacy.read' }],
		roles: [{ roleKey: 'staff', name: 'Legacy staff', permissions: ['legacy.*'] }],
	})
	for (const name of ['tool', 'wiki']) {
		await oauthRegistry.putExternalApp({
			app: `${name}-${tag}`,
			displayName: name === 'tool' ? 'Tool' : null,
			resource: `https://${name}-${tag}.example.net`,
			roles: name === 'tool' ? [{ key: 'user', name: 'User' }, { key: 'boss', name: 'Boss' }] : [],
			clients: [1, 2].map((n) => ({
				clientId: `https://${name}-${tag}.example.net/oauth/${n}.json`,
				redirectUris: [`https://${name}-${tag}.example.net/callback`],
				metadataUrl: null,
			})),
		}, { change: event('iam.external_app.put'), revocation: () => event('iam.oauth.grant.revoke') })
	}

	const person = async (name: string) => principals.createUser(uuidv7(), `${name}-${tag}@example.test`)
	const root = await person('root')
	await grants.createGrant({ principalId: root.id, roleKey: 'admin' })
	const bootstrap = await person('bootstrap')
	const stranger = await person('stranger')
	/** Administers the people of `alpha`, and of `beta` through a grant that ended. */
	const administrator = await person('administrator')
	await grants.createGrant({ principalId: administrator.id, app: apps.alpha, roleKey: 'administrator', grantedBy: root.id })
	await grants.createGrant({ principalId: administrator.id, app: apps.beta, roleKey: 'administrator', expiresAt: now() - 10 })
	await grants.createGrant({ principalId: administrator.id, app: apps.gamma, roleKey: 'staff' })
	/** Holds the built-in `admin` at every application with people. */
	const everywhere = await person('everywhere')
	for (const id of [apps.alpha, apps.beta, apps.gamma]) await grants.createGrant({ principalId: everywhere.id, app: id, roleKey: 'admin' })
	/** Administers people at `alpha` and `legacy` in IAM (ADR-0058). */
	const manager = await person('manager')
	for (const scopeValue of [apps.alpha, apps.legacy]) {
		await grants.createGrant({ principalId: manager.id, app: 'propustka', permissions: ['iam.users.manage'], scopeType: 'app', scopeValue })
	}
	/** Every kind of grant, and a sign-in to an application without one. */
	const holder = await person('holder')
	await grants.createGrant({ principalId: holder.id, app: apps.alpha, roleKey: 'staff', grantedBy: root.id })
	await grants.createGrant({ principalId: holder.id, app: apps.alpha, permissions: ['notes.publish'], scopeType: 'workspace', scopeValue: 'w1' })
	await grants.createGrant({ principalId: holder.id, app: apps.alpha, roleKey: 'removed-since', grantedBy: bootstrap.id })
	await grants.createGrant({ principalId: holder.id, app: apps.alpha, roleKey: 'beta-only' })
	await grants.createGrant({ principalId: holder.id, app: apps.beta, roleKey: 'Reader', grantedBy: root.id, expiresAt: now() - 10 })
	await grants.createGrant({ principalId: holder.id, app: apps.gamma, roleKey: 'admin' })
	await grants.createGrant({ principalId: holder.id, app: apps.legacy, roleKey: 'staff' })
	await grants.createGrant({ principalId: holder.id, app: 'propustka', permissions: ['iam.audit.read'] })
	await grants.createGrantSet(
		{ principalId: holder.id, app: apps.beta, roleKey: 'guest', scopeType: 'workspace', scopeValues: ['w1', 'w2'] },
		() => event('iam.grant.create'),
	)
	for (const id of [apps.alpha, apps.forgotten]) {
		await db.prepare('INSERT INTO app_sign_ins (app, principal_id, signed_in_at) VALUES (?, ?, ?)').bind(id, holder.id, now() - 60).run()
	}
	/** A person whose every grant `manager` could have made. */
	const ordinary = await person('ordinary')
	await grants.createGrant({ principalId: ordinary.id, app: apps.alpha, roleKey: 'staff' })
	/** As `ordinary`, and a grant out of `manager`'s reach that has ended. */
	const lapsed = await person('lapsed')
	await grants.createGrant({ principalId: lapsed.id, app: apps.alpha, roleKey: 'staff' })
	await grants.createGrant({ principalId: lapsed.id, app: apps.gamma, roleKey: 'staff', expiresAt: now() - 10 })
	const crossApp = await person('cross-app')
	await grants.createGrant({ principalId: crossApp.id, roleKey: 'admin' })
	await grants.createGrant({ principalId: crossApp.id, app: apps.alpha, roleKey: 'staff' })
	/** Names what administers people at every application, where a contract application would ignore the `*` of `admin`. */
	const crossActions = await person('cross-actions')
	await grants.createGrant({ principalId: crossActions.id, permissions: ['people.manage', 'people.list'] })
	await grants.createGrant({ principalId: crossActions.id, app: apps.alpha, roleKey: 'Reader' })
	const disabled = await person('disabled')
	await grants.createGrant({ principalId: disabled.id, app: apps.alpha, roleKey: 'staff' })
	await principals.disablePrincipal(disabled.id)
	const external = await principals.inviteUser(`external-${tag}@partner.test`, 'Partner', undefined, 'external')
	await grants.createGrant({ principalId: external.id, app: apps.alpha, roleKey: 'guest', scopeType: 'workspace', scopeValue: 'w1' })

	const keys: string[] = []
	for (const id of [apps.alpha, apps.beta, apps.gamma, apps.legacy]) {
		const key = await principals.createService(`key-${id}`)
		await grants.createGrant({ principalId: key.id, app: id, roleKey: 'staff', grantedBy: root.id })
		await grants.createGrant({ principalId: key.id, app: id, roleKey: 'removed-since' })
		if (id === apps.alpha) await grants.createGrant({ principalId: key.id, app: id, roleKey: 'beta-only' })
		await credentials.createCredential({ tokenHash: uuidv7(), principalId: key.id, issuedBy: root.id, app: id, grants: [] })
		keys.push(key.id)
	}
	const bare = await principals.createService('key-without-grants')
	await grants.createGrant({ principalId: bare.id, roleKey: 'admin' })
	keys.push(bare.id)
	const workload = await principals.createService('workload')
	await db.prepare('INSERT INTO workload_principals (principal_id, app, kind, name) VALUES (?, ?, ?, ?)').bind(
		workload.id,
		apps.alpha,
		'job',
		'intake',
	).run()

	for (const [id, principalId] of [[apps.alpha, holder.id], [apps.beta, holder.id], [apps.legacy, ordinary.id]] as const) {
		for (const requestedBy of [root.id, administrator.id]) {
			await grantRequests.create({
				app: id,
				kind: 'create',
				principalId,
				grantId: null,
				against: null,
				roleKey: 'staff',
				permissions: null,
				scopeType: null,
				scopeValues: null,
				grantExpiresAt: null,
				requestedBy,
				requestedAt: now(),
				expiresAt: now() + 3600,
			}, () => event('iam.grant.request'))
		}
	}

	return {
		apps,
		externalApps: [`tool-${tag}`, `wiki-${tag}`],
		keys,
		workload: workload.id,
		bootstrapMailbox: `bootstrap-${tag}@example.test`,
		people: {
			root: root.id,
			bootstrap: bootstrap.id,
			stranger: stranger.id,
			administrator: administrator.id,
			everywhere: everywhere.id,
			manager: manager.id,
			holder: holder.id,
			ordinary: ordinary.id,
			lapsed: lapsed.id,
			crossApp: crossApp.id,
			crossActions: crossActions.id,
			disabled: disabled.id,
			external: external.id,
		},
	}
}

/** The environment that serves `repositories` to the console's calls. */
export function adminReadsEnv(repositories: IamRepositories, world: Pick<AdminReadsWorld, 'bootstrapMailbox'>): Env {
	return {
		DB: unusedDatabase,
		REPOSITORIES: repositories,
		PASSWORD_HASHING: BUN_PASSWORD_HASHING,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: JSON.stringify([world.bootstrapMailbox]),
		ENVIRONMENT: 'stage',
		ISSUER: ORIGIN,
		FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
		FABRIKA_IAM_PROVISIONING_KEY: '',
		OIDC_ISSUER: 'https://idp.test',
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'secret',
		OIDC_SCOPES: '',
		OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
		PASSWORD_ENABLED: 'true',
		OAUTH_CONFIG: JSON.stringify({
			resources: [{
				app: 'vozka',
				resource: 'https://console.example.com/api/rpc',
				scopeGrants: [{ scope: 'create', permissions: [{ action: 'app.manage' }] }],
				client: 'cli',
			}],
			hosts: ['console.example.com'],
		}),
	}
}

/** One call of `/admin/rpc`, as Control's gateway forwards it. */
export function adminRpcRequest(bearer: string, method: string, input: unknown): Request {
	return new Request(`${ORIGIN}${IAM_ADMIN_RPC_PATH}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
		body: JSON.stringify({ method, input }),
	})
}

export function consoleToken(repositories: IamRepositories, principalId: string): Promise<string> {
	return adminTokenFor(repositories, principalId, { issuer: ORIGIN })
}

/** A resource token of the command-line client's `admin` device grant, over a fresh IAM login, and the grant's id. */
export async function cliGrant(repositories: IamRepositories, principalId: string): Promise<{ bearer: string; grantId: string; sessionId: string }> {
	const at = now()
	const resource = `${ORIGIN}${IAM_ADMIN_RPC_PATH}`
	const sessionId = await repositories.sessions.createSession({
		tokenHash: uuidv7(),
		principalId,
		authenticationMethod: 'password',
		expiresAt: at + 7200,
	})
	const grantId = uuidv7()
	await repositories.oauth.createGrant({
		id: grantId,
		principal_id: principalId,
		session_id: sessionId,
		client_id: OAUTH_CLI_CLIENT_ID,
		app: IAM_APP_ID,
		resource,
		resources: null,
		scopes: JSON.stringify([IAM_ADMIN_OAUTH_SCOPE]),
		created_at: at,
		expires_at: at + 3600,
		revoked_at: null,
		agent_label: null,
		passkey_confirmed_at: null,
		passkey_credential_id: null,
		named_actions: null,
		withheld_actions: null,
	}, { token_hash: uuidv7(), redirect_uri: '', challenge: '', expires_at: at })
	const claims = buildResourceAccessClaims({
		iss: ORIGIN,
		app: IAM_APP_ID,
		resource,
		subject: principalId,
		label: 'cli',
		permissions: [],
		issuedAt: at,
		expiresAt: at + 300,
		clientId: OAUTH_CLI_CLIENT_ID,
		scopes: [IAM_ADMIN_OAUTH_SCOPE],
		grantId,
		tokenId: uuidv7(),
	})
	return { bearer: await (await getSigner(TEST_SIGNING_ENV)).signResourceToken(claims), grantId, sessionId }
}
