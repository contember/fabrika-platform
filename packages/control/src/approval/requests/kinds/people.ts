// The people of one application environment as ONE request (ADR-0083 §8): who is invited, whose account changes, and who
// gains, changes or loses a role there and is mailed a link to sign in, in that order, as the approver's own changes in IAM. It always waits. People are
// named by their address: IAM's ids, and whether IAM knows an address, are never told to the requester. A role that is
// given takes an approver who holds what it gives, and an account's change one who administers the installation.

import { appEnvironmentId, canonicalJson, normalizeEmailIdentity, permits } from '@fabrika/auth-core'
import { type AccessMapRoleDto, type ApprovalRequestStep, CONTROL_ACTIONS } from '@fabrika/control-contract'
import type { IamAdministrationScope } from '@fabrika/iam-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { accessMap, givingOf, roleGives } from '../../access-map'
import { grantsWait } from '../../categories'
import { approvedAccess, approvedSnapshot } from '../../snapshot'
import {
	type AccountReach,
	accountReachSchema,
	administers,
	grantAnywhereSchema,
	type HeldGrant,
	heldGrantSchema,
	type IamAppAccess,
	type IamAppRole,
	iamAppRoleSchema,
	type IamApprover,
	type IamPerson,
	mailsSchema,
	type OpenInvitation,
	signsInSchema,
	type Standing,
} from '../iam'
import { type RequestExecution, type RequestExecutionContext, requestKind, type RequestKindContext, type RequestOutcome } from '../kind'
import {
	asAsked,
	type Bound,
	counts,
	endText,
	type FirstGrant,
	firstGrant,
	giveRole,
	givesByGrants,
	givesFacts,
	grantName,
	grantProblem,
	heldGives,
	holdsAsAsked,
	nowSeconds,
	personFact,
	refusedByIam,
	roleFacts,
} from './access'
import { endAt, heldGrants, heldText, isAskedGrant, roleSchema, scopeText } from './grants'
import { agentText, appIdField, approvalRequestOf, envField, MAX_IAM_CALLS, MAX_LISTED, outcomeOf, ownText } from './shared'
import { type StepOutcome, walkSteps, writeEach } from './steps'

/** What an entry takes of `MAX_IAM_CALLS`: a read of the person and the write; each role taken away is read and deleted, and what is left read once. */
const ENTRY_CALLS = 2
const removalCalls = (roles: number): number => 1 + ENTRY_CALLS * roles
const MAX_ENTRIES = MAX_IAM_CALLS / ENTRY_CALLS

const email = firstGrant.shape.email
/** A role a person holds: the grant of exactly this role in exactly this place. */
const heldRole = firstGrant.omit({ expiresAt: true })
type HeldRole = z.infer<typeof heldRole>
const roleAfter = firstGrant.omit({ email: true })

const ACCOUNT_STATES = ['enabled', 'disabled', 'internal'] as const

const entries = <T extends z.ZodTypeAny>(entry: T) => z.array(entry).min(1).max(MAX_LISTED).optional()

const peopleInput = z.object({
	appId: appIdField,
	env: envField,
	/** People IAM does not know yet. One it knows already stays as they are. */
	invite: entries(z.object({ email, affiliation: z.enum(['internal', 'external']), emailSignIn: z.boolean().optional() })),
	/** The account itself, at every application: `internal` makes a person from outside one of the organization, for good. */
	accounts: entries(z.object({ email, to: z.enum(ACCOUNT_STATES) })),
	give: entries(firstGrant),
	/** The role a person holds, and the whole of what it becomes: an end left out is no end. */
	change: entries(heldRole.extend({ to: roleAfter })),
	/** One role, or without one everything the person holds at the environment. */
	remove: entries(heldRole.partial({ role: true })),
	/** A link by mail, to set a first password with or to sign in with once. Nobody but the person gets it. */
	mail: entries(z.object({ email, link: z.enum(['password', 'sign-in']) })),
})
type PeopleInput = z.infer<typeof peopleInput>
type Removal = NonNullable<PeopleInput['remove']>[number]
type Change = NonNullable<PeopleInput['change']>[number]
type Mail = NonNullable<PeopleInput['mail']>[number]

const boundPerson = z.object({
	id: z.string(),
	label: z.string(),
	disabled: z.boolean(),
	external: z.boolean(),
	grants: z.array(heldGrantSchema),
	/** Bound where the account changes, which reaches every application: all they hold, and what each role gives. */
	account: z.object({ grants: z.array(grantAnywhereSchema) }).optional(),
})
type BoundPerson = z.infer<typeof boundPerson>

const peopleBefore = z.object({
	/** By the mailbox an address names; null for one IAM knows nobody by. */
	people: z.array(z.object({
		mailbox: z.string(),
		person: boundPerson.nullable(),
		/** Bound where the request invites them, changes their account or gives them a role. */
		reach: accountReachSchema.optional(),
		/** What an account counts again with here lets the person give others, as IAM holds it; absent when nothing does. */
		gives: z.array(heldGives).optional(),
		/** Bound where the request mails them a link. */
		mailed: z.object({
			signsIn: signsInSchema,
			/** Named an administrator of the installation by its configuration. */
			bootstrap: z.boolean(),
			/** Where else they hold a role, null for every service: who does not administer it all mails them nothing. */
			elsewhere: z.array(z.string().nullable()),
		}).optional(),
	})),
	/** Bound where the request mails a link. */
	mails: mailsSchema.optional(),
	/** The roles the request gives, as the environment's approved contract declares them. */
	roles: z.array(roleSchema),
	/** The same roles as IAM holds them, which is what a grant gives: a deploy that failed leaves the two apart. */
	iamRoles: z.array(iamAppRoleSchema),
	/** Of those, the ones that give something else in IAM, or let their holder give other roles, than the contract the page shows. */
	differs: z.array(z.string()),
})
type PeopleBefore = z.infer<typeof peopleBefore>

const STEP_NAMES = ['invite', 'accounts', 'give', 'change', 'remove', 'mail'] as const
type StepName = (typeof STEP_NAMES)[number]

const peopleResult = z.object({
	steps: z.array(z.object({ step: z.enum(STEP_NAMES), outcome: z.enum(['done', 'failed', 'not-started']), set: z.array(z.string()).optional() })),
})

const stepsOf = (input: PeopleInput): readonly StepName[] => STEP_NAMES.filter((step) => input[step] !== undefined)

const appOf = (input: PeopleInput): string => appEnvironmentId(input.appId, input.env)

/** What a change gives: the role it becomes, for the same person. */
const given = ({ email, to }: Change): FirstGrant => ({ email, ...to })

const removalName = ({ email, role, scope }: Removal): string => role === undefined ? `${email} everything` : grantName({ email, role, scope })

/** The names of a step's entries, in what the requester asked. */
function namesOf(input: PeopleInput, step: StepName): string[] {
	switch (step) {
		case 'invite':
			return (input.invite ?? []).map(({ email }) => email)
		case 'accounts':
			return (input.accounts ?? []).map(({ email, to }) => `${email} ${to}`)
		case 'give':
			return (input.give ?? []).map(grantName)
		case 'change':
			return (input.change ?? []).map(grantName)
		case 'remove':
			return (input.remove ?? []).map(removalName)
		case 'mail':
			return (input.mail ?? []).map(({ email, link }) => `${email} ${link}`)
	}
}

const repeatedIn = (names: readonly string[]): string | undefined => names.find((name, index) => names.indexOf(name) !== index)

