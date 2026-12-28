// The IAM operations a multi-tenant application requests on its caller's behalf (ADR-0012 §6): scope
// creation, membership and share links. IAM evaluates every request against the caller's LIVE permissions, generates every value and issues every key; the application supplies the
// caller's token as proof and nothing that names an actor.
//
// A SEPARATE interface from `IamRpc`, like `IamHandoffRpc`: an application's IAM entrypoint serves it,
// and a platform component that implements `IamRpc` does not have to.

import type { ContractArtifact, DimensionArtifact, EndpointRow } from './contract'
import { isLocale, type Locale, LOCALES } from './locale'
import type { PrincipalAffiliation, Scope } from './types'

/**
 * What an endpoint may ask IAM about the members of its own target (`ctx.members`): `manage` where its action is the
 * dimension's `members.manage`, `list` where it is the dimension's `members.list`, on or in that dimension. IAM checks
 * the same action live, so the endpoint's own access already names what IAM requires.
 */
export function endpointMembers(artifact: Pick<ContractArtifact, 'dimensions'>, row: EndpointRow): 'manage' | 'list' | null {
	if (row.requirement?.kind !== 'action') {
		return null
	}
	const { action, access } = row.requirement
	if (access.form !== 'on' && access.form !== 'in') {
		return null
	}
	const members = Object.hasOwn(artifact.dimensions, access.dimension) ? artifact.dimensions[access.dimension]?.members : null
	return members?.manage === action ? 'manage' : members?.list === action ? 'list' : null
}

/**
 * The member directory an endpoint reads through `ctx.members` when it does not manage members: the nearest dimension,
 * its own or one containing it, that declares members. Every such endpoint (access `on` or `in`) may look up one member
 * it names; `lists` where its action is that dimension's `members.list`, which alone may list them. IAM checks either
 * action live on the directory's value itself.
 */
export interface EndpointDirectory {
	readonly dimension: string
	readonly lists: boolean
}

/**
 * The directory reach an endpoint's access form gives it, from the dimensions alone: what `buildArtifact` records in
 * `ContractArtifact.directories`. Nothing else derives it, so an approved artifact holds every reach the runtime grants.
 */
export function directoryReach(dimensions: ContractArtifact['dimensions'], row: EndpointRow): EndpointDirectory | null {
	// Only a procedure of an RPC mount has a handler with `ctx.members`: a file endpoint and an export have none.
	const procedure = (row.kind === 'query' || row.kind === 'mutation') && row.source.kind === 'mount'
	if (!procedure || row.requirement?.kind !== 'action' || endpointMembers({ dimensions }, row) === 'manage') {
		return null
	}
	const { action, access } = row.requirement
	// A link procedure (`from: null`) acts for an anonymous key holder, which IAM never answers a membership question.
	if ((access.form !== 'on' && access.form !== 'in') || access.from === null) {
		return null
	}
	const seen = new Set<string>()
	let dimension: string | null = access.dimension
	while (dimension !== null && !seen.has(dimension) && Object.hasOwn(dimensions, dimension)) {
		seen.add(dimension)
		const definition: DimensionArtifact | undefined = dimensions[dimension]
		if (definition === undefined) {
			return null
		}
		if (definition.members !== null) {
			return { dimension, lists: definition.members.list === action }
		}
		dimension = definition.in
	}
	return null
}

/** The directory reach the artifact records for the endpoint; an artifact compiled before it recorded any grants none. */
export function endpointDirectory(artifact: Pick<ContractArtifact, 'directories'>, row: EndpointRow): EndpointDirectory | null {
	const directories = artifact.directories
	return directories !== undefined && Object.hasOwn(directories, row.id) ? (directories[row.id] ?? null) : null
}

/**
 * The actions of the endpoints whose directory is `dimension`, sorted: what IAM's schema holds as the dimension's
 * `lookups`, so IAM answers a lookup only for an action an approved endpoint below the dimension holds. IAM asks the
 * caller for the action itself, so one held through a relation only looks nobody up and is left out.
 */
