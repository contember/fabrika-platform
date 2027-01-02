// A named policy of an application environment as a request (ADR-0083 §8): IAM's own role of chosen actions, created, or
// changed for everyone who holds it. Asking tells nobody whether one of that key is there or who holds it; how an
// approved request ended may.

import { appEnvironmentId, declaredActions } from '@fabrika/auth-core'
import { type ApprovalRequestStep, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { approvedAccess, approvedSnapshot } from '../../snapshot'
import { type AppGrant, appGrantSchema, type IamAppAccess, type IamGrantsReader, type IamPolicy, iamPolicySchema, type IamRole } from '../iam'
import { type RequestApprover, requestKind, type RequestKindContext, type RequestOutcome } from '../kind'
import { ADMIN_ROLE, counts, givesByGrants, givesFacts, heldGives, nowSeconds, refusedByIam } from './access'
import { heldText } from './grants'
import { agentText, appIdField, approvalRequestOf, envField, newName, outcomeOf, ownText } from './shared'
import { type CountedGrant, type GivenRole, givenRole, isGiven, newlyGivable } from './unlocked'

const MAX_ACTIONS = 200

const policyInput = z.object({
	appId: appIdField,
	env: envField,
	key: newName,
	name: z.string().min(1).max(200),
	description: z.string().max(1000).optional(),
	/** Everything the policy allows once it is approved, not what is added to it. */
	permissions: z.array(z.string().min(1).max(200)).min(1).max(MAX_ACTIONS),
})
type PolicyInput = z.infer<typeof policyInput>

const policyBefore = z.object({
	/** The policy of that key as IAM holds it; null for none. */
	policy: iamPolicySchema.nullable(),
	/** Set when the key is a role's of the application's own, or a built-in one, which no policy takes. */
	taken: z.literal(true).optional(),
	/** Whom the key gives what the policy allows, a grant left from a deleted one of the same key included. */
	holders: z.array(appGrantSchema),
	/** IAM answers only so many grants. */
	more: z.boolean(),
	/** What the policy as asked for, given application-wide, lets its holder give others by itself; absent when nothing. */
	gives: z.array(heldGives).optional(),
	/** What each holder may newly give others, judged with everything else they hold there. */
	unlocks: z.array(z.object({ principalId: z.string(), label: z.string(), gives: z.array(givenRole) })),
	/** The dimensions whose roles no endpoint gives, set where somebody may give others something. */
	ungiven: z.array(z.string()).optional(),
	/** The share links an action gained counts towards: whoever makes one lets anybody who has it do what it gives. */
	links: z.array(z.object({ mount: z.string(), dimension: z.string(), grants: z.array(z.string()) })),
	/** Set when IAM does not know the application, so it takes no policy. */
	unknownApp: z.literal(true).optional(),
	/** What of the policy the approved contract does not declare now. */
	undeclared: z.array(z.string()),
})
type PolicyBefore = z.infer<typeof policyBefore>

const appOf = ({ appId, env }: PolicyInput): string => appEnvironmentId(appId, env)

function readerOf(c: RequestKindContext): IamGrantsReader {
	return c.iamGrants ?? fail(503, 'this Control cannot reach IAM, so a request cannot change a policy; nothing was asked or changed')
}

const without = (of: readonly string[], from: readonly string[]): string[] => of.filter((action) => !from.includes(action)).sort()

/** Whether IAM holds the policy as the request asks for it. */
const isAsked = (input: PolicyInput, policy: PolicyBefore['policy'] | undefined): boolean =>
	policy !== null && policy !== undefined && policy.name === input.name && (policy.description ?? '') === (input.description ?? '')
	&& without(input.permissions, policy.permissions).length === 0 && without(policy.permissions, input.permissions).length === 0

/** Actions a grant or a policy may name, as the approved contract declares them; null without one. */
async function grantableOf(c: RequestKindContext, { appId, env }: PolicyInput): Promise<string[] | null> {
	const appEnv = await c.repositories.registry.getAppEnv(appId, env)
	const access = appEnv === null ? undefined : approvedAccess(approvedSnapshot(appEnv).snapshot)
	return access === undefined ? null : declaredActions(access.schema).filter(({ held }) => held !== 'relation').map(({ action }) => action)
}

/** What counts of `grants` now as IAM resolves it (`computeAuthority`), the policy `key` giving `policy`; nothing for null. */
function countedGrants(
	grants: readonly AppGrant[],
	roles: readonly IamRole[],
	{ adminActions }: IamAppAccess,
	{ key, policy }: { key: string; policy: readonly string[] | null },
): CountedGrant[] {
	const now = nowSeconds()
	return grants.flatMap(({ roleKey, permissions, scopeType, scopeValues, expiresAt, valueExpiresAt }) => {
		const given = roleKey === key ? policy : permissions ?? roles.find((role) => role.key === roleKey)?.permissions ?? null
		if (given === null) return []
		const counted = {
			roleKey,
			permissions: adminActions === null ? given : roleKey === ADMIN_ROLE ? adminActions : given.filter((action) => !action.includes('*')),
		}
		const places = scopeType === null
			? [{ ...counted, place: null, until: expiresAt }]
			: (scopeValues ?? []).map((value, index) => ({
				...counted,
				place: { type: scopeType, value },
				until: valueExpiresAt === undefined ? expiresAt : valueExpiresAt[index] ?? null,
			}))
		return places.filter(({ until }) => until === null || until > now)
	})
}

/**
 * What the change lets each person newly give: an action gained can be the one their other roles lacked. A key gives
 * nobody anything, whatever it holds.
 */
function unlocksOf(
	input: PolicyInput,
	policy: IamPolicy | null,
	access: IamAppAccess,
	{ grants, roles }: { grants: readonly AppGrant[]; roles: readonly IamRole[] },
): PolicyBefore['unlocks'] {
	const holders = new Map(
		grants.filter((grant) => grant.roleKey === input.key && grant.principal.type === 'user' && counts(grant))
			// IAM takes nothing a disabled person gives or sent, until they are enabled again.
			.map(({ principal }) => [principal.id, `${principal.label}${principal.disabled ? ' (once enabled again)' : ''}`]),
	)
	return [...holders].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([principalId, label]) => {
		const theirs = grants.filter(({ principal }) => principal.id === principalId)
		const gives = newlyGivable(
			access,
			countedGrants(theirs, roles, access, { key: input.key, policy: policy?.permissions ?? null }),
			countedGrants(theirs, roles, access, { key: input.key, policy: input.permissions }),
		)
		return gives.length === 0 ? [] : [{ principalId, label, gives }]
	})
}

