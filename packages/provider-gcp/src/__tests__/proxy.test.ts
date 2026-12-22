// A Google Cloud namespace's proxy: its manifest routes each member with approved access on its domain to its own Service,
// and its objects run the image behind a policy only the balancer passes, with every secret in one Secret named after its
// content.

import { contractDigest, proxySecretVariable } from '@fabrika/auth-core'
import type { ProviderApprovedAccess, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { contractProxyTable, parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { gcpAppArtifactCodec } from '../codecs'
import { GCP_BALANCER_RANGES, type GcpProxyInput, gcpProxyObjects, gcpProxySecretName, gcpProxySecrets } from '../proxy'
import { gcpNamespaceMemberHosts, gcpNamespaceProxyManifest } from '../proxy-manifest'
import { PROXY_SELECTOR } from '../resources'

const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const namespace = { id: 'shared', env: 'prod' }
const IAM_KEY = 'iam-key-value'
const PROXY_SECRET = 'proxy-secret-value'

const member = (change: Partial<ProviderNamespaceMember> = {}): ProviderNamespaceMember => ({
	appId: 'notes',
	env: 'prod',
	domain: 'Notes.Example.com',
	artifact: { provider: 'gcp', version: 1, payload: gcpAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' }) },
	access,
	proxySecret: PROXY_SECRET,
	...change,
})
const unapproved = (): ProviderNamespaceMember => {
	const { access: _none, ...rest } = member({ appId: 'crm', domain: 'crm.example.com' })
	return rest
}

describe("the proxy's manifest", () => {
	test("routes a member on its domain to its own Service, with the approved contract's table", () => {
		const manifest = gcpNamespaceProxyManifest(namespace, [
			member({ operationsOrigin: 'https://ops.example.com' }),
			member({ env: 'stage', domain: 'stage.example.com', suspended: true }),
			unapproved(),
		])
		expect(manifest.apps).toHaveLength(2)
		const [entry, stage] = manifest.apps
		expect(entry).toMatchObject({
			id: 'notes@prod',
			hosts: ['notes.example.com'],
			// The whole name with its final dot: no search domain is tried for a Service that is not there yet.
			upstream: 'e5-notes-prod.n6-shared-prod.svc.cluster.local.:3000',
			scheme: 'https',
			operationsOrigin: 'https://ops.example.com',
		})
		expect(entry).not.toHaveProperty('suspended')
		expect(entry && 'endpoints' in entry ? entry.endpoints : null).toEqual(contractProxyTable(access.contract, access.contractDigest).endpoints)
		expect(stage).toMatchObject({ upstream: 'e5-notes-stage.n6-shared-prod.svc.cluster.local.:3000', suspended: true })
		// The proxy's own parser takes it as it is, and no secret is in it.
		expect(parseProxyManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest)
		expect(JSON.stringify(manifest)).not.toContain(PROXY_SECRET)
	})

	test('a member it cannot route is refused, by the rule that answers its hosts', () => {
		const compile = (...members: ProviderNamespaceMember[]) => () => gcpNamespaceProxyManifest(namespace, members)
		expect(compile(member({ domain: '' }))).toThrow('has no domain for its proxy to route')
		expect(compile(member(), member({ env: 'stage', domain: 'notes.example.com' }))).toThrow('are routed on notes.example.com')
		expect(compile(member(), member())).toThrow('holds notes@prod twice')
		expect(compile(member({ devSandboxes: [] }))).toThrow('a dev environment')
		expect(compile(member({ artifact: { provider: 'zerops', version: 1, payload: {} } }))).toThrow()
		expect(gcpNamespaceMemberHosts(member())).toEqual(['notes.example.com'])
		expect(gcpNamespaceMemberHosts(unapproved())).toEqual([])
		expect(() => gcpNamespaceMemberHosts(member({ domain: undefined }))).toThrow('has no domain')
	})
})

describe("the proxy's objects", () => {
	const image = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/namespaces/shared/prod@sha256:${'a'.repeat(64)}`
	const input: GcpProxyInput = {
		namespace,
		image,
		members: [member(), unapproved()],
		iam: { issuer: 'https://iam.example.com', key: IAM_KEY },
	}
	const secretVariable = proxySecretVariable('notes@prod')

	test('run the image under its own command, with the secrets by reference and the health listener probed', () => {
		const { deployment, secret, service } = gcpProxyObjects(input)
		const secretName = gcpProxySecretName({ FABRIKA_IAM_KEY: IAM_KEY, [secretVariable]: PROXY_SECRET })
		const reference = (name: string) => ({ name, valueFrom: { secretKeyRef: { name: secretName, key: name } } })
		const probe = { httpGet: { path: '/healthz', port: 8081 } }
		expect(deployment).toMatchObject({
			metadata: { name: 'proxy', namespace: 'n6-shared-prod' },
			spec: {
				selector: { matchLabels: PROXY_SELECTOR },
				template: {
					metadata: { labels: PROXY_SELECTOR },
					spec: {
						automountServiceAccountToken: false,
						// It serves on while the balancer learns that it stops, and has Caddy's own time to end after that.
						terminationGracePeriodSeconds: 90,
						containers: [{
							lifecycle: { preStop: { sleep: { seconds: 60 } } },
							image,
							env: [{ name: 'FABRIKA_IAM_ISSUER', value: 'https://iam.example.com' }, ...['FABRIKA_IAM_KEY', secretVariable].sort().map(reference)],
							ports: [{ containerPort: 8080 }],
							startupProbe: probe,
							readinessProbe: probe,
							livenessProbe: probe,
							securityContext: { runAsUser: 65_534, runAsNonRoot: true },
						}],
					},
				},
			},
		})
		expect(JSON.stringify(deployment)).not.toContain('"command"')
		expect(secret).toMatchObject({ metadata: { name: secretName }, immutable: true })
		expect(service).toMatchObject({
			metadata: { name: 'proxy' },
			spec: { type: 'ClusterIP', selector: PROXY_SELECTOR, ports: [{ port: 8080, targetPort: 8080 }] },
		})
		// A credential is in the Secret only.
		for (const value of [IAM_KEY, PROXY_SECRET]) expect(JSON.stringify([deployment, service])).not.toContain(value)
	})

	test("admit the balancer's ranges alone, on the public and the health port", () => {
		expect(gcpProxyObjects(input).policy).toMatchObject({
			spec: {
				podSelector: { matchLabels: PROXY_SELECTOR },
				ingress: [{ from: GCP_BALANCER_RANGES.map((cidr) => ({ ipBlock: { cidr } })), ports: [{ port: 8080 }, { port: 8081 }] }],
			},
		})
	})

	test('the Secret is named after its content: a changed value rolls the pods, the order of the members does not', () => {
		const named = (change: Partial<GcpProxyInput>) => JSON.stringify(gcpProxyObjects({ ...input, ...change }).deployment)
		const stage = member({ env: 'stage', domain: 'stage.example.com', proxySecret: 'another-secret' })
		expect(named({ members: [member(), stage] })).toBe(named({ members: [stage, member()] }))
		expect(named({ iam: { ...input.iam, key: 'another-key' } })).not.toBe(named({}))
		expect(named({ members: [member({ proxySecret: 'another-secret' })] })).not.toBe(named({}))
	})

	test('only a routed member has a secret, and no proxy runs without the IAM key', () => {
		expect(Object.keys(gcpProxySecrets(input.members, IAM_KEY)).sort()).toEqual(['FABRIKA_IAM_KEY', secretVariable].sort())
		expect(() => gcpProxySecrets(input.members, '')).toThrow('no IAM key')
	})
})
