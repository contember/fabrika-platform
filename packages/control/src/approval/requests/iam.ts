// What a request kind that IAM carries out reads and does there (ADR-0083 §8). Control reads an application's grants and
// grant requests with its provisioning key, which judges nothing: it binds the before-state and follows an unknown
// execution. The change itself, and the question whether a person administers the application, go to IAM with that
// person's console token, so IAM checks them as it checks the console.

import { type InferRpcClient, RpcError } from '@fabrika/app'
import { normalizeEmailIdentity } from '@fabrika/auth-core'
import {
	type CreateGrantRequest,
	type CreatePolicyInput,
	type DeleteGrantInput,
	type DeleteRequestedPolicyInput,
	type IamAdministrationScope,
	iamAdministrationScope,
	type IamAdminRpcContract,
	type InviteRequest,
	type IssuedRequestedApiKey,
	type PermissionEntry,
	type PromotePrincipalInput,
	type ProvisionRequestedApiKeyRequest,
	type RequestedApiKey,
	type SendLinkInput,
	type UpdateGrantInput,
	type UpdatePrincipalInput,
	type UpdateRequestedPolicyInput,
} from '@fabrika/iam-contract'
import type { HttpService } from '@fabrika/platform'
import { z } from 'zod'
import type { Giving } from '../access-map'
import { consoleIamClients } from '../console-iam'

/** A grant a principal holds at one application, as a request binds it. */
export const heldGrantSchema = z.object({
	id: z.string(),
	roleKey: z.string().nullable(),
	permissions: z.array(z.string()).nullable(),
	scopeType: z.string().nullable(),
	scopeValues: z.array(z.string()).nullable(),
	/** The latest end of its places. */
	expiresAt: z.number().nullable(),
	/** When each of `scopeValues` ends; absent where all end with `expiresAt`. */
	valueExpiresAt: z.array(z.number().nullable()).optional(),
})
export type HeldGrant = z.infer<typeof heldGrantSchema>

/** A grant as IAM holds it now: what a request binds, and who made it, by which `follow` tells an execution's own grant. */
export interface CurrentGrant extends HeldGrant {
	readonly grantedBy: string | null
}

/** How a person may sign in now, each way as IAM names its state (`PrincipalDetail.authentication`). */
export const signsInSchema = z.object({
	password: z.enum(['unavailable', 'disabled', 'pending', 'enabled']),
	email: z.enum(['unavailable', 'external_only', 'disabled', 'enabled']),
})
export type SignsIn = z.infer<typeof signsInSchema>

export interface IamPerson {
	readonly id: string
	readonly label: string
	readonly disabled: boolean
	/** From outside the organization: holds only roles declared external (ADR-0051). */
	readonly external: boolean
	/** They may sign in by an e-mailed link or code (ADR-0102). */
	readonly emailSignIn: boolean
	readonly signsIn: SignsIn
	readonly grants: readonly CurrentGrant[]
	/** Their grants at every application: what enabling them gives back. */
	readonly everywhere: readonly GrantAnywhere[]
}

const roleVia = z.record(z.array(z.string())).optional()

const openInvitationSchema = z.object({
	id: z.string(),
	app: z.string(),
	roleKey: z.string(),
	scopeType: z.string(),
	scopeValue: z.string(),
	email: z.string(),
	permissions: z.array(z.string()).nullable(),
	via: roleVia,
})
export type OpenInvitation = z.infer<typeof openInvitationSchema>

/** What an account of a mailbox brings beside its grants (`principals.accounts`). */
export const accountReachSchema = z.object({
	/** Named an administrator of the installation by its configuration, which holds once the person is internal and enabled. */
	bootstrap: z.boolean(),
	/** Where the keys they issued for others act, which hold no more than they do; null for everywhere. */
	issuedKeysAt: z.array(z.string().nullable()),
	/** The applications of the share links they issued. */
	issuedLinksAt: z.array(z.string()),
	/** Whom an invitation may let sign in by e-mail. */
	emailSignInFor: z.array(z.enum(['internal', 'external'])),
	/** Open invitations to a role they sent, which are accepted only while they could give it. */
	invitationsSent: z.array(openInvitationSchema),
	/** Open invitations to a role they may accept once they have an enabled account. */
	invitationsReceived: z.array(openInvitationSchema),
	/** IAM answers only so many of them. */
	moreInvitations: z.boolean(),
})
export type AccountReach = z.infer<typeof accountReachSchema>