async function beforeOf(c: RequestKindContext, input: PolicyInput): Promise<PolicyBefore> {
	const reader = readerOf(c)
	const app = appOf(input)
	const [declared, roles, policies, granted, access] = await Promise.all([
		grantableOf(c, input),
		reader.rolesAt(app),
		reader.policiesAt(app),
		reader.grantsAt(app),
		reader.accessAt(app),
	])
	const holders = granted.items.filter(({ roleKey }) => roleKey === input.key).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
	// Nobody may hold it yet: what it would let a holder give counts as held application-wide.
	const held = [{ roleKey: input.key, scopeType: null, expiresAt: null, permissions: input.permissions }]
	const gives = access === null ? [] : givesByGrants(access, held).map(({ mayGive, ...given }) => {
		const roles = (mayGive ?? []).filter(({ role }) => isGiven(access, role))
		return { ...given, ...(roles.length === 0 ? {} : { mayGive: roles }) }
	})
	const policy = policies?.find(({ key }) => key === input.key) ?? null
	const gained = without(input.permissions, policy?.permissions ?? [])
	const taken = roles.some(({ key, origin }) => key === input.key && origin !== 'custom')
	const unlocks = access === null || taken ? [] : unlocksOf(input, policy, access, { grants: granted.items, roles })
	const memberships = [...access?.roles.values() ?? []].flatMap(({ member }) => (member === undefined ? [] : [member.scope]))
	const ungiven = gives.length + unlocks.length === 0 ? [] : [...new Set(memberships)].filter((type) => access?.givenIn.has(type) === false).sort()
	return {
		policy,
		...(taken ? { taken: true } : {}),
		holders,
		more: granted.more,
		...(gives.length === 0 ? {} : { gives }),
		unlocks,
		...(ungiven.length === 0 ? {} : { ungiven }),
		links: [...access?.links ?? []].filter(([, { issuedBy, grants }]) => [issuedBy, ...grants].some((action) => gained.includes(action)))
			.map(([mount, { dimension, grants }]) => ({ mount, dimension, grants })),
		...(policies === null ? { unknownApp: true } : {}),
		undeclared: without(input.permissions, declared ?? []),
	}
}

