// What the installation needs in its cluster before Control runs there (the Google Cloud idea's checklist, step 10): the
// platform's own Kubernetes namespace, closed like every other; Control's service account and rights; the Gateway the
// balancer is made for. Rendered from the installation's coordinates, and applied in the order of the list. The OpenTofu
// module makes what is outside the cluster.
//
// Control's rights:
// - In the whole cluster it creates namespaces and binds one role to itself in them. Everything else it holds in the
//   namespaces it made for applications, by that binding (`namespace.ts`). So it reads no Secret of the platform's own
//   namespace, IAM's keys among them, and none of the cluster's.
// - RBAC cannot say which namespaces Control may create or bind its role in, so an admission policy does: only one named
//   as an application namespace's, never `kube-system` or the platform's. It also holds the binding to Control itself.
//   The policy is written before Control's rights, but the API server enforces a new one only some time after it took it.
//   On a first install Control does not run yet; `apply.ts` starts it once the policy refuses `GCP_CONTROL_PROBE`.
// - The rights are the calls the provider makes and no other. A client or a step that makes a new kind of call needs its
//   rule here; the tests' cluster refuses a call without one (`helpers/control-rights.ts`).
//
// The deployer, the account the sidecar's workflow upgrades as, is the cluster's administrator: an upgrade writes all of
// this. Google's own roles could say the same, but only together with the right to change or delete the cluster itself.
//
// UNVERIFIED: that GKE Autopilot takes each object as rendered, the binding of `cluster-admin` among them, and names a
// Google service account by its address, that the policy sees Control's writes as the expressions
// read them, and that the Gateway comes up with the named address, the certificate map and the TLS policy together. No
// cluster was used.

import {
	type AccessRule,
	admissionPolicyAddress,
	admissionPolicyBindingAddress,
	admissionPolicyBindingObject,
	admissionPolicyObject,
	clusterAdministratorObject,
	clusterRoleAddress,
	clusterRoleBindingAddress,
	clusterRoleBindingObject,
	clusterRoleObject,
	denyIngressPolicy,
	gatewayAddress,
	gatewayObject,
	httpRouteAddress,
	httpsRedirectObject,
	type KubernetesAddress,
	namespaceAddress,
	namespaceObject,
	networkPolicyAddress,
	serviceAccountAddress,
	serviceAccountObject,
} from '@fabrika/kubernetes'
import { GCP_GATEWAY_LISTENER } from '../proxy-routes'
import { GCP_CONTROL_NAMESPACE_ROLE, GCP_DENY_POLICY, GCP_LABELS } from '../resources'
import { GCP_GATEWAY_NAME, type GcpCoordinates } from './coordinates'

/** Control's role in the whole cluster, its binding and the admission policy that narrows it. */
const CONTROL_ROLE = 'fabrika-control'
const DEPLOYER_BINDING = 'fabrika-deployer'
/** The balancer's class: Google's global external Application Load Balancer. */
const GATEWAY_CLASS = 'gke-l7-global-external-managed'
/** The Gateway's plain HTTP listener, which only the redirect attaches to. */
const HTTP_LISTENER = 'http'
/** The labels of every object here, and what the Gateway tells a namespace of Fabrika's by. */
const LABELS: Readonly<Record<string, string>> = { [GCP_LABELS.managedBy]: 'fabrika' }

/** What Control may do in the whole cluster: make a namespace, and give itself `GCP_CONTROL_NAMESPACE_ROLE` in it. */
export const GCP_CONTROL_CLUSTER_RULES: readonly AccessRule[] = [
	{ group: '', resources: ['namespaces'], verbs: ['create', 'get', 'patch'] },
	{ group: 'rbac.authorization.k8s.io', resources: ['rolebindings'], verbs: ['create', 'patch'] },
	{ group: 'rbac.authorization.k8s.io', resources: ['clusterroles'], verbs: ['bind'], names: [GCP_CONTROL_NAMESPACE_ROLE] },
]

/** What Control may do in an application namespace. A server-side apply takes `patch`, and `create` when the object is new. */
export const GCP_CONTROL_NAMESPACE_RULES: readonly AccessRule[] = [
	{ group: '', resources: ['secrets'], verbs: ['create', 'delete', 'get', 'list', 'patch'] },
	// The deletes are for a private service its application no longer declares.
	{ group: '', resources: ['services'], verbs: ['create', 'delete', 'get', 'patch'] },
	{ group: '', resources: ['serviceaccounts'], verbs: ['create', 'patch'] },
	{ group: 'apps', resources: ['deployments'], verbs: ['create', 'delete', 'get', 'patch'] },
	{ group: 'apps', resources: ['replicasets'], verbs: ['list'] },
	{ group: 'batch', resources: ['jobs'], verbs: ['create', 'get', 'list'] },
	{ group: 'networking.k8s.io', resources: ['networkpolicies'], verbs: ['create', 'get', 'patch'] },
	{ group: 'gateway.networking.k8s.io', resources: ['httproutes'], verbs: ['create', 'delete', 'list', 'patch'] },
	{ group: 'networking.gke.io', resources: ['healthcheckpolicies', 'gcpbackendpolicies'], verbs: ['create', 'patch'] },
]

/** One object of the installation, where it is and what the call that applies it is named. */
export interface GcpClusterObject {
	readonly operation: string
	readonly address: KubernetesAddress
	readonly object: Readonly<Record<string, unknown>>
}

/** Whether the admission policy is asked about a namespace; else it is a role binding. */
const IS_NAMESPACE = "request.resource.resource == 'namespaces'"