export function directoryLookups(
	artifact: Pick<ContractArtifact, 'directories' | 'endpoints' | 'relationActions'>,
	dimension: string,
): string[] {
	const actions = new Set<string>()
	for (const row of artifact.endpoints) {
		if (row.requirement?.kind === 'action' && endpointDirectory(artifact, row)?.dimension === dimension) {
			actions.add(row.requirement.action)
		}
	}
	for (const action of artifact.relationActions ?? []) actions.delete(action)
	return [...actions].sort()
}

/**
 * Whether an endpoint reads the application's own directory (`ctx.members.list()` of `listAppMembers`): a procedure of
 * an RPC mount whose access is `app` and whose action is the application's `members.list`, which IAM checks live.
 */
export function endpointAppDirectory(artifact: Pick<ContractArtifact, 'members'>, row: EndpointRow): boolean {
	const procedure = (row.kind === 'query' || row.kind === 'mutation') && row.source.kind === 'mount'
	return procedure && row.requirement?.kind === 'action' && row.requirement.access.form === 'app' && artifact.members !== undefined
		&& row.requirement.action === artifact.members.list
}

/** Every request carries the caller's own credential; `app` is superseded by the credential's verified app. */
export interface MembershipCaller {
	app: string
	/** The caller's verified access token, or a `px_` key bound to a user principal. */
	credential: string | null
	requestId: string
}

/**
 * Why IAM refused. `not_allowed` is a lack of authority; `invalid_delegation` a missing, spent or
 * mismatched delegation grant; `invalid_request` a request the app's schema cannot express, with a
 * message naming the problem.
 */
export type MembershipFailure =
	| { ok: false; reason: 'missing_token' | 'invalid_token' | 'unknown_principal' | 'disabled' | 'not_allowed' | 'invalid_delegation' | 'not_found' }
	/** Revoking would leave the value without a holder of its creator role. */
	| { ok: false; reason: 'last_creator' }
	/** The installation sends no email, so it cannot verify an invited address. */
	| { ok: false; reason: 'invitations_disabled' | 'delivery_failed' }
	/**
	 * An invitation to a role declared external for an address the organization names (a bootstrap admin, or one the
	 * OIDC allowlist names by address or domain): IAM never creates such a mailbox as an external person (ADR-0051).
	 */
	| { ok: false; reason: 'internal_mailbox' }
	| { ok: false; reason: 'invalid_request'; message: string }

export type MembershipFailureReason = MembershipFailure['reason']

/** The longest scope type or value a membership operation takes; a lookup of a longer principal id finds no member. */
export const MAX_MEMBERSHIP_SCOPE_PART_LENGTH = 200

/** The most values a share link's chain names: its object and each value containing it. */
export const MAX_LINK_CHAIN_LENGTH = 8

/** The longest address IAM invites, after `normalizeEmailIdentity`. */
export const MAX_INVITATION_EMAIL_LENGTH = 254

/** Why IAM refuses `scope` as a membership operation's coordinate, or `null`. */
export function membershipScopeProblem(scope: Scope): string | null {
	for (const part of [scope.type, scope.value]) {
		if (part === '' || part.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH) {
			return `a scope type and value are 1 to ${MAX_MEMBERSHIP_SCOPE_PART_LENGTH} characters`
		}
	}
	return null
}

/** Normalize an email identity for case-insensitive exact-mailbox comparisons. */
export function normalizeEmailIdentity(value: string): string {
	return value.normalize('NFC').trim().toLocaleLowerCase('en-US')
}

/**
 * A mailbox as IAM stores it: a trimmed, lower-cased address. It never normalizes again: NFC before lower-casing is not
 * idempotent (`J\u030C` stores as `j\u030C`, which NFC would compose to `\u01F0`), so a second pass would refuse a
 * stored mailbox.
 */
