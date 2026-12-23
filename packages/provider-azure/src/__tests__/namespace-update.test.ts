// The operator's move of a namespace's proxy pin: only to the installation's own commit, nothing else beside it, and
// without what was built of the old one.

import { type JsonValue, PROVIDER_NAMESPACE_IMMUTABLE, type ProviderEnvelope, ProviderNamespaceError } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { AZURE_PROVIDER, type AzureNamespaceTarget, azureNamespaceTargetCodec } from '../codecs'
import { azureNamespaceTargetEnvelope } from '../namespace'
import { azureNamespaceUpdates } from '../namespace-update'
import { INSTALLATION, namespaceOf, PLANNED, PROXY_SOURCE, targetOf } from './helpers/namespace-proxy'

const OLD = 'b'.repeat(40)
/** A namespace pinned to an older commit, whose proxy serves while another build of that commit runs. */
const OLDER: AzureNamespaceTarget = {
	...PLANNED,
	proxyCommitSha: OLD,
	proxyBuildToken: '0f8fad5b-d9cb-469f-a165-70867728950e',
	proxyBuildManifestSha256: 'c'.repeat(64),
	proxyRunId: 'cf1',
	proxyImageDigest: `sha256:${'a'.repeat(64)}`,
	proxyImageManifestSha256: 'c'.repeat(64),
	proxyAppFingerprint: 'e'.repeat(64),
	proxyAppToken: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
	databaseState: 'ready',
}
const updates = azureNamespaceUpdates(INSTALLATION, PROXY_SOURCE)
const asked = (payload: JsonValue): ProviderEnvelope => ({ provider: AZURE_PROVIDER, version: azureNamespaceTargetCodec.version, payload })
const CURRENT = asked({ proxySource: 'current' })

describe("the move of a namespace's proxy pin", () => {
	test('goes to the commit of the installation, and forgets the image and the build of the old one alone', () => {
		const plan = updates.plan(namespaceOf(OLDER), CURRENT)
		expect(plan.change).toEqual({ field: 'proxySource', from: OLD, to: PROXY_SOURCE.commitSha })
		expect(targetOf(plan.namespace)).toEqual({
			...PLANNED,
			proxyAppFingerprint: OLDER.proxyAppFingerprint,
			proxyAppToken: OLDER.proxyAppToken,
			databaseState: 'ready',
		})
	})

	test('is no change where the namespace is pinned there already, and keeps its image', () => {
		const there = { ...OLDER, proxyCommitSha: PROXY_SOURCE.commitSha }
		expect(updates.plan(namespaceOf(there), CURRENT)).toEqual({ namespace: namespaceOf(there), change: null })
		expect(updates.plan(namespaceOf(OLDER), asked({}))).toEqual({ namespace: namespaceOf(OLDER), change: null })
	})

	test('is applied as planned, also when an unconfirmed one is asked for again with its whole target', async () => {
		const namespace = namespaceOf(OLDER)
		const { namespace: next, change } = updates.plan(namespace, CURRENT)
		expect(await updates.apply({ namespace, next, signal: new AbortController().signal })).toEqual(next)
		expect(updates.plan(namespace, next.target)).toEqual({ namespace: next, change })
	})

	test("brings back a namespace pinned to a repository that is no longer the installation's", () => {
		const plan = updates.plan(namespaceOf({ ...OLDER, proxyRepository: 'example/fork', proxyCommitSha: PROXY_SOURCE.commitSha }), CURRENT)
		expect(targetOf(plan.namespace)).toMatchObject({ proxyRepository: PROXY_SOURCE.repository, proxyCommitSha: PROXY_SOURCE.commitSha })
		expect(plan.change).not.toBeNull()
	})

	test('takes no commit or repository a caller names', () => {
		for (const [field, value] of [['proxySource', 'e'.repeat(40)], ['proxyCommitSha', 'e'.repeat(40)], ['proxyRepository', 'example/fork']] as const) {
			expect(() => updates.plan(namespaceOf(OLDER), asked({ [field]: value }))).toThrow('proxySource: "current"')
		}
	})

	test('changes nothing else in place', () => {
		const refusal = (payload: JsonValue): unknown => {
			try {
				return updates.plan(namespaceOf(OLDER), asked(payload))
			} catch (error) {
				return error
			}
		}
		for (
			const [field, value] of [['subnetPrefix', '10.20.2.0/27'], ['databaseSku', 'Standard_B2s'], [
				'proxyImageDigest',
				`sha256:${'f'.repeat(64)}`,
			]] as const
		) {
			const error = refusal({ proxySource: 'current', [field]: value })
			expect(error).toBeInstanceOf(ProviderNamespaceError)
			expect(error).toMatchObject({ code: PROVIDER_NAMESPACE_IMMUTABLE, message: expect.stringContaining(field) })
		}
		// A misspelt field is no field that stays as it is.
		expect(refusal({ proxySource: 'current', subnetPrefx: 'x' })).toMatchObject({ message: expect.stringContaining('subnetPrefx') })
		expect(refusal('current')).toBeInstanceOf(Error)
		expect(() => updates.plan(namespaceOf(OLDER), { ...azureNamespaceTargetEnvelope(OLDER), provider: 'aws' })).toThrow('aws')
	})
})