/**
 * Control's rights and what narrows them, the narrowing first. `^n[0-9]+-` is how an application's Kubernetes namespace
 * begins (`gcpKubernetesNamespace`), and no platform's may (`parseGcpCoordinates`).
 */
function controlAccess(control: GcpCoordinates['control']): readonly GcpClusterObject[] {
	const account = { namespace: control.namespace, name: control.serviceAccount }
	const policy = admissionPolicyObject({
		name: CONTROL_ROLE,
		labels: LABELS,
		account,
		resources: [{ group: '', resource: 'namespaces' }, { group: 'rbac.authorization.k8s.io', resource: 'rolebindings' }],
		validations: [
			{
				expression: `(${IS_NAMESPACE} ? object.metadata.name : object.metadata.namespace).matches('^n[0-9]+-')`,
				message: 'Control writes only the namespaces of applications.',
			},
			{
				expression: `!(${IS_NAMESPACE}) || object.metadata.labels['pod-security.kubernetes.io/enforce'] == 'restricted'`,
				message: 'A namespace of applications holds its pods to the restricted standard.',
			},
			{
				expression:
					`${IS_NAMESPACE} || object.subjects.all(subject, subject.kind == 'ServiceAccount' && subject.namespace == '${account.namespace}' && subject.name == '${account.name}')`,
				message: 'Control grants its role to nobody else.',
			},
		],
	})
	return [
		{ operation: 'AdmissionPolicies.Apply', address: admissionPolicyAddress(CONTROL_ROLE), object: policy },
		{
			operation: 'AdmissionPolicyBindings.Apply',
			address: admissionPolicyBindingAddress(CONTROL_ROLE),
			object: admissionPolicyBindingObject(CONTROL_ROLE, LABELS),
		},
		{ operation: 'ServiceAccounts.Apply', address: serviceAccountAddress(account), object: serviceAccountObject(account, LABELS) },
		{
			operation: 'ClusterRoles.Apply',
			address: clusterRoleAddress(GCP_CONTROL_NAMESPACE_ROLE),
			object: clusterRoleObject(GCP_CONTROL_NAMESPACE_ROLE, LABELS, GCP_CONTROL_NAMESPACE_RULES),
		},
		{
			operation: 'ClusterRoles.Apply',
			address: clusterRoleAddress(CONTROL_ROLE),
			object: clusterRoleObject(CONTROL_ROLE, LABELS, GCP_CONTROL_CLUSTER_RULES),
		},
		{
			operation: 'ClusterRoleBindings.Apply',
			address: clusterRoleBindingAddress(CONTROL_ROLE),
			object: clusterRoleBindingObject(CONTROL_ROLE, LABELS, account),
		},
	]
}

/**
 * The Gateway on the reserved address, with the certificates of the installation's map and TLS 1.2 at least, and the
 * redirect of plain HTTP. It admits the routes of Fabrika's namespaces: the platform's own and the applications'.
 */
function gateway({ balancer, certificateMap, control: { namespace } }: GcpCoordinates): readonly GcpClusterObject[] {
	const name = GCP_GATEWAY_NAME
	const tlsPolicy = {
		apiVersion: 'networking.gke.io/v1',
		kind: 'GCPGatewayPolicy',
		metadata: { name, namespace, labels: LABELS },
		spec: {
			default: { sslPolicy: balancer.sslPolicy },
			targetRef: { group: 'gateway.networking.k8s.io', kind: 'Gateway', name },
		},
	}
	return [
		{
			operation: 'GCPGatewayPolicies.Apply',
			address: { group: 'networking.gke.io', version: 'v1', resource: 'gcpgatewaypolicies', namespace, name },
			object: tlsPolicy,
		},
		{
			operation: 'Gateways.Apply',
			address: gatewayAddress(namespace, name),
			object: gatewayObject({
				namespace,
				name,
				labels: LABELS,
				annotations: { 'networking.gke.io/certmap': certificateMap },
				className: GATEWAY_CLASS,
				address: { type: 'NamedAddress', value: balancer.name },
				listeners: { https: GCP_GATEWAY_LISTENER, http: HTTP_LISTENER },
				routesFrom: LABELS,
			}),
		},
		{
			operation: 'HTTPRoutes.Apply',
			address: httpRouteAddress(namespace, 'https-redirect'),
			object: httpsRedirectObject({ namespace, name: 'https-redirect', labels: LABELS, gateway: { name, listener: HTTP_LISTENER } }),
		},
	]
}

/** Every object of the installation in its cluster, in the order they are applied. */
export function gcpClusterObjects(coordinates: GcpCoordinates): readonly GcpClusterObject[] {
	const { namespace } = coordinates.control
	return [
		{ operation: 'Namespaces.Apply', address: namespaceAddress(namespace), object: namespaceObject({ name: namespace, labels: LABELS }) },
		{
			operation: 'NetworkPolicies.Apply',
			address: networkPolicyAddress(namespace, GCP_DENY_POLICY),
			object: denyIngressPolicy({ namespace, name: GCP_DENY_POLICY }),
		},
		...controlAccess(coordinates.control),
		{
			operation: 'ClusterRoleBindings.Apply',
			address: clusterRoleBindingAddress(DEPLOYER_BINDING),
			object: clusterAdministratorObject(DEPLOYER_BINDING, LABELS, coordinates.deployer.serviceAccount),
		},
		...gateway(coordinates),
	]
}

/**
 * A namespace Control may not make, and only its name is why: everything else of it is as Control writes one. Asked for
 * as Control in a dry run, so it is never there.
 */
export const GCP_CONTROL_PROBE: Readonly<Record<string, unknown>> = namespaceObject({ name: 'fabrika-probe', labels: LABELS })
