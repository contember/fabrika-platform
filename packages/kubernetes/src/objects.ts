// The Kubernetes objects Fabrika writes, rendered from plain values (ADR-0101): a namespace, its NetworkPolicies, a
// Deployment and its Service, a Job, a CronJob, a Secret. Pure: no call, no clock. Each renderer checks what it is handed
// before it renders, refuses naming the argument only (never a value: an environment variable's value may be a
// credential), and answers the whole object as a server-side apply or a create sends it.
//
// Every pod runs under the restricted Pod Security Standard: not as root, no privilege escalation, no capabilities, the
// runtime's default seccomp profile, and no service account token unless its caller asks for one (`PodAccount`). An
// application has no business with the API server, and a token in its pod would let a compromised application read what
// its service account may.
//
// UNVERIFIED: the fields follow the Kubernetes API reference (apps/v1, batch/v1, networking.k8s.io/v1, core/v1); that
// GKE Autopilot admits each object as rendered (its own policy refuses some fields) is checked by the first live
// installation.

import { KUBERNETES_NAME } from './names'

/** A label's key: an optional DNS prefix and `/`, then a name of 63 at most. */
const LABEL_KEY = /^(?:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\/)?[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/
/** A label's value: empty, or 63 at most, alphanumeric at both ends. */
const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)?$/
/** An environment variable's name, and a Secret's key Fabrika writes. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,252}$/
/** A CPU quantity in millicores (`250m`) and a memory quantity in mebibytes (`512Mi`): the two forms Fabrika writes. */
const CPU = /^[1-9][0-9]{0,5}m$/
const MEMORY = /^[1-9][0-9]{0,6}Mi$/
/** An image reference by digest: a registry path, `@sha256:` and 64 hex characters. */
const IMAGE_BY_DIGEST = /^[a-z0-9](?:[a-z0-9.-]{0,252})(?::[0-9]{1,5})?(?:\/[a-z0-9](?:[a-z0-9._-]{0,127}))+@sha256:[0-9a-f]{64}$/
/** An object's `uid` as the API server answers it: a UUID. */
const UID = /^[A-Za-z0-9-]{1,64}$/
/** An HTTP path a probe asks. */
const PROBE_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/
/** The largest value of one environment variable or Secret entry, and of all of a Secret's data. */
const MAX_VALUE_BYTES = 64 * 1024
const MAX_SECRET_BYTES = 512 * 1024

/** Refuses an input, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`kubernetes objects: ${what} is not one Fabrika renders`)
}

function checkName(name: string, what: string): void {
	if (!KUBERNETES_NAME.test(name)) refuse(what)
}

function checkLabels(labels: Readonly<Record<string, string>>, what: string): void {
	for (const [key, value] of Object.entries(labels)) {
		if (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value)) refuse(what)
	}
}

function checkPort(port: number): void {
	if (!Number.isInteger(port) || port < 1 || port > 65_535) refuse('a port')
}

/** Annotations: label keys, values of any text but bounded. */
function checkAnnotations(annotations: Readonly<Record<string, string>>): void {
	for (const [key, value] of Object.entries(annotations)) {
		if (!LABEL_KEY.test(key) || value.length > 4096) refuse('an annotation')
	}
}

/** A container variable: a plain value, or one key of a Secret in the pod's namespace. */
export type EnvVar =
	| { readonly name: string; readonly value: string }
	| { readonly name: string; readonly secret: { readonly name: string; readonly key: string } }

/** A probe of the container: an HTTP request. */
export interface HttpProbe {
	/** `null` for a server that names no health endpoint: a connection to the port is enough. */
	readonly path: string | null
	/** The port it asks, for a server whose health has a listener of its own; absent, the container's. */
	readonly port?: number
	readonly periodSeconds: number
	readonly failureThreshold: number
	readonly timeoutSeconds: number
}

/** The name of every container's port. */
const CONTAINER_PORT_NAME = 'http'

/** The one container of a Deployment's or a Job's pod. */
export interface ContainerInput {
	readonly name: string
	/** By digest only: a tag can move under a running Deployment. */
	readonly image: string
	/** Absent, the image's own. */
	readonly command?: readonly string[]
	readonly env: readonly EnvVar[]
	/** What the pod requests; on GKE Autopilot also its limit and what is billed. */
	readonly cpu: string
	readonly memory: string
	/** The user and group the process runs as: never root. */
	readonly runAs: { readonly uid: number; readonly gid: number }
	/** The port the server listens on, for a Deployment's container. */
	readonly port?: number
	readonly probes?: { readonly startup: HttpProbe; readonly readiness: HttpProbe; readonly liveness: HttpProbe }
}

