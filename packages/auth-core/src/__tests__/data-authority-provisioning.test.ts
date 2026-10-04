import { expect, test } from 'bun:test'
import { parseEnrollDataAuthorityTargetInput, parseEnrollDataAuthorityTargetResult } from '../index'

test('strict enrollment preserves exact publication identity, target and concrete permissions', () => {
	const input = {
		requestId: 'publish',
		dataRegistrationId: 'data',
		publishedSource: { sourceBindingId: 'binding', registrationSha256: 'a'.repeat(64) },
		target: {
			appId: 'app',
			environment: 'preview',
			datasetId: 'dataset',
			revisionId: 'revision',
			actionId: 'action',
			constraintsDigest: 'b'.repeat(64),
		},
		permissions: [{ action: 'project.read', scope: { type: 'project', value: 'alpha' } }],
	}
	expect(parseEnrollDataAuthorityTargetInput(input)).toEqual(input)
	for (
		const value of [
			{ ...input, actor: 'forged' },
			{ ...input, sourceJwt: 'private' },
			{ ...input, publishedSource: { ...input.publishedSource, repository: 'other' } },
			{ ...input, publishedSource: { sourceBindingId: 'binding', registrationSha256: 'A'.repeat(64) } },
			{ ...input, permissions: [{ action: '*' }] },
			{ ...input, permissions: [] },
			{ ...input, target: { ...input.target, datasetId: '*' } },
		]
	) expect(parseEnrollDataAuthorityTargetInput(value)).toBeNull()
	expect(parseEnrollDataAuthorityTargetResult({ ok: false, code: 'forbidden', secret: 'private' })).toBeNull()
	expect(parseEnrollDataAuthorityTargetResult({ ok: false, code: 'unknown' })).toBeNull()
})