/** A role as IAM holds it at an application, which is what a grant of its key gives. */
export const iamRoleSchema = z.object({
	key: z.string(),
	origin: z.enum(['builtin', 'app', 'custom']),
	permissions: z.array(z.string()),
	via: roleVia,
	/** The dimension a membership role is granted in; absent for an application-wide role. */
	member: z.object({ scope: z.string(), assignableBy: z.array(z.string()).optional() }).optional(),
	/** Whether a person from outside the organization may hold it. */
	external: z.boolean().optional(),
})
export type IamRole = z.infer<typeof iamRoleSchema>

/** A role of the application's own as IAM's schema holds it. */
export const iamAppRoleSchema = iamRoleSchema.omit({ origin: true })
export type IamAppRole = z.infer<typeof iamAppRoleSchema>

const linkMountSchema = z.object({ dimension: z.string(), grants: z.array(z.string()), issuedBy: z.string() })

/** What IAM holds of an application's schema, as far as it decides who may give which role (`apps.getSchema`). */
const iamAppSchema = z.object({
	roles: z.record(iamAppRoleSchema.omit({ key: true })),
	relationActions: z.array(z.object({ action: z.string() })).optional(),
	adminActions: z.array(z.string()).optional(),
	links: z.record(linkMountSchema).optional(),
	members: z.object({ manage: z.string() }).optional(),
	scopes: z.array(z.object({ type: z.string(), creator: z.string().optional(), members: z.object({ manage: z.string() }).optional() })),
	delegations: z.record(z.object({ action: z.string(), dimension: z.string(), purpose: z.enum(['members', 'creates']) })).optional(),
})

/** A named policy of IAM's own at an application (`policies.list`). */
export const iamPolicySchema = z.object({
	key: z.string(),
	name: z.string(),
	description: z.string().optional(),
	permissions: z.array(z.string()),
})
export type IamPolicy = z.infer<typeof iamPolicySchema>

export interface IamAppAccess extends Giving {
	readonly roles: ReadonlyMap<string, IamAppRole>
	/** The action that manages the members of a dimension's values, by dimension. */
	readonly placeManage: ReadonlyMap<string, string>
	/** The dimensions with an endpoint that gives their roles. An invitation sent while there was one is accepted without it too. */
	readonly givenIn: ReadonlySet<string>
	/** What the built-in `admin` gives a person there; null without a contract, where a stored wildcard counts too. */
	readonly adminActions: readonly string[] | null
	readonly links: ReadonlyMap<string, z.infer<typeof linkMountSchema>>
}

function appAccessOf(
	{ roles, relationActions = [], adminActions, links = {}, members, scopes, delegations = {} }: z.infer<typeof iamAppSchema>,
): IamAppAccess {
	return {
		roles: new Map(Object.entries(roles).map(([key, role]) => [key, { key, ...role }])),
		manage: members?.manage ?? null,
		placeManage: new Map(scopes.flatMap(({ type, members }) => (members === undefined ? [] : [[type, members.manage]]))),
		givenIn: new Set(Object.values(delegations).flatMap(({ dimension, purpose }) => (purpose === 'members' ? [dimension] : []))),
		adminActions: adminActions ?? null,
		links: new Map(Object.entries(links)),
		relationOnly: relationActions.map(({ action }) => action),
		creates: Object.values(delegations).flatMap(({ action, dimension, purpose }) => {
			const role = purpose === 'creates' ? scopes.find(({ type }) => type === dimension)?.creator : undefined
			return role === undefined ? [] : [{ action, role }]
		}),
	}
}

/** A grant wherever it is, `app` null for one at every platform service, with what its role gives there now. */
export const grantAnywhereSchema = heldGrantSchema.extend({ app: z.string().nullable(), rolePermissions: z.array(z.string()), roleVia })
export type GrantAnywhere = z.infer<typeof grantAnywhereSchema>