export function isNormalizedMailbox(value: string): boolean {
	return value === value.trim().toLocaleLowerCase('en-US') && /^[^\s@]+@[^\s@]+$/.test(value)
}

/** The normalized address IAM invites for `address`, or `null` for one it refuses as no address. */
export function invitedAddress(address: string): string | null {
	const email = normalizeEmailIdentity(address)
	return email.length > MAX_INVITATION_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(email) ? null : email
}

/** The longest company label an invitation carries: display text the inviting application names. */
export const MAX_INVITATION_LABEL_LENGTH = 200

/** The longest personal message an invitation carries. */
export const MAX_INVITATION_MESSAGE_LENGTH = 1000

/** The longest name of the invited person an invitation carries. */
export const MAX_INVITATION_RECIPIENT_NAME_LENGTH = 100

/**
 * What an invitation by address carries besides its role. `recipientName` is the invited person's name, which the page the
 * invitation opens greets them with; it stays with the invitation and names no account. `label` is the invited person's company as the application
 * names it, `message` the inviter's personal note; all are plain text IAM escapes wherever it inserts them. `resend`
 * rotates the open invitation's link, restarts its lifetime and sends it again; without it, repeating an invitation
 * answers the open one and sends nothing. `locale` is the invited person's language, when the application knows it: IAM
 * writes the invitation and the pages its link opens in it, and its acceptance keeps it as the person's, so IAM's later
 * e-mails (a password reset) and pages speak it too. Without one, IAM speaks the language the person already has, else the
 * application's. A resend that names one replaces the stored one.
 */
export interface InvitationOptions {
	readonly recipientName?: string
	readonly label?: string
	readonly message?: string
	readonly resend?: boolean
	readonly locale?: Locale
}

/** Why IAM refuses an invitation's name, label, message or locale, or `null`. A message may break lines; nothing else is a control character. */
export function invitationOptionsProblem(options: InvitationOptions): string | null {
	const { recipientName, label, message, locale } = options
	if (locale !== undefined && !isLocale(locale)) {
		return `an invitation locale is one of ${LOCALES.map((value) => `'${value}'`).join(', ')}`
	}
	if (recipientName !== undefined && (recipientName.length > MAX_INVITATION_RECIPIENT_NAME_LENGTH || /\p{Cc}/u.test(recipientName))) {
		return `an invitation's name of the person is at most ${MAX_INVITATION_RECIPIENT_NAME_LENGTH} characters on one line`
	}
	if (label !== undefined && (label.length > MAX_INVITATION_LABEL_LENGTH || /\p{Cc}/u.test(label))) {
		return `an invitation label is at most ${MAX_INVITATION_LABEL_LENGTH} characters on one line`
	}
	if (message !== undefined && (message.length > MAX_INVITATION_MESSAGE_LENGTH || /[^\P{Cc}\n\r\t]/u.test(message))) {
		return `an invitation message is at most ${MAX_INVITATION_MESSAGE_LENGTH} characters of plain text`
	}
	return null
}

/** How long a delegation grant may be held before it is spent. One request, so seconds. */
export const DELEGATION_GRANT_TTL_SECONDS = 120

/**
 * Obtain a single-use delegation grant for ONE request to one endpoint. The endpoint must be one the
 * app's schema lists under `delegations`, and the grant is spent by one membership operation of the same
 * caller and request id.
 */
export interface RequestDelegationInput extends MembershipCaller {
	endpoint: string
}

export type RequestDelegationResult = { ok: true; grant: string; expiresAt: number } | MembershipFailure

/** Create a value of `dimension`: IAM generates it and grants the caller the dimension's creator role, atomically. */
export interface CreateScopeInput extends MembershipCaller {
	/** A grant for an endpoint whose purpose is `creates` for this dimension. */
	delegation: string
	dimension: string
}