function checkProbe(probe: HttpProbe): void {
	const { path } = probe
	if (path !== null && (!PROBE_PATH.test(path) || path.split('/').some((segment) => segment === '..'))) refuse('a probe path')
	if (probe.port !== undefined) checkPort(probe.port)
	for (const value of [probe.periodSeconds, probe.failureThreshold, probe.timeoutSeconds]) {
		if (!Number.isInteger(value) || value < 1 || value > 3600) refuse('a probe timing')
	}
}

function renderProbe(probe: HttpProbe, port: number): Record<string, unknown> {
	return {
		...(probe.path === null ? { tcpSocket: { port: probe.port ?? port } } : { httpGet: { path: probe.path, port: probe.port ?? port } }),
		periodSeconds: probe.periodSeconds,
		failureThreshold: probe.failureThreshold,
		timeoutSeconds: probe.timeoutSeconds,
	}
}

/**
 * `text` as the container receives it unchanged. Kubernetes rewrites a plain variable's value and a command before the
 * process starts: `$(NAME)` becomes that variable's value and `$$` a dollar sign, so every dollar sign is sent as two. A
 * Secret's value is not rewritten. A template read back from the cluster (a revert's) is in this form already and never
 * comes through here.
 */
function literal(text: string): string {
	return text.replaceAll('$', () => '$$')
}

function renderEnv(env: readonly EnvVar[]): readonly Record<string, unknown>[] {
	const seen = new Set<string>()
	return env.map((variable) => {
		if (!VARIABLE.test(variable.name) || seen.has(variable.name)) refuse('an environment variable name')
		seen.add(variable.name)
		if ('value' in variable) {
			if (new TextEncoder().encode(variable.value).byteLength > MAX_VALUE_BYTES) refuse('an environment variable value')
			return { name: variable.name, value: literal(variable.value) }
		}
		checkName(variable.secret.name, "an environment variable's Secret")
		if (!VARIABLE.test(variable.secret.key)) refuse("an environment variable's Secret key")
		return { name: variable.name, valueFrom: { secretKeyRef: { name: variable.secret.name, key: variable.secret.key } } }
	})
}

/** The container, under the restricted security profile. */
function renderContainer(container: ContainerInput): Record<string, unknown> {
	checkName(container.name, 'a container name')
	if (!IMAGE_BY_DIGEST.test(container.image)) refuse('an image (by digest)')
	const { command } = container
	if (command !== undefined && (command.length === 0 || command.some((part) => part.length === 0 || part.length > 4096))) refuse('a command')
	if (!CPU.test(container.cpu) || !MEMORY.test(container.memory)) refuse('a resource request')
	const { uid, gid } = container.runAs
	if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 1 || gid < 1 || uid > 2_147_483_647 || gid > 2_147_483_647) refuse('a non-root user')
	if (container.port !== undefined) checkPort(container.port)
	if (container.probes !== undefined) {
		if (container.port === undefined) refuse('a probe without a port')
		for (const probe of Object.values(container.probes)) checkProbe(probe)
	}
	const resources = { cpu: container.cpu, memory: container.memory }
	return {
		name: container.name,
		image: container.image,
		...(command === undefined ? {} : { command: command.map(literal) }),
		env: renderEnv(container.env),
		// Requests and limits alike: Autopilot sets limits to the requests, and saying so keeps the object as applied.
		resources: { requests: resources, limits: resources },
		...(container.port === undefined ? {} : { ports: [{ name: CONTAINER_PORT_NAME, containerPort: container.port, protocol: 'TCP' }] }),
		...(container.probes === undefined || container.port === undefined ? {} : {
			startupProbe: renderProbe(container.probes.startup, container.port),
			readinessProbe: renderProbe(container.probes.readiness, container.port),
			livenessProbe: renderProbe(container.probes.liveness, container.port),
		}),
		securityContext: {
			runAsNonRoot: true,
			runAsUser: uid,
			runAsGroup: gid,
			allowPrivilegeEscalation: false,
			capabilities: { drop: ['ALL'] },
			seccompProfile: { type: 'RuntimeDefault' },
		},
	}
}

