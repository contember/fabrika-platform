// The names of one application environment's own Azure resources, each derived from its application id and
// environment (its files' from its namespace too), never registered: the deploy, the run attempt and the environment's
// template read them here, so no registration can aim Control's calls at another environment's resources.

import { sha256Hex } from '@fabrika/auth-core'

/**
 * An application id or environment name the derived names take: lowercase letters, digits and single hyphens, none at
 * either end. A container app's name refuses `--` (it joins the app's name to a revision's suffix), `_` and `.`, and
 * the names join the two parts with `-` and `/`.
 */
const NAME_PART = /^(?=.{1,28}$)[a-z0-9](?:-?[a-z0-9])*$/
/** A container app's and a job's name hold at most 32 characters. */
const MAX_APP_NAME = 32
/** A revision's suffix: a letter, then letters and digits, 24 characters at most here. */
const REVISION_SUFFIX_LENGTH = 24
/** A run's or a build's token: a UUID. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const REGISTRY = /^[a-z0-9]{5,50}$/
const REPOSITORY = /^(?=.{1,255}$)[a-z0-9]+(?:[._/-][a-z0-9]+)*$/
const DIGEST = /^sha256:[0-9a-f]{64}$/

/** One application environment's own Azure resources, each named from its application id and environment alone. */
export interface AzureEnvironmentResources {
	/**
	 * The container app, `e<length of app>-<app>-<env>`: the length keeps a hyphen in the id apart from the one that
	 * joins it, so no two environments derive one name. It is also the host its proxy reaches it at inside the
	 * namespace's managed environment.
	 */
	readonly containerApp: string
	/** The manual job that runs a deploy's one-off commands (the migration first), `j<length of app>-<app>-<env>`. */
	readonly job: string
	/** The environment's repository in the installation's registry, `fabrika/apps/<app>/<env>`. */
	readonly repository: string
	/**
	 * The user-assigned identity the platform pulls the app's and the job's image with,
	 * `fabrika-app-<length of app>-<app>-<env>`. It is kept from the containers (`identitySettings`, lifecycle `None`), so
	 * the application's code cannot run as it. One per environment: the registration scopes its pull role to the
	 * environment's own repository, never to the whole registry, a second layer under the first.
	 */
	readonly identity: string
}

/**
 * The names of an environment's resources. An id or name outside `NAME_PART`, or a pair too long for a container app's
 * 32 characters, is refused: a name is never shortened or hashed, so an operator reads the environment off it.
 */
export function azureEnvironmentResources(appId: string, env: string): AzureEnvironmentResources {
	if (!NAME_PART.test(appId) || !NAME_PART.test(env)) {
		throw new Error('azure: the application id or environment name is not one this provider names resources by')
	}
	const joined = `${appId.length}-${appId}-${env}`
	if (joined.length + 1 > MAX_APP_NAME) throw new Error('azure: the application id and environment name are too long for a container app name')
	return {
		containerApp: `e${joined}`,
		job: `j${joined}`,
		repository: `fabrika/apps/${appId}/${env}`,
		identity: `fabrika-app-${joined}`,
	}
}

/** What an environment's files are kept in and opened as. Both outlive the environment. */
export interface AzureEnvironmentFiles {
	/** The container in the account of the applications' files, `<container app>-<16 digits of the namespace's sha256>`. */
	readonly container: string
	/**
	 * The identity the application's process opens that container as, `fabrika-files-<length of app>-<app>-<env>-<the same
	 * digits>`: the one identity its code can ask a token of, and its one right is on the container.
	 */
	readonly identity: string
}

/**
 * The names of an environment's files in one namespace. One account serves every namespace, and nothing deletes a
 * container or takes its identity's right back, so the namespace is in both names: an application registered under a
 * removed one's id in another namespace gets neither its files nor the identity that still opens them. Digits stand for
 * it, because a container's name has no room for the namespace's own.
 */
