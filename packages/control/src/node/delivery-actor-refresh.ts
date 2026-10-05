import { HttpIamDelegationRefreshRpc } from '@fabrika/auth'
import { RefreshingDeliveryActorAuthorizer } from '../delivery-actor-authorizer'
import type { Env } from '../env'

export function deliveryActorRefreshConfig(env: Env, source: Record<string, string | undefined>): Pick<Env, 'DELIVERY_ACTOR_AUTHORIZER'> {
	const {
		FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: registrationId,
		FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: secret,
		FABRIKA_IAM_RPC_URL: origin,
	} = source
	if (registrationId === undefined && secret === undefined) return {}
	if (registrationId === undefined || registrationId.trim() === '' || secret === undefined || secret.length < 32 || origin === undefined) {
		throw new Error('private Delivery delegation registration and refresh secret must be configured together')
	}
	return {
		DELIVERY_ACTOR_AUTHORIZER: new RefreshingDeliveryActorAuthorizer({
			env,
			rpc: new HttpIamDelegationRefreshRpc({ origin }),
			caller: { registrationId, secret },
		}),
	}
}
