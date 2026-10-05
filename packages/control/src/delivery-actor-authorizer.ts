import { type AuthContext, createIam, PROXY_TOKEN_HEADER } from '@fabrika/auth'
import type { DelegationRefreshCaller, IamDelegationRefreshRpc } from '@fabrika/auth-core'
import type { DeliveryDelegatedActorDto } from '@fabrika/control-contract'
import { VOZKA_APP_ID } from './actions'
import { deliveryDelegatedActor } from './delivery-deploy-authorization'
import { controlPublicOrigin, type IamEnv } from './iam'

/** Resolve current IAM authority using a server-held credential reference, never a stored browser JWT. */
export interface DeliveryActorAuthorizerPort {
	authenticateActor(actor: DeliveryDelegatedActorDto, signal: AbortSignal): Promise<AuthContext>
}

export class RefreshingDeliveryActorAuthorizer implements DeliveryActorAuthorizerPort {
	private readonly iam
	private readonly resource: string
	constructor(private readonly options: { env: IamEnv; rpc: IamDelegationRefreshRpc; caller: DelegationRefreshCaller }) {
		const origin = controlPublicOrigin(options.env)
		const resource = origin === undefined ? undefined : `${origin}/api/automation/rpc`
		if (resource === undefined || resource !== options.env.FABRIKA_CONTROL_RESOURCE) {
			throw new Error('canonical Control resource required for actor refresh')
		}
		this.resource = resource
		this.iam = createIam(options.env, { appId: VOZKA_APP_ID, tokenAudience: { kind: 'resource', app: VOZKA_APP_ID, resource } })
	}

	async authenticateActor(actor: DeliveryDelegatedActorDto, signal: AbortSignal): Promise<AuthContext> {
		signal.throwIfAborted()
		const refreshed = await this.options.rpc.refreshDelegation(this.options.caller, { delegationId: actor.delegationId })
		signal.throwIfAborted()
		if (!refreshed.ok || refreshed.delegationId !== actor.delegationId || refreshed.expiresAt <= Math.floor(Date.now() / 1000)) {
			throw new Error('fresh Delivery actor authority unavailable')
		}
		const verified = await this.iam.authenticate(new Request(this.resource, { headers: { [PROXY_TOKEN_HEADER]: refreshed.token }, signal }))
		signal.throwIfAborted()
		if (!verified.ok || JSON.stringify(deliveryDelegatedActor(verified.context)) !== JSON.stringify(actor)) {
			throw new Error('fresh Delivery actor identity changed')
		}
		return verified.context
	}
}
