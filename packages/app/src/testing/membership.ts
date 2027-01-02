// The test kit's stand-in for IAM's membership transport, which every kit boots with unless a test passes its own. It
// answers a member directory (`ctx.members.list()` and `get()`) and who lost access from the kit's callers, as IAM answers it from its
// grants, and the writes under IAM's rules for the caller's grants: the delegation grant, `members.manage`,
// `assignableBy`, the role's actions, a link mount's `issuedBy`, the last creator and IAM's input bounds; and its answers
// to an invitation: the open one again, a resend's new lifetime, an organization's mailbox refused for an external role.
// It records each write it allowed. A role it assigns or revokes is live, as in IAM: the directory, the stand-in's own
// checks and the kit's next token of that principal read it.

import {
	type AgentScope,
	API_KEY_PREFIX,
	appEnvironmentId,
	type AppMemberItem,
	type AssignMemberInput,
	type AssignMemberResult,
	type ContractArtifact,
	type CreateScopeInput,
	type CreateScopeResult,
	DELEGATION_GRANT_TTL_SECONDS,
	directoryLookups,
	type EndpointDelegation,
	endpointDelegation,
	type FindMemberInput,
	type FindMemberResult,
	type IamMemberChangesRpc,
	type IamMembershipRpc,
	iamMessageTemplate,
	type IamSignOutRpc,
	type InvitationAcceptance,
	type InvitationOptions,
	invitationOptionsProblem,
	invitedAddress,
	type IssueLinkInput,
	type IssueLinkResult,
	type ListAppMembersInput,
	type ListAppMembersResult,
	type ListMembersInput,
	type ListMembersResult,
	type Locale,
	mailLocale,
	matchAction,
	MAX_APP_MEMBERS_PAGE,
	MAX_LINK_CHAIN_LENGTH,
	MAX_MEMBER_CHANGES_PAGE,
	MAX_MEMBERSHIP_SCOPE_PART_LENGTH,
	MAX_SIGN_OUTS_PER_HOUR,
	type MemberAccess,
	type MemberChangesInput,
	type MemberChangesResult,
	type MemberItem,
	type MembershipCaller,
	type MembershipFailure,
	membershipScopeProblem,
	type MemberTarget,
	normalizeEmailIdentity,
	type PermissionEntry,
	permits,
	type RenderedMessage,
	type RequestDelegationInput,
	type RequestDelegationResult,
	type RevokeLinkInput,
	type RevokeLinkResult,
	type RevokeMemberInput,
	type RevokeMemberResult,
	type Scope,
	SIGN_OUT_REQUEST_TTL_SECONDS,
	type SignOutInput,
	type SignOutRefusal,
	type SignOutResult,
} from '@fabrika/auth-core'
import { MAX_EMAIL_SUBJECT_LENGTH } from '@fabrika/email'
import { type LabelledTestCaller, relationEntries, signedPermissions, type TestCaller, type TestScope } from './caller'

/** A role a test caller holds in one scope value, or globally (`null`). */
export interface TestMembership {
	readonly role: string
	readonly scope: TestScope | null
}

export interface DirectoryCallers {
	/**
	 * The caller a membership request's credential (its token or `px_` key) belongs to, as IAM verifies it for `app`:
	 * none for a credential of another application or an expired token.
	 */
	byCredential(app: string, credential: string): TestCaller | undefined
	/** The job a link operation's credential (its workload key or token) belongs to, as IAM resolves it for `app`. */
	jobByCredential(app: string, credential: string): KitJobCaller | undefined
	/** What an agent's token holds its person to (ADR-0090): none for any other credential. */
	agentOf(app: string, credential: string): AgentHold | undefined
	/** Every caller with its role grants. */
	all(): readonly { readonly caller: TestCaller; readonly memberships: readonly TestMembership[] }[]
}

/**
 * A job's principal, as IAM holds it to its declaration: its actions app-wide, the one link mount it issues, the sign-outs
 * it finishes, and whether it reads who lost access.
 */
export interface KitJobCaller {
	readonly id: string
	readonly actions: readonly string[]
	readonly issues: string | null
	/** Whether it declares `signsOut: 'finish'` (ADR-0104 §6). */
	readonly finishesSignOuts: boolean
	readonly memberChanges: boolean
}

/** A job's workload key (`expiresAt: null`) or a token the kit signed for it. */
export interface JobCredential {
	readonly job: KitJobCaller
	readonly expiresAt: number | null
}

/** A write `kitMembership` allowed, by the principal that asked; the credential and the delegation grant are left out. */
export type AskedWrite =
	| { readonly operation: 'createScope'; readonly principalId: string; readonly scope: Scope; readonly role: string }
	| {
		readonly operation: 'assignMember'
		readonly principalId: string
		readonly scope: Scope
		readonly role: string
		readonly member: MemberTarget
		/** The invitation it answered for an address; `null` for an existing principal. */
		readonly invitationId: string | null
	}
	| { readonly operation: 'revokeMember'; readonly principalId: string; readonly scope: Scope; readonly member: RevokeMemberInput['member'] }
	| { readonly operation: 'issueLink'; readonly principalId: string; readonly id: string; readonly mount: string; readonly chain: readonly Scope[] }
	| { readonly operation: 'revokeLink'; readonly principalId: string; readonly id: string }
	| {
		readonly operation: 'signOut'
		/** The person who asked, also when a job finished the request. */
		readonly principalId: string
		/** Whose sessions ended. */
		readonly member: string
		readonly id: string
		readonly via: 'procedure' | 'job'
	}

/** The browser sessions the kit's IAM holds, which a sign-out ends (ADR-0104 §6). */
export interface KitSessions {
	/** Whether the session `caller` signed in with still lives. */
	live(caller: TestCaller): boolean
	/** Ends every session of the person and every grant of an agent that works for them. Their keys stay. */
	end(principalId: string): void
}

const NO_SESSIONS: KitSessions = { live: () => true, end: () => undefined }

/** Faults of the kit's IAM when an application signs a person out: an outage a job makes up for (ADR-0104 §6). */
export interface TestSignOuts {
	/** Every following sign-out reaches no IAM and ends nothing. */
	unreachable(): void
	/** The next `count` sign-outs are carried out, and their answers are lost. */
	loseAnswers(count: number): void
	/** IAM answers again. */
	heal(): void
}

/** An invitation its addressee accepted: the role it gave, in its scope, to the invited address. */
export interface AcceptedInvitation {
	readonly scope: Scope
	readonly role: string
	readonly email: string
}