export function azureEnvironmentFiles(
	namespace: { readonly id: string; readonly env: string },
	appId: string,
	env: string,
): AzureEnvironmentFiles {
	const { containerApp } = azureEnvironmentResources(appId, env)
	const digits = sha256Hex(azureNamespaceResources(namespace.id, namespace.env).managedEnvironment).slice(0, 16)
	return { container: `${containerApp}-${digits}`, identity: `fabrika-files-${containerApp.slice(1)}-${digits}` }
}

/**
 * The suffix of the revision one run makes, derived from the run's build token (`AzureRunCheckpoint.buildToken`) alone,
 * so a repeated update names the same revision: `r` and the token's first 23 hexadecimal digits (92 bits of the UUID;
 * a deploy draws a random one, version 4, so 86 of them are random).
 */
export function azureRevisionSuffix(buildToken: string): string {
	if (!TOKEN.test(buildToken)) throw new Error('azure: the build token is not a UUID')
	return `r${buildToken.replaceAll('-', '').slice(0, REVISION_SUFFIX_LENGTH - 1)}`
}

/** One namespace's own Azure resources, each named from its id and environment alone. */
export interface AzureNamespaceResources {
	/** The Container Apps managed environment, `n<length of id>-<id>-<env>`: the applications' only network. */
	readonly managedEnvironment: string
	/** The subnet of the installation's network the managed environment is created in, under the same name. */
	readonly subnet: string
	/**
	 * The container app of the namespace's proxy, `p<length of id>-<id>-<env>`: the namespace's one public entry. Apps are
	 * unique in the whole group, and no application's name starts so.
	 */
	readonly proxyApp: string
	/**
	 * The proxy's repository, `fabrika/apps/namespace_proxy/<managed environment>`: under the one prefix Control may
	 * write to, and by its underscore a name no application's repository can have.
	 */
	readonly proxyRepository: string
	/** The identity the proxy's image is pulled with, `fabrika-proxy-<length of id>-<id>-<env>`: it reads that repository alone. */
	readonly proxyIdentity: string
}

/** The names of a namespace's resources, by the rule of an environment's: never shortened or hashed. */
export function azureNamespaceResources(id: string, env: string): AzureNamespaceResources {
	if (!NAME_PART.test(id) || !NAME_PART.test(env)) {
		throw new Error('azure: the namespace id or environment name is not one this provider names resources by')
	}
	const joined = `${id.length}-${id}-${env}`
	const name = `n${joined}`
	if (name.length > MAX_APP_NAME) throw new Error('azure: the namespace id and environment name are too long for a managed environment name')
	return {
		managedEnvironment: name,
		subnet: name,
		proxyApp: `p${joined}`,
		proxyRepository: `fabrika/apps/namespace_proxy/${name}`,
		proxyIdentity: `fabrika-proxy-${joined}`,
	}
}

/**
 * The namespace's PostgreSQL server, `<managed environment>-<12 digits of the group's sha256>`. A server's name is a host
 * under Azure's one domain, unique in all of Azure, so the installation's subscription and group are in it.
 */
export function azureNamespaceDatabaseServer(
	installation: { readonly subscriptionId: string; readonly resourceGroup: string },
	namespace: { readonly id: string; readonly env: string },
): string {
	const group = sha256Hex(`${installation.subscriptionId}/${installation.resourceGroup}`.toLowerCase()).slice(0, 12)
	return `${azureNamespaceResources(namespace.id, namespace.env).managedEnvironment}-${group}`
}

/** The certificate of one of a namespace's hosts in its managed environment, `h-<12 digits of the host's sha256>`. */
export const azureNamespaceCertificateName = (host: string): string => `h-${sha256Hex(host).slice(0, 12)}`

/** An image of a registry by digest, the only form a container app or a job is given: `<registry>.azurecr.io/<repository>@<digest>`. */
export function azureImageReference(registry: string, repository: string, digest: string): string {
	if (!REGISTRY.test(registry)) throw new Error('azure: the registry is not a registry name')
	if (!REPOSITORY.test(repository)) throw new Error('azure: the repository is not a repository name')
	if (!DIGEST.test(digest)) throw new Error('azure: the image digest is not a sha256 digest')
	return `${registry}.azurecr.io/${repository}@${digest}`
}
