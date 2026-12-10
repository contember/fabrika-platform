// What a private service of a contract is (ADR-0097): its name, the image it runs, pinned by digest from an allowed
// registry, its sizing and the exact origins it may call. The contract build, the artifact parser, Control's reader and
// the deployer share this one rule.

import type { ServiceArtifact } from './contract'

/** How many services an application declares: one in this version (ADR-0097 §1). */
export const MAX_SERVICES = 1

/**
 * The bounds of a declaration, the largest any provider that serves services runs (Cloudflare's `standard-4`): vCPUs and
 * memory, the instances that run at once, and the egress origins, each of which takes two of Cloudflare's 128 intercepts.
 */
export const SERVICE_LIMITS = { maxVcpu: 4, maxMemoryMib: 12_288, maxInstances: 20, maxEgress: 32 } as const

/** A service's name, as `ctx.services.<name>` spells it. */
export const SERVICE_NAME = /^[a-z][a-zA-Z0-9]{0,31}$/

/** The registries an image may come from (ADR-0097 §1); never `registry.cloudflare.com`, whose images are account-wide. */
export type ServiceRegistry = 'docker-hub' | 'ecr' | 'artifact-registry'

/** One parsed image reference: the registry host, the repository path and the `sha256:` digest. */
export interface ServiceImage {
	readonly registry: ServiceRegistry
	readonly host: string
	readonly repository: string
	readonly digest: string
}

export type ServiceImageParse = { readonly ok: true; readonly image: ServiceImage } | { readonly ok: false; readonly problem: string }

const DIGEST = /^sha256:[0-9a-f]{64}$/
/** One repository path component, as the OCI distribution spec writes it. */
const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/
const ECR_HOST = /^[0-9]{12}\.dkr\.ecr\.[a-z]{2}(?:-gov)?-[a-z]+-[0-9]\.amazonaws\.com$/
const ARTIFACT_REGISTRY_HOST = /^[a-z0-9]+(?:-[a-z0-9]+)*-docker\.pkg\.dev$/
const ALLOWED =
	"allowed: 'docker.io/<namespace>/<repository>', '<account>.dkr.ecr.<region>.amazonaws.com/<repository>' or '<region>-docker.pkg.dev/<project>/<repository>/<image>'"

/** `value` as a service image, or why it is none: `<registry>/<repository>@sha256:<64 hex>`, from an allowed registry. */
export function parseServiceImage(value: string): ServiceImageParse {
	const at = value.indexOf('@')
	if (at < 0) return refusedImage('is not pinned by digest (write it as <registry>/<repository>@sha256:<digest>; a tag alone is refused)')
	const name = value.slice(0, at)
	const digest = value.slice(at + 1)
	if (!DIGEST.test(digest)) return refusedImage('has no sha256 digest of 64 lower-case hex digits')
	if (name.includes(':')) return refusedImage('names a tag or a port beside its digest (write the digest alone)')
	const slash = name.indexOf('/')
	if (slash < 0) return refusedImage(`names no registry (${ALLOWED})`)
	const host = name.slice(0, slash)
	const repository = name.slice(slash + 1)
	const components = repository.split('/')
	if (!components.every((component) => PATH_COMPONENT.test(component))) {
		return refusedImage('has a repository path that is not lower-case path components')
	}
	const registry = registryOf(host)
	if (registry === null) return refusedImage(`comes from '${host}', which is not an allowed registry (${ALLOWED})`)
	if (registry === 'docker-hub' && components.length !== 2) {
		return refusedImage("names a Docker Hub repository as other than '<namespace>/<repository>' (official images: 'library/<name>')")
	}
	if (registry === 'artifact-registry' && components.length < 3) {
		return refusedImage("names an Artifact Registry image as other than '<project>/<repository>/<image>'")
	}
	return { ok: true, image: { registry, host, repository, digest } }
}

function registryOf(host: string): ServiceRegistry | null {
	if (host === 'docker.io') return 'docker-hub'
	if (ECR_HOST.test(host)) return 'ecr'
	if (ARTIFACT_REGISTRY_HOST.test(host)) return 'artifact-registry'
	return null
}

