import { describe, expect, test } from 'bun:test'
import {
	type DelegationRefreshCode,
	parseDelegationRefreshCaller,
	parseRefreshDelegationInput,
	parseRefreshDelegationResult,
	type RefreshDelegationResult,
} from '../index'

describe('separate private delegation refresh contract', () => {
	test('preserves exact references and caller coordinates', () => {
		expect(parseDelegationRefreshCaller({ registrationId: 'delivery', secret: 'private-secret' })).toEqual({
			registrationId: 'delivery',
			secret: 'private-secret',
		})
		expect(parseRefreshDelegationInput({ delegationId: 'original-delegation' })).toEqual({ delegationId: 'original-delegation' })
	})
	test('refuses unknown fields, absent own fields, coercion and unbounded references', () => {
		for (
			const input of [
				null,
				[],
				{},
				{ delegationId: 1 },
				{ delegationId: ' padded' },
				{ delegationId: 'x'.repeat(2049) },
				Object.create({ delegationId: 'inherited' }),
			]
		) expect(parseRefreshDelegationInput(input)).toBeNull()
		for (const key of ['actorId', 'sourceJwt', 'permissions', 'targets', 'sourceApp', 'targetApp', 'resource', 'caller', 'secret', 'registrationId']) {
			expect(parseRefreshDelegationInput({ delegationId: 'original', [key]: 'caller-controlled' })).toBeNull()
		}
		for (
			const caller of [null, [], {}, { registrationId: 'delivery', secret: 'private', actorId: 'actor' }, {
				registrationId: 'delivery',
				secret: '\nsecret',
			}]
		) expect(parseDelegationRefreshCaller(caller)).toBeNull()
	})
	test('strictly parses bounded successful results and sanitized failure codes', () => {
		const result = { ok: true, token: 'signed-proof', expiresAt: 1234, delegationId: 'original' } satisfies RefreshDelegationResult
		expect(parseRefreshDelegationResult(result)).toEqual(result)
		for (const expiresAt of [0, -1, 1.5, '1234', 2147483648, Infinity]) expect(parseRefreshDelegationResult({ ...result, expiresAt })).toBeNull()
		for (
			const invalid of [
				{ ...result, token: '' },
				{ ...result, token: 'x'.repeat(32769) },
				{ ...result, sourceJwt: 'private' },
				{ ok: false, code: 'forbidden', message: 'private' },
				{ ok: false, code: 'unknown' },
				{ ok: false, code: 'forbidden', token: 'private' },
			]
		) {
			expect(parseRefreshDelegationResult(invalid)).toBeNull()
		}
		const codes: DelegationRefreshCode[] = ['invalid_input', 'unauthenticated', 'forbidden', 'not_configured', 'too_large', 'unavailable']
		for (const code of codes) {
			expect(parseRefreshDelegationResult({ ok: false, code })).toEqual({ ok: false, code })
		}
	})
})
