// The hosts of a namespace's proxy against a Certificate Manager in memory: a host is claimed once in the installation,
// its record shown, a lost or slow create found by its name, and one that left kept until the operator deletes it.

import { contractDigest } from '@fabrika/auth-core'
import type { ProviderDeploymentNamespace, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { GCP_MAX_PROXY_HOSTS, gcpAppArtifactCodec, type GcpAppTarget, gcpNamespaceTargetCodec } from '../codecs'
import { gcpNamespaceTargetEnvelope, type GcpProxySource } from '../namespace'
import { ensureGcpProxyHosts, withGcpProxyHosts } from '../proxy-hosts'
import { gcpHostResource, gcpKubernetesNamespace } from '../resources'
import { fakeCertificates } from './helpers/fake-certificates'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const HOST = 'notes.example.com'
const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const digest = contractDigest(contract)

const member = (domain: string): ProviderNamespaceMember => ({
	appId: 'notes',
	env: 'prod',
	domain,
	artifact: { provider: 'gcp', version: 1, payload: gcpAppArtifactCodec.encode({ contractDigest: digest, healthPath: '/healthz' }) },
	access: { contract, contractDigest: digest, schema: schemaFromContract(contract), checker: '0.9.1' },
})

const namespaceOf = (id: string): ProviderDeploymentNamespace => ({
	id,
	env: 'prod',
	target: gcpNamespaceTargetEnvelope({
		projectId: installation.projectId,
		region: installation.region,
		cluster: installation.cluster,
		kubernetesNamespace: gcpKubernetesNamespace(id, 'prod'),
		sizing: 'cheap',
		proxyRepository: 'example/platform',
		proxyCommitSha: proxySource.commitSha,
	}),
})

const targetOf = (namespace: ProviderDeploymentNamespace) => gcpNamespaceTargetCodec.decode(namespace.target.payload)
const hostsOf = (namespace: ProviderDeploymentNamespace) => targetOf(namespace).proxyHosts ?? []
const shown = (namespace: ProviderDeploymentNamespace) =>
	withGcpProxyHosts({ preset: 'cheap', title: 'shared', facts: [], instructions: [] }, targetOf(namespace)).instructions.join('\n')

function setup() {
	const google = fakeCertificates()
	const state = { checkpoints: 0, held: true }
	const pass = (namespace: ProviderDeploymentNamespace, hosts: readonly string[]) =>
		ensureGcpProxyHosts({ installation, proxySource, certificates: google.client, installationHosts: ['iam.example.com'] }, {
			namespace,
			members: hosts.map(member),
			events: {
				checkpoint: async () => {
					state.checkpoints += 1
				},
				boundary: async () => {
					if (!state.held) throw new Error('the lease is lost')
				},
			},
			signal: new AbortController().signal,
		})
	return { google, state, pass }
}

describe("a proxy's host", () => {
	test('gets its three resources and shows its record, and is active once its certificate is', async () => {
		const { google, state, pass } = setup()
		const first = await pass(namespaceOf('shared'), ['Notes.Example.com'])
		expect(google.creates).toEqual([`authorization ${HOST}`, `certificate ${HOST}`, `entry ${HOST}`])
		expect(hostsOf(first)).toMatchObject([{ host: HOST, state: 'provisioning', recordName: `_acme-challenge_abc.${HOST}.` }])
		expect(shown(first)).toContain(`_acme-challenge_abc.${HOST}. CNAME 1234.1.authorize.certificatemanager.goog.`)

		// Nothing changed: nothing is created or written again.
		expect(await pass(first, [HOST])).toBe(first)
		expect([google.creates.length, state.checkpoints]).toEqual([3, 1])

		const name = gcpHostResource(HOST)
		const certificate = google.certificates.get(name)
		if (certificate === undefined) throw new Error('no certificate')
		google.certificates.set(name, { ...certificate, state: 'failed', issue: 'CAA' })
		const failed = await pass(first, [HOST])
		expect(hostsOf(failed)).toMatchObject([{ state: 'failed', issue: 'CAA' }])
		expect(shown(failed)).toContain('Google gave up')
		google.certificates.set(name, { ...certificate, state: 'active' })
		const active = await pass(failed, [HOST])
		expect(hostsOf(active)).toMatchObject([{ state: 'active' }])
		expect(shown(active)).toBe('')
	})

	test('that Google does not show yet is found by its name on a later pass', async () => {
		const { google, pass } = setup()
		google.state.slow = true
		let namespace = await pass(namespaceOf('shared'), [HOST])
		expect(hostsOf(namespace)).toEqual([{ host: HOST, state: 'requested' }])
		google.settle()
		google.state.slow = false
		namespace = await pass(namespace, [HOST])
		expect(hostsOf(namespace)).toMatchObject([{ state: 'provisioning' }])
		expect(google.creates.filter((create) => create.startsWith('authorization'))).toHaveLength(1)
	})

	test('held by another namespace or by the installation is never taken over', async () => {
		const { google, pass } = setup()
		await pass(namespaceOf('shared'), [HOST])
		const before = google.creates.length
		const second = await pass(namespaceOf('other'), [HOST, 'iam.example.com'])
		expect(hostsOf(second)).toEqual([{ host: 'iam.example.com', state: 'taken' }, { host: HOST, state: 'taken' }])
		expect(google.creates).toHaveLength(before)
		expect(google.authorizations.get(gcpHostResource(HOST))?.labels).toMatchObject({ 'fabrika-namespace': 'shared' })
		// One that was never this namespace's is forgotten with its member.
		expect(hostsOf(await pass(second, []))).toEqual([])
	})

	test('that left is kept and shown until the operator deletes it, and is current again when it comes back', async () => {
		const { google, pass } = setup()
		const first = await pass(namespaceOf('shared'), [HOST])
		const left = await pass(first, [])
		expect(hostsOf(left)).toMatchObject([{ host: HOST, departed: true }])
		expect(shown(left)).toContain('No application is routed')
		expect(hostsOf(await pass(left, [HOST]))).toEqual(hostsOf(first))
		google.authorizations.clear()
		expect(targetOf(await pass(left, []))).toEqual(targetOf(namespaceOf('shared')))
	})

	test('over the most a namespace holds waits, and no recorded one loses its place to it', async () => {
		const { pass } = setup()
		const hosts = Array.from({ length: GCP_MAX_PROXY_HOSTS }, (_, index) => `m${index}.example.com`)
		const full = await pass(namespaceOf('shared'), hosts)
		// Sorted before every other one.
		const next = await pass(full, ['a.example.com', ...hosts])
		expect(hostsOf(next)).toEqual(hostsOf(full))
		expect(shown(next)).toContain('the most it can')
	})

	test('is not created once the lease is lost', async () => {
		const { google, state, pass } = setup()
		state.held = false
		await expect(pass(namespaceOf('shared'), [HOST])).rejects.toThrow('the lease is lost')
		expect(google.creates).toEqual([])
	})
})

test('the most hosts a namespace records fit what Control stores, every field at its longest', () => {
	const label = 'a'.repeat(61)
	const proxyHosts = Array.from({ length: GCP_MAX_PROXY_HOSTS }, (_, index) => ({
		host: `${String(index).padStart(2, '0')}${label}.${label}aa.${label}aa.${label}`,
		state: 'provisioning' as const,
		recordName: 'r'.repeat(254),
		recordValue: 'v'.repeat(128),
		issue: 'I'.repeat(40),
		departed: true as const,
	}))
	const target = {
		...targetOf(namespaceOf('shared')),
		proxyBuildToken: '11111111-2222-4333-8444-555555555555',
		proxyBuildInputs: '1'.repeat(64),
		proxyBuildId: '0accec26-d6de-4757-8e74-d080f38eaaab',
		proxyImageDigest: `sha256:${'2'.repeat(64)}`,
		proxyImageInputs: '3'.repeat(64),
		proxyHosts,
	}
	expect(gcpNamespaceTargetCodec.decode(gcpNamespaceTargetCodec.encode(target))).toEqual(target)
})