export type CreateScopeResult = { ok: true; scope: Scope; role: string } | MembershipFailure

/** Who a membership operation is about: an existing principal, or an address IAM invites. */
export type MemberTarget = { principalId: string } | { email: string }

/**
 * Give `role` in `scope`. The caller holds the dimension's `members.manage` there, holds a role there
 * that may assign `role`, and holds every action `role` grants there. An existing principal receives the
 * grant; an address receives an invitation that only its verified owner can accept, and for a role declared
 * external that IAM creates as an external principal at acceptance when no principal holds it. Repeating the
 * call answers the same result.
 */
export interface AssignMemberInput extends MembershipCaller {
	/** A grant for an endpoint whose purpose is `members` for `scope.type`. */
	delegation: string
	scope: Scope
	role: string
	member: MemberTarget
	/** Only with an address: the invitation's name of the person, label, message, resend and locale (`InvitationOptions`). */
	invitation?: InvitationOptions
}

export type AssignMemberResult =
	| { ok: true; assigned: { principalId: string; role: string } }
	| { ok: true; invited: { invitationId: string; role: string; expiresAt: number } }
	| MembershipFailure

/**
 * Remove a principal's membership roles in `scope` (only `role` when given), or cancel an invitation.
 * Each removed role must be one the caller could assign; the last holder of the creator role stays.
 * Repeating the call answers the same result.
 */
export interface RevokeMemberInput extends MembershipCaller {
	delegation: string
	scope: Scope
	member: { principalId: string; role?: string | null } | { invitationId: string }
}

export type RevokeMemberResult = { ok: true } | MembershipFailure

/**
 * The members of `scope`, with their labels. Needs the dimension's `members.list` there; emails, last sign-ins and
 * invitations only to `members.manage`.
 */
export interface ListMembersInput extends MembershipCaller {
	scope: Scope
}

export interface MemberItem {
	principalId: string
	/** The principal's display label (a user's spelling of its address); null from an IAM that shows it only to `members.manage`. */
	label: string | null
	/** Null unless the caller holds the dimension's `members.manage` in the scope. */
	email: string | null
	/**
	 * When the member last signed in to the application (unix seconds): null for one that never did, and unless the caller
	 * holds the dimension's `members.manage` in the scope, since it is personal data like the address.
	 */
	lastSignInAt: number | null
	roles: string[]
	disabled: boolean
	/** An `external` member is a person from outside the organization (ADR-0051). */
	affiliation: PrincipalAffiliation
}

export interface InvitationItem {
	id: string
	email: string
	role: string
	expiresAt: number
}

export type ListMembersResult = { ok: true; members: MemberItem[]; invitations: InvitationItem[] } | MembershipFailure

/**
 * Look up ONE principal in the members of `scope`, for an endpoint on, in or below its dimension. `action` is the
 * endpoint's own: IAM answers only when the schema lists it among the dimension's `lookups` and the caller holds it on
 * `scope` itself, so the application names no chain IAM would have to trust. Listing stays with `members.list`.
 */
export interface FindMemberInput extends MembershipCaller {
	scope: Scope
	principalId: string
	action: string
}

export interface FoundMember {
	principalId: string
	/** The principal's display label; null unless the dimension declares `directory: 'labels'` or the caller holds `members.manage` there. */
	label: string | null
	disabled: boolean
	affiliation: PrincipalAffiliation
}

/** `member` is null for a principal that holds no membership role in `scope`, unknown ones included. */
export type FindMemberResult = { ok: true; member: FoundMember | null } | MembershipFailure

/** The most members one page of an application's directory answers. */
export const MAX_APP_MEMBERS_PAGE = 100

/**
 * One page of the application's own people (`AppSchema.members`): every principal holding a role of the application,
 * globally or in a value. Needs the application's `members.list` held globally; labels by the same rule as a value's
 * directory, emails and last sign-ins only to its `members.manage` held globally. Pages run by principal id: `after`
 * is the previous page's `next`.
 */
