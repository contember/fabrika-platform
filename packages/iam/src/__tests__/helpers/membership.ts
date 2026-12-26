import { accessTokenPayload, type AppSchema, buildAccessClaims, type WorkloadKind } from '@fabrika/auth-core'
import type { Scope } from '@fabrika/auth-core'
import { EmailDeliveryError, type EmailDeliveryErrorCode, type EmailDeliveryResult, type EmailMessage, type EmailSender } from '@fabrika/email'
import type { SqlDatabase } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import { handleAdmin } from '../../admin/router'
import { createIamApp } from '../../app'
import {
	type AuditEventInput,
	type IamRepositories,
	type InvitationRow,
	type InviterCheck,
	MembershipRepository,
	type MembershipRepositoryOptions,
	type NewPrincipalAcceptance,
	type NewPrincipalEvents,
	type PrincipalRow,
} from '../../db'
import type { Env, RequestContext } from '../../env'
import { BUN_PASSWORD_HASHING } from '../../node/password-hashing'
import type { StoredPasswordHash } from '../../password-crypto'
import type { InvitationAcceptance } from '../../repositories/membership'
import { resolvePermissionsAt } from '../../resolve'
import { generateToken, hashToken } from '../../secret'
import type { Services } from '../../services'
import { getSigner } from '../../signing'
import { mintFromKey } from '../../tokens'
import { adminTokenFor, makeServicesFor, type MakeServicesOptions, TEST_SIGNING_ENV, TEST_SIGNING_KEYS } from './harness'

// A multi-tenant application for the membership witnesses (ADR-0012 §6), reconciled
// through the real admin PUT so its declarations pass the same validation a deploy's do.

export const ORIGIN = 'https://iam.example.com'
export const APP = 'notes@prod'
export const INVITE_ENDPOINT = 'api.workspaces.invite'
export const CREATE_ENDPOINT = 'api.workspaces.create'