/** A grant at an application with its holder, as an earlier application of the same id may have left it. */
export const appGrantSchema = heldGrantSchema.extend({
	principal: z.object({ id: z.string(), type: z.string(), label: z.string(), disabled: z.boolean() }),
})
export type AppGrant = z.infer<typeof appGrantSchema>

const appGrantsSchema = z.object({ items: z.array(appGrantSchema), more: z.boolean() })
export type AppGrants = z.infer<typeof appGrantsSchema>

const principalSchema = z.object({
	label: z.string(),
	status: z.string(),
	affiliation: z.string(),
	authentication: z.object({
		email: z.object({ permitted: z.boolean(), state: signsInSchema.shape.email }),
		password: z.object({ state: signsInSchema.shape.password }),
	}),
	grants: z.array(
		heldGrantSchema.extend({
			app: z.string().nullable(),
			scopeValues: z.array(z.string()).nullable().optional(),
			grantedBy: z.string().nullable(),
			rolePermissions: z.array(z.string()),
			roleVia,
		}),
	),
})

const permissionsSchema = z.array(z.object({ action: z.string(), scope: z.object({ type: z.string(), value: z.string() }).nullable() }))
	.transform((entries) => entries.map(({ action, scope }): PermissionEntry => ({ action, scope, source: 'grant' })))

const standingSchema = principalSchema.extend({ access: z.array(z.object({ app: z.string(), permissions: permissionsSchema })) })

/** Whether IAM mails links to set a password, and whether it knows an address of the application for a link to lead to. */
export const mailsSchema = z.object({ passwordLinks: z.boolean(), landing: z.boolean() })

const accountsSchema = z.object({
	items: z.array(z.object({ person: standingSchema.extend({ id: z.string() }).nullable(), reach: accountReachSchema })),
	principal: standingSchema.extend({ permissions: permissionsSchema }).nullable(),
	mails: mailsSchema.optional(),
})

/** An open grant request, as `follow` matches it against an execution. */
export const openGrantRequestSchema = z.object({
	id: z.string(),
	kind: z.string(),
	principalId: z.string(),
	roleKey: z.string().nullable(),
	scopeType: z.string().nullable(),
	scopeValues: z.array(z.string()).nullable(),
	requestedBy: z.string(),
	status: z.string(),
})
export type OpenGrantRequest = z.infer<typeof openGrantRequestSchema>

const grantRequestListSchema = z.object({ items: z.array(openGrantRequestSchema) })

/** A mailbox as IAM knows it: the person, null for nobody, and what an account of it brings beside its grants. */
export interface IamAccount {
	readonly person: IamPerson | null
	readonly reach: AccountReach
}

export interface IamAccounts {
	readonly people: readonly IamAccount[]
	/** Null where none was asked about, or IAM knows no such person. */
	readonly approver: (Standing & { readonly administration: IamAdministrationScope | null }) | null
	/** What IAM answers of links by mail to the application. */
	readonly mails: z.infer<typeof mailsSchema>
}

/** IAM's grants and open grant requests, read with Control's provisioning key. */
export interface IamGrantsReader {
	/**
	 * The principal's label, account and grants at `app` (an `<app>@<env>` id), cross-app ones left out; null when IAM
	 * knows no such principal.
	 */
	principalAt(principalId: string, app: string): Promise<Omit<IamPerson, 'id' | 'emailSignIn' | 'signsIn' | 'everywhere'> | null>
	/**
	 * The person whose mailbox is `email`, in any spelling IAM takes for the same one, with their grants at `app`; null
	 * when IAM knows none. A service or an address that only contains it is never the answer.
	 */
	personByEmail(email: string, app: string): Promise<IamPerson | null>
	/** The grant requests at `app` that wait for an administrator. */
	openGrantRequests(app: string): Promise<readonly OpenGrantRequest[]>
	/** Every grant at `app`, whether IAM knows the application or not; `more` when IAM answers only some of them. */
	grantsAt(app: string): Promise<AppGrants>
	/**
	 * The people of `emails`, in that order, and with `approverId` what that person administers and holds at `app`, in
	 * one call: on Workers a decision makes only so many (`MAX_IAM_CALLS`).
	 */
	accounts(emails: readonly string[], app: string, approverId?: string): Promise<IamAccounts>
	/** The roles IAM holds at `app`, named policies and built-in ones included. */
	rolesAt(app: string): Promise<readonly IamRole[]>
	/** The roles of the application's own and who may give them, as IAM holds its schema; null for one IAM knows none of. */
	accessAt(app: string): Promise<IamAppAccess | null>
	/** The named policies at `app`; null for an application IAM does not know. */
	policiesAt(app: string): Promise<readonly IamPolicy[] | null>
}