export interface KitMembership {
	readonly rpc: IamMembershipRpc & IamSignOutRpc & IamMemberChangesRpc
	/** The faults of `rpc.signOut`. */
	readonly signOuts: TestSignOuts
	/** Every write it allowed, in order. */
	readonly asked: readonly AskedWrite[]
	/** The permissions IAM signs for `caller` now: the test's grants, with the roles this stand-in assigned or revoked. */
	permsOf(caller: TestCaller): readonly PermissionEntry[]
	/** The same before a terminal narrows them: what IAM resolves for the person's agent (ADR-0090), at no terminal. */
	ownPermsOf(caller: TestCaller): readonly PermissionEntry[]
	/**
	 * Closes the open invitation `invitationId` as accepted, as IAM's onboarding does, and answers what it gives. With
	 * `recipient`, that person holds the role from now on; without one the kit makes the new person who holds it. As IAM,
	 * it refuses an external recipient of a role not declared external (`not_eligible`) and an invitation whose inviter
	 * could no longer give the role (`not_allowed`), and then leaves the invitation open.
	 */
	accept(invitationId: string, recipient?: TestCaller): AcceptedInvitation
	/** An open invitation of `role` in `scope` to `email`, as an earlier request opened it; answers its id. */
	seedInvitation(scope: Scope, role: string, email: string): string
	/** A share link of `mount` bound to `chain`, as `issuer` issued it in an earlier request; answers its id. */
	seedLink(issuer: string, mount: string, chain: readonly Scope[]): string
	/** The link a key it issued is bound to, as IAM resolves a link key; `undefined` for any other key and a revoked link. */
	linkOfKey(key: string): IssuedLinkKey | undefined
	/** The roles `caller` holds now: the test's grants, with the ones this stand-in assigned or revoked. */
	membershipsOf(caller: TestCaller): readonly TestMembership[]
	/** Whether an administrator disabled `caller`, in the test's options or by `setDisabled`. */
	isDisabled(caller: TestCaller): boolean
	/** An administrator disables or enables `caller`, as IAM's console and its SCIM do. */
	setDisabled(caller: TestCaller, disabled: boolean): void
	/** `caller` loses every grant it holds at the application. */
	revokeAll(caller: TestCaller): void
	/** `caller` is erased: IAM knows it no more, and nothing of it but that. */
	erase(caller: TestCaller): void
	/** Whether `erase` erased `caller`. */
	isErased(caller: TestCaller): boolean
	/** Every invitation it opened, the seeded ones included, in the order they were first opened. */
	invitations(): readonly SentInvitation[]
	/**
	 * The e-mail IAM would have sent for its invitation `invitationId` at its latest send, with `actionUrl` as its link:
	 * the application's `mail` template of the e-mail's language, else IAM's own wording; `undefined` for any other id.
	 * `appUrl` is the application's address IAM builds `{{appUrl}}` from (its registered return origin, with a trailing
	 * slash); without one, a template that names `{{appUrl}}` is IAM's wording, as IAM sends it then.
	 */
	invitationMail(invitationId: string, actionUrl: string, appUrl?: string | null): RenderedMessage | undefined
}

/** A share link the stand-in issued, as its key resolves. */
export interface IssuedLinkKey {
	readonly id: string
	readonly mount: string
	readonly chain: readonly Scope[]
}

/** The invitation e-mail IAM would have sent: to whom, for which role in which scope, and where it stands now. */
export interface SentInvitation {
	readonly id: string
	readonly email: string
	readonly role: string
	readonly scope: Scope
	readonly expiresAt: number
	/** When it was last sent, in seconds: when it was opened, or its latest resend. */
	readonly sentAt: number
	readonly status: 'open' | 'accepted' | 'cancelled' | 'expired'
	/** The invited person's language, as the invitation (or its latest resend) named it; absent when it named none. */
	readonly locale?: Locale
	/**
	 * The language its e-mail was written in at its latest send, as IAM chooses it: the invitation's, else the one the
	 * mailbox's person keeps from an earlier accepted invitation that named one, else the application's, else `en`.
	 */
	readonly mailLocale: Locale
}

/**
 * The addresses the organization names, as IAM's configuration does (its human e-mails, its e-mail domains): IAM never
 * invites one to an external role (`internal_mailbox`).
 */
export interface OrganizationMailboxes {
	readonly emails: readonly string[]
	readonly domains: readonly string[]
}

const NO_ORGANIZATION: OrganizationMailboxes = { emails: [], domains: [] }

/** An invitation's label or message as IAM stores it: an empty one is none. */
const nonEmpty = (value: string | undefined): string | null => (value === undefined || value === '' ? null : value)

/** An invitation the stand-in opened, open until it is cancelled, accepted or its lifetime ends. */
interface KitInvitation {
	readonly id: string
	readonly scope: Scope
	readonly role: string
	readonly email: string
	readonly expiresAt: number
	readonly sentAt: number
	readonly closed: 'cancelled' | 'accepted' | null
	/** The principal that opened it, whose authority IAM checks again at acceptance; `null` for a seeded one. */
	readonly inviter: string | null
	readonly locale: Locale | null
	/** The label of the member who sent it last, as its e-mail names them; empty for a seeded one never resent. */
	readonly inviterLabel: string
	readonly companyLabel: string | null
	readonly message: string | null
	/** What its latest send knew, as IAM decides it when it sends: the e-mail's language and how the addressee accepts. */
	readonly mailLocale: Locale
	readonly acceptance: InvitationAcceptance
}

/** A share link the stand-in issued; a revoked one is still found, so a repeated revoke answers the same. */
interface KitLink {
	readonly id: string
	readonly issuer: string
	readonly mount: string
	readonly chain: readonly Scope[]
	/** The key it answered the issuer; `null` for a seeded link, which no one holds. */
	readonly key: string | null
	readonly revoked: boolean
}

/** A token the kit's IAM signed, for the caller it was minted for, until its `exp`. */
export interface MintedToken {
	readonly caller: TestCaller
	readonly expiresAt: number
	/** The person's token an agent's grant was exchanged for (ADR-0090). */
	readonly agent?: AgentHold
}

/** An agent's token: its signed entries, which IAM holds a membership request to, and its grant's scope mode. */
export interface AgentHold {
	readonly entries: readonly PermissionEntry[]
	readonly mode: AgentScope['mode']
}

/**
 * The kit's callers as IAM resolves a membership request's credential for `app`: a `px_` key the kit issued, or a token
 * it signed that has not expired; nothing for another application.
 */
export function credentialCallers(
	app: string,
	keys: ReadonlyMap<string, TestCaller>,
	tokens: ReadonlyMap<string, MintedToken>,
	memberships: () => ReturnType<DirectoryCallers['all']>,
	jobs: ReadonlyMap<string, JobCredential> = new Map(),
): DirectoryCallers {
	return {
		byCredential(audience, credential) {
			if (audience !== app) return undefined
			const minted = tokens.get(credential)
			if (minted === undefined) return keys.get(credential)
			return minted.expiresAt > now() ? minted.caller : undefined
		},
		jobByCredential(audience, credential) {
			const held = audience === app ? jobs.get(credential) : undefined
			return held !== undefined && (held.expiresAt === null || held.expiresAt > now()) ? held.job : undefined
		},
		agentOf(audience, credential) {
			const minted = audience === app ? tokens.get(credential) : undefined
			return minted !== undefined && minted.expiresAt > now() ? minted.agent : undefined
		},
		all: memberships,
	}
}

const NOT_ALLOWED: MembershipFailure = { ok: false, reason: 'not_allowed' }
const NOT_FOUND: MembershipFailure = { ok: false, reason: 'not_found' }
const INVALID_DELEGATION: MembershipFailure = { ok: false, reason: 'invalid_delegation' }
const DAY_SECONDS = 24 * 60 * 60
const INVITATION_TTL_SECONDS = 7 * DAY_SECONDS

function invalid(message: string): MembershipFailure {
	return { ok: false, reason: 'invalid_request', message }
}

const randomId = (): string => crypto.randomUUID().replaceAll('-', '')
const now = (): number => Math.floor(Date.now() / 1000)

/**
 * The caller of a membership operation, as IAM resolves it: another application's connector calls none, a link holder
 * is never a member caller, `userOnly` refuses a script, which creates no scope and manages no member, and `writes`
 * refuses an agent's token under a `read` grant (ADR-0090).
 */
