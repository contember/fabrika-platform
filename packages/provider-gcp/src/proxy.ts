// The Kubernetes objects of one namespace's proxy: its Deployment, the Service in front of it, the NetworkPolicy that
// lets the balancer reach it, and the Secret its pods read. Pure: no call, no clock. The proxy is the one workload of a
// namespace anything outside it reaches, and the only enforcement point (ADR-0022).
//
// - The image is the namespace's own, built from its pinned commit with its manifest inside (ADR-0045), and it runs the
//   image's own command: only the commit knows how its proxy starts.
// - Its secrets are the IAM key and each routed member's proxy secret (ADR-0022 rule 5), in one immutable Secret. The
//   Secret is named after its content, so a changed value is a new name, which rolls the pods, and the pods of the earlier
//   version keep reading theirs until the new ones serve. The values are random credentials, so the digest in the name tells none of them.
// - The network admits the balancer's address ranges alone, on the public port and the health port. No pod of the cluster
//   reaches the proxy, an application's included: it calls another application through that one's public host.
//
// The image's build is `proxy-build.ts`'s, the calls that write these objects `proxy-republish.ts`'s, and
// the balancer's routes `proxy-routes.ts`'s.
//
// UNVERIFIED: the balancer's ranges are the ones Google documents for its external Application Load Balancer and its
// health checks, and that the kubelet's probes pass a policy that does not name them follows GKE's documentation. Nor
// was it seen that the drain is long enough, or that the balancer has a new pod as healthy before the old one goes. No
// cluster was used.

