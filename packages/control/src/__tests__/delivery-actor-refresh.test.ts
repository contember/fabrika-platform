import type { IamDelegationRefreshRpc } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { RefreshingDeliveryActorAuthorizer } from '../delivery-actor-authorizer'
import { canAtCoordinates } from '../iam'
import { adminToken, testIamEnv, testResourceToken } from './helpers/tokens'

const resource = 'https://control.test/api/automation/rpc'
const env = { ...testIamEnv, FABRIKA_CONTROL_DOMAIN: 'https://control.test', FABRIKA_CONTROL_RESOURCE: resource }
const caller = { registrationId: 'control-private', secret: 'private-refresh-secret' }
const actor = { principalId: 'user-automation', actorId: 'https://builder.test/oauth/client', delegationId: 'grant' }

test('actor refresh uses only the private registration and stable reference then verifies exact signed actor/resource', async () => {
	let calls = 0
	const rpc: IamDelegationRefreshRpc = {
		refreshDelegation: async (registration, input) => {
			calls++
			expect(registration).toEqual(caller)
			expect(input).toEqual({ delegationId: actor.delegationId })
			return { ok: true, token: await testResourceToken({ resource }), expiresAt: Math.floor(Date.now() / 1000) + 300, delegationId: 'grant' }
		},
	}
	const adapter = new RefreshingDeliveryActorAuthorizer({ env, rpc, caller })
	const auth = await adapter.authenticateActor(actor, new AbortController().signal)
	expect(auth.principal?.id).toBe(actor.principalId)
	expect(auth.authentication?.kind).toBe('oauth')
	expect(canAtCoordinates(auth, 'deploy.trigger', 'app', 'stage', resource)).toBe(false)
	expect(calls).toBe(1)
})

test('denied, expired, wrong-audience, altered-actor and invalid signed tokens cannot refresh queued authority', async () => {
	for (const variant of ['denied', 'expired', 'native', 'resource', 'actor', 'signature', 'reference']) {
		const token = variant === 'native' ? adminToken : variant === 'signature'
			? 'invalid.jwt.signature'
			: await testResourceToken({ resource: variant === 'resource' ? `${resource}/other` : resource })
		const rpc: IamDelegationRefreshRpc = {
			refreshDelegation: async () =>
				variant === 'denied'
					? { ok: false, code: 'forbidden' }
					: {
						ok: true,
						token,
						expiresAt: Math.floor(Date.now() / 1000) + (variant === 'expired' ? -1 : 300),
						delegationId: variant === 'reference' ? 'other' : 'grant',
					},
		}
		const adapter = new RefreshingDeliveryActorAuthorizer({ env, rpc, caller })
		await expect(adapter.authenticateActor(variant === 'actor' ? { ...actor, principalId: 'other' } : actor, new AbortController().signal)).rejects
			.toThrow()
	}
})

test('actor refresh refuses noncanonical configuration and cancellation before the private call', async () => {
	let calls = 0
	const rpc: IamDelegationRefreshRpc = {
		refreshDelegation: async () => {
			calls++
			return { ok: false, code: 'forbidden' }
		},
	}
	expect(() => new RefreshingDeliveryActorAuthorizer({ env: { ...env, FABRIKA_CONTROL_RESOURCE: `${resource}/other` }, rpc, caller })).toThrow()
	const adapter = new RefreshingDeliveryActorAuthorizer({ env, rpc, caller })
	await expect(adapter.authenticateActor(actor, AbortSignal.abort())).rejects.toThrow()
	expect(calls).toBe(0)
})