export const NOTES_SCHEMA: AppSchema = {
	contract: true,
	scopes: [
		{ type: 'workspace', creator: 'owner', members: { manage: 'notes.admin', list: 'notes.read' } },
		{ type: 'note', in: 'workspace' },
	],
	actions: [
		{ action: 'notes.read' },
		{ action: 'notes.write' },
		{ action: 'notes.share' },
		{ action: 'notes.publish' },
		{ action: 'notes.admin' },
		{ action: 'workspaces.create' },
	],
	roles: {
		starter: { name: 'Starter', permissions: ['workspaces.create'] },
		support: { name: 'Support', permissions: ['notes.read', 'notes.admin'] },
		// An application-wide role that assigns an editor in every workspace it holds the actions in.
		staff: { name: 'Staff', permissions: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'] },
		editor: {
			name: 'Editor',
			permissions: ['notes.read', 'notes.write', 'notes.share'],
			member: { scope: 'workspace', assignableBy: ['owner', 'manager', 'staff'] },
		},
		manager: {
			name: 'Manager',
			permissions: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'],
			member: { scope: 'workspace', assignableBy: ['owner'] },
		},
		owner: {
			name: 'Owner',
			permissions: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'],
			member: { scope: 'workspace', assignableBy: ['owner'] },
		},
		publisher: { name: 'Publisher', permissions: ['notes.read', 'notes.publish'], member: { scope: 'workspace', assignableBy: ['owner'] } },
	},
	links: { shared: { dimension: 'note', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 30 } },
	delegations: {
		[INVITE_ENDPOINT]: { action: 'notes.admin', dimension: 'workspace', purpose: 'members' },
		[CREATE_ENDPOINT]: { action: 'workspaces.create', dimension: 'workspace', purpose: 'creates' },
	},
}

/** `NOTES_SCHEMA` with `partner`, a role declared external, assignable by `owner` and the app-wide `staff`. */
export const ONBOARDING_SCHEMA: AppSchema = {
	...NOTES_SCHEMA,
	roles: {
		...NOTES_SCHEMA.roles,
		partner: { name: 'Partner', permissions: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner', 'staff'] }, external: true },
	},
}

/**
 * `NOTES_SCHEMA` with two membership roles holding `notes.write` through the `author` relation: `lead` assigns
 * `assistant` and holds `notes.write` only through the relation there, so it may not give it.
 */
export const RELATION_SCHEMA: AppSchema = {
	...NOTES_SCHEMA,
	roles: {
		...NOTES_SCHEMA.roles,
		lead: {
			name: 'Lead',
			permissions: ['notes.read', 'notes.admin'],
			member: { scope: 'workspace', assignableBy: ['owner'] },
			via: { author: ['notes.write'] },
		},
		assistant: {
			name: 'Assistant',
			permissions: ['notes.read'],
			member: { scope: 'workspace', assignableBy: ['owner', 'lead'] },
			via: { author: ['notes.write'] },
		},
	},
}

export class CapturingEmail implements EmailSender {
	readonly capabilities = { idempotent: true, confirmation: 'sync', maxBatch: 1 } satisfies EmailSender['capabilities']
	readonly messages: EmailMessage[] = []
	/** `failure` makes every send answer that code, or throw a plain `Error` for `'foreign'`, after capturing the message. */
	constructor(private readonly failure: EmailDeliveryErrorCode | 'foreign' | null = null) {}

	send(message: EmailMessage): Promise<EmailDeliveryResult> {
		this.messages.push(message)
		if (this.failure === 'foreign') return Promise.reject(new Error('delivery failed'))
		if (this.failure !== null) return Promise.reject(new EmailDeliveryError('delivery failed', { code: this.failure }))
		return Promise.resolve({ status: 'accepted', provider: 'test', messageId: `message-${this.messages.length}` })
	}

	/** The one-time token of the latest invitation, read from its link's fragment. */
	lastToken(): string {
		const text = this.messages.at(-1)?.text ?? ''
		const link = /https?:\/\/\S+/.exec(text)?.[0]
		const token = link === undefined ? null : new URLSearchParams(new URL(link).hash.slice(1)).get('token')
		if (token === null) throw new Error('no invitation link in the last email')
		return token
	}
}

export class PendingWork implements RequestContext {
	readonly pending: Promise<unknown>[] = []
	readonly waitUntil = (promise: Promise<unknown>): void => {
		this.pending.push(promise)
	}

	async settle(): Promise<void> {
		await Promise.all(this.pending)
	}
}

export const CALLER_ENV = { ...TEST_SIGNING_ENV, FABRIKA_IAM_PROVISIONING_KEY: '' }

export interface Person {
	readonly id: string
	/** A native access token for `APP` (or `app`) carrying the person's permissions now, as a mint would sign it. */
	token(app?: string): Promise<string>
}

/** Sign what `mintToken` would: the principal's permissions at `app` as they are now. */
export async function mintedToken(services: Services, principal: PrincipalRow, app: string): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	const signer = await getSigner(TEST_SIGNING_ENV)
	return signer.sign(accessTokenPayload(
		buildAccessClaims({
			iss: ORIGIN,
			app,
			subject: principal.id,
			type: principal.type,
			label: principal.label,
			permissions: await resolvePermissionsAt(services, principal, app),
			issuedAt: now,
			expiresAt: now + 300,
		}),
		'entries',
	))
}

/** A job's or a webhook's principal, its `px_` key, and the token IAM signs from that key now. */
export interface Workload {
	readonly id: string
	readonly key: string
	token(): Promise<string>
}

export interface MembershipFixture {
	readonly repositories: IamRepositories
	readonly services: Services
	readonly ctx: PendingWork
	person(name: string): Promise<Person>
	/** A person from outside the organization, created as an installation administrator creates one (ADR-0051). */
	external(name: string): Promise<Person>
	/** Call `/admin/rpc` as the fixture's installation administrator. */
	adminRpc(method: string, input: unknown): Promise<Response>
	/** A workload key, issued as Control issues it (`workloads.issueKey`). */
	workload(kind: WorkloadKind, name: string): Promise<Workload>
	/** Reconcile `schema` as a deploy does, for `APP` unless another app id is named. */
	/** Written as a deploy writes it: whole, or with `beforePublish` ahead of its version's publish. */
	putSchema(schema: AppSchema, app?: string, options?: { readonly beforePublish?: boolean }): Promise<Response>
}

export async function membershipFixture(
	repositories: IamRepositories,
	options: {
		email?: EmailSender | null
		services?: Omit<MakeServicesOptions, 'environment' | 'issuer' | 'email'>
		/** Variables `adminRpc`'s IAM is built from besides the defaults below, which build their own `Services`. */
		adminEnv?: Partial<Env>
	} = {},
): Promise<MembershipFixture> {
	const services = makeServicesFor(repositories, { ...options.services, environment: 'stage', issuer: ORIGIN, email: options.email ?? null })
	const ctx = new PendingWork()
	// Unique per fixture, so several fixtures can share one Postgres schema.
	const tag = crypto.randomUUID()
	const admin = await repositories.principals.createUser(`sub-iam-admin-${tag}`, `iam-admin-${tag}@example.test`)
	await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
	const adminBearer = await adminTokenFor(repositories, admin.id, { issuer: ORIGIN })

	const putSchema = (schema: AppSchema, app: string = APP, options: { readonly beforePublish?: boolean } = {}): Promise<Response> =>
		handleAdmin(
			new Request(`${ORIGIN}/admin/apps/${encodeURIComponent(app)}/schema${options.beforePublish === true ? '?beforePublish=1' : ''}`, {
				method: 'PUT',
				headers: { authorization: `Bearer ${adminBearer}`, 'content-type': 'application/json' },
				body: JSON.stringify(schema),
			}),
			services,
			CALLER_ENV,
			ctx,
		)
	const reconciled = await putSchema(NOTES_SCHEMA)
	if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)

	return {
		repositories,
		services,
		ctx,
		putSchema,
		async person(name: string): Promise<Person> {
			const principal = await repositories.principals.createUser(`sub-${name}`, `${name}@example.test`)
			return { id: principal.id, token: (app = APP) => mintedToken(services, principal, app) }
		},
		async external(name: string): Promise<Person> {
			const principal = await repositories.principals.inviteUser(`${name}@partner.test`, `${name}@partner.test`, undefined, 'external')
			return { id: principal.id, token: (app = APP) => mintedToken(services, principal, app) }
		},
		adminRpc: async (method: string, input: unknown): Promise<Response> =>
			createIamApp().fetch(
				new Request(`${ORIGIN}/admin/rpc`, {
					method: 'POST',
					headers: { authorization: `Bearer ${adminBearer}`, 'content-type': 'application/json' },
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
					FABRIKA_IAM_PROVISIONING_KEY: '',
					OIDC_ISSUER: 'https://idp.test',
					OIDC_CLIENT_ID: 'client',
					OIDC_CLIENT_SECRET: 'secret',
					OIDC_SCOPES: '',
					OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
					...options.adminEnv,
				},
				ctx,
			),
		async workload(kind: WorkloadKind, name: string): Promise<Workload> {
			const key = `px_${generateToken()}`
			const id = await repositories.workloads.issueKey(
				{
					app: APP,
					kind,
					name,
					credentialId: crypto.randomUUID(),
					tokenHash: await hashToken(key),
					issuedBy: admin.id,
					expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
					keep: null,
				},
				{
					requestId: 'req-workload-key',
					principalId: admin.id,
					principalLabel: 'admin',
					app: APP,
					action: 'iam.workload.key.issue',
					resourceType: 'principal',
				},
			)
			return {
				id,
				key,
				async token() {
					const { result: minted } = await mintFromKey(services, TEST_SIGNING_ENV, { app: APP, key, requestId: 'req-workload' })
					if (!minted.ok) throw new Error(`no workload token: ${minted.reason}`)
					return minted.token
				},
			}
		},
	}
}

/**
 * The deterministic interleaving of an acceptance and a removal: the inviter's role is removed after
 * `acceptInvitation` checked the inviter's authority and before the write that consumes the invitation.
 */
export class InviterRemovedBeforeAcceptance extends MembershipRepository {
	removeBeforeAcceptance: { app: string; principalId: string; roleKey: string; scope: Scope } | null = null

	constructor(db: SqlDatabase, options: MembershipRepositoryOptions = {}) {
		super(db, options)
	}

	override async acceptInvitation(
		invitation: InvitationRow,
		principalId: string,
		inviter: InviterCheck,
		audit?: AuditEventInput,
	): Promise<InvitationAcceptance> {
		const removal = this.removeBeforeAcceptance
		if (removal !== null) {
			await this.deleteRoleGrant(removal.app, removal.principalId, removal.roleKey, removal.scope)
		}
		return super.acceptInvitation(invitation, principalId, inviter, audit)
	}
}

/** The authority a test hands an acceptance directly: `assigners`, under the app's and the inviter's revisions as they are now. */
export async function inviterCheck(
	repositories: IamRepositories,
	invitation: Pick<InvitationRow, 'app' | 'invited_by'>,
	assigners: readonly string[],
): Promise<InviterCheck> {
	const inviter = await repositories.principals.getPrincipalById(invitation.invited_by)
	if (inviter === null) throw new Error('the invitation names no inviter')
	return {
		assigners,
		revision: await repositories.appSchema.getSchemaRevision(invitation.app),
		grantRevision: inviter.grant_revision,
		expiresAt: null,
	}
}

/**
 * The deterministic interleaving of an acceptance and any change: `between` runs once, after the use case checked the
 * inviter's authority and before the repository's write, for a signed-in acceptance and a creating one alike.
 */
export class BetweenCheckAndWrite extends MembershipRepository {
	between: (() => Promise<unknown>) | null = null

	constructor(db: SqlDatabase, options: MembershipRepositoryOptions = {}) {
		super(db, options)
	}

	override async acceptInvitation(
		invitation: InvitationRow,
		principalId: string,
		inviter: InviterCheck,
		audit?: AuditEventInput,
	): Promise<InvitationAcceptance> {
		await this.runBetween()
		return super.acceptInvitation(invitation, principalId, inviter, audit)
	}

	override async acceptAsNewPrincipal(
		input: { readonly invitation: InvitationRow; readonly inviter: InviterCheck; readonly password: StoredPasswordHash },
		events: (principalId: string) => NewPrincipalEvents,
	): Promise<NewPrincipalAcceptance> {
		await this.runBetween()
		return super.acceptAsNewPrincipal(input, events)
	}

	private async runBetween(): Promise<void> {
		const between = this.between
		this.between = null
		await between?.()
	}
}

/**
 * The changes a review showed an acceptance must not outlive, each made between the check and the write, over the
 * onboarding schema (`partner`, external, assignable by `owner` and the app-wide `staff`): `staff` no longer assigns
 * it, it grants an action `staff` lacks, or it moves to another dimension.
 */
export function reconcilesBetween(schema: AppSchema): Record<string, AppSchema> {
	const partner = schema.roles['partner']
	if (partner?.member === undefined) throw new Error('the schema declares no partner membership role')
	return {
		'assignableBy narrowed': {
			...schema,
			roles: { ...schema.roles, partner: { ...partner, member: { ...partner.member, assignableBy: ['owner'] } } },
		},
		'role actions widened': {
			...schema,
			roles: { ...schema.roles, partner: { ...partner, permissions: ['notes.read', 'notes.publish'] } },
		},
		'role moved to another dimension': {
			...schema,
			scopes: [...schema.scopes, { type: 'team', members: { manage: 'notes.admin', list: 'notes.read' } }],
			// `owner` is a workspace role, so only the app-wide `staff` may still assign it there.
			roles: { ...schema.roles, partner: { ...partner, member: { scope: 'team', assignableBy: ['staff'] } } },
		},
	}
}