/** The service account a pod runs as, by name in the pod's namespace; without one it is the namespace's `default`. */
export interface PodAccount {
	readonly name: string
	/** Mounts the account's token, with which the container may call the API server. Of Fabrika's pods, Control's alone. */
	readonly token?: true
}

/** The pod spec every Fabrika pod shares: one container, and no service account token but where `account` asks for it. */
function renderPodSpec(
	container: ContainerInput,
	restartPolicy: 'Always' | 'Never',
	{ account, drainSeconds }: { readonly account?: PodAccount | undefined; readonly drainSeconds?: number | undefined } = {},
): Record<string, unknown> {
	const rendered = renderContainer(container)
	if (account !== undefined) checkName(account.name, "a pod's service account")
	return {
		// The grace period counts from the pod's deletion, the wait included.
		...(drainSeconds === undefined ? {} : { terminationGracePeriodSeconds: drainSeconds + STOP_SECONDS }),
		...(account === undefined ? {} : { serviceAccountName: account.name }),
		automountServiceAccountToken: account?.token === true,
		enableServiceLinks: false,
		restartPolicy,
		securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
		containers: [drainSeconds === undefined ? rendered : { ...rendered, lifecycle: { preStop: { sleep: { seconds: drainSeconds } } } }],
	}
}

/** The label that has the API server refuse a namespace's pods outside the restricted Pod Security Standard. */
const POD_SECURITY = { 'pod-security.kubernetes.io/enforce': 'restricted' } as const

/**
 * A namespace with Fabrika's labels, whose pods the API server holds to the restricted Pod Security Standard: the one
 * every pod rendered here meets, so whatever else could write a pod there gains no privilege by it. With a `uid`, an
 * apply reaches the namespace that has it and no other of the same name.
 */
export function namespaceObject(input: {
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly uid?: string
}): Record<string, unknown> {
	checkName(input.name, 'a namespace name')
	checkLabels(input.labels, "a namespace's labels")
	const { uid } = input
	if (uid !== undefined && !UID.test(uid)) refuse("a namespace's uid")
	const metadata = { name: input.name, ...(uid === undefined ? {} : { uid }), labels: { ...input.labels, ...POD_SECURITY } }
	return { apiVersion: 'v1', kind: 'Namespace', metadata }
}

/**
 * A namespace's default-deny for ingress: every pod of it admits nothing that another policy does not admit. Egress it
 * leaves open (`limitEgressPolicy` closes one block): an application reaches the platform and the web. That includes the
 * node's metadata server, deliberately: a pod gets a token of its own service account there, which holds no cloud role but
 * an application's on the bucket of its own files (ADR-0101).
 */
export function denyIngressPolicy(input: { readonly namespace: string; readonly name: string }): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a policy name')
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: input.name, namespace: input.namespace },
		spec: { podSelector: {}, policyTypes: ['Ingress'] },
	}
}

/** Pods an egress policy of the whole namespace leaves out, by one label: what such a policy opens adds up with theirs. */
export interface ExceptPods {
	readonly label: string
	readonly value: string
}

/** Every pod of the namespace, or every one but those `except` names; a pod without the label is not one of them. */
function podsBut(except: ExceptPods | undefined): Record<string, unknown> {
	if (except === undefined) return {}
	checkLabels({ [except.label]: except.value }, "a policy's exception")
	return { matchExpressions: [{ key: except.label, operator: 'NotIn', values: [except.value] }] }
}

/**
 * Admits traffic to the pods `to` selects, on `port`, from the pods `from` selects in the same namespace and nothing
 * else. With the default-deny this is the whole of what reaches them. `noEgress` also closes everything those pods would
 * reach, name resolution included; it holds only while no other egress policy selects them (`ExceptPods`).
 */