/** What approving could not carry out: the page warns of it, and an execution refuses it. */
function problemsOf(input: PolicyInput, before: PolicyBefore): string[] {
	return [
		...(before.unknownApp === true ? [`IAM does not know ${appOf(input)}; deploy it first`] : []),
		...(before.undeclared.length > 0
			? [`the approved contract of ${appOf(input)} no longer declares ${before.undeclared.join(', ')} for a grant`]
			: []),
		...(before.taken === true ? [`${input.key} is a role of the application or of IAM itself, and no policy takes its key`] : []),
		...(before.more ? [`${appOf(input)} has more grants in IAM than one request can show, so it cannot name everyone the change reaches`] : []),
	]
}

/** A policy is an installation administrator's in IAM too (`policies.create`). */
export const policyRefusal = async (approver: RequestApprover): Promise<string | null> =>
	(await approver.iamAdministration())?.kind === 'installation'
		? null
		: 'a policy is changed only by an administrator of the installation in IAM; another person decides it'

function givenText({ role, where, until, longer, may, further }: GivenRole): string {
	const end = until === null ? '' : ` until ${new Date(until * 1000).toISOString()}`
	const kept = longer === true ? `, longer than now${until === null ? ', without an end' : ''}` : ''
	const next = further.length === 0 ? '' : `; who gets it may give ${further.join(', ')}, where they hold its actions`
	return `${role} ${where}${end}${kept} (may ${may.length === 0 ? 'do nothing by itself' : may.join(', ')}${next})`
}

function facts(input: PolicyInput, before: PolicyBefore | null): ApprovalRequestStep['facts'] {
	const asked = [...input.permissions].sort().join(', ')
	const described: ApprovalRequestStep['facts'] = [
		{ label: 'Policy', value: agentText(input.key) },
		{ label: 'Name', value: agentText(input.name) },
		...(input.description === undefined ? [] : [{ label: 'Description', value: agentText(input.description) }]),
		{ label: 'Allows', value: agentText(asked) },
	]
	if (before === null) return described
	const { policy } = before
	const gains = without(input.permissions, policy?.permissions ?? [])
	const loses = without(policy?.permissions ?? [], input.permissions)
	const holders = before.holders.filter(counts)
	return [
		...described,
		...(policy === null
			? [{
				label: 'In IAM',
				value: ownText(
					before.unknownApp === true ? `IAM does not know ${appOf(input)}` : `no policy of the key ${input.key} at ${appOf(input)}: it is new`,
				),
			}]
			: [
				{ label: 'In IAM', value: ownText(`a policy of the key ${input.key} is there and is replaced`) },
				...(policy.name === input.name ? [] : [{ label: 'Name in IAM', value: agentText(policy.name) }]),
				...((policy.description ?? '') === (input.description ?? '') ? [] : [{
					label: input.description === undefined ? 'Description in IAM, removed' : 'Description in IAM',
					value: policy.description === undefined || policy.description === '' ? ownText('none') : agentText(policy.description),
				}]),
				{ label: 'Gains', value: ownText(gains.length === 0 ? 'no action' : gains.join(', ')) },
				{ label: 'Loses', value: ownText(loses.length === 0 ? 'no action' : loses.join(', ')) },
			]),
		...givesFacts(before.gives ?? []).map(({ value }) => ({ label: 'Given application-wide, it lets its holder give others', value })),
		...before.unlocks.flatMap(({ label, gives }) => {
			const may = gives.filter(({ invitation }) => invitation !== 'only')
			const invited = gives.filter(({ invitation }) => invitation !== undefined)
			return [
				...(may.length === 0
					? []
					: [{ label: `${label} may newly give others, with what else they hold`, value: ownText(may.map(givenText).join('; ')) }]),
				...(invited.length === 0
					? []
					: [{ label: 'Open invitations', value: ownText(`one that ${label} sent can be accepted: ${invited.map(givenText).join('; ')}`) }]),
			]
		}),
		...(before.ungiven ?? []).map((type) => ({
			label: `Roles in a ${type}`,
			value: ownText(
				`no endpoint gives them now, but an invitation sent while one did can still be accepted; `
					+ 'whoever accepts one may make the invitations they sent themselves count again',
			),
		})),
		...before.links.map(({ mount, dimension, grants }) => ({
			label: `Share link ${mount}`,
			value: ownText(
				`whoever holds all it takes makes one for a ${dimension}, which lets anybody who has the link ${grants.join(', ')}; `
					+ 'an action gained here is part of what it takes',
			),
		})),
		...(holders.length === 0
			? [{ label: 'Who holds it', value: ownText('nobody') }]
			: [
				...holders.map(({ principal, ...grant }) => ({
					label: before.taken === true ? 'Holds the role of this key' : policy === null ? 'Holds it at once' : 'Holds it',
					value: ownText(
						`${principal.label}${principal.type === 'service' ? ' (a key)' : ''}${principal.disabled ? ' (disabled)' : ''}: ${heldText(grant)}${
							policy === null && before.taken !== true ? ', by a grant left from a policy or role of this key that is gone' : ''
						}`,
					),
				})),
				{
					label: 'Also for their keys and agents',
					value: ownText('it counts for their own keys and the agents they allowed, and what they issued for others acts as far as they may'),
				},
			]),
	]
}

