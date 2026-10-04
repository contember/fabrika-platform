import { deliveryCommit } from './delivery-evidence.js'
import { deliveryIdentifier, deliveryObject, deliveryString } from './delivery-policy.js'
import type { TriggerDeployRequest } from './index.js'

export function parseTriggerDeployRequest(value: unknown): TriggerDeployRequest {
	const data = deliveryObject(value, ['appId', 'env', 'ref', 'expectedCommitSha', 'decisionId'])
	return {
		appId: deliveryIdentifier(data, 'appId'),
		env: deliveryIdentifier(data, 'env'),
		...(Reflect.get(data, 'ref') === undefined ? {} : { ref: deliveryString(data, 'ref', 1024) }),
		...(Reflect.get(data, 'expectedCommitSha') === undefined ? {} : { expectedCommitSha: deliveryCommit(data, 'expectedCommitSha') }),
		...(Reflect.get(data, 'decisionId') === undefined ? {} : { decisionId: deliveryIdentifier(data, 'decisionId') }),
	}
}