export interface ListAppMembersInput extends MembershipCaller {
	after?: string
	/** 1 to `MAX_APP_MEMBERS_PAGE`; absent, the most. */
	limit?: number
}

/** One role a principal holds at the application: globally (`scope: null`), or in one value. */
export interface AppMemberRole {
	role: string
	scope: Scope | null
}

export interface AppMemberItem {
	principalId: string
	/** The principal's display label; null unless the application declares `directory: 'labels'` or the caller manages its people. */
	label: string | null
	/** Null unless the caller holds the application's `members.manage` globally. */
	email: string | null
	/** As `MemberItem.lastSignInAt`, to a holder of the application's `members.manage` only. */
	lastSignInAt: number | null
	/** Sorted by role, then scope; a global grant first. */
	roles: AppMemberRole[]
	disabled: boolean
	affiliation: PrincipalAffiliation
}

/** `next` is the `after` of the following page, null on the last one. */
export type ListAppMembersResult = { ok: true; members: AppMemberItem[]; next: string | null } | MembershipFailure

/**
 * Issue a share link of `mount` for the object `chain[0]`. `chain` names the object and every value
 * containing it, outward, as the app resolved it from its database; the framework re-checks it on every
 * link request, so a link whose object moved stops working. The caller holds the mount's `issuedBy` and
 * every granted action on some link of the chain.
 */
export interface IssueLinkInput extends MembershipCaller {
	mount: string
	chain: Scope[]
	/** Required, at most the mount's `maxDays`. */
	days: number
}

export type IssueLinkResult = { ok: true; key: string; id: string; expiresAt: number } | MembershipFailure

/** Revoke a share link: its issuer, or a holder of `members.manage` on a value of its chain. Idempotent. */
export interface RevokeLinkInput extends MembershipCaller {
	id: string
}

export type RevokeLinkResult = { ok: true } | MembershipFailure

/** Where a person's access to an application stands: `no_access` holds no role there, `erased` is a person IAM no longer knows. */
export const MEMBER_ACCESS_STATES = ['active', 'no_access', 'disabled', 'erased'] as const

export type MemberAccessState = (typeof MEMBER_ACCESS_STATES)[number]

/** One person of an application: its principal id and where its access stands, and nothing else about it. */
export interface MemberAccess {
	principalId: string
	state: MemberAccessState
	/** When the access ended, came back or was first given (unix seconds); null when IAM knows of no such time. */
	changedAt: number | null
}

/** The most people one page of `memberChanges` answers. */
export const MAX_MEMBER_CHANGES_PAGE = 500

/** How far before `since` IAM reads, so a change committed after a read that already covered its second is not missed. */
export const MEMBER_CHANGES_OVERLAP_SECONDS = 120

/**
 * How long IAM still names an erased person to the applications that knew it. So a person missing from a listing of
 * everyone was erased only when the last listing that named it is older than this.
 */
export const ERASED_ACCESS_RETENTION_SECONDS = 30 * 24 * 60 * 60

/**
 * One page of the application's people and where their access stands (ADR-0111): everyone for `since` null, else those
 * whose access may have changed since then. Only for the job whose declaration names `memberChanges`, over the
 * application's own transport. A person of the application is one that holds or held a grant naming it, or signed in to
 * it; IAM names nobody else. Pages run by principal id: `after` is the previous page's `next`.
 */
export interface MemberChangesInput extends MembershipCaller {
	/** `now` of the first page of the last reading that ended, or null for everyone. */
	since: number | null
	after?: string
	/** 1 to `MAX_MEMBER_CHANGES_PAGE`; absent, the most. */
	limit?: number
}

/** `now` is IAM's clock before the page was read; `next` is the `after` of the following page, null on the last one. */
export type MemberChangesResult = { ok: true; now: number; changes: MemberAccess[]; next: string | null } | MembershipFailure

