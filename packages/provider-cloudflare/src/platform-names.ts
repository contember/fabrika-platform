// The names fabrika's own components take on a Cloudflare account. Every remote name is `<prefix><env>-<name>`, and an
// oblaka state namespace is `<prefix><namespace>`. An installation keeps the scheme and the prefix it was created with:
// renaming a live resource would orphan its data (a D1 database, a bucket, a queue's messages), so nothing here moves one.

import type { AppEnvironment } from '@fabrika/auth-core'

/**
 * The installation-level switch, read from the platform deploy's environment. `platform init` writes `fabrika` into a
 * new installation's GitHub Environment; an installation created before the switch existed has none and keeps `legacy`.
 */
export const PLATFORM_NAMES_ENV = 'FABRIKA_CLOUDFLARE_NAMES'

export type PlatformNameScheme = 'legacy' | 'fabrika'

export interface PlatformNames {
	readonly controlWorker: string
	readonly controlProxy: string
	readonly controlDatabase: string
	readonly runLogs: string
	readonly deployQueue: string
	readonly mailQueue: string
	readonly mailContent: string
	readonly runnerWorker: string
	readonly runnerContainer: string
	readonly iamWorker: string
	readonly iamDatabase: string
	readonly operationsWorker: string
	readonly operationsProxy: string
	readonly operationsDatabase: string
	readonly operationsPayloads: string
	readonly operationsIngest: string
	readonly operationsIngestDlq: string
	/** oblaka's state namespace of each component's deploy, by the component's IAM application id. */
	readonly stateNamespaces: Readonly<Record<string, string>>
}

const LEGACY: PlatformNames = {
	controlWorker: 'vozka',
	controlProxy: 'vozka-proxy',
	controlDatabase: 'vozka',
	runLogs: 'vozka-run-logs',
	deployQueue: 'vozka-deploy',
	mailQueue: 'fabrika-mail',
	mailContent: 'fabrika-mail-content',
	runnerWorker: 'vozka-runner',
	runnerContainer: 'vozka-deploy-runner',
	iamWorker: 'propustka-worker',
	iamDatabase: 'propustka',
	operationsWorker: 'operations',
	operationsProxy: 'operations-proxy',
	operationsDatabase: 'operations',
	operationsPayloads: 'operations-payloads',
	operationsIngest: 'operations-ingest',
	operationsIngestDlq: 'operations-ingest-dlq',
	// IAM's is the one the scaffolded workflow always named; the others are oblaka's `<app id>-state` default.
	stateNamespaces: {
		propustka: 'propustka-state',
		vozka: 'vozka-state',
		'vozka-runner': 'vozka-runner-state',
		operations: 'operations-state',
	},
}

const FABRIKA: PlatformNames = {
	controlWorker: 'fabrika-control',
	controlProxy: 'fabrika-control-proxy',
	controlDatabase: 'fabrika-control',
	runLogs: 'fabrika-run-logs',
	deployQueue: 'fabrika-deploy',
	mailQueue: 'fabrika-control-mail',
	mailContent: 'fabrika-control-mail-content',
	runnerWorker: 'fabrika-runner',
	runnerContainer: 'fabrika-deploy-runner',
	iamWorker: 'fabrika-iam',
	iamDatabase: 'fabrika-iam',
	operationsWorker: 'fabrika-operations',
	operationsProxy: 'fabrika-operations-proxy',
	operationsDatabase: 'fabrika-operations',
	operationsPayloads: 'fabrika-operations-payloads',
	operationsIngest: 'fabrika-operations-ingest',
	operationsIngestDlq: 'fabrika-operations-ingest-dlq',
	// One namespace per component: oblaka keys its state by env, and every component deploys in the same env.
	stateNamespaces: {
		propustka: 'fabrika-iam-state',
		vozka: 'fabrika-control-state',
		'vozka-runner': 'fabrika-runner-state',
		operations: 'fabrika-operations-state',
	},
}

/** The scheme the switch names. Unset or empty is `legacy`; any other value is refused, never guessed. */
export const platformNameScheme = (source: Readonly<Record<string, string | undefined>>): PlatformNameScheme => {
	const value = source[PLATFORM_NAMES_ENV]
	if (value === undefined || value === '' || value === 'legacy') return 'legacy'
	if (value === 'fabrika') return 'fabrika'
	throw new Error(`${PLATFORM_NAMES_ENV} must be \`fabrika\` or \`legacy\`, not \`${value}\``)
}

export const platformNamesOf = (scheme: PlatformNameScheme): PlatformNames => scheme === 'fabrika' ? FABRIKA : LEGACY

