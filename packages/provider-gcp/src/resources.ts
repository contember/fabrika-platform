// The names of one application environment's own objects, each derived from its application id and environment (and, for
// what one run makes, the run's token) alone, never registered: no registration can aim Control's calls at another
// environment's objects. They all live in the Kubernetes namespace of the environment's Fabrika namespace.
//
// A name carries the length of the application id, which keeps a hyphen in the id apart from the one that joins it to
// the environment, so no two environments derive one name. It is never shortened or hashed: an operator reads the
// environment off it, and a pair too long for a DNS label is refused.

import { KUBERNETES_NAME } from '@fabrika/kubernetes'
import { GCP_APP_ID_MAX } from './authoring'

const APP_ID = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
/** An environment's name: with it and an application id of `GCP_APP_ID_MAX`, a run's names fill a DNS label exactly. */
const ENVIRONMENT = /^(?=.{1,13}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
/** A UUID of version 4 or 7: the ones that end in random digits. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Whether `value` is a run token as this provider makes them. */
export function isGcpRunToken(value: string): boolean {
	return TOKEN.test(value)
}

/**
 * What a pod is: a server, a run's migration, a namespace's proxy, a pass of a platform service's maintenance, or an
 * application's private service, which every policy that opens egress leaves out.
 */
export type GcpComponent = 'server' | 'migration' | 'proxy' | 'job' | 'service'

/** The labels Fabrika tells its objects by. */
export const GCP_LABELS = {
	managedBy: 'app.kubernetes.io/managed-by',
	app: 'fabrika/app',
	environment: 'fabrika/environment',
	component: 'fabrika/component',
	/** The run that made an object: its token in full, which a shortened one in a name is checked against. */
	run: 'fabrika/run',
	/** On a Kubernetes namespace: the id of the Fabrika namespace it was made for. */
	namespace: 'fabrika/namespace',
	/** In the platform's own namespace: the platform service an object is of (`installation/platform-services.ts`). */
	service: 'fabrika/service',
} as const

/** The labels of a namespace's proxy pods: the only ones an application's pods admit traffic from. */
export const PROXY_SELECTOR: Readonly<Record<string, string>> = { [GCP_LABELS.component]: 'proxy' satisfies GcpComponent }

/** One application environment's own names, the same for every run. */
export interface GcpEnvironmentResources {
	/** The Deployment, `e<length of app>-<app>-<env>`. */
	readonly deployment: string
	/** The Service in front of it, under the same name: the host the namespace's proxy reaches it at. */
	readonly service: string
	/** The NetworkPolicy that admits the proxy, under the same name. */
	readonly ingressPolicy: string
	/** The service account of a server that stores files, under the same name. */
	readonly account: string
	/** The Deployment, Service and NetworkPolicy of the application's private service, `v…` in the same form. */
	readonly privateService: string
	/** The environment's image in the installation's Artifact Registry repository, `apps/<app>/<env>`. */
	readonly image: string
	/** What selects the server's pods, and no migration's. */
	readonly selector: Readonly<Record<string, string>>
	/** The labels of every object of the environment. */
	readonly labels: Readonly<Record<string, string>>
}

/** The names of what one run makes: each new with every run, so nothing a pod reads changes under it. */
export interface GcpRunResources {
	/** The server's Secret, `s<length of app>-<app>-<env>-<suffix>`. */
	readonly serverSecret: string
	/** The migration's Job and its Secret, `m…` and `p…` in the same form. */
	readonly migrationJob: string
	readonly migrationSecret: string
	/** The label that carries the run's whole token. */
	readonly labels: Readonly<Record<string, string>>
}

function joinedName(appId: string, env: string): string {
	if (!APP_ID.test(appId) || appId.length > GCP_APP_ID_MAX) throw new Error('gcp: the application id is not one this provider names objects by')
	if (!ENVIRONMENT.test(env)) {
		throw new Error('gcp: the environment name is not one this provider names objects by: lowercase letters, digits and hyphens, at most 13')
	}
	return `${appId.length}-${appId}-${env}`
}

/** A name of the form every Kubernetes object of Fabrika's has. */
function objectName(name: string): string {
	if (!KUBERNETES_NAME.test(name)) throw new Error('gcp: a derived name is not a Kubernetes name')
	return name
}

/** The default-deny NetworkPolicy of every Kubernetes namespace that holds applications. */
export const GCP_DENY_POLICY = 'deny-ingress'
/** The NetworkPolicy that keeps an application namespace's pods out of the databases' range, and the one that lets them reach their own. */
export const GCP_EGRESS_POLICY = 'limit-egress'
export const GCP_DATABASE_POLICY = 'own-database'

/**
 * The ClusterRole Control holds in each application namespace, and the name of the binding there. The installation makes
 * the role (`installation/cluster.ts`), and Control binds it to itself in the namespaces it makes.
 */
export const GCP_CONTROL_NAMESPACE_ROLE = 'fabrika-control-namespace'

/**
 * The Kubernetes namespace of the Fabrika namespace `id` in `env`: `n<length of id>-<id>-<env>`, by the rule of an
 * environment's names. The prefix keeps it apart from every namespace of the cluster's own (`default`, `kube-system`)
 * and of the installation.
 */
export function gcpKubernetesNamespace(id: string, env: string): string {
	if (!APP_ID.test(id) || !ENVIRONMENT.test(env)) {
		throw new Error('gcp: the namespace id or environment name is not one this provider names a Kubernetes namespace by')
	}
	const name = `n${id.length}-${id}-${env}`
	if (!KUBERNETES_NAME.test(name)) throw new Error('gcp: the namespace id and environment name are too long for a Kubernetes namespace')
	return name
}

/**
 * The labels of the Kubernetes namespace of the Fabrika namespace `id` in `env`: what tells one Fabrika made from one of
 * the same name that somebody else did.
 */
export function gcpNamespaceLabels(id: string, env: string): Readonly<Record<string, string>> {
	return { [GCP_LABELS.managedBy]: 'fabrika', [GCP_LABELS.namespace]: id, [GCP_LABELS.environment]: env }
}

/**
 * The name of the Certificate Manager resources of `host`: its DNS authorization, its certificate and its entry in the
 * installation's map. It is derived from the host alone, so the host has one of each in the project and the first
 * namespace to create them holds it. The digest's 160 bits keep two hosts apart.
 */
export function gcpHostResource(host: string): string {
	return `host-${new Bun.CryptoHasher('sha256').update(host).digest('hex').slice(0, 40)}`
}

/**
 * The Cloud SQL instance of the Fabrika namespace `id` in `env`, named like its Kubernetes namespace. An instance of the
 * installation's own never has a name of that form (`n`, a digit).
 */
export function gcpDatabaseInstance(id: string, env: string): string {
	return gcpKubernetesNamespace(id, env)
}

/** The labels of a namespace's own Google Cloud resources: which one holds them. Google's label keys take no slash. */
export function gcpHostLabels(id: string, env: string): Readonly<Record<string, string>> {
	gcpKubernetesNamespace(id, env)
	return { 'managed-by': 'fabrika', 'fabrika-namespace': id, 'fabrika-environment': env }
}

/**
 * The bucket of the files of the application `appId` in `env`, inside the Fabrika namespace `namespace`:
 * `<project>-files-<digest>`. The prefix is what Control's right to buckets is limited to (`tofu/installation/access.tf`),
 * and none of the installation's own has it. The digest covers the namespace, the application and the environment, since
 * their names together are longer than a bucket's may be; the bucket's labels say them.
 */
export function gcpFilesBucket(
	projectId: string,
	namespace: { readonly id: string; readonly env: string },
	appId: string,
	env: string,
): string {
	const kubernetesNamespace = gcpKubernetesNamespace(namespace.id, namespace.env)
	const digest = new Bun.CryptoHasher('sha256').update(`${kubernetesNamespace}/${joinedName(appId, env)}`).digest('hex')
	return `${projectId}-files-${digest.slice(0, 24)}`
}

/** The labels of the installation's own Google Cloud resources, which no namespace's are (`gcpHostLabels`). */
export const GCP_INSTALLATION_LABELS: Readonly<Record<string, string>> = { 'managed-by': 'fabrika', 'fabrika-installation': 'platform' }

/** The image of the proxy of the Fabrika namespace `id` in `env`, in the installation's Artifact Registry repository. */
export function gcpProxyImage(id: string, env: string): string {
	gcpKubernetesNamespace(id, env)
	return `namespaces/${id}/${env}`
}

/** The environment whose objects are named `name` (`gcpEnvironmentResources`), or `null` for a name of another form. */
export function gcpEnvironmentOf(name: string): { readonly appId: string; readonly env: string } | null {
	const parts = /^e([1-9][0-9]?)-(.+)$/.exec(name)
	const length = Number(parts?.[1])
	const rest = parts?.[2] ?? ''
	const [appId, env] = [rest.slice(0, length), rest.slice(length + 1)]
	const own = rest[length] === '-' && APP_ID.test(appId) && appId.length <= GCP_APP_ID_MAX && ENVIRONMENT.test(env)
	return own ? { appId, env } : null
}

/** The names of an environment's objects. */
export function gcpEnvironmentResources(appId: string, env: string): GcpEnvironmentResources {
	const name = objectName(`e${joinedName(appId, env)}`)
	const identity = { [GCP_LABELS.app]: appId, [GCP_LABELS.environment]: env }
	return {
		deployment: name,
		service: name,
		ingressPolicy: name,
		account: name,
		privateService: objectName(`v${joinedName(appId, env)}`),
		image: `apps/${appId}/${env}`,
		selector: { ...identity, [GCP_LABELS.component]: 'server' satisfies GcpComponent },
		labels: { [GCP_LABELS.managedBy]: 'fabrika', ...identity },
	}
}

/**
 * The names of what the run of `runToken` makes. The suffix is the token's last eight hexadecimal digits, random in
 * versions 4 and 7 (the first ones of a version 7 are a clock two runs share); a token of another version is refused. Two runs could still draw the same: whoever
 * finds an object under such a name compares its `GCP_LABELS.run` before taking it for its own.
 */
export function gcpRunResources(appId: string, env: string, runToken: string): GcpRunResources {
	if (!isGcpRunToken(runToken)) throw new Error('gcp: the run token is not a UUID of version 4 or 7')
	const rest = `${joinedName(appId, env)}-${runToken.slice(-8)}`
	return {
		serverSecret: objectName(`s${rest}`),
		migrationJob: objectName(`m${rest}`),
		migrationSecret: objectName(`p${rest}`),
		labels: { [GCP_LABELS.run]: runToken },
	}
}