export function allowIngressPolicy(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly to: Readonly<Record<string, string>>
	readonly from: Readonly<Record<string, string>>
	/** `null` for every port of the pods. */
	readonly port: number | null
	readonly noEgress?: true
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a policy name')
	checkLabels(input.labels, "a policy's labels")
	checkLabels(input.to, "a policy's target labels")
	checkLabels(input.from, "a policy's source labels")
	// An empty selector selects every pod: a policy that names nobody is a mistake, never "everyone".
	if (Object.keys(input.to).length === 0 || Object.keys(input.from).length === 0) refuse("a policy's selectors")
	if (input.port !== null) checkPort(input.port)
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			podSelector: { matchLabels: { ...input.to } },
			policyTypes: input.noEgress === true ? ['Ingress', 'Egress'] : ['Ingress'],
			ingress: [{
				from: [{ podSelector: { matchLabels: { ...input.from } } }],
				...(input.port === null ? {} : { ports: [{ protocol: 'TCP', port: input.port }] }),
			}],
		},
	}
}

/** An IPv4 block that is not the whole internet: a prefix of 8 at least. */
const IPV4_BLOCK = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/(?:[89]|[12]\d|3[0-2])$/

/**
 * Admits traffic to the pods `to` selects, on `ports`, from the address blocks `from`: for the pods a load balancer
 * outside the cluster reaches, which no label can name.
 */
export function allowAddressesPolicy(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly to: Readonly<Record<string, string>>
	readonly from: readonly string[]
	readonly ports: readonly number[]
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a policy name')
	checkLabels(input.labels, "a policy's labels")
	checkLabels(input.to, "a policy's target labels")
	// An empty list of peers or ports admits every one of them, and an empty selector selects every pod.
	if (Object.keys(input.to).length === 0) refuse("a policy's selectors")
	if (input.from.length === 0 || input.from.some((block) => !IPV4_BLOCK.test(block))) refuse("a policy's address blocks")
	if (input.ports.length === 0) refuse("a policy's ports")
	for (const port of input.ports) checkPort(port)
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			podSelector: { matchLabels: { ...input.to } },
			policyTypes: ['Ingress'],
			ingress: [{
				from: input.from.map((cidr) => ({ ipBlock: { cidr } })),
				ports: input.ports.map((port) => ({ protocol: 'TCP', port })),
			}],
		},
	}
}

/** Whether `block` is an IPv4 block a policy here takes. */
export const isIPv4Block = (block: string): boolean => IPV4_BLOCK.test(block)

/**
 * Keeps every pod of the namespace out of the address block `except`: they still reach every other address and every pod
 * of the cluster, the DNS server's among them. The pods are named apart, because a dataplane may not count a pod's
 * address into a block. `allowAddressPolicy` opens one address of the block again, since policies add up.
 */
export function limitEgressPolicy(
	input: { readonly namespace: string; readonly name: string; readonly except: string; readonly exceptPods?: ExceptPods },
): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a policy name')
	if (!isIPv4Block(input.except)) refuse("a policy's address blocks")
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: input.name, namespace: input.namespace },
		spec: {
			podSelector: podsBut(input.exceptPods),
			policyTypes: ['Egress'],
			egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0', except: [input.except] } }, { namespaceSelector: {} }] }],
		},
	}
}

/** Lets every pod of the namespace reach one IPv4 `address` on `port`, beside what another policy lets it reach. */
export function allowAddressPolicy(input: {
	readonly namespace: string
	readonly name: string
	readonly address: string
	readonly port: number
	readonly exceptPods?: ExceptPods
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a policy name')
	const cidr = `${input.address}/32`
	if (!isIPv4Block(cidr)) refuse("a policy's address")
	checkPort(input.port)
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: input.name, namespace: input.namespace },
		spec: {
			podSelector: podsBut(input.exceptPods),
			policyTypes: ['Egress'],
			egress: [{ to: [{ ipBlock: { cidr } }], ports: [{ protocol: 'TCP', port: input.port }] }],
		},
	}
}

/** What a Deployment is rendered from. */
export interface DeploymentInput {
	readonly namespace: string
	readonly name: string
	/** The labels that select its pods: on the Deployment, its selector and its pod template. Never changed later. */
	readonly selector: Readonly<Record<string, string>>
	/** Further labels of the Deployment and its pods. */
	readonly labels: Readonly<Record<string, string>>
	/** The pod template's annotations: a change of one rolls the pods. */
	readonly podAnnotations: Readonly<Record<string, string>>
	readonly replicas: number
	/** How many new pods come up beside the old ones at once; absent, one. */
	readonly surge?: number
	/** How long a rollout may make no progress before the Deployment reports it failed. */
	readonly progressDeadlineSeconds: number
	/**
	 * How long a stopping pod goes on serving before its process is told to end, for whoever sends it requests to learn
	 * that it goes; absent, it is told at once. The kubelet waits (`preStop.sleep`), so the image needs no `sleep`.
	 */
	readonly drainSeconds?: number
	readonly account?: PodAccount
	readonly container: ContainerInput & { readonly port: number }
}

