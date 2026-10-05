import { API_KEY_PREFIX } from '@fabrika/auth-core'
import { parseZeropsTrustedEnvironment, zeropsTrustedEnvironmentContract } from '@fabrika/provider-zerops/trusted-environment'
import { expect, test } from 'bun:test'
import { createHarness, seedUser } from '../../../iam/src/__tests__/helpers/harness'
import { issueKey } from '../../../iam/src/issue'

test('the actual IAM service issueKey result crosses the environment boundary without changing its bytes', async () => {
	const h = createHarness()
	try {
		const issuerId = seedUser(h.sqlite, { sub: 'startup-operator', email: 'operator@example.test' })
		const issued = await issueKey(
			h.makeServices(),
			{ app: 'demo', credential: null, requestId: 'startup-service-key', service: { label: 'private-candidate-health', permissions: ['demo.read'] } },
			{ id: issuerId, permissions: [{ action: 'demo.read', scope: null, source: 'grant' }] },
			'demo',
		)
		expect(issued.result.ok).toBe(true)
		if (!issued.result.ok) throw new Error('IAM service credential issuance failed')
		const key = issued.result.token
		expect(key.startsWith(API_KEY_PREFIX)).toBe(true)
		expect(new TextEncoder().encode(key).byteLength).toBe(30)
		expect(issued.result.principalId).toBeDefined()
		const contract = zeropsTrustedEnvironmentContract('full', [])
		const credentials = {
			FABRIKA_DATABASE_URL: 'postgresql://private-db/data',
			FABRIKA_CURSOR_KEY: 'private-cursor',
			FABRIKA_IAM_RPC_KEY: 'private-rpc',
			FABRIKA_DATA_IAM_KEY: 'private-data',
			FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(32),
			FABRIKA_DATA_INSPECTION_KEY: 'i'.repeat(32),
			FABRIKA_PROBE_SOURCE_KEY: key,
		}
		expect(parseZeropsTrustedEnvironment({ contract, credentials }).credentials).toEqual(credentials)
		for (const value of [key.slice(0, -1), `${key}!`, `pX_${key.slice(API_KEY_PREFIX.length)}`, `${API_KEY_PREFIX}+${key.slice(4)}`, 'x'.repeat(30)]) {
			expect(() => parseZeropsTrustedEnvironment({ contract, credentials: { ...credentials, FABRIKA_PROBE_SOURCE_KEY: value } })).toThrow()
		}
		for (
			const invalid of [
				{ ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: key },
				{ ...credentials, FABRIKA_DATA_INSPECTION_KEY: key },
				{ ...credentials, FABRIKA_IAM_RPC_KEY: key },
				{ ...credentials, FABRIKA_DATA_IAM_KEY: key },
			]
		) expect(() => parseZeropsTrustedEnvironment({ contract, credentials: invalid })).toThrow()
	} finally {
		h.sqlite.close()
	}
})