/** Refuse what contradicts itself: two entries on one role or one account, whose order nobody would read from the page. */
function assertDistinct(input: PeopleInput): void {
	const byMailbox = <T extends { readonly email: string }>(entry: T): T => ({ ...entry, email: normalizeEmailIdentity(entry.email) })
	const accounts = repeatedIn([...(input.invite ?? []), ...(input.accounts ?? [])].map((entry) => byMailbox(entry).email))
	if (accounts !== undefined) fail(400, `${accounts} is named twice among the invitations and the accounts`)
	const roles = [
		...(input.give ?? []).map((entry) => [grantName(byMailbox(entry))]),
		...(input.change ?? []).map((entry) => [...new Set([grantName(byMailbox(entry)), grantName(byMailbox(given(entry)))])]),
		...(input.remove ?? []).flatMap((entry) => {
			const { email, role, scope } = byMailbox(entry)
			return role === undefined ? [] : [[grantName({ email, role, scope })]]
		}),
	].flat()
	const role = repeatedIn(roles)
	if (role !== undefined) fail(400, `two entries name the same role of a person: ${role}`)
	const cleared = (input.remove ?? []).filter((entry) => entry.role === undefined).map((entry) => byMailbox(entry).email)
	const others = [...(input.give ?? []), ...(input.change ?? []), ...(input.remove ?? []).filter((entry) => entry.role !== undefined)]
	const both = repeatedIn(cleared) ?? cleared.find((mailbox) => others.some((entry) => byMailbox(entry).email === mailbox))
	if (both !== undefined) fail(400, `everything ${both} holds is taken away, so no other entry may name a role of theirs`)
	const mails = (input.mail ?? []).map(byMailbox)
	const twice = repeatedIn(mails.map(({ email }) => email))
	if (twice !== undefined) fail(400, `${twice} is mailed twice; one request mails a person one link`)
	for (const { email, to } of (input.accounts ?? []).map(byMailbox)) {
		const mail = mails.find((entry) => entry.email === email)
		if (mail === undefined || to === 'enabled') continue
		if (to === 'disabled') fail(400, `${email} is disabled by this request, so no link can be mailed to them`)
		if (mail.link === 'sign-in') fail(400, `making ${email} a person of the organization ends their sign-in by e-mail, so no such link can be mailed`)
	}
}

/** The calls to IAM the entries take, a removal by how many roles `taken` says it takes away. */
const callsOf = (input: PeopleInput, taken: (removal: Removal) => number): number =>
	ENTRY_CALLS * STEP_NAMES.filter((step) => step !== 'remove').reduce((sum, step) => sum + (input[step]?.length ?? 0), 0)
	+ (input.remove ?? []).reduce((sum, removal) => sum + removalCalls(taken(removal)), 0)

const gives = (input: PeopleInput): FirstGrant[] => [...(input.give ?? []), ...(input.change ?? []).map(given)]

type RoleGives = Pick<IamAppRole, 'permissions' | 'via'>

/** Every action a role gives, one held through a relation with its relation. */
const givenBy = (role: RoleGives | undefined): string[] => [
	...(role?.permissions ?? []),
	...Object.entries(role?.via ?? {}).flatMap(([relation, actions]) => actions.map((action) => `${relation}\n${action}`)),
]

/** The roles the environment's approved contract declares, and what its deploy tells IAM each of them gives. */
async function declaredAccess(
	c: RequestKindContext,
	input: PeopleInput,
): Promise<{
	readonly roles: AccessMapRoleDto[]
	readonly role: (key: string) => RoleGives | undefined
	/** Whether IAM lets a holder of `key` give others exactly the roles the contract says. */
	readonly givesSame: (key: string, inIam: IamAppAccess) => boolean
}> {
	const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
	const access = appEnv === null ? undefined : approvedAccess(approvedSnapshot(appEnv).snapshot)
	if (access === undefined) return { roles: [], role: () => undefined, givesSame: () => false }
	const giving = givingOf(access.contract)
	return {
		roles: accessMap(access.contract).roles,
		role: (key) => access.schema.roles[key],
		givesSame: (key, inIam) => canonicalJson({ ...roleGives(inIam, key) }) === canonicalJson({ ...roleGives(giving, key) }),
	}
}

const mailboxesOf = (input: PeopleInput): Map<string, string> =>
	new Map(STEP_NAMES.flatMap((step) => input[step] ?? []).map(({ email }) => [normalizeEmailIdentity(email), email]))