/** How long a process has to end once it is told to: Kubernetes' own default. */
const STOP_SECONDS = 30

/**
 * A Deployment that rolls with no pod down: `surge` new pods come up beside the old ones and an old one goes only once a
 * new one is ready (`maxUnavailable: 0`). Ten old ReplicaSets are kept, so a revert finds the revision it
 * goes back to.
 */
export function deploymentObject(input: DeploymentInput): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a Deployment name')
	checkLabels(input.selector, "a Deployment's selector")
	checkLabels(input.labels, "a Deployment's labels")
	checkAnnotations(input.podAnnotations)
	if (Object.keys(input.selector).length === 0) refuse("a Deployment's selector")
	if (!Number.isInteger(input.replicas) || input.replicas < 1 || input.replicas > 100) refuse('a replica count')
	if (!Number.isInteger(input.progressDeadlineSeconds) || input.progressDeadlineSeconds < 60 || input.progressDeadlineSeconds > 3600) {
		refuse('a progress deadline')
	}
	const { drainSeconds, surge = 1 } = input
	if (!Number.isInteger(surge) || surge < 1 || surge > 100) refuse('a surge')
	if (drainSeconds !== undefined && (!Number.isInteger(drainSeconds) || drainSeconds < 1 || drainSeconds > 300)) refuse('a drain')
	const labels = { ...input.labels, ...input.selector }
	return {
		apiVersion: 'apps/v1',
		kind: 'Deployment',
		metadata: { name: input.name, namespace: input.namespace, labels },
		spec: {
			replicas: input.replicas,
			revisionHistoryLimit: 10,
			progressDeadlineSeconds: input.progressDeadlineSeconds,
			selector: { matchLabels: { ...input.selector } },
			strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: surge } },
			template: {
				metadata: { labels, annotations: { ...input.podAnnotations } },
				spec: renderPodSpec(input.container, 'Always', { account: input.account, drainSeconds }),
			},
		},
	}
}

/** A ClusterIP Service in front of the pods `selector` selects: reachable inside the cluster only. */
export function serviceObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly selector: Readonly<Record<string, string>>
	readonly port: number
	/** `'container'` for the port each pod's own container names, which may differ between two versions behind the Service. */
	readonly targetPort: number | 'container'
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a Service name')
	checkLabels(input.labels, "a Service's labels")
	checkLabels(input.selector, "a Service's selector")
	if (Object.keys(input.selector).length === 0) refuse("a Service's selector")
	checkPort(input.port)
	const targetPort = input.targetPort === 'container' ? CONTAINER_PORT_NAME : input.targetPort
	if (typeof targetPort === 'number') checkPort(targetPort)
	return {
		apiVersion: 'v1',
		kind: 'Service',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			type: 'ClusterIP',
			selector: { ...input.selector },
			ports: [{ name: 'http', protocol: 'TCP', port: input.port, targetPort }],
		},
	}
}

/** A host a route matches exactly: a lowercase DNS name of two labels or more. */
const ROUTE_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/

/**
 * A Gateway API route: every request for `host` that reaches one listener of the Gateway goes to one Service of the
 * route's own namespace. One host each: a route takes 16 at most, and one that is refused then takes no other with it.
 * No wildcard and no rule for every host, which would catch what another namespace serves.
 */
export function httpRouteObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly host: string
	readonly gateway: { readonly namespace: string; readonly name: string; readonly listener: string }
	readonly service: { readonly name: string; readonly port: number }
}): Record<string, unknown> {
	const { gateway, service } = input
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a route name')
	checkLabels(input.labels, "a route's labels")
	if (!ROUTE_HOST.test(input.host)) refuse("a route's host")
	checkName(gateway.namespace, "a Gateway's namespace name")
	checkName(gateway.name, 'a Gateway name')
	checkName(gateway.listener, "a Gateway's listener name")
	checkName(service.name, 'a Service name')
	checkPort(service.port)
	return {
		apiVersion: 'gateway.networking.k8s.io/v1',
		kind: 'HTTPRoute',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			parentRefs: [{
				group: 'gateway.networking.k8s.io',
				kind: 'Gateway',
				namespace: gateway.namespace,
				name: gateway.name,
				sectionName: gateway.listener,
			}],
			hostnames: [input.host],
			rules: [{
				matches: [{ path: { type: 'PathPrefix', value: '/' } }],
				backendRefs: [{ group: '', kind: 'Service', name: service.name, port: service.port, weight: 1 }],
			}],
		},
	}
}

