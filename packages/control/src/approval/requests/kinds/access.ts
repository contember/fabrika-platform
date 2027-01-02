// The first access of a new application, as a step of its setup request (ADR-0083 §8, `setup.ts`): the roles of the
// commit's contract that people gain once a person approves the whole. IAM knows no role of an application before its
// schema, which a deploy writes only once its version is live, so the step writes the schema of exactly the commit that
// was approved, then makes each grant as the approver's own console grant. People are named by their address: IAM's ids
// are not the requester's to know, and whether IAM knows an address is never told to them.

import { RpcError } from '@fabrika/app'
import { appEnvironmentId, canonicalJson, normalizeEmailIdentity } from '@fabrika/auth-core'
import type { AccessMapDto, AccessMapRoleDto, ApprovalRequestStep, GivenOnRoleDto } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { isIamUnavailable, writeIamSchema } from '../../../iam-schema'
import { type Gives, givesOf, type Giving } from '../../access-map'
import { type AccessSnapshot, approvedAccess } from '../../snapshot'
import { administers, appGrantSchema, type CurrentGrant, type HeldGrant, heldGrantSchema } from '../iam'
import type { RequestActionContext, RequestApprover, RequestExecution, RequestExecutionContext, RequestKindContext } from '../kind'
import { endAt, givesFields, heldGrants, heldText, isAskedGrant, roleSchema, scopeText } from './grants'
import { agentText, approvalRequestOf, MAX_LISTED, ownText } from './shared'

const SCHEMA_WRITE_TIMEOUT_MS = 30_000
/** The latest end IAM stores. */
const MAX_EXPIRY = 2_147_483_647

export const firstGrant = z.object({
	/** Without invisible and direction characters, which would show as another address. */
	email: z.string().max(320).regex(/^[^\s@\p{C}\p{DI}]+@[^\s@\p{C}\p{DI}]+$/u, 'a person is named by their address'),
	role: z.string().min(1).max(200),
	/** The value of the role's dimension a membership role is granted in; absent for an application-wide role. */
	scope: z.object({
		type: z.string().min(1).max(200),
		value: z.string().min(1).max(200).regex(/^[^\p{C}\p{DI}]+$/u, 'a place is named without invisible characters'),
	})
		.optional(),
	/** Unix seconds: the grant ends then; absent, it has no end. */
	expiresAt: z.number().int().max(MAX_EXPIRY).optional(),
})
export type FirstGrant = z.infer<typeof firstGrant>

export const firstGrantsField = z.array(firstGrant).max(MAX_LISTED).optional()

/** What each grant binds: the role as the commit declares it, and the person as IAM knows them now. */
export const accessBefore = z.array(z.object({
	role: roleSchema,
	/** Null when IAM knows no person with the address. */
	person: z.object({
		id: z.string(),
		label: z.string(),
		disabled: z.boolean(),
		external: z.boolean(),
		grants: z.array(heldGrantSchema),
	}).nullable(),
}))
export type AccessBefore = z.infer<typeof accessBefore>

export const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/** A grant as its step names it, in what the requester asked. */
export const grantName = (grant: FirstGrant): string => `${grant.email} ${grant.role}${grant.scope === undefined ? '' : ` ${scopeText(grant.scope)}`}`

/** Refuse, when asked, what needs neither the commit nor IAM's people to be refused. */
export function assertFirstGrants(c: RequestActionContext, grants: readonly FirstGrant[]): void {
	if (c.iamGrants === undefined || c.iamSchema === undefined) {
		fail(503, 'this Control cannot reach IAM, so a request cannot give a role; nothing was asked')
	}
	const names = grants.map((grant) => grantName({ ...grant, email: normalizeEmailIdentity(grant.email) }))
	const repeated = names.find((name, index) => names.indexOf(name) !== index)
	if (repeated !== undefined) fail(400, `the same role is asked twice: ${repeated}`)
	if (grants.some(({ expiresAt }) => expiresAt !== undefined && expiresAt <= nowSeconds())) fail(400, 'expiresAt must be in the future')
}

/** The declared role of each grant; throws `refuse`'s error for one the commit does not declare, or asked in another scope. */
export function rolesOf(grants: readonly FirstGrant[], access: AccessMapDto, refuse: (reason: string) => Error): AccessMapRoleDto[] {
	return grants.map((grant) => {
		const role = access.roles.find((candidate) => candidate.role === grant.role)
		if (role === undefined) throw refuse('a role that is asked for is not one its contract declares')
		if (role.scope !== (grant.scope?.type ?? null)) throw refuse('a role is asked for in another scope than its contract grants it in')
		return role
	})
}

