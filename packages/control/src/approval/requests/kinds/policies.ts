// A named policy of an application environment as a request (ADR-0083 §8): IAM's own role of chosen actions, created, or
// changed for everyone who holds it. Whoever asks is not told whether one of that key is there, or who holds it.

import { appEnvironmentId } from '@fabrika/auth-core'
import { type ApprovalRequestStep, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { approvedAccess, approvedSnapshot } from '../../snapshot'
import { appGrantSchema, type IamGrantsReader, iamPolicySchema } from '../iam'
import { type RequestApprover, requestKind, type RequestKindContext, type RequestOutcome } from '../kind'
import { counts, givesByGrants, givesFacts, heldGives, refusedByIam } from './access'
import { heldText } from './grants'
import { agentText, appIdField, approvalRequestOf, envField, newName, outcomeOf, ownText } from './shared'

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
	/** What the policy as asked for lets a holder give others; absent when nothing does. */
	gives: z.array(heldGives).optional(),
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

async function beforeOf(c: RequestKindContext, input: PolicyInput): Promise<PolicyBefore> {
	const reader = readerOf(c)
	const app = appOf(input)
	const [roles, policies, granted, access] = await Promise.all([
		reader.rolesAt(app),
		reader.policiesAt(app),
		reader.grantsAt(app),
		reader.accessAt(app),
	])
	const holders = granted.items.filter(({ roleKey }) => roleKey === input.key).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
	// Nobody may hold it yet: what it would let a holder give counts as held application-wide.
	const held = [{ roleKey: input.key, scopeType: null, expiresAt: null, permissions: input.permissions }]
	const gives = access === null ? [] : givesByGrants(access, held)
	return {
		policy: policies?.find(({ key }) => key === input.key) ?? null,
		...(roles.some(({ key, origin }) => key === input.key && origin !== 'custom') ? { taken: true } : {}),
		holders,
		more: granted.more,
		...(gives.length === 0 ? {} : { gives }),
	}
}

/** What approving could not carry out: the page warns of it, and an execution refuses it. */
function problemsOf(input: PolicyInput, before: PolicyBefore): string[] {
	return [
		...(before.taken === true ? [`${input.key} is a role of the application or of IAM itself, and no policy takes its key`] : []),
		...(before.more ? [`${appOf(input)} has more grants in IAM than one request can show, so it cannot name everyone the change reaches`] : []),
	]
}

const refusalOf = async (approver: RequestApprover): Promise<string | null> =>
	(await approver.iamAdministration())?.kind === 'installation'
		? null
		: 'a policy is changed only by an administrator of the installation in IAM; another person decides it'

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
			? [{ label: 'In IAM', value: ownText(`no policy of the key ${input.key} at ${appOf(input)}: it is new`) }]
			: [
				{ label: 'In IAM', value: ownText(`a policy of the key ${input.key} is there, named ${policy.name}, and is replaced`) },
				{ label: 'Gains', value: ownText(gains.length === 0 ? 'no action' : gains.join(', ')) },
				{ label: 'Loses', value: ownText(loses.length === 0 ? 'no action' : loses.join(', ')) },
			]),
		...givesFacts(before.gives ?? []),
		...(holders.length === 0
			? [{ label: 'Who holds it', value: ownText('nobody') }]
			: [
				...holders.map(({ principal, ...grant }) => ({
					label: policy === null ? 'Holds it at once' : 'Holds it',
					value: ownText(
						`${principal.label}${principal.type === 'service' ? ' (a key)' : ''}${principal.disabled ? ' (disabled)' : ''}: ${heldText(grant)}${
							policy === null ? ', by a grant left from a deleted policy of this key' : ''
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
	// A policy is an installation administrator's in IAM too (`policies.create`).
	approverMayDecide: async (approver) => await refusalOf(approver) === null,
	refuseApprover: (approver) => refusalOf(approver),
	admit: async (c, input) => {
		readerOf(c)
		if (new Set(input.permissions).size !== input.permissions.length) fail(400, 'permissions names an action twice')
		const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
		const access = appEnv === null ? undefined : approvedAccess(approvedSnapshot(appEnv).snapshot)
		if (access === undefined) {
			fail(409, `${appOf(input)} has no approved contract, so there is nothing to take a policy's actions from; deploy it first`)
		}
		const declared = access.schema.actions.map(({ action }) => action)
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
				else await iam.updatePolicy({ app: appOf(input), key, policy, approvalRequest })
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
