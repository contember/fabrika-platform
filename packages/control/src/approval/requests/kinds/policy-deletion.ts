// The deletion of a named policy as a request (ADR-0083 §8): it always takes a passkey. Whoever asks is not told whether
// the policy is there, or who holds it.

import { RpcError } from '@fabrika/app'
import { appEnvironmentId } from '@fabrika/auth-core'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { appGrantSchema, iamPolicySchema } from '../iam'
import { requestKind } from '../kind'
import { counts, refusedByIam } from './access'
import { heldText } from './grants'
import { policyRefusal } from './policies'
import { agentText, appIdField, approvalRequestOf, envField, newName, outcomeOf, ownText } from './shared'

const deletePolicyInput = z.object({ appId: appIdField, env: envField, key: newName })
type DeletePolicyInput = z.infer<typeof deletePolicyInput>

const deletePolicyBefore = z.object({
	/** The policy as IAM holds it; null for none, a role of the application's own included. */
	policy: iamPolicySchema.nullable(),
	holders: z.array(appGrantSchema),
	/** IAM answers only so many grants. */
	more: z.boolean(),
})
type DeletePolicyBefore = z.infer<typeof deletePolicyBefore>

const appOf = ({ appId, env }: DeletePolicyInput): string => appEnvironmentId(appId, env)

const tooMany = (input: DeletePolicyInput): string =>
	`${appOf(input)} has more grants in IAM than one request can show, so it cannot name everyone who loses the policy`

export const deletePolicyKind = requestKind<DeletePolicyInput, DeletePolicyBefore>({
	kind: 'policy.delete',
	category: 'agent-grants',
	input: deletePolicyInput,
	before: deletePolicyBefore,
	coordinates: ({ appId, env }) => ({ appId, env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	alwaysPasskey: true,
	shownToApprover: true,
	resultToApprover: true,
	approverMayDecide: async (approver) => await policyRefusal(approver) === null,
	refuseApprover: (approver) => policyRefusal(approver),
	captureBefore: async (c, input) => {
		const reader = c.iamGrants ?? fail(503, 'this Control cannot reach IAM, so a request cannot delete a policy; nothing was asked or deleted')
		const [policies, granted] = await Promise.all([reader.policiesAt(appOf(input)), reader.grantsAt(appOf(input))])
		return {
			policy: policies?.find(({ key }) => key === input.key) ?? null,
			holders: granted.items.filter(({ roleKey }) => roleKey === input.key).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
			more: granted.more,
		}
	},
	execute: async (c, input, execution, before) => {
		const { policy } = before
		// Before anything that depends on the policy: whoever asked reads the state, which must not tell whether it is there.
		if (before.more) return { state: 'failed', error: `nothing was done: ${tooMany(input)}` }
		const row = await c.repositories.approvalRequests.get(execution.requestId)
		if (row === null) throw new Error('the request is gone')
		const { key } = input
		// Of none, IAM is asked all the same, with what it can never hold: whoever asked reads the same end either way,
		// also where IAM does not answer or does not know the procedure.
		const expected = policy === null
			? { name: key, permissions: [] }
			: { name: policy.name, ...(policy.description === undefined ? {} : { description: policy.description }), permissions: policy.permissions }
		return outcomeOf(async () => {
			const iam = c.iamApprover ?? fail(409, 'Control cannot reach IAM with your console session')
			execution.lease.assertHeld()
			try {
				await iam.deletePolicy({ app: appOf(input), key, expected, approvalRequest: approvalRequestOf(row) })
			} catch (cause) {
				if (policy === null && cause instanceof RpcError && cause.httpStatus === 409) return { key, deleted: false }
				refusedByIam(cause, 'the deletion')
			}
			return { key, deleted: true }
		})
	},
	follow: async (c, input, _execution, { policy, more }) => {
		if (more || policy === null) return { state: 'failed', error: 'it was cut off, and nothing was deleted' }
		if (c.iamGrants === undefined) return { state: 'unknown' }
		const policies = await c.iamGrants.policiesAt(appOf(input))
		return policies?.some(({ key }) => key === input.key) === true
			? {
				state: 'failed',
				error: 'IAM still holds a policy of this key: it was not deleted, or was created again since; ask again if it is still to go',
			}
			: { state: 'executed', result: { key: input.key, deleted: true } }
	},
	describe: (input, before, result) => {
		const summary = [ownText('Delete the named policy '), agentText(input.key), ownText(` of ${appOf(input)}`)]
		if (before === null) return { summary, facts: [] }
		const { policy, more } = before
		const holders = before.holders.filter(counts)
		if (policy === null) {
			return {
				summary,
				facts: [{ label: 'In IAM', value: ownText('no policy of this key') }],
				...(result === null ? { warnings: [ownText('There is nothing to delete. Approved as it is, nothing is done')] } : {}),
			}
		}
		return {
			summary,
			facts: [
				{ label: 'Name', value: agentText(policy.name) },
				...(policy.description === undefined || policy.description === '' ? [] : [{ label: 'Description', value: agentText(policy.description) }]),
				{ label: 'Allowed', value: ownText([...policy.permissions].sort().join(', ')) },
				...(holders.length === 0
					? [{ label: 'Who loses it', value: ownText('nobody holds it') }]
					: holders.map(({ principal, ...grant }) => ({
						label: 'Loses it',
						value: ownText(
							`${principal.label}${principal.type === 'service' ? ' (a key)' : ''}${principal.disabled ? ' (disabled)' : ''}: ${heldText(grant)}`,
						),
					}))),
				{ label: 'Also for their keys and agents', value: ownText('a key a holder has of their own and an agent that acts for them lose it too') },
				{
					label: 'If it comes back',
					value: ownText('the grants stay in IAM and give nothing; a policy created later under the same key gives them what it allows'),
				},
			],
			...(more && result === null ? { warnings: [ownText(`${tooMany(input)}. Approved as it is, nothing is done`)] } : {}),
		}
	},
})