export async function accessBeforeOf(
	c: RequestKindContext,
	app: string,
	grants: readonly FirstGrant[],
	roles: readonly AccessMapRoleDto[],
): Promise<AccessBefore> {
	const reader = c.iamGrants ?? fail(503, 'Control cannot reach IAM to read whom the request gives a role; nothing was asked or granted')
	const before: AccessBefore = []
	// One call for all of them: on Workers a decision makes only so many (`MAX_IAM_CALLS`).
	const asked = [...new Map(grants.map(({ email }) => [normalizeEmailIdentity(email), email]))]
	const { people } = asked.length === 0 ? { people: [] } : await reader.accounts(asked.map(([, email]) => email), app)
	const personOf = new Map(asked.map(([mailbox], index) => [mailbox, people[index]?.person ?? null]))
	for (const [index, grant] of grants.entries()) {
		const role = roles[index]
		if (role === undefined) throw new Error('a grant without its role')
		const person = personOf.get(normalizeEmailIdentity(grant.email)) ?? null
		before.push({
			role,
			person: person === null ? null : {
				id: person.id,
				label: person.label,
				disabled: person.disabled,
				external: person.external,
				grants: heldGrants(person.grants),
			},
		})
	}
	return before
}

export type Bound = AccessBefore[number]

/** IAM's own role, which reaches everything the contract declares whatever roles that names. */
export const ADMIN_ROLE = 'admin'

/** A grant that lets its holder give others a role until it ends, and what it lets them give. */
export const heldGives = z.object({ held: z.string(), expiresAt: z.number().nullable(), ...givesFields })
type HeldGives = z.infer<typeof heldGives>

/** What of `grants` lets its holder give others a role, ended or not: an end that passes changes nothing a request binds. */
export function givesByGrants(
	giving: Giving,
	grants: readonly (Pick<HeldGrant, 'roleKey' | 'scopeType' | 'expiresAt'> & { readonly permissions: readonly string[] })[],
): HeldGives[] {
	return grants.flatMap(({ roleKey, scopeType, permissions, expiresAt }) => {
		const held = roleKey === null
			? `Actions ${permissions.join(', ')}`
			: `${roleKey === ADMIN_ROLE || giving.roles.has(roleKey) ? 'Role' : 'Policy'} ${roleKey}`
		const gives = givesOf(giving, { role: roleKey, permissions, global: scopeType === null })
		return givesText(gives) === null
			? []
			: [{ key: canonicalJson({ held, inPlace: scopeType !== null, expiresAt }), gives: { held, expiresAt, ...gives } }]
	}).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ gives }) => gives)
}

/** One line for each different thing that what counts now lets its holder give. */
export function givesFacts(gives: readonly HeldGives[]): ApprovalRequestStep['facts'] {
	const facts = new Map<string, ApprovalRequestStep['facts'][number]>()
	for (const { held, expiresAt, ...given } of gives) {
		const text = givesText(given)
		if (text !== null && counts({ expiresAt })) facts.set(`${held}\n${text}`, { label: `${held} may give others`, value: agentText(text) })
	}
	return [...facts.values()]
}

/** The grants an earlier application of the same id left that the commit's contract makes count again. */
export const earlierHolders = z.object({
	grants: z.array(appGrantSchema),
	more: z.boolean(),
	/** The named policies of IAM's own that some of them hold, which no schema write removes. */
	policies: z.array(z.object({ key: z.string(), permissions: z.array(z.string()) })),
	/** What of it lets its holder give others a role; absent when nothing does. */
	giving: z.array(heldGives).optional(),
})
type EarlierHolders = z.infer<typeof earlierHolders>