/**
 * The installation's resource-name prefix, read from the platform deploy's environment and Control's Worker vars. It
 * lets two installations share one Cloudflare account: every remote name an installation creates is
 * `<prefix><env>-<name>`, and every oblaka state namespace `<prefix><namespace>`. Unset or empty is no prefix, the names
 * every installation had before; init records it, and an installation keeps the prefix it was created with.
 */
export const NAME_PREFIX_ENV = 'FABRIKA_CLOUDFLARE_NAME_PREFIX'

/** A lowercase letter, then at most seven lowercase letters or digits, then `-`: short, so every derived name stays valid. */
const NAME_PREFIX = /^[a-z][a-z0-9]{0,7}-$/

export const isNamePrefix = (value: string): boolean => value === '' || NAME_PREFIX.test(value)

/** The prefix the variable names; unset is `''`, and a malformed one is refused, never guessed. */
export const parseNamePrefix = (raw: string | undefined): string => {
	if (raw === undefined || raw === '') return ''
	if (!NAME_PREFIX.test(raw)) {
		throw new Error(
			`the resource-name prefix (${NAME_PREFIX_ENV}, --name-prefix) must be a lowercase letter, at most seven lowercase letters or digits and \`-\` (such as \`stg-\`), not \`${raw}\``,
		)
	}
	return raw
}

/** The env oblaka provisions an environment into: the installation's prefix before it. `local` is never prefixed. */
export const remoteEnvironment = (namePrefix: string, env: string): string => env === 'local' ? env : `${namePrefix}${env}`

/** The name of an application's container before oblaka's environment prefix. */
export const serviceContainerName = (appId: string): string => `${appId}-service`

/** oblaka's default state namespace of an application is `<namePrefix><app id>-state` (`provider.ts`). */
export const STATE_NAMESPACE_SUFFIX = '-state'

/** The remote name an environment's own names start with: `<prefix><env>-<app>`, alone or followed by `-…`. */
export const applicationPrefix = (namePrefix: string, { app, env }: AppEnvironment): string => `${remoteEnvironment(namePrefix, env)}-${app}`

/** Whether `remote` is one of the names under `prefix` (`applicationPrefix`). */
export const isUnderPrefix = (remote: string, prefix: string): boolean => remote === prefix || remote.startsWith(`${prefix}-`)

/** The deployment whose names are compared, and every Cloudflare deployment of the installation in Control's registry. */
export interface DeploymentNames {
	readonly self: AppEnvironment
	readonly installation: readonly AppEnvironment[]
	/** The installation's resource-name prefix; `''` for none. */
	readonly namePrefix: string
}

/**
 * The other deployment whose names `remote` falls under, or null. oblaka adopts `${env}-${name}`, and a deployment's
 * names are `${env}-${app}` and `${env}-${app}-…`. The longest prefix decides, so `notes-admin` keeps its own names
 * from `notes`; a prefix that two deployments share is refused. Another environment of the same application is another
 * deployment: a stage Worker bound to production's application Worker would be its proxy's authenticated hop, and a stage
 * queue that dead-letters into production's would feed it messages, so only the deployment's own environment is its own.
 */
export const foreignApplication = (remote: string, { self, installation, namePrefix }: DeploymentNames): AppEnvironment | null => {
	const isSelf = (deployment: AppEnvironment): boolean => deployment.app === self.app && deployment.env === self.env
	let longest = 0
	let owner: AppEnvironment | null = null
	for (const deployment of [self, ...installation]) {
		const prefix = applicationPrefix(namePrefix, deployment)
		if (!isUnderPrefix(remote, prefix)) continue
		if (prefix.length > longest) {
			longest = prefix.length
			owner = deployment
		} else if (prefix.length === longest && !isSelf(deployment)) {
			owner = deployment
		}
	}
	return owner === null || isSelf(owner) ? null : owner
}

/** The names of the installation whose platform deploy reads `source`. */
export const platformNames = (source: Readonly<Record<string, string | undefined>>): PlatformNames => platformNamesOf(platformNameScheme(source))

const namesOf = (names: PlatformNames): string[] => {
	const { stateNamespaces, ...resources } = names
	return [...Object.values(resources), ...Object.values(stateNamespaces)]
}

/**
 * Every name either scheme gives fabrika's own components. oblaka ADOPTS an existing `${env}-${name}`, so an
 * application that names one would take over the platform's own Worker, database or bucket; both schemes are refused
 * whatever the installation uses, because an account may hold an older installation of the other scheme.
 */
export const PLATFORM_RESOURCE_NAMES: ReadonlySet<string> = new Set([...namesOf(LEGACY), ...namesOf(FABRIKA)])