/** A Gateway's address: a type its class knows and a value of it, a reserved address's name for one. */
const ADDRESS_TYPE = /^[A-Za-z][A-Za-z0-9./-]{0,252}$/

/**
 * A Gateway with an HTTPS and a plain HTTP listener. HTTPS takes the routes of the namespaces that carry `routesFrom`,
 * never of every namespace; plain HTTP those of the Gateway's own alone, for the redirect (`httpsRedirectObject`). The
 * HTTPS listener names no certificate: whoever renders it says by an annotation where the class finds them.
 */
export function gatewayObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly annotations: Readonly<Record<string, string>>
	readonly className: string
	readonly address: { readonly type: string; readonly value: string }
	readonly listeners: { readonly https: string; readonly http: string }
	readonly routesFrom: Readonly<Record<string, string>>
}): Record<string, unknown> {
	const { address, listeners, routesFrom } = input
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a Gateway name')
	checkLabels(input.labels, "a Gateway's labels")
	checkAnnotations(input.annotations)
	checkName(input.className, "a Gateway's class name")
	if (!ADDRESS_TYPE.test(address.type)) refuse("a Gateway's address type")
	checkName(address.value, "a Gateway's address name")
	checkName(listeners.https, "a Gateway's listener name")
	checkName(listeners.http, "a Gateway's listener name")
	if (listeners.https === listeners.http) refuse("a Gateway's listener name")
	checkLabels(routesFrom, "the labels of a Gateway's namespaces")
	// An empty selector would admit the routes of every namespace.
	if (Object.keys(routesFrom).length === 0) refuse("the labels of a Gateway's namespaces")
	const kinds = [{ group: 'gateway.networking.k8s.io', kind: 'HTTPRoute' }]
	return {
		apiVersion: 'gateway.networking.k8s.io/v1',
		kind: 'Gateway',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels }, annotations: { ...input.annotations } },
		spec: {
			gatewayClassName: input.className,
			addresses: [{ type: address.type, value: address.value }],
			listeners: [
				{
					name: listeners.https,
					protocol: 'HTTPS',
					port: 443,
					allowedRoutes: { kinds, namespaces: { from: 'Selector', selector: { matchLabels: { ...routesFrom } } } },
				},
				{ name: listeners.http, protocol: 'HTTP', port: 80, allowedRoutes: { kinds, namespaces: { from: 'Same' } } },
			],
		},
	}
}

/** The answer to every plain HTTP request that reaches one listener of the Gateway: the same address over HTTPS. */
export function httpsRedirectObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly gateway: { readonly name: string; readonly listener: string }
}): Record<string, unknown> {
	const { gateway } = input
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a route name')
	checkLabels(input.labels, "a route's labels")
	checkName(gateway.name, 'a Gateway name')
	checkName(gateway.listener, "a Gateway's listener name")
	return {
		apiVersion: 'gateway.networking.k8s.io/v1',
		kind: 'HTTPRoute',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			parentRefs: [{
				group: 'gateway.networking.k8s.io',
				kind: 'Gateway',
				namespace: input.namespace,
				name: gateway.name,
				sectionName: gateway.listener,
			}],
			rules: [{ filters: [{ type: 'RequestRedirect', requestRedirect: { scheme: 'https', statusCode: 301 } }] }],
		},
	}
}

/**
 * A Job that runs its command once: no retry (`backoffLimit: 0`), bounded by `activeDeadlineSeconds` (a pod that never
 * starts, an image that cannot be pulled, fails the Job then), removed a day after it finished.
 */
export function jobObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly activeDeadlineSeconds: number
	readonly container: ContainerInput
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a Job name')
	checkLabels(input.labels, "a Job's labels")
	checkJobDeadline(input.activeDeadlineSeconds)
	return {
		apiVersion: 'batch/v1',
		kind: 'Job',
		metadata: { name: input.name, namespace: input.namespace, labels: { ...input.labels } },
		spec: {
			backoffLimit: 0,
			activeDeadlineSeconds: input.activeDeadlineSeconds,
			ttlSecondsAfterFinished: 24 * 3600,
			template: { metadata: { labels: { ...input.labels } }, spec: renderPodSpec(input.container, 'Never') },
		},
	}
}