/** Null where Control reaches no IAM to read them from, which the page then says. */
export async function earlierHoldersOf(c: RequestKindContext, app: string, contract: Giving): Promise<EarlierHolders | null> {
	if (c.iamGrants === undefined) return null
	const { items, more } = await c.iamGrants.grantsAt(app)
	const policies = (await c.iamGrants.rolesAt(app)).filter(({ key, origin }) => origin === 'custom' && items.some(({ roleKey }) => roleKey === key))
		.map(({ key, permissions }) => ({ key, permissions }))
	const gives = (roleKey: string): boolean => roleKey === ADMIN_ROLE || contract.roles.has(roleKey) || policies.some(({ key }) => key === roleKey)
	const grants = items.filter(({ roleKey }) => roleKey === null || gives(roleKey))
	const permissionsOf = ({ roleKey, permissions }: (typeof grants)[number]): readonly string[] =>
		permissions ?? (roleKey === ADMIN_ROLE
			? ['*']
			: policies.find(({ key }) => key === roleKey)?.permissions ?? contract.roles.get(roleKey ?? '')?.permissions ?? [])
	const giving = givesByGrants(contract, grants.map((grant) => ({ ...grant, permissions: permissionsOf(grant) })))
	return { grants, more, policies, ...(giving.length === 0 ? {} : { giving }) }
}

export const counts = ({ expiresAt }: Pick<HeldGrant, 'expiresAt'>): boolean => expiresAt === null || expiresAt > nowSeconds()

export const reachesEarlierHolders = (earlier: EarlierHolders | undefined): boolean =>
	earlier !== undefined && (earlier.more || earlier.grants.some(counts))

/** IAM answers only so many grants: a page that cannot name them all offers nothing to approve. */
export function earlierProblems(earlier: EarlierHolders | undefined): string[] {
	return earlier?.more === true
		? ['an earlier application of this name left more grants in IAM than one request can show; take them away in the console first']
		: []
}

/** Who holds a role again once the commit's contract is in force. */
export function earlierFacts(earlier: EarlierHolders | undefined, app: string): ApprovalRequestStep['facts'] {
	if (earlier === undefined) return []
	const reached = earlier.grants.filter(counts)
	if (reached.length === 0) return [{ label: 'From an earlier application', value: ownText(`nobody holds a role at ${app} from before`) }]
	const held = new Set(reached.map(({ roleKey }) => roleKey))
	const policies = earlier.policies.filter(({ key }) => held.has(key))
		.map(({ key, permissions }) => ({ label: `Policy ${key} may`, value: ownText(permissions.join(', ')) }))
	return [
		...reached.map((grant) => ({
			label: 'Holds access again',
			value: ownText(
				`${grant.principal.label}${grant.principal.type === 'service' ? ' (a key)' : ''}${grant.principal.disabled ? ' (disabled)' : ''}: ${
					heldText(grant)
				}, from an earlier application of this name`,
			),
		})),
		...policies,
		...givesFacts(earlier.giving ?? []),
		issuedByThem(app),
	]
}

/** IAM answers no list of these before the application's schema is there; they hold no more than their issuer does. */
const issuedByThem = (app: string): ApprovalRequestStep['facts'][number] => ({
	label: 'Keys, share links and invitations',
	value: ownText(
		`any that these people issued for others at ${app} in an earlier application of this name act again, as far as the person may, `
			+ 'and an open invitation they sent can be accepted. A role counts for their own keys and the agents they allowed too',
	),
})

export const holdsAsAsked = (grant: FirstGrant, held: Pick<HeldGrant, 'scopeValues' | 'expiresAt' | 'valueExpiresAt'>): boolean =>
	endAt(held, grant.scope ?? null) === (grant.expiresAt ?? null)

export const asAsked = ({ role, scope }: FirstGrant) => ({ role, scope: scope ?? null })

/** Why IAM would refuse the grant, known before anything is done; null when nothing says so. */
export function grantProblem(grant: FirstGrant, { role, person }: Bound): string | null {
	if (person === null) return `IAM knows no person with the address ${grant.email}; invite them first`
	if (person.external && !role.external) {
		return `${grant.email} is from outside the organization, and the application does not declare ${role.role} for such people`
	}
	const held = person.grants.find((candidate) => isAskedGrant(asAsked(grant), candidate))
	if (held !== undefined && !holdsAsAsked(grant, held)) {
		return `${grant.email} already holds ${heldText(held)}; change that grant in the console, or ask for the same end`
	}
	if (grant.expiresAt !== undefined && grant.expiresAt <= nowSeconds()) return `the role of ${grant.email} would already have ended`
	return null
}

/** What approving could not carry out, which the page warns of and an execution refuses before its first step. */
export function accessProblems(grants: readonly FirstGrant[], before: AccessBefore): string[] {
	return grants.flatMap((grant, index) => {
		const bound = before[index]
		const problem = bound === undefined ? 'a grant has no before-state' : grantProblem(grant, bound)
		return problem === null ? [] : [problem]
	})
}