function bind(person: IamPerson, account: boolean): BoundPerson {
	return {
		id: person.id,
		label: person.label,
		disabled: person.disabled,
		external: person.external,
		grants: heldGrants(person.grants),
		...(account
			? {
				account: {
					grants: person.everywhere.map((grant) => grantAnywhereSchema.parse(grant)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
				},
			}
			: {}),
	}
}

/** What of a person's reach counts at one application: all that a role there can widen. */
const reachAt = (reach: AccountReach, app: string): AccountReach => ({
	...reach,
	issuedKeysAt: reach.issuedKeysAt.filter((at) => at === null || at === app),
	issuedLinksAt: reach.issuedLinksAt.filter((at) => at === app),
	invitationsSent: reach.invitationsSent.filter((invitation) => invitation.app === app),
	invitationsReceived: [],
})

async function beforeOf(c: RequestKindContext, input: PeopleInput): Promise<PeopleBefore> {
	const reader = c.iamGrants ?? fail(503, 'Control cannot reach IAM to read the people the request names; nothing was asked or changed')
	const mailboxes = (entries: readonly { readonly email: string }[] = []) => new Set(entries.map(({ email }) => normalizeEmailIdentity(email)))
	const accounts = mailboxes(input.accounts)
	const everywhere = mailboxes([...(input.invite ?? []), ...(input.accounts ?? [])])
	const here = mailboxes(gives(input))
	const asked = [...mailboxesOf(input)]
	const { people: accountsNow, mails } = await reader.accounts(asked.map(([, email]) => email), appOf(input))
	const mailed = mailboxes(input.mail)
	const named = new Set(gives(input).map(({ role }) => role))
	const counting = mailboxes((input.accounts ?? []).filter(({ to }) => to !== 'disabled'))
	const inIam = named.size + counting.size === 0 ? null : await reader.accessAt(appOf(input))
	const people = asked.map(([mailbox], index): PeopleBefore['people'][number] => {
		const { person, reach } = accountsNow[index] ?? fail(503, 'IAM did not say who the request names')
		const returning = inIam === null || person === null || !counting.has(mailbox) ? [] : givesByGrants(
			inIam,
			// A grant at every service counts at the platform's own alone.
			person.everywhere.filter((grant) => grant.app === appOf(input)).map((grant) => ({
				...grant,
				permissions: grant.permissions ?? grant.rolePermissions,
			})),
		)
		return {
			mailbox,
			...(returning.length === 0 ? {} : { gives: returning }),
			person: person === null ? null : bind(person, accounts.has(mailbox)),
			...(everywhere.has(mailbox) ? { reach } : here.has(mailbox) ? { reach: reachAt(reach, appOf(input)) } : {}),
			...(person === null || !mailed.has(mailbox) ? {} : {
				mailed: {
					signsIn: person.signsIn,
					bootstrap: reach.bootstrap,
					elsewhere: [...new Set(person.everywhere.filter(counts).map(({ app }) => app))].filter((app) => app !== appOf(input))
						.sort((a, b) => (a ?? '').localeCompare(b ?? '')),
				},
			}),
		}
	})
	const declared = await declaredAccess(c, input)
	const iamRoles = [...inIam?.roles.values() ?? []].filter(({ key }) => named.has(key))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
	return {
		people,
		...(input.mail === undefined ? {} : { mails }),
		roles: declared.roles.filter(({ role }) => named.has(role)),
		iamRoles,
		differs: iamRoles.filter((role) => {
			const [gives, says] = [new Set(givenBy(role)), new Set(givenBy(declared.role(role.key)))]
			return gives.size !== says.size || [...gives].some((action) => !says.has(action))
				|| inIam === null || !declared.givesSame(role.key, inIam)
		}).map(({ key }) => key),
	}
}

function knownOf(before: PeopleBefore | null, email: string): PeopleBefore['people'][number] | undefined {
	const mailbox = normalizeEmailIdentity(email)
	return before?.people.find((known) => known.mailbox === mailbox)
}

const personOf = (before: PeopleBefore, email: string): BoundPerson | null => knownOf(before, email)?.person ?? null

const reachOf = (before: PeopleBefore, email: string): AccountReach | undefined => knownOf(before, email)?.reach

const inviteOf = (input: PeopleInput, email: string) => {
	const mailbox = normalizeEmailIdentity(email)
	return (input.invite ?? []).find((invited) => normalizeEmailIdentity(invited.email) === mailbox)
}

/** Those of a list's entries that name the same mailbox as `email`. */
function ofMailbox(email: string): <T extends { readonly email: string }>(entries: readonly T[] | undefined) => T[] {
	const mailbox = normalizeEmailIdentity(email)
	return (entries = []) => entries.filter((entry) => normalizeEmailIdentity(entry.email) === mailbox)
}

/** The person a role is given to as they are once the steps before are done: one the request invites, or whose account it changes. */
function recipientOf(input: PeopleInput, before: PeopleBefore, email: string): BoundPerson | null {
	const known = personOf(before, email)
	if (known !== null) {
		const promoted = (input.accounts ?? []).some((account) =>
			account.to === 'internal' && normalizeEmailIdentity(account.email) === normalizeEmailIdentity(email)
		)
		return promoted ? { ...known, external: false } : known
	}
	const invited = inviteOf(input, email)
	return invited === undefined
		? null
		: { id: '', label: email, disabled: false, external: invited.affiliation === 'external', grants: [] }
}

/** The one grant of exactly the role in exactly the place; a grant of several places is never it, since the rest would change too. */
function heldExactly(person: BoundPerson, role: HeldRole): HeldGrant | undefined {
	return person.grants.find((grant) => isAskedGrant(asAsked(role), grant) && (grant.scopeValues?.length ?? 1) === 1)
}

const severalPlaces = (person: BoundPerson, role: HeldRole): HeldGrant | undefined =>
	person.grants.find((grant) => isAskedGrant(asAsked(role), grant) && (grant.scopeValues?.length ?? 1) > 1)

/** What approving could not carry out: the page warns of it, and an execution refuses it before its first step. */
function problemsOf(input: PeopleInput, before: PeopleBefore, step: StepName): string[] {
	const several = (name: string, grant: HeldGrant) =>
		`${name} holds ${heldText(grant)} as one grant; change it in the console, or take away everything they hold here`
	const roleNamed = (grant: FirstGrant): AccessMapRoleDto | undefined => before.roles.find(({ role }) => role === grant.role)
	const gainProblem = (grant: FirstGrant, without: HeldGrant | null): string[] => {
		const role = roleNamed(grant)
		if (role === undefined) return [`the approved contract no longer declares ${grant.role}`]
		const inIam = before.iamRoles.find(({ key }) => key === grant.role)
		if (inIam === undefined) {
			return [
				`IAM does not hold the application's role ${grant.role}, or holds a policy of that name; deploy the application first, or rename the policy`,
			]
		}
		if (before.differs.includes(grant.role)) {
			return [
				`the role ${grant.role} gives something else in IAM than the approved contract says, or lets its holder give other roles; deploy the application first`,
			]
		}
		const person = recipientOf(input, before, grant.email)
		// IAM judges by its own role, and only once the entries before this one are made.
		if ((inIam.member?.scope ?? null) !== role.scope || (person?.external === true && role.external && inIam.external !== true)) {
			return [`IAM holds the role ${grant.role} otherwise than the approved contract declares it; deploy the application first`]
		}
		const others = person === null || without === null ? person : { ...person, grants: person.grants.filter(({ id }) => id !== without.id) }
		const problem = grantProblem(grant, { role, person: others })
		return problem === null ? tooManyInvitations(grant.email) : [problem]
	}
	const tooManyInvitations = (email: string): string[] =>
		reachOf(before, email)?.moreInvitations === true
			? [`${email} sent or was sent more open invitations than one request can show; cancel some in the application first`]
			: []
	switch (step) {
		case 'invite':
			return (input.invite ?? []).flatMap(({ email, affiliation, emailSignIn }) => {
				if (personOf(before, email) !== null) return []
				return emailSignIn === true && reachOf(before, email)?.emailSignInFor.includes(affiliation) !== true
					? [`this installation does not let ${email} sign in by e-mail (${affiliation})`]
					: tooManyInvitations(email)
			})
		case 'accounts':
			return (input.accounts ?? []).flatMap(({ email, to }) => {
				if (personOf(before, email) === null) return [`IAM knows no person with the address ${email}`]
				return to === 'disabled' ? [] : tooManyInvitations(email)
			})
		case 'give':
			return (input.give ?? []).flatMap((grant) => gainProblem(grant, null))
		case 'change':
			return (input.change ?? []).flatMap((change) => {
				const person = personOf(before, change.email)
				if (person === null) return [`IAM knows no person with the address ${change.email}`]
				const held = heldExactly(person, change)
				if (held === undefined) {
					const set = severalPlaces(person, change)
					return [set === undefined ? `${change.email} does not hold ${change.role}, ${scopeText(change.scope ?? null)}` : several(change.email, set)]
				}
				const after = given(change)
				const taken = person.grants.find((grant) => grant.id !== held.id && isAskedGrant(asAsked(after), grant))
				return taken === undefined ? gainProblem(after, held) : [`${change.email} already holds ${heldText(taken)} beside it`]
			})
		case 'remove': {
			const tooMany = callsOf(input, (removal) => Math.max(1, removedBy(before, removal).length)) > MAX_IAM_CALLS
			return [
				...(tooMany ? ['the people hold more roles here than one decision can take away; ask for fewer at once'] : []),
				...(input.remove ?? []).flatMap((removal) => {
					const { role } = removal
					const person = personOf(before, removal.email)
					if (role === undefined || person === null) return []
					const set = severalPlaces(person, { ...removal, role })
					return set === undefined ? [] : [several(removal.email, set)]
				}),
			]
		}
		case 'mail':
			return (input.mail ?? []).flatMap((mail) => mailProblem(input, before, mail) ?? [])
	}
}

/** Why IAM would not mail the person the link once the steps before are done, or null. */
function mailProblem(input: PeopleInput, before: PeopleBefore, { email, link }: Mail): string | null {
	const mine = ofMailbox(email)
	const person = personOf(before, email)
	const invited = inviteOf(input, email)
	if (person === null && invited === undefined) return `IAM knows no person with the address ${email}`
	if (person?.disabled === true && mine(input.accounts).every(({ to }) => to !== 'enabled')) {
		return `${email} is disabled, so no link is mailed to them`
	}
	const taken = new Set(mine(input.remove).flatMap((removal) => removedBy(before, removal)).map(({ id }) => id))
	if (mine(gives(input)).length === 0 && !(person?.grants ?? []).some((held) => counts(held) && !taken.has(held.id))) {
		return `${email} would hold no role at ${appOf(input)}, so a link there would open nothing`
	}
	if (before.mails?.landing !== true) return `IAM knows no address of ${appOf(input)} for a link to lead to; deploy it first`
	const signsIn = knownOf(before, email)?.mailed?.signsIn
	if (link === 'password') {
		if (!before.mails.passwordLinks) return 'this installation mails no links to set a password'
		return signsIn?.password === 'enabled' ? `${email} has a password already; one they forgot they reset themselves where they sign in` : null
	}
	const may = person === null ? invited?.emailSignIn === true : signsIn?.email === 'enabled'
	return may ? null : `${email} may not sign in by a link in an e-mail`
}

/** Why the approver may not mail the people links: IAM lets only one who could have given all a person holds act on them. */
function mailRefusal(administration: IamAdministrationScope | null, input: PeopleInput, before: PeopleBefore): string | null {
	if (administration?.kind === 'installation') return null
	const beyond = (input.mail ?? []).find(({ email }) => {
		const mailed = knownOf(before, email)?.mailed
		// A service of the installation itself is named without an environment, and no administrator of people reaches it.
		return mailed !== undefined
			&& (mailed.bootstrap || mailed.elsewhere.some((app) => app === null || !app.includes('@') || !administers(administration, app)))
	})
	return beyond === undefined
		? null
		: `${beyond.email} holds access outside the applications you administer, so only an administrator of the installation in IAM mails them a link; another person decides it`
}

/** The grants a removal takes away; none where the person holds nothing of it. */
function removedBy(before: PeopleBefore, removal: Removal): readonly HeldGrant[] {
	const person = personOf(before, removal.email)
	if (person === null) return []
	const { role } = removal
	if (role === undefined) return person.grants
	const held = heldExactly(person, { ...removal, role })
	return held === undefined ? [] : [held]
}

/** Whether a change leaves the person with no more than they hold: the same role in the same place, ending no later. */
function onlyShortens(before: PeopleBefore, change: Change): boolean {
	const person = personOf(before, change.email)
	const held = person === null ? undefined : heldExactly(person, change)
	if (held === undefined || !isAskedGrant(asAsked(given(change)), held)) return false
	return held.expiresAt === null || (change.to.expiresAt !== undefined && change.to.expiresAt <= held.expiresAt)
}

/** What the role gives in the place it is given that the approver does not hold there themselves. */
function notHeld(standing: Standing, role: AccessMapRoleDto, grant: FirstGrant): string[] {
	const now = nowSeconds()
	const holdsIt = standing.grants.some((held) => {
		const end = endAt(held, grant.scope ?? null)
		return isAskedGrant(asAsked(grant), held) && (end === null || end > now)
	})
	if (holdsIt) return []
	const held = [...standing.permissions]
	return [
		...role.actions.filter((action) => !permits(held, action, grant.scope)),
		// Held only through a row that names the person, so an approver's own relation says nothing of another place.
		...role.via.flatMap(({ relation, actions }) => actions.filter((action) => !permits(held, action)).map((action) => `${action} through ${relation}`)),
	]
}

/** Why the approver may not give `gained` or change an account themselves, or null; asked again before each write. */
async function beyondOwnRights(
	iam: Pick<IamApprover, 'administration' | 'standingAt'>,
	input: PeopleInput,
	before: PeopleBefore,
	gained: readonly FirstGrant[],
	account: boolean,
): Promise<string | null> {
	if ((await iam.administration())?.kind === 'installation') return null
	if (account) {
		return 'an account reaches every application, so only an administrator of the installation in IAM changes one; another person decides it'
	}
	// IAM refuses it them too, and only once the invitations before it are made.
	const administrator = (input.invite ?? []).find(({ email }) => personOf(before, email) === null && reachOf(before, email)?.bootstrap === true)
	if (administrator !== undefined) {
		return `the configuration names ${administrator.email} an administrator of the installation, so only one of those invites them; another person decides it`
	}
	if (gained.length === 0) return null
	const standing = await iam.standingAt(appOf(input))
	for (const grant of gained) {
		const role = before.roles.find(({ role }) => role === grant.role)
		const missing = role === undefined ? ['what the contract no longer says'] : notHeld(standing, role, grant)
		if (missing.length > 0) {
			return `you cannot give more than you hold: role ${grant.role}, ${scopeText(grant.scope ?? null)}, also gives ${
				missing.join(', ')
			}, which you do not hold at ${appOf(input)}; another person decides it`
		}
	}
	return null
}

/** Carry out one change in IAM as the approver, whose console it stands for. */
async function inIam(c: RequestExecutionContext, what: string, run: (iam: IamApprover) => Promise<unknown>): Promise<void> {
	const iam = c.iamApprover ?? fail(409, 'Control cannot reach IAM with your console session')
	try {
		await run(iam)
	} catch (cause) {
		refusedByIam(cause, what)
	}
}

async function carryOut(
	c: RequestExecutionContext,
	input: PeopleInput,
	execution: RequestExecution,
	before: PeopleBefore,
	step: StepName,
	finished: () => Promise<void>,
): Promise<StepOutcome> {
	const app = appOf(input)
	const row = await c.repositories.approvalRequests.get(execution.requestId)
	if (row === null) throw new Error('the request is gone')
	const approvalRequest = approvalRequestOf(row)
	const reader = c.iamGrants ?? fail(503, 'Control cannot reach IAM')
	const named = <T>(items: readonly T[]) => items.map((entry, index) => ({ name: namesOf(input, step)[index] ?? '', entry, index }))
	/** The grant IAM holds now is the one the page showed: the writes before this one took their time. */
	const assertSame = (held: HeldGrant, now: readonly HeldGrant[]): void => {
		const same = heldGrants(now).find(({ id }) => id === held.id)
		if (same === undefined || JSON.stringify(same) !== JSON.stringify(held)) fail(409, 'the role changed in IAM since it was approved')
		execution.lease.assertHeld()
	}
	const assertUnchanged = async (person: BoundPerson, held: HeldGrant): Promise<void> =>
		assertSame(held, (await reader.principalAt(person.id, app))?.grants ?? [])
	/**
	 * What IAM knows of the person is still no more than the page showed, and the approver may still give `gained` or change
	 * an account themselves: the writes before this one took their time. One read answers both (`accounts`).
	 */
	const personNow = async (
		email: string,
		{ made = [], gained = [], account = false }: {
			readonly made?: readonly FirstGrant[]
			readonly gained?: readonly FirstGrant[]
			readonly account?: boolean
		},
	): Promise<IamPerson | null> => {
		const { people: [now], approver } = await reader.accounts([email], app, row.decided_by_id ?? undefined)
		if (now === undefined || !asShown(input, before, step, made, { email, ...now })) {
			fail(409, 'the person, or what comes with them, changed in IAM since it was approved')
		}
		if (gained.length > 0 || account) {
			if (approver === null) fail(409, 'IAM did not say what you may give')
			const own = { administration: () => Promise.resolve(approver.administration), standingAt: () => Promise.resolve(approver) }
			const refusal = await beyondOwnRights(own, input, before, gained, account)
			if (refusal !== null) fail(409, refusal)
		}
		execution.lease.assertHeld()
		return now.person
	}
	switch (step) {
		case 'invite':
			return writeEach(named(input.invite ?? []), async ({ entry }) => {
				if (personOf(before, entry.email) !== null) return
				await personNow(entry.email, {})
				await inIam(c, 'the invitation', (iam) => iam.invite({ ...entry, approvalRequest }))
			}, finished)
		case 'accounts':
			return writeEach(named(input.accounts ?? []), async ({ entry: { email, to } }) => {
				const person = personOf(before, email) ?? fail(409, 'IAM knows no such person')
				if (isAccount(person, to)) {
					// Read again: nothing is written, so nothing else would notice that it changed back.
					const now = await reader.principalAt(person.id, app)
					if (now === null || !isAccount(now, to)) fail(409, 'the account is no longer as it was when this was approved')
					return
				}
				await personNow(email, { account: true })
				await inIam(c, 'the change of the account', (iam) =>
					to === 'internal'
						? iam.promote({ principalId: person.id, approvalRequest })
						: iam.setDisabled({ principalId: person.id, disabled: to === 'disabled', approvalRequest }))
			}, finished)
		case 'give':
			return writeEach(named(input.give ?? []), async ({ entry, index }) => {
				const made = (input.give ?? []).slice(0, index)
				const role = before.roles.find(({ role }) => role === entry.role) ?? fail(409, 'the role is no longer declared')
				const now = await personNow(entry.email, { made, gained: [entry] })
				await giveRole(c, execution, app, entry, { role, person: recipientNow(input, before, entry, made, now) })
			}, finished)
		case 'change':
			return writeEach(named(input.change ?? []), async ({ entry, index }) => {
				const person = personOf(before, entry.email)
				const held = person === null ? undefined : heldExactly(person, entry)
				if (person === null || held === undefined) fail(409, 'the person does not hold the role')
				const { role, scope, expiresAt } = entry.to
				if (onlyShortens(before, entry)) await assertUnchanged(person, held)
				else {
					const made = [...(input.give ?? []), ...(input.change ?? []).slice(0, index).map(given)]
					assertSame(held, (await personNow(entry.email, { made, gained: [given(entry)] }))?.grants ?? [])
				}
				if (expiresAt !== undefined && expiresAt <= nowSeconds()) fail(409, 'the role would already have ended')
				await inIam(c, 'the change of the role', async (iam) => {
					const outcome = await iam.updateGrant({
						id: held.id,
						roleKey: role,
						...(scope === undefined ? {} : { scopeType: scope.type, scopeValue: scope.value }),
						expiresAt: expiresAt ?? null,
						approvalRequest,
					})
					if (outcome.kind === 'requested') fail(409, `IAM waits for a second administrator (grant request ${outcome.grantRequestId})`)
				})
			}, finished)
		case 'remove':
			return writeEach(named(input.remove ?? []), async ({ entry }) => {
				const person = personOf(before, entry.email)
				const removed = removedBy(before, entry)
				for (const [taken, held] of removed.entries()) {
					const outcome = await outcomeOf(async () => {
						if (person !== null) await assertUnchanged(person, held)
						await inIam(c, 'to take the role away', async (iam) => {
							const waits = await iam.deleteGrant({ id: held.id, approvalRequest })
							if (waits !== null) fail(409, `IAM waits for a second administrator (grant request ${waits.grantRequestId})`)
						})
						return null
					})
					if (outcome.state === 'failed') fail(409, `${outcome.error}${partlyTaken(taken, removed.length)}`)
				}
				const now = person === null ? await reader.personByEmail(entry.email, app) : await reader.principalAt(person.id, app)
				if (stillHolds(entry, now?.grants ?? [])) {
					fail(409, `another person gave them a role meanwhile that this was to take away${partlyTaken(removed.length, removed.length)}`)
				}
			}, finished)
		case 'mail':
			return writeEach(named(input.mail ?? []), async ({ entry: { email, link } }) => {
				const person = (await reader.accounts([email], app)).people[0]?.person ?? null
				const was = personOf(before, email)
				const way = link === 'password' ? 'password' : 'email'
				const same = was === null
					// Nobody set a password for a person this request invited, unless somebody else did since.
					? recipientNow(input, before, { email }, input.give ?? [], person) !== null && (link !== 'password' || person?.signsIn.password === 'disabled')
					: person?.id === was.id && !person.disabled && person.signsIn[way] === knownOf(before, email)?.mailed?.signsIn[way]
				if (person === null || !same) fail(409, 'the person, or how they may sign in, changed in IAM since it was approved')
				execution.lease.assertHeld()
				const mail = { principalId: person.id, app, email, approvalRequest }
				try {
					await inIam(c, 'to mail the link', (iam) => (link === 'password' ? iam.sendPasswordLink(mail) : iam.sendSignInLink(mail)))
				} catch (cause) {
					// A refusal is told as one. Of anything else nobody can find out later, so it is an outcome here too.
					if (cause instanceof ControlApiError) throw cause
					fail(409, unconfirmed(link))
				}
			}, finished)
	}
}

/** A mail leaves nothing to read back, and a second link does no harm: the newer one ends the older. */
const unconfirmed = (link: Mail['link'] | undefined): string =>
	`IAM did not confirm that the link was mailed, so it may have arrived or not${
		link === 'password' ? ', and signing in with a password may be on for them already' : ''
	}; ask again if it did not`

/** Whether a removal leaves something of what it names: a grant somebody made since the page was shown. */
const stillHolds = ({ role, scope }: Removal, grants: readonly HeldGrant[]): boolean =>
	role === undefined ? grants.length > 0 : grants.some((grant) => isAskedGrant({ role, scope: scope ?? null }, grant))

/** What of one removal is done when it stops between two roles: the entry is not finished, and the page says so. */
const partlyTaken = (taken: number, of: number): string => taken === 0 ? '' : ` (${taken} of the ${of} roles it takes away are gone already)`

/** The entries an execution has finished, counted over all steps in their order: what an interrupted one is settled by. */
const peopleProgress = z.object({ finished: z.number().int().nonnegative() })

/** Whether a held grant is the one asked for and nothing beside it: one edited to reach another place too is not. */
const isExactly = (asked: FirstGrant, held: HeldGrant): boolean =>
	(held.scopeValues?.length ?? 1) === 1 && isAskedGrant(asAsked(asked), held) && holdsAsAsked(asked, held)

/** Who gets the role: the person the page showed, or the one this request invited, as IAM knows them now. */
function recipientNow(
	input: PeopleInput,
	before: PeopleBefore,
	grant: Pick<FirstGrant, 'email'>,
	made: readonly FirstGrant[],
	person: IamPerson | null,
): Bound['person'] {
	const known = personOf(before, grant.email)
	if (known !== null) return known
	const invited = inviteOf(input, grant.email)
	if (invited === undefined || person === null) return null
	const affiliated = person.external === (invited.affiliation === 'external')
	// A role this request gave them just before is its own; anything else is another person's doing since the page was shown.
	const asked = made.filter(({ email }) => normalizeEmailIdentity(email) === normalizeEmailIdentity(grant.email))
	const expected = person.grants.every((held) => asked.some((one) => isExactly(one, held)))
	if (!affiliated || person.emailSignIn !== (invited.emailSignIn === true) || person.disabled || !expected) {
		fail(409, 'IAM knows the invited person differently than the request invited them')
	}
	return { ...bind(person, false), grants: [] }
}

const isAccount = (person: Pick<BoundPerson, 'disabled' | 'external'>, to: (typeof ACCOUNT_STATES)[number]): boolean =>
	to === 'internal' ? !person.external : person.disabled === (to === 'disabled')

/** Whether all that a write gives with the person was on the page: what is gone since gives less, and what this request did itself counts as shown. */
function asShown(
	input: PeopleInput,
	before: PeopleBefore,
	step: StepName,
	/** The grants this request made so far: one it asks for later is another person's when it is there already. */
	made: readonly FirstGrant[],
	{ email, person: now, reach: reachNow }: { readonly email: string; readonly person: IamPerson | null; readonly reach: AccountReach },
): boolean {
	const mine = ofMailbox(email)
	const was = personOf(before, email)
	const shown = reachOf(before, email)
	if (shown === undefined) return false
	// One the request invites is there from its first step on, and is judged as invited (`recipientNow`).
	if (was === null ? step === 'invite' && now !== null : was.id !== now?.id) return false
	const within = (items: readonly unknown[], of: readonly unknown[]): boolean => {
		const known = new Set(of.map(canonicalJson))
		return items.every((item) => known.has(canonicalJson(item)))
	}
	const account = step === 'invite' || step === 'accounts'
	const reach = accountReachSchema.parse(account ? reachNow : reachAt(reachNow, appOf(input)))
	// Not the keys: one holds no more than its holder, whom an entry before this one may have given more.
	const reaches = reach.bootstrap === shown.bootstrap && reach.moreInvitations === shown.moreInvitations
		&& within(reach.issuedLinksAt, shown.issuedLinksAt) && within(reach.invitationsSent, shown.invitationsSent)
		&& within(reach.invitationsReceived, shown.invitationsReceived)
	if (was === null || now === null) return reaches
	const person = boundPerson.parse(bind(now, account))
	if (account) {
		return reaches && person.disabled === was.disabled && person.external === was.external
			&& within(person.account?.grants ?? [], was.account?.grants ?? [])
	}
	const changed = mine(input.accounts).map(({ to }) => to)
	const disabled = changed.includes('disabled') || (was.disabled && !changed.includes('enabled'))
	const given = person.grants.filter((held) => !mine(made).some((one) => isExactly(one, held)))
	return reaches && person.disabled === disabled && person.external === (was.external && !changed.includes('internal')) && within(given, was.grants)
}

/** What an interrupted execution left of one step, read from IAM; nothing is written again. Null when IAM cannot be asked. */
async function observe(
	c: RequestKindContext,
	input: PeopleInput,
	execution: RequestExecution,
	before: PeopleBefore,
	step: StepName,
): Promise<StepOutcome | null> {
	const reader = c.iamGrants
	const row = await c.repositories.approvalRequests.get(execution.requestId)
	if (reader === undefined || row === null) return null
	const now = (email: string) => reader.personByEmail(email, appOf(input))
	/** Of the person the request bound, whatever their address is since. */
	const grantsNow = async (email: string) => {
		const person = personOf(before, email)
		return (person === null ? await now(email) : await reader.principalAt(person.id, appOf(input)))?.grants ?? []
	}
	const done = async (entryAt: number): Promise<boolean> => {
		switch (step) {
			case 'invite': {
				const entry = input.invite?.[entryAt]
				if (entry === undefined) return false
				if (personOf(before, entry.email) !== null) return true
				const person = await now(entry.email)
				return person !== null && !person.disabled && person.external === (entry.affiliation === 'external')
					&& person.emailSignIn === (entry.emailSignIn === true)
			}
			case 'accounts': {
				const entry = input.accounts?.[entryAt]
				const bound = entry === undefined ? null : personOf(before, entry.email)
				const person = bound === null ? null : await reader.principalAt(bound.id, appOf(input))
				return entry !== undefined && person !== null && isAccount(person, entry.to)
			}
			case 'give': {
				const entry = input.give?.[entryAt]
				if (entry === undefined) return false
				// One held before counts where it was this role then: an edit of another keeps its id, and is another person's.
				const held = new Map(
					(personOf(before, entry.email)?.grants ?? []).map((grant) => [grant.id, isAskedGrant(asAsked(entry), grant) && holdsAsAsked(entry, grant)]),
				)
				return (await grantsNow(entry.email)).some((grant) =>
					isAskedGrant(asAsked(entry), grant) && holdsAsAsked(entry, grant)
					&& (held.get(grant.id) ?? (grant.grantedBy === row.decided_by_id && isExactly(entry, grant)))
				)
			}
			case 'change': {
				const entry = input.change?.[entryAt]
				const person = entry === undefined ? null : personOf(before, entry.email)
				const held = entry === undefined || person === null ? undefined : heldExactly(person, entry)
				if (entry === undefined || held === undefined) return false
				const after = (await grantsNow(entry.email)).find(({ id }) => id === held.id)
				return after !== undefined && isExactly(given(entry), after)
			}
			case 'remove': {
				const entry = input.remove?.[entryAt]
				if (entry === undefined) return false
				const gone = new Set(removedBy(before, entry).map(({ id }) => id))
				const now = await grantsNow(entry.email)
				return !now.some(({ id }) => gone.has(id)) && !stillHolds(entry, now)
			}
			case 'mail':
				return false
		}
	}
	// What was recorded is done, whatever changed since. Only the one entry after it, over all steps, may have been written
	// without its record. Nothing after that one was started, and the requester may not learn that it was so already.
	const names = namesOf(input, step)
	const progress = peopleProgress.safeParse(row.result_json === null ? null : JSON.parse(row.result_json))
	const earlier = STEP_NAMES.slice(0, STEP_NAMES.indexOf(step)).reduce((sum, name) => sum + (input[name]?.length ?? 0), 0)
	const finished = (progress.success ? progress.data.finished : 0) - earlier
	if (finished < 0) {
		return { done: false, error: 'Control stopped before the next step. What was done before it stays; ask again for the rest.', untouched: true }
	}
	const recorded = Math.min(finished, names.length)
	if (recorded === names.length) return { done: true }
	const reached = recorded + (await done(recorded) ? 1 : 0)
	if (reached === names.length) return { done: true }
	const removal = step === 'remove' && reached === recorded ? input.remove?.[recorded] : undefined
	let partly = step === 'mail' ? `. Of the one after those finished: ${unconfirmed(input.mail?.[recorded]?.link)}` : ''
	if (removal !== undefined) {
		const removed = removedBy(before, removal)
		const left = new Set((await grantsNow(removal.email)).map(({ id }) => id))
		partly = partlyTaken(removed.filter(({ id }) => !left.has(id)).length, removed.length)
	}
	return { done: false, error: `Control stopped before all of it was done${partly}`, set: names.slice(0, reached) }
}

const STEP_FAILED: Readonly<Record<StepName, string>> = {
	invite: 'an invitation failed',
	accounts: 'the change of an account failed',
	give: 'giving a role failed',
	change: 'changing a role failed',
	remove: 'taking a role away failed',
	mail: 'mailing a link failed',
}

const stepFailure = (step: StepName, error: string): string =>
	`${STEP_FAILED[step]}: ${error}. What was done before it stays; ask again for the rest.`

const people = (emails: readonly { readonly email: string }[]): string => {
	const count = new Set(emails.map(({ email }) => normalizeEmailIdentity(email))).size
	return count === 1 ? '1 person' : `${count} people`
}

const LINK_TEXT: Readonly<Record<Mail['link'], string>> = { password: 'set a password', 'sign-in': 'sign in' }

function stepSummary(input: PeopleInput, step: StepName): string {
	const who = people(input[step] ?? [])
	const where = appOf(input)
	switch (step) {
		case 'invite':
			return `Invite ${who} to this installation`
		case 'accounts':
			return `Change the account of ${who}, at every application`
		case 'give':
			return `Give ${who} a role at ${where}`
		case 'change':
			return `Change the role of ${who} at ${where}`
		case 'remove':
			return `Take access at ${where} away from ${who}`
		case 'mail':
			return `Mail ${who} a link to ${[...new Set((input.mail ?? []).map(({ link }) => LINK_TEXT[link]))].join(' or ')}`
	}
}

const roleText = (grant: FirstGrant): string => `role ${grant.role}, ${scopeText(grant.scope ?? null)}, ${endText(grant.expiresAt)}`

const ACCOUNT_TEXT: Readonly<Record<(typeof ACCOUNT_STATES)[number], string>> = {
	enabled: 'may sign in again',
	disabled: 'may no longer sign in anywhere',
	internal: 'becomes a person of the organization, for good: they may then hold any role and sign in through the identity provider; '
		+ 'their sessions, pending password links and sign-in by e-mail end',
}

/** The keys and links a person issued for others hold no more than the person does, so they gain with them; at `app`, or anywhere. */
const placeOf = ({ roleKey, scopeType, scopeValue, app }: OpenInvitation): string => `${roleKey} in ${scopeType} ${scopeValue} at ${app}`

/** What a role gives in IAM now, as part of a sentence; empty for a grant of plain actions, which names them itself. */
function mayText(
	role: { readonly permissions: readonly string[] | null; readonly via?: Readonly<Record<string, readonly string[]>> | undefined },
): string {
	const may = [
		...(role.permissions ?? []),
		...Object.entries(role.via ?? {}).flatMap(([relation, actions]) => actions.map((action) => `${action} through ${relation}`)),
	]
	return may.length === 0 ? '' : ` (may ${may.join(', ')})`
}

/** The open invitations an account may accept, each of which gives a role without anybody's further approval. */
const receivedFacts = (email: string, reach: AccountReach | undefined): ApprovalRequestStep['facts'] =>
	(reach?.invitationsReceived ?? []).map((invitation) => ({
		label: 'May then accept',
		value: ownText(`${email}: the open invitation to ${placeOf(invitation)}${mayText(invitation)}`),
	}))

function issuedFacts(person: BoundPerson, reach: AccountReach | undefined, app: string | null): ApprovalRequestStep['facts'] {
	const here = (at: string | null): boolean => app === null || at === null || at === app
	const named = (at: string | null): string => at ?? 'every application'
	const issued = [
		...(reach?.issuedKeysAt ?? []).filter(here).map((at) => `keys at ${named(at)}`),
		...(reach?.issuedLinksAt ?? []).filter(here).map((at) => `share links at ${named(at)}`),
	]
	return [
		...(issued.length === 0 ? [] : [{
			label: 'Gains with them',
			value: ownText(`what ${person.label} issued for others, as far as they may now do it themselves: ${issued.join(', ')}`),
		}]),
		...(reach?.invitationsSent ?? []).filter((invitation) => here(invitation.app)).map((invitation) => ({
			label: 'Can be accepted again',
			value: ownText(
				`the invitation ${person.label} sent ${invitation.email} to ${placeOf(invitation)}${
					mayText(invitation)
				}, once ${person.label} may give that role; `
					+ `${invitation.email} then holds it themselves`,
			),
		})),
	]
}

/** A key bound to a person and an agent they allowed act with the person's live roles. */
const OWN_KEYS: ApprovalRequestStep['facts'][number] = {
	label: 'Also for their keys and agents',
	value: ownText('a role counts for the keys a person has of their own and, within what they allowed it, for an agent that acts for them'),
}

function accountFacts(
	person: BoundPerson,
	reach: AccountReach | undefined,
	to: (typeof ACCOUNT_STATES)[number],
	gives: readonly z.infer<typeof heldGives>[],
): ApprovalRequestStep['facts'] {
	if (isAccount(person, to)) return [{ label: 'Already so', value: ownText(`${person.label}: nothing changes`) }]
	if (to === 'disabled') return []
	const held = (person.account?.grants ?? []).filter(counts).map((grant) =>
		`${heldText(grant)} at ${grant.app ?? 'every service of the installation'}${mayText({ permissions: grant.rolePermissions, via: grant.roleVia })}`
	)
	return [
		{
			label: to === 'enabled' ? 'Gets back' : 'Counts for a person of the organization',
			value: ownText(`${person.label}: ${held.length === 0 ? 'no role; they hold none' : held.join('; ')}`),
		},
		...(to === 'enabled'
			? [{
				label: 'Works again',
				value: ownText(`${person.label}: their own keys, the agents they allowed and their sessions, where nobody ended them, without a new sign-in`),
			}]
			: []),
		...givesFacts(gives),
		...issuedFacts(person, reach, null),
		...receivedFacts(person.label, reach),
	]
}

/** That the person, as the step leaves them, is an installation administrator by its configuration, or waits to be one. */
function administratorWarnings(
	who: string,
	reach: AccountReach | undefined,
	after: { readonly disabled: boolean; readonly external: boolean },
): string[] {
	if (reach?.bootstrap !== true) return []
	if (!after.disabled && !after.external) return [`${who} becomes an administrator of the whole installation: its configuration names this address`]
	const missing = [...(after.disabled ? ['enabled'] : []), ...(after.external ? ['internal'] : [])].join(' and ')
	return [`${who} is named an administrator of the whole installation by its configuration, which then holds once they are ${missing} too`]
}

function accountWarnings(person: BoundPerson, reach: AccountReach | undefined, to: (typeof ACCOUNT_STATES)[number]): string[] {
	if (to === 'disabled' || isAccount(person, to)) return []
	return administratorWarnings(person.label, reach, {
		disabled: to === 'enabled' ? false : person.disabled,
		external: to === 'internal' ? false : person.external,
	})
}

/** One step: who gains, changes or loses what; with `before` also who they are in IAM, and what each role may do. */
function stepFacts(input: PeopleInput, before: PeopleBefore | null, step: StepName): ApprovalRequestStep['facts'] {
	const app = appOf(input)
	const inIamNow = (email: string): ApprovalRequestStep['facts'] => {
		const person = before === null ? null : personOf(before, email)
		return person === null ? [] : [personFact(person, app)]
	}
	const issuedBy = (email: string): ApprovalRequestStep['facts'] => {
		const person = before === null ? null : personOf(before, email)
		return before === null || person === null ? [] : issuedFacts(person, reachOf(before, email), app)
	}
	const may = (grants: readonly FirstGrant[]) => roleFacts((before?.roles ?? []).filter(({ role }) => grants.some((grant) => grant.role === role)))
	switch (step) {
		case 'invite':
			return (input.invite ?? []).flatMap(({ email, affiliation, emailSignIn }) => [
				{
					label: 'Invited',
					value: agentText(
						`${email}: ${affiliation === 'internal' ? 'a person of the organization' : 'a person from outside the organization'}${
							emailSignIn === true ? ', who may sign in by a link in an e-mail' : ''
						}`,
					),
				},
				...(before !== null && personOf(before, email) !== null
					? [
						{ label: 'Known already', value: ownText('IAM knows this person, so nobody is invited and their account stays as it is') },
						...inIamNow(email),
					]
					: before === null
					? []
					: receivedFacts(email, reachOf(before, email))),
			])
		case 'accounts':
			return (input.accounts ?? []).flatMap(({ email, to }) => {
				const person = before === null ? null : personOf(before, email)
				return [
					{ label: 'Account', value: agentText(`${email}: ${ACCOUNT_TEXT[to]}`) },
					...inIamNow(email),
					...(person === null ? [] : accountFacts(person, before === null ? undefined : reachOf(before, email), to, knownOf(before, email)?.gives ?? [])),
				]
			})
		case 'give':
			return [
				...(input.give ?? []).flatMap((grant) => [
					{ label: 'Gains access', value: agentText(`${grant.email}: ${roleText(grant)}`) },
					...inIamNow(grant.email),
					...issuedBy(grant.email),
				]),
				OWN_KEYS,
				...may(input.give ?? []),
			]
		case 'change':
			return [
				...(input.change ?? []).flatMap((change) => {
					const person = before === null ? null : personOf(before, change.email)
					const held = person === null ? undefined : heldExactly(person, change)
					return [
						{
							label: 'Changes access',
							value: agentText(`${change.email}: from role ${change.role}, ${scopeText(change.scope ?? null)}, to ${roleText(given(change))}`),
						},
						...(held === undefined ? [] : [{ label: 'The role now', value: ownText(heldText(held)) }]),
						...inIamNow(change.email),
						...(before === null || onlyShortens(before, change) ? [] : issuedBy(change.email)),
					]
				}),
				...((input.change ?? []).every((change) => before !== null && onlyShortens(before, change)) ? [] : [OWN_KEYS]),
				...may((input.change ?? []).map(given)),
			]
		case 'remove':
			return (input.remove ?? []).flatMap((removal) => {
				const { role } = removal
				const removed = before === null ? null : removedBy(before, removal)
				return [
					{
						label: 'Loses access',
						value: agentText(
							`${removal.email}: ${role === undefined ? `everything they hold at ${app}` : `role ${role}, ${scopeText(removal.scope ?? null)}`}`,
						),
					},
					...(removed === null ? [] : [{
						label: 'Taken away',
						value: ownText(removed.length === 0 ? 'nothing: they hold none of it' : removed.map(heldText).join('; ')),
					}]),
					...inIamNow(removal.email),
				]
			})
		case 'mail':
			return [
				...(input.mail ?? []).flatMap(({ email, link }) => {
					const known = before === null ? null : personOf(before, email)
					// Whom the request invites starts without a password.
					const password = before !== null && known === null ? 'disabled' : knownOf(before, email)?.mailed?.signsIn.password
					return [
						{ label: 'Mailed', value: agentText(`${email}: a link to ${LINK_TEXT[link]}`) },
						...inIamNow(email),
						...(link === 'password' && (password === 'disabled' || password === 'pending')
							? [{
								label: 'Signing in with a password',
								value: ownText(password === 'disabled' ? 'off for them now; the link turns it on' : 'on for them already, with no password set yet'),
							}]
							: []),
					]
				}),
				{
					label: 'The link',
					value: ownText(
						'goes only to the address IAM holds for the person and works once; neither you nor whoever asked sees it. '
							+ 'With it they sign in as themselves, with all they hold, at other applications too. An earlier link of this kind that an administrator sent stops working',
					),
				},
			]
	}
}

export const peopleKind = requestKind<PeopleInput, PeopleBefore>({
	kind: 'people',
	category: 'agent-grants',
	input: peopleInput,
	before: peopleBefore,
	coordinates: ({ appId, env }) => ({ appId, env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	shownToApprover: true,
	approverMayDecide: async (approver, { appId, env }) => administers(await approver.iamAdministration(), appEnvironmentId(appId, env)),
	refuseApprover: async (approver, input, stored) => {
		const before = stored()
		const gained = [...(input.give ?? []), ...(input.change ?? []).filter((change) => !onlyShortens(before, change)).map(given)]
		const refusal = await beyondOwnRights(
			{ administration: () => approver.iamAdministration(), standingAt: (app) => approver.iamStandingAt(app) },
			input,
			before,
			gained,
			input.accounts !== undefined,
		)
		return refusal !== null || input.mail === undefined ? refusal : mailRefusal(await approver.iamAdministration(), input, before)
	},
	admit: async (c, input) => {
		if (c.iamGrants === undefined) fail(503, 'this Control cannot reach IAM, so a request cannot change people; nothing was asked')
		if ((input.remove ?? []).some(({ role, scope }) => role === undefined && scope !== undefined)) {
			fail(400, 'a place without a role takes nothing away: name the role, or leave both out to take away everything')
		}
		if (stepsOf(input).length === 0) fail(400, 'name at least one person to invite, to mail, or whose account or role changes')
		assertDistinct(input)
		if (callsOf(input, () => 1) > MAX_IAM_CALLS) {
			fail(
				400,
				`one decision carries out at most ${MAX_ENTRIES} entries, or ${
					Math.floor(MAX_IAM_CALLS / removalCalls(1))
				} removals, or a mix of both (an entry counts ${ENTRY_CALLS}, a removal ${
					removalCalls(1)
				}, at most ${MAX_IAM_CALLS}); ask for the rest in another request`,
			)
		}
		const now = nowSeconds()
		if (gives(input).some(({ expiresAt }) => expiresAt !== undefined && expiresAt <= now)) fail(400, 'expiresAt must be in the future')
		const { roles } = await declaredAccess(c, input)
		for (const grant of gives(input)) {
			const role = roles.find(({ role }) => role === grant.role)
			if (role === undefined) {
				fail(400, `role \`${grant.role}\` is not one the approved contract of ${appOf(input)} declares; an agent asks only for a contract role`)
			}
			if (role.scope !== (grant.scope?.type ?? null)) {
				fail(
					400,
					role.scope === null
						? `role \`${role.role}\` is application-wide: ask for it without a scope`
						: `role \`${role.role}\` is granted in a value of \`${role.scope}\``,
				)
			}
		}
		await refuseWaiting(c, input)
	},
	captureBefore: beforeOf,
	execute: async (c, input, execution, before): Promise<RequestOutcome> => {
		const problems = stepsOf(input).map((step) => ({ step, problems: problemsOf(input, before, step) }))
		const first = problems.find((step) => step.problems.length > 0)
		const waiting = await waitsInIam(c, input)
		if (first !== undefined || waiting !== null) {
			const why = first === undefined ? [waiting] : problems.flatMap((step) => step.problems)
			const steps = stepsOf(input).map((step) => ({ step, outcome: 'not-started' }))
			// Not which step could not be done: the requester reads it, and it would say what IAM does not know.
			return { state: 'failed', error: `nothing was done: ${why.join('; ')}`, result: { steps } }
		}
		let entries = 0
		const finished = async (): Promise<void> => {
			entries++
			const progress = JSON.stringify({ finished: entries } satisfies z.infer<typeof peopleProgress>)
			if (!(await c.repositories.approvalRequests.recordProgress(execution.requestId, execution.operationId, progress, execution.lease.fence()))) {
				throw new Error('the request is no longer this execution')
			}
		}
		const outcome = await walkSteps(stepsOf(input), (step) => {
			execution.lease.assertHeld()
			return carryOut(c, input, execution, before, step, finished)
		}, stepFailure)
		if (outcome.state === 'unknown') throw new Error('a step reported no outcome')
		return outcome
	},
	follow: (c, input, execution, before) => walkSteps(stepsOf(input), (step) => observe(c, input, execution, before, step), stepFailure),
	describe: (input, before, result) => {
		const read = peopleResult.safeParse(result)
		return {
			summary: [ownText(`Change people of ${appOf(input)}: ${stepsOf(input).map((step) => stepSummary(input, step)).join('; ')}`)],
			facts: [{
				label: 'On approval',
				value: ownText('the steps run in this order, as your own changes in IAM. One that fails stops the rest, and what was done before it stays'),
			}],
			steps: stepsOf(input).map((step): ApprovalRequestStep => {
				const reported = read.success ? read.data.steps.find((item) => item.step === step) : undefined
				// Once it ran, its outcome says it: a problem of today, as an end that has passed, is none of it.
				const warnings = before === null ? [] : [
					...(read.success ? [] : problemsOf(input, before, step)).map((problem) => agentText(`${problem}. Approved as it is, nothing is done`)),
					...(step !== 'accounts' ? [] : (input.accounts ?? []).flatMap(({ email, to }) => {
						const person = personOf(before, email)
						return person === null ? [] : accountWarnings(person, reachOf(before, email), to).map(ownText)
					})),
					...(step !== 'invite' ? [] : (input.invite ?? []).flatMap(({ email, affiliation }) =>
						personOf(before, email) !== null
							? []
							: administratorWarnings(email, reachOf(before, email), { disabled: false, external: affiliation === 'external' }).map(agentText)
					)),
				]
				return {
					summary: [ownText(stepSummary(input, step))],
					facts: [
						...stepFacts(input, before, step),
						...(reported?.set === undefined
							? []
							: [{
								label: 'Finished before it failed',
								value: reported.set.length === 0 ? ownText('no entry as a whole') : agentText(reported.set.join(', ')),
							}]),
					],
					...(warnings.length === 0 ? {} : { warnings }),
					...(reported === undefined ? {} : { outcome: reported.outcome }),
				}
			}),
		}
	},
})

/** Why one approval cannot change roles there: IAM holds every change of a grant for a second administrator. */
async function waitsInIam(c: RequestKindContext, input: PeopleInput): Promise<string | null> {
	if (input.give === undefined && input.change === undefined && input.remove === undefined) return null
	const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
	return appEnv !== null && grantsWait(appEnv)
		? `the grants of ${appOf(input)} wait for a second administrator (grants: person), so one request cannot change a role there`
		: null
}

async function refuseWaiting(c: RequestKindContext, input: PeopleInput): Promise<void> {
	const waiting = await waitsInIam(c, input)
	if (waiting !== null) fail(409, waiting)
}