const currentGrant = (grant: z.infer<typeof principalSchema>['grants'][number]): CurrentGrant => ({
	id: grant.id,
	roleKey: grant.roleKey,
	permissions: grant.permissions,
	scopeType: grant.scopeType,
	scopeValues: grant.scopeValues ?? null,
	expiresAt: grant.expiresAt,
	...(grant.valueExpiresAt === undefined ? {} : { valueExpiresAt: grant.valueExpiresAt }),
	grantedBy: grant.grantedBy,
})

function personAt(principal: z.infer<typeof principalSchema> & { readonly id: string }, app: string): IamPerson {
	return {
		id: principal.id,
		label: principal.label,
		disabled: principal.status === 'disabled',
		external: principal.affiliation !== 'internal',
		grants: principal.grants.filter((grant) => grant.app === app).map(currentGrant),
		everywhere: principal.grants.map((grant) => ({
			...currentGrant(grant),
			app: grant.app,
			rolePermissions: grant.rolePermissions,
			...(grant.roleVia === undefined ? {} : { roleVia: grant.roleVia }),
		})),
		emailSignIn: principal.authentication.email.permitted,
		signsIn: { password: principal.authentication.password.state, email: principal.authentication.email.state },
	}
}

const standingOf = (principal: z.infer<typeof standingSchema>, app: string): Standing => ({
	permissions: principal.access.find((access) => access.app === app)?.permissions ?? [],
	grants: principal.grants.filter((grant) => grant.app === app).map(currentGrant),
})

export function iamGrantsReader(client: InferRpcClient<IamAdminRpcContract>): IamGrantsReader {
	const principalOf = async (principalId: string): Promise<z.infer<typeof principalSchema> | null> => {
		try {
			return principalSchema.parse(await client.principals.get({ principalId }))
		} catch (cause) {
			if (cause instanceof RpcError && cause.httpStatus === 404) return null
			throw cause
		}
	}
	const accounts: IamGrantsReader['accounts'] = async (emails, app, approverId) => {
		const { items, principal, mails } = accountsSchema.parse(
			await client.principals.accounts({ emails: [...emails], mailsFor: app, ...(approverId === undefined ? {} : { principalId: approverId }) }),
		)
		if (items.length !== emails.length) throw new Error('IAM answered other mailboxes than it was asked about')
		return {
			people: items.map(({ person, reach }) => ({ person: person === null ? null : personAt(person, app), reach })),
			approver: principal === null ? null : { ...standingOf(principal, app), administration: iamAdministrationScope(principal.permissions) },
			mails: mails ?? { passwordLinks: false, landing: false },
		}
	}
	return {
		async principalAt(principalId, app) {
			const principal = await principalOf(principalId)
			return principal === null
				? null
				: {
					label: principal.label,
					disabled: principal.status === 'disabled',
					external: principal.affiliation !== 'internal',
					grants: principal.grants.filter((grant) => grant.app === app).map(currentGrant),
				}
		},
		async personByEmail(email, app) {
			return (await accounts([email], app)).people[0]?.person ?? null
		},
		accounts,
		async openGrantRequests(app) {
			return grantRequestListSchema.parse(await client.grantRequests.list({ app })).items
		},
		async grantsAt(app) {
			return appGrantsSchema.parse(await client.grants.atApp({ app }))
		},
		async rolesAt(app) {
			return z.object({ items: z.array(iamRoleSchema) }).parse(await client.roles.list({ app })).items
		},
		async accessAt(app) {
			try {
				return appAccessOf(iamAppSchema.parse(await client.apps.getSchema({ app })))
			} catch (cause) {
				if (cause instanceof RpcError && cause.httpStatus === 404) return null
				throw cause
			}
		},
		async policiesAt(app) {
			try {
				return z.object({ items: z.array(iamPolicySchema) }).parse(await client.policies.list({ app })).items
			} catch (cause) {
				if (cause instanceof RpcError && cause.httpStatus === 404) return null
				throw cause
			}
		},
	}
}

