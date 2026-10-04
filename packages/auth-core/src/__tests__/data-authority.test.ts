import { describe, expect, test } from 'bun:test'
import {
	type DataAuthorityCaller,
	type DataAuthorityResult,
	type DataAuthoritySnapshot,
	type DataAuthorityTarget,
	type EstablishDataAuthorityInput,
	parseDataAuthorityCaller,
	parseDataAuthorityDispatchEffect,
	parseDataAuthorityResult,
	parseDataAuthoritySnapshot,
	parseDataAuthorityTarget,
	parseEstablishDataAuthorityInput,
	parsePrepareDispatchAuthorityInput,
	parseRefreshDataAuthorityInput,
	type PrepareDispatchAuthorityInput,
	type RefreshDataAuthorityInput,
} from '../index'

const ref = 'A'.repeat(43)
const sha256 = '0123456789abcdef'.repeat(4)
const caller: DataAuthorityCaller = { registrationId: 'app-stage', secret: 'operator-secret' }
const target: DataAuthorityTarget = {
	appId: 'app',
	environment: 'stage',
	datasetId: 'dataset-1',
	revisionId: 'revision-1',
	actionId: 'record.update',
	constraintsDigest: sha256,
}
const establish: EstablishDataAuthorityInput = {
	requestId: 'request-1',
	sourceApp: 'app',
	sourceAudience: 'app',
	sourceJwt: 'verified-by-IAM-not-the-DTO-reader',
	target,
}
const refresh: RefreshDataAuthorityInput = { requestId: 'request-2', authorityRef: ref, target }
const dispatch: PrepareDispatchAuthorityInput = {
	...refresh,
	operationId: 'operation-1',
	eventId: 'event-1',
	integrationId: 'integration-1',
	targetId: 'endpoint-1',
	payloadDigest: sha256,
	expiresAt: 1800000000,
	maxAttempts: 3,
}
const snapshot: DataAuthoritySnapshot = {
	authorityRef: ref,
	actorId: 'actor-1',
	principalType: 'user',
	provenance: { kind: 'session', sessionId: 'session-1' },
	grantIds: ['grant-1'],
	permissions: [{ action: 'record.update', scope: { type: 'dataset', value: 'dataset-1' } }],
	authorityGeneration: sha256,
	expiresAt: 1800000000,
}