function memberCaller(
	callers: DirectoryCallers,
	input: MembershipCaller,
	operation: { readonly userOnly: boolean; readonly writes: boolean },
): LabelledTestCaller | MembershipFailure {
	if (input.credential === null) return { ok: false, reason: 'missing_token' }
	const caller = callers.byCredential(input.app, input.credential)
	if (caller === undefined || caller.kind === 'app') return { ok: false, reason: 'invalid_token' }
	if (caller.disabled) return { ok: false, reason: 'disabled' }
	if (caller.kind === 'link' || (operation.userOnly && caller.kind !== 'human')) return NOT_ALLOWED
	if (operation.writes && callers.agentOf(input.app, input.credential)?.mode === 'read') return NOT_ALLOWED
	return caller
}

const READS = { userOnly: false, writes: false } as const
const WRITES = { userOnly: true, writes: true } as const

const isFailure = (outcome: LabelledTestCaller | MembershipFailure): outcome is MembershipFailure => 'ok' in outcome

/** Who asks for a link operation: a member caller (`issues: null`), or a job and the mount it issues. */
interface LinkCaller {
	readonly id: string
	readonly perms: readonly PermissionEntry[]
	readonly issues: string | null
	/** An agent's token (ADR-0090), which revokes its person's link only where it could issue one. */
	readonly agent: boolean
}

function dimensionOf(artifact: ContractArtifact, type: string) {
	return Object.hasOwn(artifact.dimensions, type) ? artifact.dimensions[type] : undefined
}

/** The membership roles held in exactly `scope`, as IAM counts a member of its dimension. */
function rolesIn(artifact: ContractArtifact, memberships: readonly TestMembership[], scope: Scope): string[] {
	return memberships
		.filter((held) => held.scope !== null && sameScope(held.scope, scope) && artifact.roles[held.role]?.member?.scope === scope.type)
		.map(({ role }) => role)
}

function membershipsOf(callers: DirectoryCallers, principalId: string): readonly TestMembership[] {
	return callers.all().find(({ caller }) => caller.id === principalId)?.memberships ?? []
}

type PermsOf = (caller: TestCaller) => readonly PermissionEntry[]

function listMembers(artifact: ContractArtifact, callers: DirectoryCallers, permsOf: PermsOf, input: ListMembersInput): ListMembersResult {
	const caller = memberCaller(callers, input, READS)
	if (isFailure(caller)) return caller
	const perms = [...permsOf(caller)]
	const problem = membershipScopeProblem(input.scope)
	if (problem !== null) return invalid(problem)
	const dimension = dimensionOf(artifact, input.scope.type)
	if (dimension?.members === null || dimension?.members === undefined) {
		return invalid(`scope '${input.scope.type}' declares no members`)
	}
	if (!permits(perms, dimension.members.list, input.scope)) return NOT_ALLOWED
	const manager = permits(perms, dimension.members.manage, input.scope)
	const members: MemberItem[] = []
	for (const { caller: member, memberships } of callers.all()) {
		const roles = rolesIn(artifact, memberships, input.scope)
		if (roles.length === 0) continue
		members.push({
			principalId: member.id,
			label: manager || dimension.directory === 'labels' ? member.label : null,
			email: manager ? member.email : null,
			lastSignInAt: manager ? member.lastSignInAt : null,
			roles,
			disabled: member.disabled,
			affiliation: member.affiliation,
		})
	}
	return { ok: true, members, invitations: [] }
}

/**
 * The application's own people, as IAM answers them: every caller holding a role of the contract, a membership role
 * only in a value of its dimension, paged by id; labels under `directory: 'labels'` or to the application's
 * `members.manage` held globally, which alone sees addresses and last sign-ins.
 */
function listAppMembers(artifact: ContractArtifact, callers: DirectoryCallers, permsOf: PermsOf, input: ListAppMembersInput): ListAppMembersResult {
	const caller = memberCaller(callers, input, READS)
	if (isFailure(caller)) return caller
	const perms = [...permsOf(caller)]
	const people = artifact.members
	if (people === undefined) return invalid('the application declares no members')
	if (!permits(perms, people.list)) return NOT_ALLOWED
	const limit = input.limit ?? MAX_APP_MEMBERS_PAGE
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_APP_MEMBERS_PAGE) return invalid(`a page holds 1 to ${MAX_APP_MEMBERS_PAGE} members`)
	const manager = permits(perms, people.manage)
	const members: AppMemberItem[] = []
	for (const { caller: member, memberships } of callers.all()) {
		const roles = memberships.filter(({ role, scope }) => {
			const declared = Object.hasOwn(artifact.roles, role) ? artifact.roles[role] : undefined
			return declared !== undefined && (declared.member === null || declared.member.scope === scope?.type)
		})
		if (roles.length === 0 || member.kind === 'link' || (input.after !== undefined && member.id <= input.after)) continue
		members.push({
			principalId: member.id,
			label: manager || artifact.directory === 'labels' ? member.label : null,
			email: manager ? member.email : null,
			lastSignInAt: manager ? member.lastSignInAt : null,
			roles: roles.map(({ role, scope }) => ({ role, scope: scope === null ? null : { type: scope.type, value: scope.value } })),
			disabled: member.disabled,
			affiliation: member.affiliation,
		})
	}
	members.sort((a, b) => (a.principalId < b.principalId ? -1 : a.principalId > b.principalId ? 1 : 0))
	const page = members.slice(0, limit)
	return { ok: true, members: page, next: members.length > limit ? (page.at(-1)?.principalId ?? null) : null }
}

function findMember(artifact: ContractArtifact, callers: DirectoryCallers, permsOf: PermsOf, input: FindMemberInput): FindMemberResult {
	const caller = memberCaller(callers, input, READS)
	if (isFailure(caller)) return caller
	const perms = [...permsOf(caller)]
	const problem = membershipScopeProblem(input.scope)
	if (problem !== null) return invalid(problem)
	const dimension = dimensionOf(artifact, input.scope.type)
	if (dimension?.members === null || dimension?.members === undefined) {
		return invalid(`scope '${input.scope.type}' declares no members`)
	}
	// As IAM: one of the dimension's lookup actions, held on the directory's value itself.
	if (!directoryLookups(artifact, input.scope.type).includes(input.action) || !permits(perms, input.action, input.scope)) {
		return NOT_ALLOWED
	}
	if (input.principalId === '' || input.principalId.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH) return { ok: true, member: null }
	const found = callers.all().find(({ caller: member, memberships }) =>
		member.id === input.principalId && rolesIn(artifact, memberships, input.scope).length > 0
	)
	if (found === undefined) return { ok: true, member: null }
	const manager = permits(perms, dimension.members.manage, input.scope)
	return {
		ok: true,
		member: {
			principalId: found.caller.id,
			label: manager || dimension.directory === 'labels' ? found.caller.label : null,
			disabled: found.caller.disabled,
			affiliation: found.caller.affiliation,
		},
	}
}

/**
 * The membership roles held after the stand-in's own scope creations, assignments and revocations, over the roles the
 * test gave its callers: what IAM reads live for the assigner's roles, what a revoke removes, whether a value keeps a
 * creator, the directory, and the permissions of a principal's next token.
 */
