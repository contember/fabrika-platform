import { applyObject, kubernetesClient } from '@fabrika/kubernetes'
import { fakeKubernetes } from '@fabrika/kubernetes/testing'
import { describe, expect, test } from 'bun:test'
import { gcpClusterObjects } from '../installation/cluster'
import { type GcpInstallationChoices, gcpPlatformVariables, generateGcpCredentials } from '../installation/platform-credentials'
import { ensureGcpPlatformHosts } from '../installation/platform-hosts'
import { type GcpPlatformProxyInput, gcpPlatformProxyObjects, gcpPlatformRoutes } from '../installation/platform-proxy'
import { gcpServiceObjects } from '../installation/platform-services'
import { GCP_INSTALLATION_LABELS, gcpHostLabels, gcpHostResource } from '../resources'
import { COORDINATES } from './helpers/coordinates'
import { fakeCertificates } from './helpers/fake-certificates'

const DIGEST = `sha256:${'a'.repeat(64)}`
const hosts = { iam: 'id.example.com', control: 'fabrika.example.com', operations: 'ops.example.com' }
const choices: GcpInstallationChoices = {
	environment: 'prod',
	hosts,
	mcp: false,
	authentication: { passwordEnabled: true },
	email: { kind: 'none' },
}
const variables = gcpPlatformVariables({
	credentials: { choices, generated: generateGcpCredentials() },
	databaseHost: 'abc123.def456.europe-west3.sql.goog',
	deployed: { controlTableDigest: 'd'.repeat(64) },
})
const input: GcpPlatformProxyInput = { coordinates: COORDINATES, proxyDigest: DIGEST, hosts, variables: variables.proxy }

/** The rendered object of `kind`. */
function rendered(kind: string): Readonly<Record<string, unknown>> {
	const found = gcpPlatformProxyObjects(input).find(({ object }) => object['kind'] === kind)
	if (found === undefined) throw new Error(`no ${kind}`)
	return found.object
}

describe("the platform's proxy in the cluster", () => {
	test('is applied after the services, and a second time changes nothing', async () => {
		const cluster = fakeKubernetes()
		const client = kubernetesClient({ credentials: cluster.credentials, fetch: cluster.fetch })
		const services = gcpServiceObjects({
			coordinates: COORDINATES,
			servicesDigest: DIGEST,
			baseImage: `docker.io/oven/bun@${DIGEST}`,
			commitSha: 'c'.repeat(40),
			variables,
		})
		const proxy = gcpPlatformProxyObjects(input)
		const all = [...gcpClusterObjects(COORDINATES), ...services, ...proxy, ...gcpPlatformRoutes(COORDINATES, hosts)]
		// No object of one list is written over by another.
		expect(new Set(all.map(({ object, address }) => `${object['kind']} ${address.name}`)).size).toBe(all.length)
		const apply = async () => {
			for (const { operation, address, object } of all) await applyObject(client, operation, address, object)
		}
		await apply()
		expect(proxy.map(({ object }) => object['kind'])).toEqual([
			'ServiceAccount',
			'Secret',
			'NetworkPolicy',
			'Service',
			'HealthCheckPolicy',
			'GCPBackendPolicy',
			'Deployment',
		])
		const stored = () => JSON.stringify(cluster.paths().map((path) => cluster.get(path)))
		const before = stored()
		await apply()
		expect(stored()).toBe(before)
	})

	test('admits the balancer alone, and has the label the services admit it by', () => {
		const pods = { 'fabrika/service': 'proxy', 'fabrika/component': 'server' }
		expect(rendered('NetworkPolicy')['spec']).toEqual({
			podSelector: { matchLabels: pods },
			policyTypes: ['Ingress'],
			ingress: [{
				from: [{ ipBlock: { cidr: '130.211.0.0/22' } }, { ipBlock: { cidr: '35.191.0.0/16' } }],
				ports: [{ protocol: 'TCP', port: 8080 }, { protocol: 'TCP', port: 8081 }],
			}],
		})
		expect(rendered('Deployment')).toMatchObject({ spec: { template: { metadata: { labels: pods } } } })
	})

	test("runs its image by digest, without the cluster's token and with each credential in the Secret alone", () => {
		expect(rendered('Deployment')).toMatchObject({
			spec: {
				template: {
					spec: {
						serviceAccountName: 'proxy',
						automountServiceAccountToken: false,
						containers: [{ image: `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/platform/proxy@${DIGEST}` }],
					},
				},
			},
		})
		const plain = JSON.stringify(gcpPlatformProxyObjects(input).filter(({ operation }) => operation !== 'Secrets.Apply'))
		expect(variables.proxy.secrets.size).toBeGreaterThan(1)
		for (const secret of variables.proxy.secrets.values()) expect(plain).not.toContain(secret)
	})

	test('each host has one route, on the HTTPS listener', () => {
		expect(gcpPlatformRoutes(COORDINATES, hosts).map(({ object }) => object['spec'])).toEqual(
			Object.values(hosts).map((host) =>
				expect.objectContaining({ hostnames: [host], parentRefs: [expect.objectContaining({ name: 'public', sectionName: 'https' })] })
			),
		)
	})

	test('hosts that are the same or no public names, another issuer and an image by tag are refused', () => {
		expect(() => gcpPlatformRoutes(COORDINATES, { ...hosts, control: hosts.iam })).toThrow('two of the hosts are the same')
		for (const host of ['localhost', '*.example.com', '10.0.0.1', 'ID.example.com']) {
			expect(() => gcpPlatformRoutes(COORDINATES, { ...hosts, iam: host })).toThrow('not a public DNS name')
		}
		expect(() => gcpPlatformProxyObjects({ ...input, hosts: { ...hosts, iam: 'other.example.com' } })).toThrow("is not IAM's host")
		expect(() => gcpPlatformProxyObjects({ ...input, proxyDigest: 'latest' })).toThrow('digest')
	})
})

