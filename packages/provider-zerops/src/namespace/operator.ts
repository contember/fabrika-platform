import type {
	JsonValue,
	ProviderDeploymentNamespace,
	ProviderNamespaceFact,
	ProviderNamespaceOperator,
	ProviderNamespacePlan,
	ProviderNamespacePlanInput,
	ProviderNamespacePresentation,
	ProviderNamespacePreset,
	ProviderNamespacePublicAccessChoice,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import { decodeEnvelope, envelope, postgresSchema } from './codec'
import { zeropsNamespacePreset } from './topology'
import type { ZeropsNamespaceOperatorOptions, ZeropsNamespacePlanOptions, ZeropsNamespacePublicAccess, ZeropsNamespaceTarget } from './types'

const ZEROPS_NAMESPACE_PRESETS: readonly ProviderNamespacePreset[] = [
	{
		id: 'cheap',
		label: 'Cheap',
		description: 'Several apps share one project, proxy, and namespace-owned PostgreSQL service.',
		requiresExclusiveApp: false,
	},
	{
		id: 'mid',
		label: 'Mid',
		description: 'Several apps share one project and proxy; each app owns its prefixed database services.',
		requiresExclusiveApp: false,
	},
	{
		id: 'full',
		label: 'Full',
		description: 'One project and proxy are reserved for exactly one app.',
		requiresExclusiveApp: true,
	},
]

const ZEROPS_NAMESPACE_PUBLIC_ACCESS: readonly (ProviderNamespacePublicAccessChoice & { readonly id: ZeropsNamespacePublicAccess })[] = [
	{
		id: 'custom-domain',
		label: 'Custom domain',
		description: 'Its applications answer on domains you bind to its proxy in Zerops. Until one is bound, nothing in the namespace is reachable.',
	},
	{
		id: 'zerops-subdomain',
		label: 'Zerops subdomain',
		description: 'Its proxy answers on generated zerops.app hosts, one application per host. For non-production use; it runs no dev environment.',
	},
]

const planOptionsSchema = z.object({
	projectName: z.string().min(1).optional(),
	corePackage: z.enum(['LIGHT', 'SERIOUS']).optional(),
	publicAccess: z.enum(['custom-domain', 'zerops-subdomain']).optional(),
	postgres: postgresSchema.optional(),
}).strict().transform((options) => {
	for (const key of Object.keys(options)) {
		if (Reflect.get(options, key) === undefined) Reflect.deleteProperty(options, key)
	}
	return options
})
const parsePlanOptions = (value: JsonValue | undefined): ZeropsNamespacePlanOptions => {
	const result = planOptionsSchema.safeParse(value === undefined ? {} : value)
	if (!result.success) {
		const issue = result.error.issues[0]
		if (issue?.code === 'unrecognized_keys') throw new Error(`Zerops namespace plan option ${issue.keys[0]} is not supported`)
		throw new Error(`Zerops namespace plan ${issue?.path.join('.') ?? 'options'} is not supported`)
	}
	return result.data
}

const namespacePresentation = (
	namespace: ProviderDeploymentNamespace,
	target: ZeropsNamespaceTarget,
): ProviderNamespacePresentation => {
	const preset = target.postgres !== undefined ? 'cheap' : namespace.exclusiveAppId === undefined ? 'mid' : 'full'
	const projectName = target.projectName ?? namespace.id
	const corePackage = target.corePackage ?? 'LIGHT'
	const publicAccess = target.publicAccess ?? 'custom-domain'
	const postgres = target.postgres === undefined
		? 'App-owned database services'
		: `Shared ${target.postgres.type}${target.postgres.profile === undefined ? '' : ` (${target.postgres.profile})`}`
	// Only a published subdomain namespace knows its own hosts; custom domains are bound out of band, so
	// the provider names none and an operator reads them where they were bound.
	const hosts = publicAccess === 'zerops-subdomain' && target.ready === true ? target.proxyHosts ?? [] : []
	const instructions = [
		...(publicAccess === 'custom-domain'
			? [`Bind each application domain to the \`proxy\` service in Zerops project \`${projectName}\`; keep every app service private.`]
			: ['Use the proxy Zerops subdomain only for non-production access; app services must remain private.']),
		...(hosts.length === 0 ? [] : ['Register a proxy-target environment with one of the hosts below as its domain; each host serves one app.']),
		...(target.postgres === undefined
			? []
			: ['Every app consuming the shared PostgreSQL binding shares its physical service and provider-issued credential.']),
	]
	// The project is the one fact that names a LIVE resource: it exists at the provider, it outlives the
	// namespace row, and removal does not delete it (ADR-0034). Marked only once it actually exists.
	const project: ProviderNamespaceFact = target.projectId === undefined
		? { label: 'Project', value: projectName }
		: { label: 'Project', value: `${projectName} (${target.projectId})`, resource: true }
	return {
		preset,
		title: `${ZEROPS_NAMESPACE_PRESETS.find((candidate) => candidate.id === preset)?.label ?? preset} namespace`,
		facts: [
			{
				label: 'Proxy source',
				value:
					`${target.proxySource.repository.owner}/${target.proxySource.repository.name}@${target.proxySource.commitSha} (zerops.yaml sha256:${target.proxySource.descriptor.sha256})`,
			},
			project,
			{ label: 'Environment', value: namespace.env },
			{ label: 'Core package', value: corePackage },
			{ label: 'Placement', value: namespace.exclusiveAppId === undefined ? 'Shared' : `Exclusive to ${namespace.exclusiveAppId}` },
			{ label: 'PostgreSQL', value: postgres },
			{ label: 'Public access', value: publicAccess },
		],
		instructions,
		...(hosts.length === 0 ? {} : { hosts }),
	}
}

/**
 * The Zerops project a namespace creates when the plan names none: `fabrika-<env>-<id>`, beside the `fabrika-<env>` that
 * `platform install` creates for the installation, so a namespace reads as fabrika's in the Zerops GUI.
 */
export const defaultZeropsNamespaceProjectName = (namespace: { readonly id: string; readonly env: string }): string =>
	`fabrika-${namespace.env}-${namespace.id}`

/** Build the provider-owned namespace planning surface without any network collaborators. */
export const createZeropsNamespaceOperator = (
	options: ZeropsNamespaceOperatorOptions,
): ProviderNamespaceOperator => {
	const plan = (input: ProviderNamespacePlanInput): ProviderNamespacePlan => {
		if (input.id.trim() === '' || input.env.trim() === '') {
			throw new Error('Zerops namespace plan id and env must be non-empty')
		}
		if (input.preset !== 'cheap' && input.preset !== 'mid' && input.preset !== 'full') {
			throw new Error(`Zerops namespace preset ${input.preset} is not supported`)
		}
		const exclusiveAppId = input.exclusiveAppId?.trim()
		if (input.preset === 'full' && (exclusiveAppId === undefined || exclusiveAppId === '')) {
			throw new Error('Zerops full namespace plan requires exclusiveAppId')
		}
		if (input.preset !== 'full' && exclusiveAppId !== undefined) {
			throw new Error(`Zerops ${input.preset} namespace plan cannot reserve an exclusive app`)
		}
		const planOptions = parsePlanOptions(input.options)
		if (input.preset !== 'cheap' && planOptions.postgres !== undefined) {
			throw new Error(`Zerops ${input.preset} namespace plan cannot own PostgreSQL`)
		}
		const target = zeropsNamespacePreset({
			preset: input.preset,
			env: input.env,
			projectName: planOptions.projectName ?? defaultZeropsNamespaceProjectName(input),
			proxySource: options.proxySource,
			...(planOptions.corePackage === undefined ? {} : { corePackage: planOptions.corePackage }),
			...(planOptions.publicAccess === undefined ? {} : { publicAccess: planOptions.publicAccess }),
			...(planOptions.postgres === undefined ? {} : { postgres: planOptions.postgres }),
		})
		const namespace: ProviderDeploymentNamespace = {
			id: input.id,
			env: input.env,
			...(exclusiveAppId === undefined ? {} : { exclusiveAppId }),
			target: envelope(target),
		}
		return { namespace, presentation: namespacePresentation(namespace, target) }
	}
	return {
		presets: ZEROPS_NAMESPACE_PRESETS,
		publicAccess: { choices: ZEROPS_NAMESPACE_PUBLIC_ACCESS, installation: options.installationPublicAccess ?? null },
		plan,
		adoption: {
			effect: ({ preset }) =>
				'the Zerops project must hold a service `proxy` already. Fabrika deploys its own proxy in place of what it runs, so whatever is reached '
				+ 'through it now stops being served. '
				+ (preset === 'cheap'
					? 'The project must hold a service `postgres` too: it stays with its data, and every application placed here later shares it'
					: 'A project that holds a service `postgres` is refused'),
			plan(input, resource) {
				const projectId = resource.trim()
				if (projectId === '') throw new Error('Zerops namespace adoption takes the id of the project it takes over')
				const planned = plan(input)
				const named = parsePlanOptions(input.options).projectName
				// An adopted project keeps its own name, so the plan's default for a created one does not apply.
				const target: ZeropsNamespaceTarget = {
					...decodeEnvelope(planned.namespace.target),
					projectName: named ?? input.id,
					managed: false,
					projectId,
					ready: false,
				}
				const namespace: ProviderDeploymentNamespace = { ...planned.namespace, target: envelope(target) }
				return { namespace, presentation: namespacePresentation(namespace, target) }
			},
			resourceOf(target) {
				const { payload } = target
				if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
				return typeof payload['projectId'] === 'string' ? payload['projectId'] : undefined
			},
		},
		present(namespace) {
			return namespacePresentation(namespace, decodeEnvelope(namespace.target))
		},
	}
}
