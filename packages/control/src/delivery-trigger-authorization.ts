import type { DeliveryDecisionDto } from '@fabrika/control-contract'
import type { ControlRepositories } from './db'

export type DeliveryTriggerAuthorization =
	| { readonly kind: 'classic' }
	| { readonly kind: 'allowed'; readonly decision: DeliveryDecisionDto }
	| { readonly kind: 'blocked' }

export async function authorizeAutomaticDelivery(input: {
	readonly repositories: ControlRepositories
	readonly appId: string
	readonly env: string
	readonly trigger: 'webhook' | 'poll'
	readonly ref: string
	readonly commitSha: string | null
	readonly authorizeDelivery?: (decision: DeliveryDecisionDto) => Promise<void>
}): Promise<DeliveryTriggerAuthorization> {
	if (!await input.repositories.delivery.hasHostedBinding(input.appId, input.env)) return { kind: 'classic' }
	if (input.commitSha === null || input.authorizeDelivery === undefined) return { kind: 'blocked' }
	const decision = await input.repositories.delivery.findDeployDecision(input.appId, input.env, input.trigger, input.ref, input.commitSha)
	if (decision === null) return { kind: 'blocked' }
	try {
		await input.authorizeDelivery(decision)
	} catch {
		return { kind: 'blocked' }
	}
	return { kind: 'allowed', decision }
}