/** IAM grants only what its caller administers, and the grants are made as the approver. */
export async function refuseNonAdministrator(approver: RequestApprover, app: string): Promise<string | null> {
	return administers(await approver.iamAdministration(), app)
		? null
		: `approving gives the roles as you, and you do not administer ${app} in IAM; another person decides it`
}

/** Write the approved commit's roles to IAM, so that they can be granted before its version is live. */
export async function writeFirstSchema(
	c: RequestExecutionContext,
	execution: RequestExecution,
	coordinates: { readonly appId: string; readonly env: string },
	candidate: AccessSnapshot,
): Promise<string | null> {
	const access = approvedAccess(candidate)
	if (access === undefined || c.iamSchema === undefined) return 'Control cannot write the roles of the application to IAM'
	execution.lease.assertHeld()
	const app = appEnvironmentId(coordinates.appId, coordinates.env)
	try {
		await writeIamSchema(
			c.iamSchema,
			{ app, schema: access.schema, signal: AbortSignal.any([execution.signal, AbortSignal.timeout(SCHEMA_WRITE_TIMEOUT_MS)]) },
			(lines) => {
				for (const line of lines) console.info(`approval request ${execution.requestId}: ${line}`)
			},
		)
	} catch (cause) {
		execution.signal.throwIfAborted()
		// A schema grants nothing by itself, and the deploy writes it again, so one IAM took after all does no harm.
		const why = isIamUnavailable(cause) || !(cause instanceof Error) ? 'it did not answer' : cause.message
		return `IAM did not take the roles of the application, so nobody gained one: ${why}`
	}
	// That the schema is there: what an interrupted step is told by (`observe`).
	await c.repositories.registry.recordAppEnvIamDigest(coordinates.appId, coordinates.env, access.contractDigest)
	return null
}

/** IAM's refusal of the approver's own change is an outcome; anything else leaves it unknown, for the sweep to observe. */
export function refusedByIam(cause: unknown, what: string): never {
	if (cause instanceof RpcError && cause.httpStatus === 401) fail(409, `IAM did not take ${what}: your console session ended meanwhile`)
	if (cause instanceof RpcError && cause.httpStatus !== undefined && cause.httpStatus >= 400 && cause.httpStatus < 500) {
		fail(409, `IAM refused ${what}: ${cause.message}`)
	}
	throw cause
}

/** Make one grant as the approver; throws `ControlApiError` for a refusal, anything else leaves the outcome unknown. */
export async function giveRole(
	c: RequestExecutionContext,
	execution: RequestExecution,
	app: string,
	grant: FirstGrant,
	{ person }: Bound,
): Promise<void> {
	const iam = c.iamApprover ?? fail(409, 'Control cannot reach IAM with your console session')
	const row = await c.repositories.approvalRequests.get(execution.requestId)
	if (row === null || person === null) fail(409, 'IAM knows no such person')
	if (grant.expiresAt !== undefined && grant.expiresAt <= nowSeconds()) fail(409, 'the role would already have ended')
	const isHeld = (held: CurrentGrant | HeldGrant): boolean => isAskedGrant(asAsked(grant), held) && holdsAsAsked(grant, held)
	if (person.grants.some(isHeld)) {
		// Read again: what the person held when it was approved may have been taken since.
		if ((await c.iamGrants?.principalAt(person.id, app))?.grants.some(isHeld) === true) return
		fail(409, 'the person no longer holds the role they held when it was approved')
	}
	execution.lease.assertHeld()
	try {
		const outcome = await iam.createGrant({
			principalId: person.id,
			roleKey: grant.role,
			app,
			...(grant.scope === undefined ? {} : { scopeType: grant.scope.type, scopeValue: grant.scope.value }),
			...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
			approvalRequest: approvalRequestOf(row),
		})
		if (outcome.kind === 'requested') fail(409, `IAM waits for a second administrator (grant request ${outcome.grantRequestId})`)
	} catch (cause) {
		refusedByIam(cause, 'the grant')
	}
}

