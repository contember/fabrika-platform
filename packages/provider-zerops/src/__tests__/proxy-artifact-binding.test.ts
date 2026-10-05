import { expect, test } from 'bun:test'
import { parseZeropsProxyArtifactBinding } from '../proxy-artifact-inspector'

const binding = { namespaceId: 'apps:preview', projectId: 'trusted-project', proxyServiceId: 'proxy-service', proxyHostname: 'proxy' }

test('proxy artifact binding preserves the exact Control namespace grammar independently of native IDs', () => {
	for (const namespaceId of ['apps:preview', 'Apps.preview_1-prod:2', 'a', `a${':'.repeat(127)}`]) {
		expect(parseZeropsProxyArtifactBinding({ ...binding, namespaceId })).toEqual({ ...binding, namespaceId })
	}
	for (const namespaceId of ['', ':apps', '.apps', '_apps', '-apps', 'apps/preview', 'apps preview', 'apps\n', 'ápps', 'a'.repeat(129), null, 1]) {
		expect(() => parseZeropsProxyArtifactBinding({ ...binding, namespaceId })).toThrow()
	}
	for (const field of ['projectId', 'proxyServiceId']) {
		expect(() => parseZeropsProxyArtifactBinding({ ...binding, [field]: 'native:foreign' })).toThrow()
	}
	expect(() => parseZeropsProxyArtifactBinding({ ...binding, proxyHostname: 'proxy:foreign' })).toThrow()
	expect(() => parseZeropsProxyArtifactBinding({ ...binding, proxyHostname: 'p'.repeat(26) })).toThrow()
	expect(() => parseZeropsProxyArtifactBinding({ ...binding, unknown: true })).toThrow()
})