function refusedImage(problem: string): ServiceImageParse {
	return { ok: false, problem }
}

/** One parsed service egress origin: its scheme, host and port (`''` for the scheme's default, as `URL.port` spells it). */
export interface ServiceOrigin {
	readonly origin: string
	readonly protocol: 'http:' | 'https:'
	readonly host: string
	readonly port: string
}

export type ServiceOriginParse = { readonly ok: true; readonly origin: ServiceOrigin } | { readonly ok: false; readonly problem: string }

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

/**
 * `value` as an origin a service may call, or why it is none: an exact `https:` or `http:` origin with a domain name,
 * written canonically (lower case, punycode, no default port, no path). Never a pattern, an IP address or `'public'`:
 * the container's intercepts match one host each.
 */
export function parseServiceOrigin(value: string): ServiceOriginParse {
	const url = urlOf(value)
	if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return refusedOrigin('is not an http or https origin')
	if (!HOSTNAME.test(url.hostname)) return refusedOrigin('is not an origin with a literal domain name (never a pattern)')
	if (/^[0-9]+$/.test(url.hostname.split('.').at(-1) ?? '')) return refusedOrigin('names an IP address (allowed: a domain name)')
	if (url.origin !== value) return refusedOrigin(`is not written canonically (write it as '${url.origin}', an origin only)`)
	return { ok: true, origin: { origin: value, protocol: url.protocol, host: url.hostname, port: url.port } }
}

function refusedOrigin(problem: string): ServiceOriginParse {
	return { ok: false, problem }
}

/** Whether `url` is a request to one of `origins`: its scheme, host and port exactly. */
export function serviceOriginAdmits(origins: readonly ServiceOrigin[], url: URL): boolean {
	return origins.some((origin) => origin.protocol === url.protocol && origin.host === url.hostname && origin.port === url.port)
}

/** Why `service`, declared as `name`, is not one an application may run, or `null`. */
export function serviceProblem(name: string, service: ServiceArtifact): string | null {
	if (!SERVICE_NAME.test(name)) return `'${name}' is not a service name (allowed: a lower-case letter, then letters and digits, at most 32)`
	const image = parseServiceImage(service.image)
	if (!image.ok) return `the image of '${name}' ${image.problem}`
	if (!Number.isInteger(service.port) || service.port < 1 || service.port > 65_535) return `the port of '${name}' is not one from 1 to 65535`
	if (service.vcpu !== null && !(service.vcpu > 0 && service.vcpu <= SERVICE_LIMITS.maxVcpu)) {
		return `'${name}' asks for ${service.vcpu} vCPUs (allowed: more than 0, at most ${SERVICE_LIMITS.maxVcpu})`
	}
	if (
		service.memoryMib !== null && !(Number.isInteger(service.memoryMib) && service.memoryMib > 0 && service.memoryMib <= SERVICE_LIMITS.maxMemoryMib)
	) {
		return `'${name}' asks for ${service.memoryMib} MiB (allowed: a whole number of MiB, at most ${SERVICE_LIMITS.maxMemoryMib})`
	}
	if (!Number.isInteger(service.maxInstances) || service.maxInstances < 1 || service.maxInstances > SERVICE_LIMITS.maxInstances) {
		return `'${name}' runs ${service.maxInstances} instances at most (allowed: 1 to ${SERVICE_LIMITS.maxInstances})`
	}
	if (service.egress.length > SERVICE_LIMITS.maxEgress) {
		return `'${name}' lists ${service.egress.length} egress origins (allowed: at most ${SERVICE_LIMITS.maxEgress})`
	}
	if (new Set(service.egress).size !== service.egress.length) return `'${name}' lists an egress origin twice`
	for (const origin of service.egress) {
		const parsed = parseServiceOrigin(origin)
		if (!parsed.ok) return `the egress origin '${origin}' of '${name}' ${parsed.problem}`
	}
	return null
}

function urlOf(value: string): URL | null {
	try {
		return new URL(value)
	} catch {
		return null
	}
}