/** The grants an interrupted execution made, by name; null when IAM cannot be asked. */
export async function givenRoles(
	c: RequestKindContext,
	requestId: string,
	app: string,
	grants: readonly FirstGrant[],
	bound: AccessBefore,
): Promise<string[] | null> {
	const row = await c.repositories.approvalRequests.get(requestId)
	if (c.iamGrants === undefined || row === null) return null
	const given: string[] = []
	for (const [index, grant] of grants.entries()) {
		const person = bound[index]?.person ?? null
		if (person === null) break
		// One held before counts where it was this role then; the approver's own new one otherwise. Another person's is neither.
		const before = new Map(person.grants.map((held) => [held.id, isAskedGrant(asAsked(grant), held) && holdsAsAsked(grant, held)]))
		const made = (held: CurrentGrant): boolean =>
			isAskedGrant(asAsked(grant), held) && holdsAsAsked(grant, held) && (before.get(held.id) ?? held.grantedBy === row.decided_by_id)
		// In order, so the first that is missing is where it stopped: one after it was held before, which is not the requester's to learn.
		if ((await c.iamGrants.principalAt(person.id, app))?.grants.some(made) !== true) break
		given.push(grantName(grant))
	}
	return given
}

export const endText = (expiresAt: number | undefined): string =>
	expiresAt === undefined ? 'without an end' : `until ${new Date(expiresAt * 1000).toISOString()}`

/** How many people the grants name: two spellings of one mailbox are one. */
export const peopleIn = (grants: readonly FirstGrant[]): number => new Set(grants.map(({ email }) => normalizeEmailIdentity(email))).size

/** Who gains which role, where and until when; with `before`, also what each role may do and who the person is in IAM. */
export function accessFacts(grants: readonly FirstGrant[], before: AccessBefore | null, app: string): ApprovalRequestStep['facts'] {
	const facts: ApprovalRequestStep['facts'] = []
	for (const [index, grant] of grants.entries()) {
		facts.push({
			label: 'Gains access',
			value: agentText(`${grant.email}: role ${grant.role}, ${scopeText(grant.scope ?? null)}, ${endText(grant.expiresAt)}`),
		})
		const bound = before?.[index]
		if (bound === undefined || bound.person === null) continue
		facts.push(personFact(bound.person, app))
	}
	if (before !== null && before.length > 0) facts.push(issuedByThem(app))
	return [...facts, ...roleFacts((before ?? []).map(({ role }) => role))]
}

/** The person as IAM knows them, and what they hold at the application now. */
export function personFact(person: NonNullable<Bound['person']>, app: string): ApprovalRequestStep['facts'][number] {
	const marks = [...(person.external ? ['from outside the organization'] : []), ...(person.disabled ? ['disabled, so they cannot sign in'] : [])]
	return {
		label: 'In IAM',
		value: ownText(
			`${person.label}${marks.length === 0 ? '' : ` (${marks.join('; ')})`}, holds ${
				person.grants.length === 0 ? 'nothing' : person.grants.map(heldText).join('; ')
			} at ${app} now`,
		),
	}
}

/** What each role may do, and whom its holder may give which role, once per role. */
export function roleFacts(roles: readonly AccessMapRoleDto[]): ApprovalRequestStep['facts'] {
	const facts: ApprovalRequestStep['facts'] = []
	for (const role of new Map(roles.map((role) => [role.role, role])).values()) {
		const may = [...role.actions, ...role.via.flatMap((via) => via.actions.map((action) => `${action} through ${via.relation}`))]
		facts.push({ label: `Role ${role.role} may`, value: agentText(may.length === 0 ? 'nothing by itself' : may.join(', ')) })
		const gives = givesText(role)
		if (gives !== null) facts.push({ label: `Role ${role.role} may give others`, value: agentText(gives) })
	}
	return facts
}

/** The roles a holder may give without anybody's further approval; null for a role that gives none. */
function givesText({ mayGive = [], mayCreate = [], managesPeople }: Gives): string | null {
	const mayText = ({ may }: GivenOnRoleDto): string => `(may ${may.length === 0 ? 'do nothing by itself' : may.join(', ')})`
	const roles = mayGive.map((given) => {
		const { role, scope, created } = given
		return `${role}, ${scope === null ? 'application-wide' : `in a ${scope}${created === true ? ' they create' : ''}`} ${mayText(given)}`
	})
	const creators = mayCreate.map((given) => `who creates a ${given.scope ?? 'place'} holds ${given.role} there ${mayText(given)}`)
	const people = managesPeople === true ? ['any other application-wide role whose every action they hold'] : []
	const all = [...roles, ...people, ...creators]
	return all.length === 0 ? null : all.join('; ')
}