/** What a grant answered: the grant made, or IAM's own request for a second administrator where the application's grants wait. */
export type GrantOutcome = { readonly kind: 'granted'; readonly grantId: string } | {
	readonly kind: 'requested'
	readonly grantRequestId: string
	readonly status: string
}

const pendingSchema = z.object({ id: z.string(), status: z.string() })

const grantChangeSchema = z.union([z.object({ pending: pendingSchema }), z.object({ id: z.string() })])

function grantOutcome(raw: unknown): GrantOutcome {
	const answered = grantChangeSchema.parse(raw)
	return 'pending' in answered
		? { kind: 'requested', grantRequestId: answered.pending.id, status: answered.pending.status }
		: { kind: 'granted', grantId: answered.id }
}

const meSchema = z.object({ id: z.string(), permissions: permissionsSchema })

/** What a person holds themselves at one application: what they may do there, and by which grants. */
export interface Standing {
	readonly permissions: readonly PermissionEntry[]
	readonly grants: readonly CurrentGrant[]
}

/** IAM could not be asked, or did not answer what it was asked: it said neither yes nor no. */
export class IamUnreachableError extends Error {
	constructor() {
		super('IAM could not be reached')
		this.name = 'IamUnreachableError'
	}
}

/** IAM as the person deciding a request in the console, with their console token. */
export interface IamApprover {
	/** What the person administers in IAM; null for nothing. Throws `IamUnreachableError` when IAM cannot say. */
	administration(): Promise<IamAdministrationScope | null>
	/** The person's console grant (`grants.create`). IAM's refusal throws as an `RpcError` with its status. */
	createGrant(input: CreateGrantRequest): Promise<GrantOutcome>
	/** What the person holds at `app` themselves. Throws `IamUnreachableError` when IAM cannot say. */
	standingAt(app: string): Promise<Standing>
	/** The console's own changes of people, as the person; IAM's refusal throws as an `RpcError` with its status. */
	updateGrant(input: UpdateGrantInput): Promise<GrantOutcome>
	/** Null once the grant is gone; the request IAM opened where the application's grants wait. */
	deleteGrant(input: DeleteGrantInput): Promise<Exclude<GrantOutcome, { kind: 'granted' }> | null>
	invite(input: InviteRequest): Promise<void>
	setDisabled(input: UpdatePrincipalInput): Promise<void>
	promote(input: PromotePrincipalInput): Promise<void>
	/** Mail the person a link to set a password with; throws where IAM did not mail it. The link itself is never answered. */
	sendPasswordLink(input: SendLinkInput): Promise<void>
	/** Mail the person a link that signs them in. */
	sendSignInLink(input: SendLinkInput): Promise<void>
	createPolicy(input: CreatePolicyInput): Promise<void>
	updatePolicy(input: UpdateRequestedPolicyInput): Promise<void>
	deletePolicy(input: DeleteRequestedPolicyInput): Promise<void>
	/**
	 * A key the person approved for the agent that asked (`apiKeys.provisionRequested`), encrypted to the agent's public
	 * key; a repeat under the same request answers the same key. IAM's refusal throws as an `RpcError` with its status.
	 * `signal` aborts the call; IAM may still have issued the key, which the sweep finds by the request id.
	 */
	provisionRequestedKey(input: ProvisionRequestedApiKeyRequest, signal?: AbortSignal): Promise<RequestedApiKey>
}

/** IAM's answer that the link went out, to the address it was asked for. */
const mailedSchema = ({ email }: SendLinkInput) =>
	z.object({ email: z.string().refine((mailed) => email === undefined || mailed === normalizeEmailIdentity(email)), expiresAt: z.number() })