describe('trusted data authority contract', () => {
	test('public barrel exports round-trip the frozen caller, coordinates, inputs and snapshot without normalization', () => {
		expect(parseDataAuthorityCaller(caller)).toEqual(caller)
		expect(parseDataAuthorityTarget(target)).toEqual(target)
		expect(parseEstablishDataAuthorityInput(establish)).toEqual(establish)
		expect(parseEstablishDataAuthorityInput({ ...establish, sourceAudience: 'https://app.test/data' }))
			.toEqual({ ...establish, sourceAudience: 'https://app.test/data' })
		expect(parseRefreshDataAuthorityInput(refresh)).toEqual(refresh)
		expect(parsePrepareDispatchAuthorityInput(dispatch)).toEqual(dispatch)
		expect(parseDataAuthoritySnapshot(snapshot)).toEqual(snapshot)
		expect(parseDataAuthorityResult({ ok: true, authority: snapshot })).toEqual({ ok: true, authority: snapshot })
	})

	test('unknown fields and authority assertions cannot enter any request shape', () => {
		expect(parseDataAuthorityCaller({ ...caller, appId: 'other' })).toBeNull()
		expect(parseDataAuthorityTarget({ ...target, actorId: 'attacker' })).toBeNull()
		expect(parseEstablishDataAuthorityInput({ ...establish, provenance: snapshot.provenance })).toBeNull()
		expect(parseEstablishDataAuthorityInput({ ...establish, target: { ...target, permissions: snapshot.permissions } })).toBeNull()
		expect(parseRefreshDataAuthorityInput({ ...refresh, actorId: 'attacker' })).toBeNull()
		expect(parseRefreshDataAuthorityInput({ ...refresh, ...dispatch })).toBeNull()
		expect(parsePrepareDispatchAuthorityInput({ ...dispatch, sourceJwt: establish.sourceJwt })).toBeNull()
		expect(parseDataAuthoritySnapshot({ ...snapshot, sourceJwt: establish.sourceJwt })).toBeNull()
		expect(parseDataAuthorityResult({ ok: true, authority: snapshot, secret: caller.secret })).toBeNull()
	})

	test('all target coordinates and both caller fields are mandatory, exact and structurally bounded', () => {
		for (const field of ['appId', 'environment', 'datasetId', 'revisionId', 'actionId']) {
			for (const value of [undefined, null, 1, '', ' leading', 'trailing ', 'with\nnewline', '*', 'x'.repeat(2049)]) {
				expect(parseDataAuthorityTarget({ ...target, [field]: value })).toBeNull()
			}
		}
		for (const field of ['registrationId', 'secret']) {
			for (const value of [undefined, null, 1, '', ' leading', 'trailing ', 'with\nnewline', 'x'.repeat(2049)]) {
				expect(parseDataAuthorityCaller({ ...caller, [field]: value })).toBeNull()
			}
		}
	})

	test('references accept exactly canonical base64url encodings of 32 bytes', () => {
		for (const bytes of [new Uint8Array(32), new Uint8Array(32).fill(255), Uint8Array.from({ length: 32 }, (_, index) => index)]) {
			const value = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
			expect(parseRefreshDataAuthorityInput({ ...refresh, authorityRef: value })?.authorityRef).toBe(value)
		}
		for (const value of [undefined, null, 1, '', ref.slice(1), `${ref}A`, `${ref}=`, `${ref.slice(0, 42)}+`, `${ref.slice(0, 42)}/`]) {
			expect(parseRefreshDataAuthorityInput({ ...refresh, authorityRef: value })).toBeNull()
		}
		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
		for (const last of alphabet) {
			const value = `${ref.slice(0, 42)}${last}`
			const decoded = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '=')
			const canonical = btoa(decoded).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
			expect(parseRefreshDataAuthorityInput({ ...refresh, authorityRef: value }) !== null).toBe(value === canonical)
		}
	})

	test('digests must be lowercase 64-character SHA-256 hex without coercion', () => {
		for (const value of [undefined, null, 1, 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), sha256.toUpperCase(), ` ${sha256}`]) {
			expect(parseDataAuthorityTarget({ ...target, constraintsDigest: value })).toBeNull()
			expect(parsePrepareDispatchAuthorityInput({ ...dispatch, payloadDigest: value })).toBeNull()
			expect(parseDataAuthoritySnapshot({ ...snapshot, authorityGeneration: value })).toBeNull()
		}
	})

	test('dispatch parses Unix seconds and at most three attempts without accepting numeric strings or milliseconds', () => {
		for (const expiresAt of [undefined, null, '1800000000', 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1800000000000, 2147483648]) {
			expect(parsePrepareDispatchAuthorityInput({ ...dispatch, expiresAt })).toBeNull()
			expect(parseDataAuthoritySnapshot({ ...snapshot, expiresAt })).toBeNull()
		}
		for (const maxAttempts of [undefined, null, '3', 0, -1, 1.5, 4, Number.NaN]) {
			expect(parsePrepareDispatchAuthorityInput({ ...dispatch, maxAttempts })).toBeNull()
		}
		for (const maxAttempts of [1, 2, 3]) expect(parsePrepareDispatchAuthorityInput({ ...dispatch, maxAttempts })?.maxAttempts).toBe(maxAttempts)
		for (const field of ['operationId', 'eventId', 'integrationId', 'targetId']) {
			expect(parsePrepareDispatchAuthorityInput({ ...dispatch, [field]: undefined })).toBeNull()
		}
	})

	test('the stored dispatch effect parser rejects authority fields and preserves immutable effect coordinates', () => {
		const { requestId: _requestId, authorityRef: _authorityRef, target: _target, ...effect } = dispatch
		expect(parseDataAuthorityDispatchEffect(effect)).toEqual(effect)
		expect(parseDataAuthorityDispatchEffect(dispatch)).toBeNull()
		expect(parseDataAuthorityDispatchEffect({ ...effect, payloadDigest: 'invalid' })).toBeNull()
		expect(parseDataAuthorityDispatchEffect({ ...effect, expiresAt: '1800000000' })).toBeNull()
	})

	test('establish rejects missing or oversized proof and never accepts refresh credentials in its place', () => {
		for (const sourceJwt of [undefined, null, 1, '', 'x'.repeat(32769)]) {
			expect(parseEstablishDataAuthorityInput({ ...establish, sourceJwt })).toBeNull()
		}
		for (const field of ['requestId', 'sourceApp', 'sourceAudience', 'target']) {
			expect(parseEstablishDataAuthorityInput({ ...establish, [field]: undefined })).toBeNull()
		}
		expect(parseEstablishDataAuthorityInput(refresh)).toBeNull()
		expect(parseRefreshDataAuthorityInput(establish)).toBeNull()
		expect(parseRefreshDataAuthorityInput({ ...refresh, requestId: undefined })).toBeNull()
	})

	test('snapshot parses provenance and preserves KeyGrant field presence, without SDK permission-source fields', () => {
		const permissions = [{ action: 'record.read' }, { action: 'record.write', scope: null }, ...snapshot.permissions]
		expect(
			parseDataAuthoritySnapshot({
				...snapshot,
				principalType: 'service',
				provenance: { kind: 'credential', credentialId: 'credential-1' },
				permissions,
			}),
		)
			.toEqual({ ...snapshot, principalType: 'service', provenance: { kind: 'credential', credentialId: 'credential-1' }, permissions })
		for (const provenance of [undefined, null, {}, { kind: 'session' }, { kind: 'session', sessionId: 'one', token: 'secret' }]) {
			expect(parseDataAuthoritySnapshot({ ...snapshot, provenance })).toBeNull()
		}
		for (
			const permissions of [
				[],
				[{ action: '' }],
				[{ action: 'record.read', source: 'grant' }],
				[{ action: 'record.read', scope: { type: 'dataset', value: '' } }],
				[{ action: 'record.read', scope: { type: 'dataset', value: 'one', actorId: 'attacker' } }],
				Array.from({ length: 65 }, () => ({ action: 'record.read' })),
			]
		) expect(parseDataAuthoritySnapshot({ ...snapshot, permissions })).toBeNull()
		for (const grantIds of [null, ['grant-1', 'grant-1'], [1], [''], Array.from({ length: 65 }, (_, index) => `grant-${index}`)]) {
			expect(parseDataAuthoritySnapshot({ ...snapshot, grantIds })).toBeNull()
		}
		expect(parseDataAuthoritySnapshot({ ...snapshot, grantIds: [] })?.grantIds).toEqual([])
		expect(parseDataAuthoritySnapshot({ ...snapshot, principalType: 'anonymous' })).toBeNull()
	})

	test('failures expose only the frozen sanitized code set', () => {
		const codes: Extract<DataAuthorityResult, { ok: false }>['code'][] = [
			'invalid_input',
			'unauthenticated',
			'forbidden',
			'not_found',
			'conflict',
			'too_large',
			'quota',
			'unavailable',
		]
		for (const code of codes) {
			expect(parseDataAuthorityResult({ ok: false, code })).toEqual({ ok: false, code })
			expect(parseDataAuthorityResult({ ok: false, code, message: 'internal detail' })).toBeNull()
		}
		for (const value of [null, [], { ok: false, code: 'invalid_token' }, { ok: false, error: {} }, { ok: true }, { ok: 'false', code: 'forbidden' }]) {
			expect(parseDataAuthorityResult(value)).toBeNull()
		}
	})
})
