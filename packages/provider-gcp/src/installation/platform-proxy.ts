// The platform's own proxy in the cluster: the one public entry of IAM, Control and Operations (ADR-0022), behind the
// installation's Gateway like every namespace's proxy.
//
// - **What a namespace's proxy is, this one is too** (`proxy.ts`, `proxy-routes.ts`): the same container, the same two
//   policies of the balancer, the same network rule that admits the balancer's ranges alone. It differs in where its
//   variables come from (`platform-credentials.ts`) and in its image, which carries the platform's manifest.
// - **It reaches the three services by the label of its pods**: their policies admit the callers the model names
//   (`platform-services.ts`).
// - **The routes are a list of their own**, applied once the proxy's rollout completed and each host's certificate is
//   held (`platform-hosts.ts`). A route is a claim on the shared Gateway, where the oldest one of a host wins, and one
//   without a proxy behind it answers visitors with an error.
//
// NOT HERE YET: the manifest and the build of the image. `apply.ts` applies these objects.
//
// UNVERIFIED: what `proxy.ts` and `proxy-routes.ts` say of the balancer. No cluster was used.

import { type PlatformHosts, platformOrigin, staticEnvironment } from '@fabrika/installation-init'
import {
	allowAddressesPolicy,
	deploymentAddress,
	deploymentObject,
	networkPolicyAddress,
	serviceAccountAddress,
	serviceAccountObject,
	serviceAddress,
	serviceObject,
} from '@fabrika/kubernetes'
import { gcpImageRepository } from '../build'
import { HOST, IMAGE_DIGEST } from '../google/forms'
import {
	GCP_BALANCER_RANGES,
	GCP_PROXY_CONTAINER,
	GCP_PROXY_DRAIN_SECONDS,
	GCP_PROXY_HEALTH_PATH,
	GCP_PROXY_HEALTH_PORT,
	GCP_PROXY_NAME,
	GCP_PROXY_PORT,
} from '../proxy'
import { gcpProxyRoute, gcpProxyServicePolicies } from '../proxy-routes'
import { GCP_PROGRESS_DEADLINE_SECONDS } from '../workloads'
import type { GcpClusterObject } from './cluster'
import { GCP_GATEWAY_NAME, type GcpCoordinates } from './coordinates'
import { gcpPlatformModel } from './platform-model'
import { type GcpServiceVariables, labelsOf, serverOf, serviceEnvironment } from './platform-services'

/** The image of the platform's proxy, in the installation's Artifact Registry repository. */
export const GCP_PLATFORM_PROXY_IMAGE = 'platform/proxy'

const refuse = (what: string): never => {
	throw new Error(`gcp platform proxy: ${what}`)
}

/** The installation's three hosts, each a public name and no two the same. */
export function gcpPlatformHosts({ iam, control, operations }: PlatformHosts): readonly string[] {
	const hosts = [iam, control, operations]
	if (!hosts.every((host) => HOST.test(host))) refuse('a host is not a public DNS name in lowercase')
	if (new Set(hosts).size !== hosts.length) refuse('two of the hosts are the same')
	return hosts
}

export interface GcpPlatformProxyInput {
	readonly coordinates: GcpCoordinates
	/** The digest the proxy's image was pushed under, built with the manifest of the same hosts. */
	readonly proxyDigest: string
	readonly hosts: PlatformHosts
	readonly variables: GcpServiceVariables
}

/** The proxy with all it needs, in the order the objects are applied: what a pod needs comes before the pods. */
export function gcpPlatformProxyObjects({ coordinates, proxyDigest, hosts, variables }: GcpPlatformProxyInput): readonly GcpClusterObject[] {
	const { ports, health, jobs, entry } = gcpPlatformModel.services.proxy
	const listens = ports.some(({ port }) => port === GCP_PROXY_PORT) && health.port === GCP_PROXY_HEALTH_PORT && health.path === GCP_PROXY_HEALTH_PATH
	if (!listens || jobs.length > 0 || entry !== undefined) refuse('it is rendered as an image that starts itself on the ports every proxy has')
	if (!IMAGE_DIGEST.test(proxyDigest)) refuse("the image's digest is not one")
	gcpPlatformHosts(hosts)
	// Compared with every token's `iss`, so another one would refuse them all.
	if (variables.values.get('FABRIKA_IAM_ISSUER') !== platformOrigin('https', hosts.iam)) refuse("FABRIKA_IAM_ISSUER is not IAM's host")

	const { namespace } = coordinates.control
	const labels = labelsOf('proxy')
	const pods = serverOf('proxy')
	const account = { namespace, name: GCP_PROXY_NAME }
	const named = { ...account, labels }
	const { env, secret } = serviceEnvironment(namespace, 'proxy', variables, new Map(staticEnvironment(gcpPlatformModel, 'proxy')))
	return [
		{ operation: 'ServiceAccounts.Apply', address: serviceAccountAddress(account), object: serviceAccountObject(account, labels) },
		secret,
		{
			operation: 'NetworkPolicies.Apply',
			address: networkPolicyAddress(namespace, GCP_PROXY_NAME),
			object: allowAddressesPolicy({ ...named, to: pods, from: GCP_BALANCER_RANGES, ports: [GCP_PROXY_PORT, GCP_PROXY_HEALTH_PORT] }),
		},
		{
			operation: 'Services.Apply',
			address: serviceAddress(namespace, GCP_PROXY_NAME),
			object: serviceObject({ ...named, selector: pods, port: GCP_PROXY_PORT, targetPort: GCP_PROXY_PORT }),
		},
		...gcpProxyServicePolicies(namespace, labels),
		{
			operation: 'Deployments.Apply',
			address: deploymentAddress(namespace, GCP_PROXY_NAME),
			object: deploymentObject({
				...named,
				selector: pods,
				podAnnotations: {},
				replicas: 1,
				progressDeadlineSeconds: GCP_PROGRESS_DEADLINE_SECONDS,
				drainSeconds: GCP_PROXY_DRAIN_SECONDS,
				account: { name: GCP_PROXY_NAME },
				container: {
					name: GCP_PROXY_NAME,
					image: `${gcpImageRepository(coordinates, GCP_PLATFORM_PROXY_IMAGE)}@${proxyDigest}`,
					env,
					...GCP_PROXY_CONTAINER,
				},
			}),
		},
	]
}

/** The way from the Gateway to the proxy, one route a host: applied once the proxy serves. */
export function gcpPlatformRoutes({ control: { namespace } }: GcpCoordinates, hosts: PlatformHosts): readonly GcpClusterObject[] {
	const gateway = { namespace, name: GCP_GATEWAY_NAME }
	return gcpPlatformHosts(hosts).map((host) => gcpProxyRoute(namespace, labelsOf('proxy'), gateway, host))
}