function checkJobDeadline(seconds: number): void {
	if (!Number.isInteger(seconds) || seconds < 60 || seconds > 24 * 3600) refuse("a Job's deadline")
}

/** A cron schedule of five fields, each `*`, `*` with a step, or a number. The API server checks their ranges. */
const SCHEDULE = /^(?:(?:\*(?:\/[1-9][0-9]?)?|[0-9]{1,2}) ){4}(?:\*(?:\/[1-9][0-9]?)?|[0-9]{1,2})$/
/** How late a run may still start. Without a limit the controller counts every missed start since the last one. */
const LATE_START_SECONDS = 120

/**
 * A CronJob that runs its command on a schedule in UTC, once per start (`backoffLimit: 0`) and bounded: a failed run is
 * not repeated, the next start is on its schedule. A start that comes while the previous run still goes is left out.
 */
export function cronJobObject(input: {
	readonly namespace: string
	readonly name: string
	/** The labels of the CronJob, its Jobs and their pods. */
	readonly labels: Readonly<Record<string, string>>
	readonly schedule: string
	readonly activeDeadlineSeconds: number
	readonly account?: PodAccount
	readonly container: ContainerInput
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a CronJob name')
	// The controller adds up to 11 characters for a Job's name, which is a label's value and so 63 at most.
	if (input.name.length > 52) refuse('a CronJob name')
	checkLabels(input.labels, "a CronJob's labels")
	if (!SCHEDULE.test(input.schedule)) refuse('a schedule')
	checkJobDeadline(input.activeDeadlineSeconds)
	const labels = { ...input.labels }
	return {
		apiVersion: 'batch/v1',
		kind: 'CronJob',
		metadata: { name: input.name, namespace: input.namespace, labels },
		spec: {
			schedule: input.schedule,
			timeZone: 'Etc/UTC',
			concurrencyPolicy: 'Forbid',
			startingDeadlineSeconds: LATE_START_SECONDS,
			successfulJobsHistoryLimit: 1,
			failedJobsHistoryLimit: 3,
			jobTemplate: {
				metadata: { labels },
				spec: {
					backoffLimit: 0,
					activeDeadlineSeconds: input.activeDeadlineSeconds,
					template: { metadata: { labels }, spec: renderPodSpec(input.container, 'Never', { account: input.account }) },
				},
			},
		},
	}
}

/**
 * An immutable Secret: its data can never change, so a run writes one of its own and the pods it starts read exactly
 * that run's values. The values travel base64-encoded in `data`, never quoted in an error. With a `job`, the Secret
 * belongs to it: the cluster deletes the Secret once that Job is gone, whoever deletes the Job, its own time limit too.
 */
export function secretObject(input: {
	readonly namespace: string
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly data: Readonly<Record<string, string>>
	readonly job?: { readonly name: string; readonly uid: string }
}): Record<string, unknown> {
	checkName(input.namespace, 'a namespace name')
	checkName(input.name, 'a Secret name')
	checkLabels(input.labels, "a Secret's labels")
	const { job } = input
	if (job !== undefined && (!KUBERNETES_NAME.test(job.name) || !UID.test(job.uid))) refuse("a Secret's Job")
	const data: Record<string, string> = {}
	let total = 0
	for (const key of Object.keys(input.data).sort()) {
		if (!VARIABLE.test(key)) refuse("a Secret's key")
		const bytes = new TextEncoder().encode(input.data[key] ?? '')
		total += bytes.byteLength
		if (bytes.byteLength > MAX_VALUE_BYTES || total > MAX_SECRET_BYTES) refuse("a Secret's size")
		data[key] = Buffer.from(bytes).toString('base64')
	}
	return {
		apiVersion: 'v1',
		kind: 'Secret',
		type: 'Opaque',
		immutable: true,
		metadata: {
			name: input.name,
			namespace: input.namespace,
			labels: { ...input.labels },
			...(job === undefined ? {} : { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: job.name, uid: job.uid }] }),
		},
		data,
	}
}