function membershipChanges(artifact: ContractArtifact, callers: DirectoryCallers) {
	const key = (principalId: string, role: string, scope: Scope) => JSON.stringify([principalId, role, scope.type, scope.value])
	const added = new Map<string, { readonly principalId: string; readonly role: string; readonly scope: Scope }>()
	const removed = new Set<string>()
	const touched = new Set<string>()
	/** Whose given grants are all gone, a global role's and a single action's included; what the stand-in assigns later counts. */
	const stripped = new Set<string>()
	/** When each principal's access last changed (unix seconds): it only grows, so two changes in one second differ, as they mostly do in IAM. */
	const changedAt = new Map<string, number>()
	const mark = (principalId: string): void => {
		changedAt.set(principalId, Math.max(now(), (changedAt.get(principalId) ?? 0) + 1))
	}
	const rolesOf = (principalId: string, scope: Scope): string[] => {
		const held = [
			...(stripped.has(principalId) ? [] : rolesIn(artifact, membershipsOf(callers, principalId), scope)),
			...[...added.values()].filter((grant) => grant.principalId === principalId && sameScope(grant.scope, scope)).map((grant) => grant.role),
		]
		return [...new Set(held)].filter((role) => !removed.has(key(principalId, role, scope)))
	}
	/** Every role `principalId` holds now: the test's grants it was not revoked, and the ones the stand-in assigned. */
	const heldBy = (principalId: string, given: readonly TestMembership[]): readonly TestMembership[] => {
		if (!touched.has(principalId)) return given
		const kept = stripped.has(principalId)
			? []
			: given.filter((held) => held.scope === null || !removed.has(key(principalId, held.role, held.scope)))
		const gained = [...added.entries()].filter(([entry, grant]) =>
			grant.principalId === principalId && !removed.has(entry)
			&& !kept.some((held) => held.role === grant.role && held.scope !== null && sameScope(held.scope, grant.scope))
		).map(([, grant]) => ({ role: grant.role, scope: grant.scope }))
		return [...kept, ...gained]
	}
	const principals = () => [...new Set([...callers.all().map(({ caller }) => caller.id), ...[...added.values()].map((grant) => grant.principalId)])]
	return {
		rolesOf,
		heldBy,
		touched: (principalId: string): boolean => touched.has(principalId),
		stripped: (principalId: string): boolean => stripped.has(principalId),
		changedAt: (principalId: string): number | null => changedAt.get(principalId) ?? null,
		mark,
		othersHold: (principalId: string, role: string, scope: Scope): boolean =>
			principals().some((other) => other !== principalId && rolesOf(other, scope).includes(role)),
		assign(principalId: string, role: string, scope: Scope): void {
			mark(principalId)
			touched.add(principalId)
			removed.delete(key(principalId, role, scope))
			added.set(key(principalId, role, scope), { principalId, role, scope })
		},
		revoke(principalId: string, role: string, scope: Scope): void {
			mark(principalId)
			touched.add(principalId)
			removed.add(key(principalId, role, scope))
		},
		revokeAll(principalId: string): void {
			mark(principalId)
			touched.add(principalId)
			stripped.add(principalId)
			for (const [entry, grant] of added) {
				if (grant.principalId === principalId) added.delete(entry)
			}
		},
	}
}

/** The permissions a role grants in `scope`, its relations' included, as IAM resolves a membership. */
function roleEntries(artifact: ContractArtifact, held: TestMembership): PermissionEntry[] {
	const scope = held.scope === null ? null : { type: held.scope.type, value: held.scope.value }
	const role = artifact.roles[held.role]
	const entries: PermissionEntry[] = (role?.grants ?? []).map((action) => ({ action, scope, source: 'grant' }))
	return role === undefined || role.external === true ? entries : [...entries, ...relationEntries(role.via, scope)]
}

const samePermission = (left: PermissionEntry, right: PermissionEntry): boolean =>
	left.action === right.action && left.source === right.source
	&& (left.scope === null ? right.scope === null : right.scope !== null && sameScope(left.scope, right.scope))

const sameScope = (left: Scope, right: Scope): boolean => left.type === right.type && left.value === right.value

interface DelegationGrant {
	readonly principalId: string
	readonly endpoint: string
	readonly requestId: string
	readonly purpose: EndpointDelegation
	/** The dimension the endpoint creates a value of or manages the members of. */
	readonly dimension: string
	readonly action: string
	readonly expiresAt: number
}

/** The environment the kit's IAM knows the application under: its id is `<app>@test`. */
export const TEST_ENVIRONMENT = 'test'

/**
 * The directory of the kit's callers, and every write checked against the caller's grants as IAM checks it.
 * `organization` names the mailboxes IAM's configuration would; by default none. `sessions` are the ones a sign-out ends.
 */