describe("the certificates of the installation's hosts", () => {
	const names = Object.values(hosts).map(gcpHostResource)

	test('are asked for once, and each host shows its record until Google issues them', async () => {
		const google = fakeCertificates()
		const first = await ensureGcpPlatformHosts(google.client, hosts)
		expect(google.creates).toHaveLength(9)
		expect(first.map(({ host, state }) => [host, state])).toEqual(Object.values(hosts).map((host) => [host, 'provisioning']))
		expect(first[0]?.record).toEqual({ name: '_acme-challenge_abc.id.example.com.', value: '1234.1.authorize.certificatemanager.goog.' })
		for (const [name, certificate] of google.certificates) google.certificates.set(name, { ...certificate, state: 'active' })
		expect((await ensureGcpPlatformHosts(google.client, hosts)).map(({ state }) => state)).toEqual(['active', 'active', 'active'])
		expect(google.creates).toHaveLength(9)
	})

	test('one Google does not show yet is requested, and one it gave up on says why', async () => {
		const google = fakeCertificates()
		google.state.slow = true
		expect((await ensureGcpPlatformHosts(google.client, hosts)).map(({ state }) => state)).toEqual(['requested', 'requested', 'requested'])
		google.state.slow = false
		google.settle()
		await ensureGcpPlatformHosts(google.client, hosts)
		const name = gcpHostResource(hosts.iam)
		google.certificates.set(name, { host: hosts.iam, labels: GCP_INSTALLATION_LABELS, state: 'failed', issue: 'CAA' })
		expect((await ensureGcpPlatformHosts(google.client, hosts))[0]).toMatchObject({ state: 'failed', issue: 'CAA' })
	})

	test('a certificate the balancer does not serve yet is not active', async () => {
		const google = fakeCertificates()
		await ensureGcpPlatformHosts(google.client, hosts)
		for (const name of names) {
			const certificate = google.certificates.get(name)
			const entry = google.entries.get(name)
			if (certificate === undefined || entry === undefined) throw new Error('not made')
			google.certificates.set(name, { ...certificate, state: 'active' })
			google.entries.set(name, { ...entry, active: false })
		}
		expect((await ensureGcpPlatformHosts(google.client, hosts)).map(({ state }) => state)).toEqual(['provisioning', 'provisioning', 'provisioning'])
	})

	test('a host an application holds is not taken from it', async () => {
		const google = fakeCertificates()
		await google.client.createAuthorization({ name: gcpHostResource(hosts.control), host: hosts.control, labels: gcpHostLabels('shared', 'prod') })
		await expect(ensureGcpPlatformHosts(google.client, hosts)).rejects.toThrow(`${hosts.control} is held in Certificate Manager`)
		expect(google.certificates.has(gcpHostResource(hosts.control))).toBe(false)
	})
})
