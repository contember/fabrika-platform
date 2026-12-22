// The pod's own credentials for the Kubernetes API server (ADR-0101): what the kubelet mounts into every pod whose
// service account token is not switched off. The API server's address comes from the two variables Kubernetes sets
// in every container, the bearer from the projected token file and the server's CA from the file beside it. No
// kubeconfig is read. Nothing here logs or quotes a token or a file's content.
//
// The kubelet rotates the projected token (by default once 80 % of its life has passed, and its life is about an hour),
// so the file is read again before each request: a token read once at start would stop working.
//
// UNVERIFIED: the paths, the variables and the rotation follow Kubernetes' documentation of service account tokens
// and of the in-cluster configuration client libraries read; none was checked in a running GKE pod.

/** Where the kubelet mounts the service account's files. */
export const SERVICE_ACCOUNT_DIRECTORY = '/var/run/secrets/kubernetes.io/serviceaccount'
export const SERVICE_ACCOUNT_TOKEN_PATH = `${SERVICE_ACCOUNT_DIRECTORY}/token`
export const SERVICE_ACCOUNT_CA_PATH = `${SERVICE_ACCOUNT_DIRECTORY}/ca.crt`
/** The variables in which Kubernetes names the API server's Service to every container. */
export const SERVICE_HOST_VARIABLE = 'KUBERNETES_SERVICE_HOST'
export const SERVICE_PORT_VARIABLE = 'KUBERNETES_SERVICE_PORT'

const MAX_TOKEN_BYTES = 16 * 1024
const MAX_CA_BYTES = 256 * 1024
/** A bearer as the token file holds one: a JWT's characters, one line. */
const TOKEN = /^[A-Za-z0-9._~+/-]{16,16384}={0,2}$/
/** A PEM certificate bundle: one or more certificates and nothing else of note. */
const CA_BUNDLE = /^\s*(?:-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/
/** The host Kubernetes names: an IPv4 address, an IPv6 address, or a DNS name. */
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/
const IPV6 = /^[0-9a-fA-F:]{2,39}$/
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const PORT = /^[1-9][0-9]{0,4}$/

/** What a request to the API server needs: its origin, a bearer valid now, and the CA its certificate chains to. */
export interface KubernetesCredentials {
	/** `https://<host>:<port>`. Throws when the variables name no server. */
	origin(): string
	/** The bearer for the next request. Rejects when none can be read; the rejection names no value. */
	token(): Promise<string>
	/** The PEM bundle of the API server's CA. Rejects when none can be read. */
	ca(): Promise<string>
}

export interface InClusterOptions {
	/** The container's environment; the process's by default. */
	readonly environment?: Readonly<Record<string, string | undefined>>
	/** Reads a file's text, or `null` when it is absent or longer than `max` bytes; Bun's by default. */
	readonly readFile?: (path: string, max: number) => Promise<string | null>
	readonly tokenPath?: string
	readonly caPath?: string
}

/** A file's text through Bun, `null` when it is absent, unreadable, or longer than `max` bytes. */
async function readBounded(path: string, max: number): Promise<string | null> {
	try {
		const file = Bun.file(path)
		if (file.size > max) return null
		return await file.text()
	} catch {
		return null
	}
}

/**
 * The API server's origin from its host and port as Kubernetes names them: `https:` always, an IPv6 address in
 * brackets. `null` for a host or port of another form.
 */
export function apiServerOrigin(host: string, port: string): string | null {
	if (!PORT.test(port) || Number(port) > 65_535) return null
	if (IPV4.test(host)) return host.split('.').every((part) => Number(part) <= 255) ? `https://${host}:${port}` : null
	if (IPV6.test(host) && host.includes(':')) return `https://[${host.toLowerCase()}]:${port}`
	if (DNS_NAME.test(host)) return `https://${host}:${port}`
	return null
}

/**
 * The pod's own credentials. The origin is read from the environment at each call; the token file at each `token()`,
 * because the kubelet rotates it; the CA once, and again after a read that failed. A token or CA of another form is
 * refused, never sent.
 *
 * The CA is held for the life of the process: after a rotation of the cluster's credentials the API server's
 * certificate chains to a new CA, and every call fails as `unreachable` (retryable) until the process restarts and reads
 * the new one. The provider's reference page says that a CA rotation takes a restart of Control.
 */
export function inClusterCredentials(options: InClusterOptions = {}): KubernetesCredentials {
	const read = options.readFile ?? readBounded
	const tokenPath = options.tokenPath ?? SERVICE_ACCOUNT_TOKEN_PATH
	const caPath = options.caPath ?? SERVICE_ACCOUNT_CA_PATH
	let heldCa: string | undefined
	return {
		origin(): string {
			const environment = options.environment ?? process.env
			const origin = apiServerOrigin(environment[SERVICE_HOST_VARIABLE]?.trim() ?? '', environment[SERVICE_PORT_VARIABLE]?.trim() ?? '')
			if (origin === null) throw new Error(`${SERVICE_HOST_VARIABLE} and ${SERVICE_PORT_VARIABLE} name no API server`)
			return origin
		},
		async token(): Promise<string> {
			const text = await read(tokenPath, MAX_TOKEN_BYTES)
			const token = text?.trim() ?? ''
			if (!TOKEN.test(token)) throw new Error('the service account token could not be read')
			return token
		},
		async ca(): Promise<string> {
			if (heldCa !== undefined) return heldCa
			const text = await read(caPath, MAX_CA_BYTES)
			if (text === null || !CA_BUNDLE.test(text)) throw new Error("the API server's CA could not be read")
			heldCa = text
			return text
		},
	}
}