export function kitMembership(
	artifact: ContractArtifact,
	callers: DirectoryCallers,
	organization = NO_ORGANIZATION,
	sessions = NO_SESSIONS,
): KitMembership {
	const asked: AskedWrite[] = []
	const grants = new Map<string, DelegationGrant>()
	const changes = membershipChanges(artifact, callers)
	const invitations = new Map<string, KitInvitation>()
	const links = new Map<string, KitLink>()
	/** The language each mailbox's person keeps, as IAM keeps `principals.locale`: from an accepted invitation that named one. */
	const personLocales = new Map<string, Locale>()
	/** Whom an administrator disabled or enabled again after the test made it. */
	const disabled = new Map<string, boolean>()
	const erased = new Set<string>()
	/** `caller` as IAM holds it now. */
	const current = (caller: TestCaller): TestCaller => {
		const changed = disabled.get(caller.id)
		return changed === undefined || changed === caller.disabled ? caller : Object.freeze({ ...caller, disabled: changed })
	}
	const live: DirectoryCallers = {
		byCredential: (app, credential) => {
			const caller = callers.byCredential(app, credential)
			return caller === undefined || erased.has(caller.id) ? undefined : current(caller)
		},
		jobByCredential: (app, credential) => callers.jobByCredential(app, credential),
		agentOf: (app, credential) => callers.agentOf(app, credential),
		all: () =>
			callers.all().filter(({ caller }) => !erased.has(caller.id)).map(({ caller, memberships }) => ({
				caller: current(caller),
				memberships: changes.heldBy(caller.id, memberships),
			})),
	}

	/**
	 * What IAM signs for `caller` now, and resolves its membership requests against: its own permissions, narrowed on a
	 * terminal (`signedPermissions`).
	 */
	const permsOf = (caller: TestCaller): readonly PermissionEntry[] => signedPermissions(caller, ownPermsOf(caller))

	/**
	 * What IAM holds a membership request to: the caller's live permissions, and for an agent's token (ADR-0090) only
	 * its own entries that the person still holds.
	 */
	const heldPermsOf = (caller: TestCaller, input: MembershipCaller): readonly PermissionEntry[] => {
		const agent = input.credential === null ? undefined : callers.agentOf(input.app, input.credential)
		if (agent === undefined) return permsOf(caller)
		// An agent's token carries no terminal, so IAM holds it to the person's own permissions, not a terminal's ceiling.
		const own = ownPermsOf(caller)
		return agent.entries.filter((entry) => permits([...own], entry.action, entry.scope ?? undefined))
	}

	/** The test's permissions of `caller`, less one entry for each action of a role it lost, plus those of each role it gained. */
	const ownPermsOf = (caller: TestCaller): readonly PermissionEntry[] => {
		if (!changes.touched(caller.id)) return caller.perms
		const given = changes.stripped(caller.id) ? [] : membershipsOf(callers, caller.id)
		const held = changes.heldBy(caller.id, given)
		const sameMembership = (left: TestMembership) => (right: TestMembership) =>
			left.role === right.role && (left.scope === null ? right.scope === null : right.scope !== null && sameScope(left.scope, right.scope))
		const perms = changes.stripped(caller.id) ? [] : [...caller.perms]
		for (const lost of given.filter((membership) => !held.some(sameMembership(membership)))) {
			for (const entry of roleEntries(artifact, lost)) {
				const at = perms.findIndex((candidate) => samePermission(candidate, entry))
				if (at >= 0) perms.splice(at, 1)
			}
		}
		const gained = held.filter((membership) => !given.some(sameMembership(membership)))
		return Object.freeze([...perms, ...gained.flatMap((membership) => roleEntries(artifact, membership))])
	}

	const organizationMailbox = (email: string): boolean => {
		const domain = email.slice(email.lastIndexOf('@') + 1)
		return organization.emails.some((named) => normalizeEmailIdentity(named) === email)
			|| organization.domains.some((named) => named.toLowerCase() === domain)
	}

	/** The open invitation of `role` in `scope` to `email`; as IAM, an expired one is closed first and never answered. */
	const openInvitation = (scope: Scope, role: string, email: string): KitInvitation | undefined =>
		[...invitations.values()].find((invitation) =>
			invitation.closed === null && invitation.expiresAt > now() && sameScope(invitation.scope, scope) && invitation.role === role
			&& invitation.email === email
		)

	/**
	 * What IAM decides when it sends an invitation to `email` of `role`: the e-mail's language (the invitation's, else the
	 * mailbox person's, else the application's) and how its addressee accepts. A role declared external creates the
	 * person of a mailbox nobody holds; a mailbox a person of the kit holds signs in; any other has no account to accept with.
	 */
	const sendFacts = (email: string, role: string, locale: Locale | null): Pick<KitInvitation, 'mailLocale' | 'acceptance'> => {
		const held = callers.all().some(({ caller }) => caller.kind === 'human' && caller.email === email)
		const creates = !held && artifact.roles[role]?.external === true && !organizationMailbox(email)
		return {
			mailLocale: mailLocale({ person: locale ?? personLocales.get(email) ?? null, app: artifact.locale ?? null }),
			acceptance: creates ? 'create' : held ? 'sign_in' : 'no_account',
		}
	}

	const openNew = (scope: Scope, role: string, email: string, inviter: TestCaller | null, options: InvitationOptions = {}): KitInvitation => {
		const sentAt = now()
		const locale = options.locale ?? null
		const invitation = {
			id: `invitation-${randomId()}`,
			scope,
			role,
			email,
			expiresAt: sentAt + INVITATION_TTL_SECONDS,
			sentAt,
			closed: null,
			inviter: inviter?.id ?? null,
			locale,
			inviterLabel: inviter?.label ?? '',
			companyLabel: nonEmpty(options.label),
			message: nonEmpty(options.message),
			...sendFacts(email, role, locale),
		}
		invitations.set(invitation.id, invitation)
		return invitation
	}

	/**
	 * As IAM, a resend that names a language, a label or a message replaces the stored one; one that names none keeps it.
	 * Its e-mail names the member who sent it again, as IAM's names its caller.
	 */
	const resent = (invitation: KitInvitation, sender: TestCaller, options: InvitationOptions): KitInvitation => {
		const sentAt = now()
		const locale = options.locale ?? invitation.locale
		return {
			...invitation,
			expiresAt: sentAt + INVITATION_TTL_SECONDS,
			sentAt,
			locale,
			inviterLabel: sender.label ?? '',
			companyLabel: nonEmpty(options.label) ?? invitation.companyLabel,
			message: nonEmpty(options.message) ?? invitation.message,
			...sendFacts(invitation.email, invitation.role, locale),
		}
	}

	/** Spends the request's grant before its binding is compared, as IAM does, so each attempt is single use. */
	const spend = (caller: TestCaller, input: { delegation: string; requestId: string }, purpose: EndpointDelegation, dimension: string) => {
		const grant = grants.get(input.delegation)
		grants.delete(input.delegation)
		if (
			grant === undefined || grant.expiresAt <= now() || grant.principalId !== caller.id || grant.requestId !== input.requestId
			|| grant.purpose !== purpose || grant.dimension !== dimension
		) {
			return INVALID_DELEGATION
		}
		return grant
	}

	/** `members.manage` of the scope's dimension, held there: a value is checked as itself, flat. */
	const manageProblem = (held: readonly PermissionEntry[], scope: Scope): MembershipFailure | null => {
		const members = dimensionOf(artifact, scope.type)?.members
		if (members === null || members === undefined) return invalid(`scope '${scope.type}' declares no members`)
		return permits([...held], members.manage, scope) ? null : NOT_ALLOWED
	}

	/** As IAM (ADR-0051): an external principal holds only a role the contract declares external. */
	const externalProblem = (principal: TestCaller, role: string): MembershipFailure | null => {
		if (principal.affiliation !== 'external' || artifact.roles[role]?.external === true) return null
		return invalid(`an external principal holds only a role its application declares external, and '${role}' is not one`)
	}

	/**
	 * Could `caller` give `role` in `scope`: it holds an assigning role — there, or an application-wide role globally —
	 * and every action the role grants there, through a relation included, by a plain grant (`permits` reads no `~`
	 * entry).
	 */
	const roleProblem = (caller: TestCaller, authority: readonly PermissionEntry[], scope: Scope, role: string): MembershipFailure | null => {
		const declared = Object.hasOwn(artifact.roles, role) ? artifact.roles[role] : undefined
		if (declared?.member === null || declared?.member === undefined || declared.member.scope !== scope.type) {
			return invalid(`role '${role}' is not a membership role of scope '${scope.type}'`)
		}
		// IAM reads the assigner's live roles: its membership roles there after this stand-in's own changes, and the
		// application-wide roles the test gave it there or globally, which no membership write removes.
		const appWide = membershipsOf(callers, caller.id).filter((held) =>
			artifact.roles[held.role]?.member === null && (held.scope === null || sameScope(held.scope, scope))
		)
		const held = [...changes.rolesOf(caller.id, scope), ...appWide.map((grant) => grant.role)]
		if (!declared.member.assignableBy.some((assigner) => held.includes(assigner))) return NOT_ALLOWED
		const perms = [...authority]
		// An action held through a relation only is nothing the assigner could hold, and the role gives it to nobody without a row.
		const delegated = [...declared.grants, ...Object.values(declared.via ?? {}).flat()].filter((action) => !artifact.relationActions?.includes(action))
		return delegated.every((action) => permits(perms, action, scope)) ? null : NOT_ALLOWED
	}

	const requestDelegation = (input: RequestDelegationInput): RequestDelegationResult => {
		const caller = memberCaller(callers, input, WRITES)
		if (isFailure(caller)) return caller
		const row = artifact.endpoints.find((candidate) => candidate.id === input.endpoint)
		const purpose = row === undefined ? null : endpointDelegation(artifact, row)
		if (row?.requirement?.kind !== 'action' || purpose === null || row.requirement.access.form === 'app') {
			return invalid(`endpoint '${input.endpoint}' declares no membership operation`)
		}
		const { action, access } = row.requirement
		if (!heldPermsOf(caller, input).some((entry) => matchAction(entry.action, action))) return NOT_ALLOWED
		const grant = `grant_${randomId()}`
		const expiresAt = now() + DELEGATION_GRANT_TTL_SECONDS
		grants.set(grant, { principalId: caller.id, endpoint: row.id, requestId: input.requestId, purpose, dimension: access.dimension, action, expiresAt })
		return { ok: true, grant, expiresAt }
	}

	/** A value of a top-level dimension, for a holder of the creating endpoint's action as a global grant. */
	const createScope = (input: CreateScopeInput): CreateScopeResult => {
		const caller = memberCaller(callers, input, WRITES)
		if (isFailure(caller)) return caller
		const spent = spend(caller, input, 'creates', input.dimension)
		if ('ok' in spent) return spent
		const dimension = dimensionOf(artifact, input.dimension)
		if (dimension === undefined || dimension.creator === null || dimension.in !== null) {
			return invalid(`scope '${input.dimension}' is not created by IAM: it needs a creator role and no containing scope`)
		}
		if (!permits([...heldPermsOf(caller, input)], spent.action)) return NOT_ALLOWED
		const external = externalProblem(caller, dimension.creator)
		if (external !== null) return external
		const scope: Scope = { type: input.dimension, value: crypto.randomUUID() }
		changes.assign(caller.id, dimension.creator, scope)
		asked.push({ operation: 'createScope', principalId: caller.id, scope, role: dimension.creator })
		return { ok: true, scope, role: dimension.creator }
	}

	const assignMember = (input: AssignMemberInput): AssignMemberResult => {
		const caller = memberCaller(callers, input, WRITES)
		if (isFailure(caller)) return caller
		const spent = spend(caller, input, 'members', input.scope.type)
		if ('ok' in spent) return spent
		const scopeProblem = membershipScopeProblem(input.scope)
		if (scopeProblem !== null) return invalid(scopeProblem)
		const problem = manageProblem(heldPermsOf(caller, input), input.scope) ?? roleProblem(caller, heldPermsOf(caller, input), input.scope, input.role)
		if (problem !== null) return problem
		if ('principalId' in input.member) {
			if (input.invitation !== undefined) return invalid('a name, a label, a message, a locale and a resend go with an invitation by address')
			const { principalId } = input.member
			const target = callers.all().find(({ caller: candidate }) => candidate.id === principalId && candidate.kind === 'human')?.caller
			if (target === undefined) return NOT_FOUND
			const external = externalProblem(target, input.role)
			if (external !== null) return external
			changes.assign(principalId, input.role, input.scope)
			asked.push({ operation: 'assignMember', principalId: caller.id, scope: input.scope, role: input.role, member: input.member, invitationId: null })
			return { ok: true, assigned: { principalId, role: input.role } }
		}
		const email = invitedAddress(input.member.email)
		if (email === null) return invalid('the member email is not an address')
		const wording = invitationOptionsProblem(input.invitation ?? {})
		if (wording !== null) return invalid(wording)
		if (artifact.roles[input.role]?.external === true && organizationMailbox(email)) return { ok: false, reason: 'internal_mailbox' }
		// As IAM: a repeat answers the open invitation and sends nothing; a resend gives it a new link and 7 days.
		const open = openInvitation(input.scope, input.role, email)
		const invitation = open === undefined
			? openNew(input.scope, input.role, email, caller, input.invitation)
			: input.invitation?.resend === true
			? resent(open, caller, input.invitation)
			: open
		invitations.set(invitation.id, invitation)
		asked.push({
			operation: 'assignMember',
			principalId: caller.id,
			scope: input.scope,
			role: input.role,
			member: { email },
			invitationId: invitation.id,
		})
		return { ok: true, invited: { invitationId: invitation.id, role: invitation.role, expiresAt: invitation.expiresAt } }
	}

	/** An invitation this stand-in opened in `scope`, cancelled ones included: IAM knows no other, so any other id is `not_found`. */
	const invitationOf = (id: string, scope: Scope): KitInvitation | undefined => {
		const invitation = invitations.get(id)
		return invitation !== undefined && sameScope(invitation.scope, scope) ? invitation : undefined
	}

	const revokeMember = (input: RevokeMemberInput): RevokeMemberResult => {
		const caller = memberCaller(callers, input, WRITES)
		if (isFailure(caller)) return caller
		const spent = spend(caller, input, 'members', input.scope.type)
		if ('ok' in spent) return spent
		const scopeProblem = membershipScopeProblem(input.scope)
		if (scopeProblem !== null) return invalid(scopeProblem)
		const manage = manageProblem(heldPermsOf(caller, input), input.scope)
		if (manage !== null) return manage
		if ('invitationId' in input.member) {
			const invitation = invitationOf(input.member.invitationId, input.scope)
			if (invitation === undefined) return NOT_FOUND
			const problem = roleProblem(caller, heldPermsOf(caller, input), input.scope, invitation.role)
			if (problem !== null) return problem
			asked.push({ operation: 'revokeMember', principalId: caller.id, scope: input.scope, member: input.member })
			invitations.set(invitation.id, { ...invitation, closed: 'cancelled' })
			return { ok: true }
		}
		const only = input.member.role ?? null
		if (only !== null && artifact.roles[only]?.member?.scope !== input.scope.type) {
			return invalid(`role '${only}' is not a membership role of scope '${input.scope.type}'`)
		}
		const roles = changes.rolesOf(input.member.principalId, input.scope).filter((role) => only === null || role === only)
		for (const role of roles) {
			const problem = roleProblem(caller, heldPermsOf(caller, input), input.scope, role)
			if (problem !== null) return problem
		}
		asked.push({ operation: 'revokeMember', principalId: caller.id, scope: input.scope, member: input.member })
		// As IAM: every other role goes, and the creator role only while another principal still holds it there.
		const target = input.member.principalId
		const creator = dimensionOf(artifact, input.scope.type)?.creator ?? null
		const lastCreator = creator !== null && roles.includes(creator) && !changes.othersHold(target, creator, input.scope)
		for (const role of roles) {
			if (!lastCreator || role !== creator) changes.revoke(target, role, input.scope)
		}
		return lastCreator ? { ok: false, reason: 'last_creator' } : { ok: true }
	}

	/** Why `chain` is not the object of the mount's dimension followed by each value containing it, or `null`. */
	const chainProblem = (dimension: string, chain: readonly Scope[]): string | null => {
		if (chain.length === 0 || chain.length > MAX_LINK_CHAIN_LENGTH) return `a link chain names 1 to ${MAX_LINK_CHAIN_LENGTH} values`
		let expected: string | null = dimension
		for (const scope of chain) {
			const problem = membershipScopeProblem(scope)
			if (problem !== null) return problem
			if (scope.type !== expected) return `the link chain names '${scope.type}' where the schema contains '${expected ?? 'nothing'}'`
			expected = dimensionOf(artifact, scope.type)?.in ?? null
		}
		return expected === null ? null : `the link chain stops before '${expected}'`
	}

	/**
	 * The caller of a link operation, as IAM resolves it: a member caller, or a job that declares `issues`, which holds
	 * its declared actions app-wide.
	 */
	const linkCaller = (input: MembershipCaller): LinkCaller | MembershipFailure => {
		const job = input.credential === null ? undefined : callers.jobByCredential(input.app, input.credential)
		if (job !== undefined) {
			if (job.issues === null) return NOT_ALLOWED
			return { id: job.id, perms: job.actions.map((action) => ({ action, scope: null, source: 'grant' })), issues: job.issues, agent: false }
		}
		const caller = memberCaller(callers, input, { userOnly: false, writes: true })
		if (isFailure(caller)) return caller
		const agent = input.credential !== null && callers.agentOf(input.app, input.credential) !== undefined
		return { id: caller.id, perms: heldPermsOf(caller, input), issues: null, agent }
	}

	/**
	 * A share link, for a holder of the mount's `issuedBy` and of every action it grants on some value of the chain; a
	 * job issues only for the mount it declares.
	 */
	const issueLink = (input: IssueLinkInput): IssueLinkResult => {
		const caller = linkCaller(input)
		if ('ok' in caller) return caller
		if (caller.issues !== null && caller.issues !== input.mount) return NOT_ALLOWED
		const mount = Object.hasOwn(artifact.mounts, input.mount) ? artifact.mounts[input.mount] : undefined
		if (mount?.kind !== 'link') return invalid(`unknown link mount '${input.mount}'`)
		const problem = chainProblem(mount.dimension, input.chain)
		if (problem !== null) return invalid(problem)
		if (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > mount.maxDays) {
			return invalid(`a link of '${input.mount}' lives 1 to ${mount.maxDays} days`)
		}
		const perms = [...caller.perms]
		const heldOnChain = (action: string): boolean => input.chain.some((scope) => permits(perms, action, scope))
		if (!heldOnChain(mount.issuedBy) || !mount.grants.every(heldOnChain)) return NOT_ALLOWED
		const id = `link-${randomId()}`
		const key = `${API_KEY_PREFIX}link_${randomId()}`
		links.set(id, { id, issuer: caller.id, mount: input.mount, chain: input.chain, key, revoked: false })
		asked.push({ operation: 'issueLink', principalId: caller.id, id, mount: input.mount, chain: input.chain })
		return { ok: true, key, id, expiresAt: now() + input.days * DAY_SECONDS }
	}

	/**
	 * A link this stand-in issued, by its issuer or a holder of `members.manage` on a value of its chain; a job revokes
	 * only a link it issued, of the mount it declares.
	 */
	const revokeLink = (input: RevokeLinkInput): RevokeLinkResult => {
		const caller = linkCaller(input)
		if ('ok' in caller) return caller
		const link = links.get(input.id)
		if (link === undefined) return NOT_FOUND
		if (caller.issues !== null && (link.issuer !== caller.id || link.mount !== caller.issues)) return NOT_ALLOWED
		const manager = caller.issues === null && link.chain.some((scope) => {
			const members = dimensionOf(artifact, scope.type)?.members
			return members !== null && members !== undefined && permits([...caller.perms], members.manage, scope)
		})
		if (link.issuer !== caller.id && !manager) return NOT_ALLOWED
		if (link.issuer === caller.id && caller.agent) {
			// An agent's token reaches only its own entries: it revokes the person's link only where it could issue one (ADR-0090 §4).
			const mount = Object.hasOwn(artifact.mounts, link.mount) ? artifact.mounts[link.mount] : undefined
			if (mount?.kind !== 'link' || !link.chain.some((scope) => permits([...caller.perms], mount.issuedBy, scope))) return NOT_ALLOWED
		}
		links.set(link.id, { ...link, revoked: true })
		asked.push({ operation: 'revokeLink', principalId: caller.id, id: input.id })
		return { ok: true }
	}

	/**
	 * Every person of the application and where its access stands, as IAM answers the job that declares `memberChanges`: one
	 * that holds or held a grant, or signed in. It answers everyone whatever `since` asks, which IAM may too.
	 */
	const memberChanges = (input: MemberChangesInput): MemberChangesResult => {
		const job = input.credential === null ? undefined : callers.jobByCredential(input.app, input.credential)
		if (job === undefined) return { ok: false, reason: input.credential === null ? 'missing_token' : 'invalid_token' }
		if (!job.memberChanges) return NOT_ALLOWED
		const limit = input.limit ?? MAX_MEMBER_CHANGES_PAGE
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_CHANGES_PAGE) return invalid(`a page holds 1 to ${MAX_MEMBER_CHANGES_PAGE} people`)
		const asked = now()
		const people = new Map<string, MemberAccess>()
		for (const { caller, memberships } of callers.all()) {
			const changedAt = changes.changedAt(caller.id)
			if (caller.kind !== 'human' || (memberships.length === 0 && caller.perms.length === 0 && caller.lastSignInAt === null && changedAt === null)) {
				continue
			}
			const holds = changes.heldBy(caller.id, memberships).length > 0 || ownPermsOf(caller).length > 0
			const state = erased.has(caller.id) ? 'erased' : current(caller).disabled ? 'disabled' : holds ? 'active' : 'no_access'
			people.set(caller.id, { principalId: caller.id, state, changedAt })
		}
		const after = input.after ?? ''
		const rest = [...people.values()].filter(({ principalId }) => principalId > after).sort((a, b) => (a.principalId < b.principalId ? -1 : 1))
		const page = rest.slice(0, limit)
		return { ok: true, now: asked, changes: page, next: rest.length > limit ? (page.at(-1)?.principalId ?? null) : null }
	}

	const signedOut = new Map<
		string,
		{ readonly principalId: string; readonly requestedBy: string; readonly confirmedAt: number; readonly byJob: boolean }
	>()
	const members = artifact.members

	/** The people the kit signed in under `id`: two callers of one id are one person on two devices. */
	const personOf = (id: string) => live.all().filter(({ caller }) => caller.id === id && caller.kind === 'human')

	/**
	 * Who asks to sign somebody out, as IAM resolves it: a person in their own name on a browser session that still
	 * lives, or a job that finishes sign-outs, for the person its application names.
	 */
	const signOutRequester = (
		input: SignOutInput,
	): { readonly perms: readonly PermissionEntry[]; readonly via: 'procedure' | 'job' } | MembershipFailure => {
		const job = input.credential === null ? undefined : callers.jobByCredential(input.app, input.credential)
		if (job !== undefined) {
			if (!job.finishesSignOuts) return NOT_ALLOWED
			const active = personOf(input.requestedBy).filter(({ caller }) => !caller.disabled)
			return { perms: active.flatMap(({ caller }) => ownPermsOf(caller)), via: 'job' }
		}
		const caller = memberCaller(callers, input, WRITES)
		if (isFailure(caller)) return caller
		const agent = input.credential !== null && callers.agentOf(input.app, input.credential) !== undefined
		if (agent || caller.session === null || caller.terminal !== null || caller.id !== input.requestedBy) return NOT_ALLOWED
		return sessions.live(caller) ? { perms: permsOf(caller), via: 'procedure' } : { ok: false, reason: 'invalid_token' }
	}

	/** One request ends a person's sessions once; its repeat answers the first time (ADR-0104 §6). */
	const signOut = (input: SignOutInput): SignOutResult => {
		const named = [input.id, input.principalId, input.requestedBy]
		if (named.some((part) => part === '' || part.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH)) {
			return invalid('a sign-out names its request and its people')
		}
		if (!Number.isSafeInteger(input.requestedAt) || input.requestedAt < 0) return invalid('a sign-out names the unix second it was asked at')
		const requester = signOutRequester(input)
		if ('ok' in requester) return requester
		const refused = (reason: SignOutRefusal): SignOutResult => ({ ok: true, state: 'refused', reason })
		const settled = signedOut.get(input.id)
		if (settled !== undefined) {
			return settled.principalId === input.principalId && settled.requestedBy === input.requestedBy
				? { ok: true, state: 'confirmed', confirmedAt: settled.confirmedAt }
				: invalid('this request was made for another person')
		}
		const confirmedAt = now()
		if (requester.via === 'job' && confirmedAt - input.requestedAt > SIGN_OUT_REQUEST_TTL_SECONDS) return refused('expired')
		const byOther = input.requestedBy !== input.principalId
		if (byOther && (members?.signOut === undefined || !permits([...requester.perms], members.signOut))) return refused('not_allowed')
		if (
			personOf(input.requestedBy).length === 0
			|| (byOther || requester.perms.length === 0)
				&& !live.all().some(({ caller, memberships }) => caller.id === input.principalId && memberships.length > 0)
		) {
			return refused('not_a_member')
		}
		const byJob = requester.via === 'job'
		const earlier = [...signedOut.values()].filter(({ principalId }) => principalId === input.principalId)
		const since = Math.min(input.requestedAt, confirmedAt)
		const ended = byJob ? earlier.find((settled) => settled.confirmedAt >= since) : undefined
		if (ended !== undefined) return { ok: true, state: 'confirmed', confirmedAt: ended.confirmedAt }
		const recent = earlier.filter((settled) =>
			(settled.byJob || settled.requestedBy !== settled.principalId) && settled.confirmedAt > confirmedAt - 60 * 60
		)
		if ((byOther || byJob) && recent.length >= MAX_SIGN_OUTS_PER_HOUR) return { ok: true, state: 'pending' }
		signedOut.set(input.id, { principalId: input.principalId, requestedBy: input.requestedBy, confirmedAt, byJob })
		sessions.end(input.principalId)
		asked.push({ operation: 'signOut', principalId: input.requestedBy, member: input.principalId, id: input.id, via: requester.via })
		return { ok: true, state: 'confirmed', confirmedAt }
	}
	let signOutsUnreachable = false
	let lostSignOutAnswers = 0
	const signOuts: TestSignOuts = Object.freeze({
		unreachable: () => {
			signOutsUnreachable = true
		},
		loseAnswers: (count: number) => {
			lostSignOutAnswers = count
		},
		heal: () => {
			signOutsUnreachable = false
			lostSignOutAnswers = 0
		},
	})

	const rpc: IamMembershipRpc & IamSignOutRpc & IamMemberChangesRpc = {
		listMembers: (input) => Promise.resolve(listMembers(artifact, live, (caller) => heldPermsOf(caller, input), input)),
		listAppMembers: (input) => Promise.resolve(listAppMembers(artifact, live, (caller) => heldPermsOf(caller, input), input)),
		findMember: (input) => Promise.resolve(findMember(artifact, live, (caller) => heldPermsOf(caller, input), input)),
		requestDelegation: (input) => Promise.resolve(requestDelegation(input)),
		createScope: (input) => Promise.resolve(createScope(input)),
		assignMember: (input) => Promise.resolve(assignMember(input)),
		revokeMember: (input) => Promise.resolve(revokeMember(input)),
		issueLink: (input) => Promise.resolve(issueLink(input)),
		revokeLink: (input) => Promise.resolve(revokeLink(input)),
		memberChanges: (input) => Promise.resolve(memberChanges(input)),
		signOut(input) {
			if (signOutsUnreachable) return Promise.reject(new Error("the kit's IAM is unreachable"))
			const result = signOut(input)
			if (lostSignOutAnswers === 0) return Promise.resolve(result)
			lostSignOutAnswers -= 1
			return Promise.reject(new Error("the kit's IAM lost its answer"))
		},
	}
	const seedInvitation = (scope: Scope, role: string, email: string): string => {
		const address = invitedAddress(email)
		if (address === null) throw new Error(`a seeded invitation goes to an address, not '${email}'`)
		return (openInvitation(scope, role, address) ?? openNew(scope, role, address, null)).id
	}
	const seedLink = (issuer: string, mount: string, chain: readonly Scope[]): string => {
		const id = `link-${randomId()}`
		links.set(id, { id, issuer, mount, chain, key: null, revoked: false })
		return id
	}
	const linkOfKey = (key: string): IssuedLinkKey | undefined => {
		const link = [...links.values()].find((candidate) => candidate.key === key)
		return link === undefined || link.revoked ? undefined : { id: link.id, mount: link.mount, chain: link.chain }
	}
	const invitationsSent = (): readonly SentInvitation[] =>
		[...invitations.values()].map(({ id, email, role, scope, expiresAt, sentAt, closed, locale, mailLocale }) => ({
			id,
			email,
			role,
			scope,
			expiresAt,
			sentAt,
			status: closed ?? (expiresAt > now() ? 'open' : 'expired'),
			...(locale === null ? {} : { locale }),
			mailLocale,
		}))
	const invitationMail = (invitationId: string, actionUrl: string, appUrl: string | null = null): RenderedMessage | undefined => {
		const invitation = invitations.get(invitationId)
		if (invitation === undefined) return undefined
		// As IAM: without a display name, the application environment's id (`<app>@<env>`).
		const displayName = artifact.displayName ?? appEnvironmentId(artifact.app, TEST_ENVIRONMENT)
		const render = iamMessageTemplate('invitation', {
			locale: invitation.mailLocale,
			template: artifact.mail?.invitation?.[invitation.mailLocale] ?? null,
			displayName,
			appUrl,
			maxSubjectLength: MAX_EMAIL_SUBJECT_LENGTH,
		})
		return render({
			appName: displayName,
			role: invitation.role,
			scope: invitation.scope.type,
			recipient: invitation.email,
			inviterLabel: invitation.inviterLabel,
			companyLabel: invitation.companyLabel ?? '',
			message: invitation.message ?? '',
			actionUrl,
			expiresAt: invitation.expiresAt,
			acceptance: invitation.acceptance,
		})
	}
	const accept = (invitationId: string, recipient?: TestCaller): AcceptedInvitation => {
		const invitation = invitations.get(invitationId)
		if (invitation === undefined || invitation.closed !== null || invitation.expiresAt <= now()) {
			throw new Error(`no open invitation ${invitationId}: the kit's IAM opened none by that id, or it was cancelled, accepted or expired`)
		}
		if (recipient !== undefined && externalProblem(recipient, invitation.role) !== null) {
			throw new Error(`not_eligible: an external person accepts only a role the contract declares external, and '${invitation.role}' is not one`)
		}
		// As IAM: the inviter's authority now, its live roles and permissions, not what it held when it invited.
		const inviter = invitation.inviter === null ? undefined : callers.all().find(({ caller }) => caller.id === invitation.inviter)?.caller
		const authority = inviter === undefined || erased.has(inviter.id) || current(inviter).disabled
			? NOT_ALLOWED
			: (manageProblem(permsOf(inviter), invitation.scope) ?? roleProblem(inviter, permsOf(inviter), invitation.scope, invitation.role))
		if (authority !== null) {
			throw new Error(
				invitation.inviter === null
					? `not_allowed: ${invitationId} is a seeded invitation, which has no inviter to accept it under`
					: `not_allowed: the inviter can no longer give '${invitation.role}' in that ${invitation.scope.type}`,
			)
		}
		invitations.set(invitation.id, { ...invitation, closed: 'accepted' })
		// As IAM: the language the invitation names becomes the person's, for the next invitation that names none.
		if (invitation.locale !== null) personLocales.set(invitation.email, invitation.locale)
		if (recipient !== undefined) changes.assign(recipient.id, invitation.role, invitation.scope)
		return { scope: invitation.scope, role: invitation.role, email: invitation.email }
	}
	return Object.freeze({
		rpc,
		signOuts,
		asked,
		permsOf,
		ownPermsOf,
		accept,
		seedInvitation,
		seedLink,
		linkOfKey,
		membershipsOf: (caller: TestCaller) => changes.heldBy(caller.id, membershipsOf(callers, caller.id)),
		isDisabled: (caller: TestCaller) => current(caller).disabled,
		setDisabled(caller: TestCaller, value: boolean): void {
			disabled.set(caller.id, value)
			changes.mark(caller.id)
		},
		revokeAll: (caller: TestCaller) => changes.revokeAll(caller.id),
		erase(caller: TestCaller): void {
			erased.add(caller.id)
			changes.mark(caller.id)
		},
		isErased: (caller: TestCaller) => erased.has(caller.id),
		invitations: invitationsSent,
		invitationMail,
	})
}