/** The approver's IAM, over the console's IAM gateway transport; null without a console token on `request`. */
export function consoleIamApprover(gateway: HttpService, request: Request): IamApprover | null {
	const clientFor = consoleIamClients(gateway, request)
	if (clientFor === null) return null
	const client = clientFor()
	const me = async (): Promise<z.infer<typeof meSchema> | null> => {
		let answered: unknown
		try {
			answered = await client.me()
		} catch (cause) {
			// A person IAM gives no administration is refused `me`; anything else, an ended console token too, says nothing of them.
			if (cause instanceof RpcError && cause.httpStatus === 403) return null
			throw new IamUnreachableError()
		}
		const parsed = meSchema.safeParse(answered)
		if (!parsed.success) throw new IamUnreachableError()
		return parsed.data
	}
	return {
		async administration() {
			const person = await me()
			return person === null ? null : iamAdministrationScope(person.permissions)
		},
		async standingAt(app) {
			const person = await me()
			if (person === null) return { permissions: [], grants: [] }
			let answered: unknown
			try {
				answered = await client.principals.get({ principalId: person.id })
			} catch {
				throw new IamUnreachableError()
			}
			const own = standingSchema.safeParse(answered)
			if (!own.success) throw new IamUnreachableError()
			return standingOf(own.data, app)
		},
		async createGrant(input) {
			return grantOutcome(await client.grants.create(input))
		},
		async updateGrant(input) {
			return grantOutcome(await client.grants.update(input))
		},
		async deleteGrant(input) {
			const { pending } = z.object({ pending: pendingSchema.optional() }).parse(await client.grants.delete(input))
			return pending === undefined ? null : { kind: 'requested', grantRequestId: pending.id, status: pending.status }
		},
		async invite(input) {
			await client.principals.invite(input)
		},
		async setDisabled(input) {
			await client.principals.update(input)
		},
		async promote(input) {
			await client.principals.promote(input)
		},
		async sendPasswordLink(input) {
			mailedSchema(input).extend({ delivery: z.literal('email') }).parse(await client.passwords.issueEnrollment(input))
		},
		async sendSignInLink(input) {
			mailedSchema(input).parse(await client.emailSignIn.send(input))
		},
		async createPolicy(input) {
			await client.policies.create(input)
		},
		async updatePolicy(input) {
			await client.policies.updateRequested(input)
		},
		async deletePolicy(input) {
			await client.policies.deleteRequested(input)
		},
		async provisionRequestedKey(input, signal) {
			return requestedKeySchema.parse(await clientFor(signal).apiKeys.provisionRequested(input))
		},
	}
}

const requestedKeySchema = z.object({ principalId: z.string().min(1), jwe: z.string().min(1), expiresAt: z.number().int() })

/** The keys approval requests issued in IAM, read and revoked with Control's provisioning key. */
export interface IamRequestedKeys {
	/**
	 * The key the request issued, still encrypted to its requester; null when IAM issued none under it. Its `jwe` is null
	 * once IAM dropped its copy: the key was issued, and was fetched, expired or revoked since.
	 */
	requested(approvalRequestId: string): Promise<IssuedRequestedApiKey | null>
	/** Tell IAM the requester fetched the key, so IAM drops its own encrypted copy. */
	fetched(approvalRequestId: string): Promise<void>
	/** Revoke the key of `principalId`; one IAM no longer knows counts as revoked. */
	revoke(principalId: string): Promise<void>
}

const issuedKeySchema = z.object({ principalId: z.string().min(1), jwe: z.string().min(1).nullable(), expiresAt: z.number().int() })

export function iamRequestedKeys(client: InferRpcClient<IamAdminRpcContract>): IamRequestedKeys {
	return {
		async requested(approvalRequestId) {
			return z.object({ key: issuedKeySchema.nullable() }).parse(await client.apiKeys.requested({ approvalRequestId })).key
		},
		async fetched(approvalRequestId) {
			await client.apiKeys.requestedFetched({ approvalRequestId })
		},
		async revoke(principalId) {
			try {
				await client.apiKeys.revoke({ principalId })
			} catch (cause) {
				if (cause instanceof RpcError && cause.httpStatus === 404) return
				throw cause
			}
		},
	}
}

/** Whether `administration` reaches the people of `app` (an `<app>@<env>` id), as IAM's own `managesApp` reads it. */
export function administers(administration: IamAdministrationScope | null, app: string): boolean {
	if (administration === null) return false
	if (administration.kind === 'installation') return true
	return administration.apps === null || administration.apps.includes(app)
}
