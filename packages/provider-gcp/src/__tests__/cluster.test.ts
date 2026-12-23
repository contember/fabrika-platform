// The installation's own objects in its cluster: applied in an order that never leaves Control's rights wider than they
// end up, twice without a change, and a Gateway that takes no route of a namespace that is not Fabrika's.

import { applyObject, kubernetesClient, kubernetesPath } from '@fabrika/kubernetes'
import { fakeKubernetes } from '@fabrika/kubernetes/testing'
import { describe, expect, test } from 'bun:test'
import { GCP_CONTROL_CLUSTER_RULES, GCP_CONTROL_NAMESPACE_RULES, gcpClusterObjects } from '../installation/cluster'
import { gcpKubernetesNamespace, gcpNamespaceLabels } from '../resources'
import { COORDINATES } from './helpers/coordinates'

const objects = gcpClusterObjects(COORDINATES)
/** The one object of `kind`, as it is sent. */
function rendered(kind: string): Readonly<Record<string, unknown>> {
	const [found, ...others] = objects.filter(({ object }) => object['kind'] === kind)
	if (found === undefined || others.length > 0) throw new Error(`not one ${kind}`)
	return found.object
}

describe("the installation's objects in its cluster", () => {
	test('are applied the narrowing of Control before its rights, and a second time change nothing', async () => {
		const cluster = fakeKubernetes()
		const client = kubernetesClient({ credentials: cluster.credentials, fetch: cluster.fetch })
		const apply = async () => {
			for (const { operation, address, object } of objects) await applyObject(client, operation, address, object)
		}
		await apply()
		expect(cluster.calls.map(({ method, path }) => `${method} ${path.split('/').slice(-2).join('/')}`)).toEqual([
			'PATCH namespaces/fabrika',
			'PATCH networkpolicies/deny-ingress',
			'PATCH validatingadmissionpolicies/fabrika-control',
			'PATCH validatingadmissionpolicybindings/fabrika-control',
			'PATCH serviceaccounts/control',
			'PATCH clusterroles/fabrika-control-namespace',
			'PATCH clusterroles/fabrika-control',
			'PATCH clusterrolebindings/fabrika-control',
			'PATCH clusterrolebindings/fabrika-deployer',
			'PATCH gcpgatewaypolicies/public',
			'PATCH gateways/public',
			'PATCH httproutes/https-redirect',
		])
		const stored = () => JSON.stringify(cluster.paths().map((path) => cluster.get(path)))
		const before = stored()
		await apply()
		expect(stored()).toBe(before)
		for (const { address } of objects) expect(cluster.get(kubernetesPath(address))).toBeDefined()
	})

	test('give Control nothing of a Secret, a workload or a policy in the whole cluster', () => {
		expect(GCP_CONTROL_CLUSTER_RULES).toEqual([
			{ group: '', resources: ['namespaces'], verbs: ['create', 'get', 'patch'] },
			{ group: 'rbac.authorization.k8s.io', resources: ['rolebindings'], verbs: ['create', 'patch'] },
			{ group: 'rbac.authorization.k8s.io', resources: ['clusterroles'], verbs: ['bind'], names: ['fabrika-control-namespace'] },
		])
		// In a namespace it grants nothing on, neither to itself nor to a pod. An account it makes there has no right in the
		// cluster, and Control takes no token of it.
		const resources = GCP_CONTROL_NAMESPACE_RULES.flatMap((rule) => rule.resources)
		for (const resource of ['roles', 'rolebindings', 'serviceaccounts/token', 'pods']) expect(resources).not.toContain(resource)
	})

	test("hold Control's namespaces and bindings to the applications' and to itself", () => {
		const { spec } = rendered('ValidatingAdmissionPolicy')
		expect(spec).toMatchObject({
			failurePolicy: 'Fail',
			matchConstraints: {
				resourceRules: [
					{ apiGroups: [''], operations: ['CREATE', 'UPDATE'], resources: ['namespaces'] },
					{ apiGroups: ['rbac.authorization.k8s.io'], operations: ['CREATE', 'UPDATE'], resources: ['rolebindings'] },
				],
			},
			matchConditions: [{ expression: "request.userInfo.username == 'system:serviceaccount:fabrika:control'" }],
		})
		expect(rendered('ValidatingAdmissionPolicyBinding')['spec']).toEqual({ policyName: 'fabrika-control', validationActions: ['Deny'] })
		// The pattern in the policy's expression, against the names it is for.
		const pattern = /matches\('([^']+)'\)/.exec(JSON.stringify(spec))?.[1]
		if (pattern === undefined) throw new Error('the policy matches no name')
		const taken = new RegExp(pattern)
		for (const id of ['a', 'shared', 'x'.repeat(40)]) expect(taken.test(gcpKubernetesNamespace(id, 'prod'))).toBe(true)
		for (const name of [COORDINATES.control.namespace, 'default', 'kube-system', 'gke-managed-system', 'ns-acme', 'n-1']) {
			expect(taken.test(name)).toBe(false)
		}
	})

	test("the Gateway takes HTTPS routes of Fabrika's namespaces alone, and answers plain HTTP with a redirect", () => {
		const gateway = rendered('Gateway')
		expect(gateway['metadata']).toMatchObject({ annotations: { 'networking.gke.io/certmap': COORDINATES.certificateMap } })
		const { spec } = gateway
		const selected = { 'app.kubernetes.io/managed-by': 'fabrika' }
		expect(spec).toMatchObject({
			gatewayClassName: 'gke-l7-global-external-managed',
			addresses: [{ type: 'NamedAddress', value: COORDINATES.balancer.name }],
			listeners: [
				{ name: 'https', protocol: 'HTTPS', port: 443, allowedRoutes: { namespaces: { from: 'Selector', selector: { matchLabels: selected } } } },
				{ name: 'http', protocol: 'HTTP', port: 80, allowedRoutes: { namespaces: { from: 'Same' } } },
			],
		})
		expect(gcpNamespaceLabels('shared', 'prod')).toMatchObject(selected)
		expect(rendered('Namespace')['metadata']).toMatchObject({ labels: selected })
		expect(rendered('HTTPRoute')['spec']).toEqual({
			parentRefs: [{ group: 'gateway.networking.k8s.io', kind: 'Gateway', namespace: 'fabrika', name: 'public', sectionName: 'http' }],
			rules: [{ filters: [{ type: 'RequestRedirect', requestRedirect: { scheme: 'https', statusCode: 301 } }] }],
		})
		expect(rendered('GCPGatewayPolicy')['spec']).toMatchObject({
			default: { sslPolicy: COORDINATES.balancer.sslPolicy },
			targetRef: { name: 'public' },
		})
	})
})