export const policyKind = requestKind<PolicyInput, PolicyBefore>({
	kind: 'policy',
	category: 'agent-grants',
	input: policyInput,
	before: policyBefore,
	coordinates: ({ appId, env }) => ({ appId, env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	shownToApprover: true,
	approverMayDecide: async (approver) => await policyRefusal(approver) === null,
	refuseApprover: (approver) => policyRefusal(approver),
	admit: async (c, input) => {
		readerOf(c)
		if (new Set(input.permissions).size !== input.permissions.length) fail(400, 'permissions names an action twice')
		const declared = await grantableOf(c, input)
		if (declared === null) {
			fail(409, `${appOf(input)} has no approved contract, so there is nothing to take a policy's actions from; deploy it first`)
		}
		const unknown = without(input.permissions, declared)
		if (unknown.length > 0) {
			fail(
				400,
				`${unknown.join(', ')}: not an action the approved contract of ${appOf(input)} declares for a grant; a policy names exact actions, no wildcard`,
			)
		}
	},
	captureBefore: beforeOf,
	execute: async (c, input, execution, before): Promise<RequestOutcome> => {
		const problems = problemsOf(input, before)
		if (problems.length > 0) return { state: 'failed', error: `nothing was done: ${problems.join('; ')}` }
		const row = await c.repositories.approvalRequests.get(execution.requestId)
		if (row === null) throw new Error('the request is gone')
		const approvalRequest = approvalRequestOf(row)
		const { key, name, description, permissions } = input
		const policy = { name, ...(description === undefined ? {} : { description }), permissions }
		return outcomeOf(async () => {
			const iam = c.iamApprover ?? fail(409, 'Control cannot reach IAM with your console session')
			execution.lease.assertHeld()
			try {
				if (before.policy === null) await iam.createPolicy({ app: appOf(input), policy: { key, ...policy }, approvalRequest })
				else await iam.updatePolicy({ app: appOf(input), key, policy, expected: before.policy, approvalRequest })
			} catch (cause) {
				refusedByIam(cause, 'the policy')
			}
			return { key }
		})
	},
	follow: async (c, input) => {
		if (c.iamGrants === undefined) return { state: 'unknown' }
		const policies = await c.iamGrants.policiesAt(appOf(input))
		return isAsked(input, policies?.find(({ key }) => key === input.key))
			? { state: 'executed', result: { key: input.key } }
			: {
				state: 'failed',
				error: 'IAM does not hold the policy as it was approved: it was not written, or was changed since; ask again if it is still needed',
			}
	},
	describe: (input, before, result) => ({
		summary: [ownText('Set the named policy '), agentText(input.key), ownText(` of ${appOf(input)}`)],
		facts: facts(input, before),
		...(before === null || result !== null || problemsOf(input, before).length === 0
			? {}
			: { warnings: problemsOf(input, before).map((problem) => ownText(`${problem}. Approved as it is, nothing is done`)) }),
	}),
})
