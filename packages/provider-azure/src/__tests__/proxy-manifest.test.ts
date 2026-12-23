// The proxy manifest of an Azure namespace: one entry per member with approved access, routed on its domain to its
// container app, its table the approved contract's, and every member the proxy cannot route refused or left out, by the
// same rule `azureNamespaceMemberHosts` answers.

import { contractDigest } from '@fabrika/auth-core'
import type { ProviderApprovedAccess, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { contractProxyTable, parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { azureAppArtifactCodec } from '../codecs'
import { azureNamespaceMemberHosts, azureNamespaceProxyManifest, azureProxyUpstream } from '../proxy-manifest'

const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const payload = azureAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' })

const member = (change: Partial<ProviderNamespaceMember> = {}): ProviderNamespaceMember => ({
	appId: 'notes',
	env: 'prod',
	domain: 'Notes.Example.com',
	artifact: { provider: 'azure', version: azureAppArtifactCodec.version, payload },
	access,
	...change,
})

describe('the proxy manifest of an Azure namespace', () => {
	test("routes a member on its domain to its container app, with the approved contract's table", () => {
		const manifest = azureNamespaceProxyManifest('shared', [member({ operationsOrigin: 'https://ops.example.com' })])
		expect(manifest.apps).toHaveLength(1)
		const [entry] = manifest.apps
		expect(entry).toMatchObject({
			id: 'notes@prod',
			hosts: ['notes.example.com'],
			upstream: 'e5-notes-prod:3000',
			scheme: 'https',
			operationsOrigin: 'https://ops.example.com',
		})
		expect(entry && 'endpoints' in entry ? entry.endpoints : null).toEqual(contractProxyTable(access.contract, access.contractDigest).endpoints)
		// The proxy's own parser takes it as it is.
		expect(parseProxyManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest)
	})

	test('the upstream is a dial address derived from the application id and environment', () => {
		expect(azureProxyUpstream('notes', 'stage')).toBe('e5-notes-stage:3000')
		const manifest = azureNamespaceProxyManifest('shared', [member(), member({ env: 'stage', domain: 'stage.example.com' })])
		expect(manifest.apps.map((app) => app.upstream)).toEqual(['e5-notes-prod:3000', 'e5-notes-stage:3000'])
	})

	test('a member without approved access is not routed; a suspended one is routed to answer 503', () => {
		const { access: _none, ...unapproved } = member()
		expect(azureNamespaceProxyManifest('shared', [unapproved]).apps).toEqual([])
		expect(azureNamespaceMemberHosts(unapproved)).toEqual([])
		expect(azureNamespaceProxyManifest('shared', [member({ suspended: true })]).apps[0]).toMatchObject({ suspended: true })
		expect(azureNamespaceMemberHosts(member())).toEqual(['notes.example.com'])
	})

	test('a routed member without a domain, two on one host, one twice, a dev member or one of another provider is refused', () => {
		const refused = (...members: readonly ProviderNamespaceMember[]) => expect(() => azureNamespaceProxyManifest('shared', members))
		refused(member({ domain: '' })).toThrow('has no domain for its proxy to route')
		refused(member(), member({ env: 'stage', domain: 'notes.example.com' })).toThrow('are routed on notes.example.com')
		refused(member(), member()).toThrow('holds notes@prod twice')
		refused(member({ devSandboxes: [] })).toThrow('a dev environment')
		refused(member({ artifact: { provider: 'aws', version: 1, payload } })).toThrow()
	})
})
