// The forms of the Kubernetes names Fabrika writes. A name is a segment of every request's path to the API server, so
// each form admits nothing that would leave its segment (`/`, `?`, `#`, `%`, `.`).

/**
 * A DNS label as Kubernetes takes one for a namespace, a Service, a Job and most other objects: lowercase letters,
 * digits and hyphens, at most 63, a letter or digit at both ends. Fabrika's own names start with a letter, which a
 * Service's name needs (RFC 1035), so the one form serves every object it writes.
 */
export const KUBERNETES_NAME = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Whether `name` is a name Fabrika writes: `KUBERNETES_NAME`. */
export function isKubernetesName(name: string): boolean {
	return KUBERNETES_NAME.test(name)
}
