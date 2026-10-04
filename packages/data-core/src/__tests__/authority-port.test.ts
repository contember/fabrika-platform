import type { DataAuthorityResult, EstablishDataAuthorityInput, IamDataAuthorityRpc } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { createIamDataAuthorizer, normalizeDataError } from '../authority-port.js'
import { DataKernelError } from '../sql-seam.js'

const proof: EstablishDataAuthorityInput = {
	requestId: 'request',
	sourceApp: 'source',
	sourceAudience: 'https://source.example',
	sourceJwt: 'private-jwt',
	target: {
		appId: 'target',
		environment: 'preview',
		datasetId: 'dataset',
		revisionId: 'revision',
		actionId: 'action',
		constraintsDigest: 'a'.repeat(64),
	},
}

describe('private IAM authority port', () => {
	test('closes over copied caller credentials and exposes only parsed results', async () => {
		const caller = { registrationId: 'registration', secret: 'trusted-secret' }
		const calls: string[] = []
		const denied: DataAuthorityResult = { ok: false, code: 'forbidden' }
		const rpc: IamDataAuthorityRpc = {
			async establish(received, input) {
				calls.push(received.secret, input.sourceJwt)
				return denied
			},
			async refresh() {
				return denied
			},
			async prepareDispatch() {
				return denied
			},
		}
		const port = createIamDataAuthorizer(rpc, caller)
		caller.secret = 'changed'
		expect(await port.establish(proof)).toEqual(denied)
		expect(calls).toEqual(['trusted-secret', 'private-jwt'])
		expect(Object.keys(port)).toEqual(['establish', 'refresh', 'prepareDispatch'])
	})

	test('sanitizes provider failures, extra fields and throwing getters', async () => {
		const rpc: IamDataAuthorityRpc = {
			async establish() {
				throw new Error('upstream private-jwt trusted-secret')
			},
			async refresh() {
				return { ok: false, code: 'forbidden', secret: 'trusted-secret' }
			},
			async prepareDispatch() {
				return {
					get ok(): false {
						throw new Error('secret')
					},
					code: 'forbidden',
				}
			},
		}
		const port = createIamDataAuthorizer(rpc, { registrationId: 'registration', secret: 'secret' })
		await expect(port.establish(proof)).rejects.toEqual(new DataKernelError('unavailable'))
		await expect(port.refresh({ requestId: 'r', authorityRef: 'A'.repeat(43), target: proof.target })).rejects.toEqual(
			new DataKernelError('unavailable'),
		)
		await expect(
			port.prepareDispatch({
				requestId: 'r',
				authorityRef: 'A'.repeat(43),
				target: proof.target,
				operationId: 'op',
				eventId: 'event',
				integrationId: 'integration',
				targetId: 'target',
				payloadDigest: 'b'.repeat(64),
				expiresAt: 100,
				maxAttempts: 1,
			}),
		).rejects.toEqual(new DataKernelError('unavailable'))
	})

	test('does not read arbitrary error properties or serialize error messages', () => {
		const error = new DataKernelError('forbidden')
		Object.defineProperty(error, 'code', {
			get() {
				throw new Error('private')
			},
		})
		expect(normalizeDataError(error).code).toBe('unavailable')
		expect(
			normalizeDataError({
				get code() {
					throw new Error('private')
				},
			}).code,
		).toBe('unavailable')
	})
})