/**
 * What a site may do about ending a person's sessions (`signsOut`, ADR-0104): a procedure starts it for its caller
 * (`self`) or for one of the application's people (`members`), a job finishes what IAM did not answer (`finish`).
 */
export const SIGN_OUT_REACHES = ['self', 'members', 'finish'] as const

export type SignOutReach = typeof SIGN_OUT_REACHES[number]

/** A request older than this ends nothing: whoever asked a week ago has long found another way. */
export const SIGN_OUT_REQUEST_TTL_SECONDS = 7 * 24 * 60 * 60

/** How long both sides keep a settled request: longer than one lives, so a late repeat never ends a session again. */
export const SIGN_OUT_RECORD_SECONDS = 30 * 24 * 60 * 60

/**
 * How often within an hour one application may sign the same person out other than on that person's own click: for another
 * person, or by a job, which has only the application's word for who asked. A bound on a faulty loop.
 */
export const MAX_SIGN_OUTS_PER_HOUR = 10

/**
 * End every session and agent grant a person holds in the installation, on the request of an application. The caller is
 * the person who asks, on a live browser session, or the application's job that finishes the request later; then IAM
 * checks `requestedBy` as it stands now. Repeating an `id` answers what the first call did and ends nothing again, and a
 * job's request answers with the earliest sign-out at or after `requestedAt`, whichever application asked for it.
 */
export interface SignOutInput extends MembershipCaller {
	/** The application's own id of the request. */
	id: string
	/** Whose sessions end. */
	principalId: string
	/** The person who asked: `principalId` itself, or a holder of the application's `members.signOut`. */
	requestedBy: string
	/** When they asked, unix seconds by the application's clock; a time ahead of IAM's counts as now. */
	requestedAt: number
}

/**
 * Why a request is over: whoever asked may not (any more), the person holds no role of the application, or the request is
 * older than `SIGN_OUT_REQUEST_TTL_SECONDS`.
 */
export const SIGN_OUT_REFUSALS = ['not_allowed', 'not_a_member', 'expired'] as const

export type SignOutRefusal = typeof SIGN_OUT_REFUSALS[number]

/**
 * `confirmed`: every session opened before `confirmedAt`, IAM's unix seconds, is over. `pending`: IAM did not do it now,
 * and the same request asked again may. A `MembershipFailure` is about the caller, never about the request.
 */
export type SignOutResult =
	| { ok: true; state: 'confirmed'; confirmedAt: number }
	| { ok: true; state: 'pending' }
	| { ok: true; state: 'refused'; reason: SignOutRefusal }
	| MembershipFailure

export interface IamMembershipRpc {
	requestDelegation(input: RequestDelegationInput): Promise<RequestDelegationResult>
	createScope(input: CreateScopeInput): Promise<CreateScopeResult>
	assignMember(input: AssignMemberInput): Promise<AssignMemberResult>
	revokeMember(input: RevokeMemberInput): Promise<RevokeMemberResult>
	listMembers(input: ListMembersInput): Promise<ListMembersResult>
	listAppMembers(input: ListAppMembersInput): Promise<ListAppMembersResult>
	findMember(input: FindMemberInput): Promise<FindMemberResult>
	issueLink(input: IssueLinkInput): Promise<IssueLinkResult>
	revokeLink(input: RevokeLinkInput): Promise<RevokeLinkResult>
}

/** What the job that declares `memberChanges` asks. Apart from `IamMembershipRpc`, of which applications write test doubles. */
export interface IamMemberChangesRpc {
	memberChanges(input: MemberChangesInput): Promise<MemberChangesResult>
}

/**
 * The sign-outs IAM serves on the same transports (ADR-0104 §6). A SEPARATE interface from `IamMembershipRpc`, so a
 * transport that predates it, and an application's own test double, still satisfies that one.
 */
export interface IamSignOutRpc {
	signOut(input: SignOutInput): Promise<SignOutResult>
}
