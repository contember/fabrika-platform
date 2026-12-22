// The contract's private service on Google Cloud (ADR-0097): a Deployment of the approved image in the environment's
// namespace, a Service in front of it, and the policy that closes it. Pure: no call, no clock.
//
// - Its pods admit the pods of the application's server and nothing else: not the proxy, not a migration, not another
//   application of the namespace.
// - Its address never changes: the Service listens on one port whatever the image does, finds each pod's port by name, and
//   the policy names none. So while a declared port changes, or when the new image never comes up, the version that
//   serves still reaches the pods it was deployed with.
// - They reach nothing: no web, no platform, no database, no metadata server, not even a name server. Policies add up, so
//   the ones that open the namespace's egress leave these pods out by their label (`EXCEPT_PRIVATE_SERVICES`); a new
//   egress policy must too.
// - The container gets no variable, no secret and no service account token. It runs as the user every Fabrika pod runs as,
//   whatever the image names, because the namespace refuses root: an image that works only as root does not start.
// - A declared egress origin is refused: a NetworkPolicy knows addresses, not host names.
// - A private Amazon registry is refused: a node has no credential for it. An Artifact Registry of another project must
//   let the cluster's node account read it.
// - `maxInstances` pods run all the time. There is no start on demand here, so no call waits for one. An update brings all
//   the new ones up at once, so it takes the time of one, and for that time twice the pods are billed.
//
// UNVERIFIED: that a node's probes reach a pod whose policy admits only the server, and that an empty egress also closes
// the metadata server; no cluster was used.

import type { ContractArtifact } from '@fabrika/auth-core'
import { parseServiceImage } from '@fabrika/auth-core'
import { allowIngressPolicy, deploymentObject, type ExceptPods, type HttpProbe, serviceObject } from '@fabrika/kubernetes'
import { GCP_LABELS, type GcpComponent, type GcpEnvironmentResources } from './resources'
import { GCP_PROGRESS_DEADLINE_SECONDS, GCP_RUNTIME_USER, GCP_SERVER_DRAIN_SECONDS } from './workloads'

/** The variable the application's server finds its services by: origins by name, as JSON. */
export const SERVICE_ORIGINS = 'FABRIKA_SERVICE_ORIGINS'

/** The Service's port, HTTP's own, so the origin names none. */
const SERVICE_PORT = 80
const COMPONENT: GcpComponent = 'service'
/** What every policy that opens a namespace's egress leaves out. */
export const EXCEPT_PRIVATE_SERVICES: ExceptPods = { label: GCP_LABELS.component, value: COMPONENT }

/** What a service that names no size gets: a pod's least on Autopilot, and an application's memory. */
const LEAST_CPU_MILLIS = 250
const DEFAULT_MEMORY_MIB = 512

type Contract = Pick<ContractArtifact, 'services'>
type KubernetesObject = Readonly<Record<string, unknown>>

export interface GcpPrivateService {
	/** The service's name in the contract. */
	readonly name: string
	readonly policy: KubernetesObject
	readonly service: KubernetesObject
	readonly deployment: KubernetesObject
}

/** Why the contract's service does not run on Google Cloud, or `null`. */
export function privateServiceRefusal(contract: Contract): string | null {
	const services = Object.entries(contract.services ?? {})
	if (services.length > 1) return 'an application runs one private service at most on Google Cloud'
	for (const [name, service] of services) {
		if (service.egress.length > 0) {
			return `the private service '${name}' declares egress, which Google Cloud does not serve yet: hand it its data in the call`
		}
		const parsed = parseServiceImage(service.image)
		if (!parsed.ok) return `the image of the private service '${name}' ${parsed.problem}`
		if (parsed.image.registry === 'ecr') {
			return `the image of the private service '${name}' is in Amazon ECR, which Google Cloud's nodes cannot read: copy it to Artifact Registry`
		}
	}
	return null
}

/** The server's variable, or nothing for a contract without a service. */
export function gcpServiceOrigins(contract: Contract, resources: GcpEnvironmentResources): Readonly<Record<string, string>> {
	const services = Object.entries(contract.services ?? {})
	if (services.length === 0) return {}
	return {
		[SERVICE_ORIGINS]: JSON.stringify(Object.fromEntries(services.map(([name]) => [name, `http://${resources.privateService}`]))),
	}
}

/** The objects of the contract's service, or `null` without one. */
export function gcpPrivateService(contract: Contract, namespace: string, resources: GcpEnvironmentResources): GcpPrivateService | null {
	const refusal = privateServiceRefusal(contract)
	if (refusal !== null) throw new Error(`gcp: ${refusal}`)
	const [entry] = Object.entries(contract.services ?? {})
	if (entry === undefined) return null
	const [name, declared] = entry
	const at = { namespace, name: resources.privateService, labels: resources.labels }
	const selector = { ...resources.selector, [GCP_LABELS.component]: COMPONENT }
	// The contract names no health endpoint: a pod serves once it takes connections. The image pull is before the probes.
	const probe: HttpProbe = { path: null, periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 }
	return {
		name,
		policy: allowIngressPolicy({ ...at, to: selector, from: resources.selector, port: null, noEgress: true }),
		service: serviceObject({ ...at, selector, port: SERVICE_PORT, targetPort: 'container' }),
		deployment: deploymentObject({
			...at,
			selector,
			// No run's token: a deploy that changes nothing of the service leaves its pods, and the calls they work on, alone.
			podAnnotations: {},
			replicas: declared.maxInstances,
			surge: declared.maxInstances,
			progressDeadlineSeconds: GCP_PROGRESS_DEADLINE_SECONDS,
			drainSeconds: GCP_SERVER_DRAIN_SECONDS,
			container: {
				name: COMPONENT,
				image: declared.image,
				env: [],
				cpu: `${Math.max(LEAST_CPU_MILLIS, Math.ceil((declared.vcpu ?? 0) * 1000))}m`,
				memory: `${Math.max(DEFAULT_MEMORY_MIB, declared.memoryMib ?? 0)}Mi`,
				runAs: GCP_RUNTIME_USER,
				port: declared.port,
				probes: { startup: { ...probe, failureThreshold: 60 }, readiness: probe, liveness: { ...probe, periodSeconds: 10, failureThreshold: 6 } },
			},
		}),
	}
}