import { appEnvironmentId, proxySecretVariable } from '@fabrika/auth-core'
import { allowAddressesPolicy, type ContainerInput, deploymentObject, type HttpProbe, secretObject, serviceObject } from '@fabrika/kubernetes'
import type { ProviderDeploymentNamespace, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { gcpKubernetesNamespace, gcpNamespaceLabels, PROXY_SELECTOR } from './resources'
import { GCP_PROGRESS_DEADLINE_SECONDS } from './workloads'

/** The proxy's listeners (`packages/proxy/src/caddy.ts`): the public one, and the health route alone. */
export const GCP_PROXY_PORT = 8080
export const GCP_PROXY_HEALTH_PORT = 8081
export const GCP_PROXY_HEALTH_PATH = '/healthz'
/** The user the proxy's image runs as (`packages/proxy/Dockerfile`). */
export const GCP_PROXY_USER = { uid: 65_534, gid: 65_534 } as const
/**
 * Where Google's global external balancer and its health checks connect from; a regional balancer connects from
 * elsewhere. They are not all Caddy has to trust: the balancer appends the client's address and then its own forwarding
 * rule's to `X-Forwarded-For`, and Caddy takes the last address it does not trust as the client. So the proxy's build
 * adds the forwarding rule's address to these (`gcpTrustedProxies`), or every client would be that one address.
 */
export const GCP_BALANCER_RANGES: readonly string[] = ['130.211.0.0/22', '35.191.0.0/16']
/**
 * How long a stopping proxy goes on serving: the balancer is told of it only as it stops, and sends it requests until it
 * has heard. Caddy stops accepting at once when it is told to end, so without this each roll would fail some.
 */
export const GCP_PROXY_DRAIN_SECONDS = 60
const probe = (periodSeconds: number, failureThreshold: number): HttpProbe => ({
	path: GCP_PROXY_HEALTH_PATH,
	port: GCP_PROXY_HEALTH_PORT,
	timeoutSeconds: 3,
	periodSeconds,
	failureThreshold,
})
/** What every proxy's container is, a namespace's and the platform's: the image starts itself. */
export const GCP_PROXY_CONTAINER = {
	cpu: '250m',
	memory: '512Mi',
	runAs: GCP_PROXY_USER,
	port: GCP_PROXY_PORT,
	probes: { startup: probe(2, 30), readiness: probe(5, 3), liveness: probe(10, 3) },
} as const satisfies Partial<ContainerInput>
/** The name of the proxy's Deployment, Service and NetworkPolicy: no environment's object starts so. */
export const GCP_PROXY_NAME = 'proxy'
/** The variables the proxy reads (`packages/proxy/src/env.ts`): the IAM issuer, a plain value, and the key, a secret. */
const IAM_ISSUER = 'FABRIKA_IAM_ISSUER'
const IAM_KEY = 'FABRIKA_IAM_KEY'

/** The IAM the proxy asks: its issuer's origin, and the key IAM knows as the proxy's, a credential. */
export interface GcpProxyIam {
	readonly issuer: string
	readonly key: string
}

/** The secrets of one proxy, by variable name: the IAM key and each routed member's proxy secret. */
export function gcpProxySecrets(members: readonly ProviderNamespaceMember[], iamKey: string): Readonly<Record<string, string>> {
	if (iamKey === '') throw new Error('gcp: the proxy has no IAM key')
	const secrets: Record<string, string> = { [IAM_KEY]: iamKey }
	for (const { appId, env, access, proxySecret } of members) {
		// Only a member the manifest routes (approved access) has an entry whose secret the proxy sends.
		if (access === undefined || proxySecret === undefined || proxySecret === '') continue
		// The manifest's entry id, by the same function, so the variable the proxy reads is the entry's.
		secrets[proxySecretVariable(appEnvironmentId(appId, env))] = proxySecret
	}
	return secrets
}

/** The name of the Secret that holds exactly `secrets`: 80 bits of their digest, in any order of the names. */
export function gcpProxySecretName(secrets: Readonly<Record<string, string>>): string {
	const entries = Object.keys(secrets).sort().map((name) => [name, secrets[name]])
	const digest = new Bun.CryptoHasher('sha256').update(JSON.stringify(entries)).digest('hex')
	return `${GCP_PROXY_NAME}-${digest.slice(0, 20)}`
}

export interface GcpProxyInput {
	readonly namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>
	/** The image the namespace's proxy build pushed, by digest. */
	readonly image: string
	/** The namespace's members, read under its lease. */
	readonly members: readonly ProviderNamespaceMember[]
	readonly iam: GcpProxyIam
}

type KubernetesObject = Readonly<Record<string, unknown>>

/** The proxy's objects, in the order they are written: what a pod needs comes before the pods. */
export interface GcpProxyObjects {
	readonly secret: KubernetesObject
	readonly policy: KubernetesObject
	readonly service: KubernetesObject
	readonly deployment: KubernetesObject
}

/** The objects of one namespace's proxy. */
export function gcpProxyObjects(input: GcpProxyInput): GcpProxyObjects {
	const { id, env } = input.namespace
	const namespace = gcpKubernetesNamespace(id, env)
	const labels = { ...gcpNamespaceLabels(id, env), ...PROXY_SELECTOR }
	const secrets = gcpProxySecrets(input.members, input.iam.key)
	const secretName = gcpProxySecretName(secrets)
	const named = { namespace, name: GCP_PROXY_NAME, labels }
	return {
		secret: secretObject({ namespace, name: secretName, labels, data: secrets }),
		policy: allowAddressesPolicy({
			...named,
			to: PROXY_SELECTOR,
			from: GCP_BALANCER_RANGES,
			ports: [GCP_PROXY_PORT, GCP_PROXY_HEALTH_PORT],
		}),
		service: serviceObject({ ...named, selector: PROXY_SELECTOR, port: GCP_PROXY_PORT, targetPort: GCP_PROXY_PORT }),
		deployment: deploymentObject({
			...named,
			selector: PROXY_SELECTOR,
			podAnnotations: {},
			replicas: 1,
			progressDeadlineSeconds: GCP_PROGRESS_DEADLINE_SECONDS,
			drainSeconds: GCP_PROXY_DRAIN_SECONDS,
			container: {
				name: GCP_PROXY_NAME,
				image: input.image,
				env: [
					{ name: IAM_ISSUER, value: input.iam.issuer },
					...Object.keys(secrets).sort().map((name) => ({ name, secret: { name: secretName, key: name } })),
				],
				...GCP_PROXY_CONTAINER,
			},
		}),
	}
}
