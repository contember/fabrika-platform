import { DELIVERY_PUBLICATION_MAX_FILES, parseGitWorkspacePath } from '@fabrika/control-contract'
import type { DeliveryRegistrationIdentityDto, DeliverySourceBindingDto } from '@fabrika/control-contract'
import type { GitHubRequiredCheck } from '@fabrika/github-app'
import { mutationFilePath, mutationHasAsciiControl, mutationIdentifier, mutationObject, mutationText } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'

/** Trusted source-service configuration. Neither paths nor check identities come from the RPC request. */
export interface SourceBuilderBinding {
	readonly appId: string
	readonly env: string
	readonly registrationSha256: string
	readonly connectionId: string
	readonly githubAppId: string
	readonly credentialSha256: string
	readonly installationId: number
	readonly repositoryId: number
	readonly owner: string
	readonly repository: string
	readonly ref: string
	readonly baseRef: string
	/** Exact publication paths; workspace recipe reads require an intentional entry here. */
	readonly allowedPaths: readonly string[]
	readonly workspaceWritableDirectories?: readonly string[]
	readonly requiredChecks: readonly GitHubRequiredCheck[]
}

/** Composition supplies the provider and private binding; request metadata cannot select credential custody. */
export interface SourceBindingResolver {
	readonly provider: DeliverySourceBindingDto['provider']
	/** Synchronous so the prepared GitHub send guard can recheck the exact binding immediately before fetch. */
	resolve(source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto): SourceBuilderBinding
	inspect?(source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto): SourceBuilderBinding
	resolveWorkspace?(workspaceId: string, source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto): SourceBuilderBinding
}

export function createSourceBindingResolver(options: {
	readonly provider: DeliverySourceBindingDto['provider']
	readonly bindings: readonly SourceBuilderBinding[]
}): SourceBindingResolver {
	if (options.provider !== 'zerops' && options.provider !== 'cloudflare') throw new Error('invalid source composition provider')
	const provider = options.provider
	const bindings = parseSourceBuilderBindings(options.bindings).map((binding) =>
		Object.freeze({
			...binding,
			allowedPaths: Object.freeze([...binding.allowedPaths]),
			...(binding.workspaceWritableDirectories === undefined
				? {}
				: { workspaceWritableDirectories: Object.freeze([...binding.workspaceWritableDirectories]) }),
			requiredChecks: Object.freeze(binding.requiredChecks.map((check) => Object.freeze(check))),
		})
	)
	return Object.freeze({
		provider,
		resolve: (source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto) =>
			configuredSourceBuilderBinding(bindings, source, registration, provider),
		inspect: (source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto) => {
			if (source.ref !== source.baseRef) throw new SourceMutationError('forbidden')
			const approved = bindings.find(binding => binding.appId === registration.appId && binding.env === registration.env)
			if (approved === undefined) throw new SourceMutationError('forbidden')
			return configuredSourceBuilderBinding(bindings, { ...source, ref: approved.ref }, registration, provider)
		},
		resolveWorkspace: (workspaceId: string, source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto) => {
			if (source.ref !== `refs/heads/workspaces/${mutationIdentifier(workspaceId)}`) throw new SourceMutationError('forbidden')
			const approved = bindings.find(binding => binding.appId === registration.appId && binding.env === registration.env)
			if (approved === undefined) throw new SourceMutationError('forbidden')
			const binding = configuredSourceBuilderBinding(bindings, { ...source, ref: approved.ref }, registration, provider)
			return { ...binding, ref: source.ref }
		},
	})
}

export function resolveSourceWorkspaceBinding(
	resolver: SourceBindingResolver,
	workspaceId: string,
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
): SourceBuilderBinding {
	if (source.ref !== `refs/heads/workspaces/${mutationIdentifier(workspaceId)}` || resolver.resolveWorkspace === undefined) {
		throw new SourceMutationError('forbidden')
	}
	const bindings = parseSourceBuilderBindings([resolver.resolveWorkspace(workspaceId, source, registration)])
	return configuredSourceBuilderBinding(bindings, source, registration, resolver.provider)
}

export function inspectSourceBuilderBinding(
	resolver: SourceBindingResolver,
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
): SourceBuilderBinding {
	if (source.ref !== source.baseRef || resolver.inspect === undefined) throw new SourceMutationError('forbidden')
	try {
		const bindings = parseSourceBuilderBindings([resolver.inspect(source, registration)])
		const approved = bindings[0]
		if (approved === undefined) throw new SourceMutationError('forbidden')
		return configuredSourceBuilderBinding(bindings, { ...source, ref: approved.ref }, registration, resolver.provider)
	} catch (error) {
		throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'forbidden')
	}
}

export function resolveSourceBuilderBinding(
	resolver: SourceBindingResolver,
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
): SourceBuilderBinding {
	if (source.provider !== resolver.provider || registration.provider !== resolver.provider) throw new SourceMutationError('forbidden')
	try {
		return configuredSourceBuilderBinding(parseSourceBuilderBindings([resolver.resolve(source, registration)]), source, registration, resolver.provider)
	} catch (error) {
		throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'forbidden')
	}
}

function positive(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('invalid source configuration identity')
	return value
}

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('invalid source configuration digest')
	return value
}

function checkName(value: unknown): string {
	const name = mutationText(value, 200)
	if (mutationHasAsciiControl(name)) throw new Error('invalid source required check name')
	return name
}

function branchRef(value: unknown): string {
	const ref = mutationText(value, 200)
	if (
		!ref.startsWith('refs/heads/') || ref === 'refs/heads/' || ref.includes('..') || ref.includes('@{') || /[\s~^:?*[\\]/.test(ref)
		|| ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
	) throw new Error('invalid source configuration branch')
	return ref
}

export function parseSourceBuilderBindings(value: unknown): readonly SourceBuilderBinding[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 100) throw new Error('invalid source builder bindings')
	const bindings = value.map((raw: unknown): SourceBuilderBinding => {
		const hasWorkspaceDirectories = typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'workspaceWritableDirectories')
		const data = mutationObject(raw, [
			'appId',
			'env',
			'registrationSha256',
			'connectionId',
			'githubAppId',
			'credentialSha256',
			'installationId',
			'repositoryId',
			'owner',
			'repository',
			'ref',
			'baseRef',
			'allowedPaths',
			'requiredChecks',
			...(hasWorkspaceDirectories ? ['workspaceWritableDirectories'] : []),
		])
		let workspaceWritableDirectories: readonly string[] | undefined
		if (hasWorkspaceDirectories) {
			const directories: unknown = Reflect.get(data, 'workspaceWritableDirectories')
			if (!Array.isArray(directories) || directories.length > 100) throw new Error('invalid workspace path policy')
			workspaceWritableDirectories = directories.map(parseGitWorkspacePath).sort()
			if (new Set(workspaceWritableDirectories).size !== workspaceWritableDirectories.length) throw new Error('duplicate workspace directory')
		}
		const owner = mutationText(data['owner'], 39)
		const repository = mutationText(data['repository'], 100)
		const githubAppId = mutationText(data['githubAppId'], 32)
		if (
			!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(owner) || !/^[a-z0-9_.-]+$/.test(repository) || ['.', '..'].includes(repository)
			|| !/^[1-9][0-9]*$/.test(githubAppId)
		) throw new Error('invalid source repository configuration')
		const paths: unknown = data['allowedPaths']
		if (!Array.isArray(paths) || paths.length === 0 || paths.length > DELIVERY_PUBLICATION_MAX_FILES) throw new Error('invalid source path policy')
		const allowedPaths = paths.map((path: unknown) => mutationFilePath(path)).sort()
		if (new Set(allowedPaths).size !== allowedPaths.length) throw new Error('duplicate source allowed paths')
		if (allowedPaths.some((path) => allowedPaths.some((other) => other.startsWith(`${path}/`)))) {
			throw new Error('ancestor source allowed path collision')
		}
		const checks: unknown = data['requiredChecks']
		if (!Array.isArray(checks) || checks.length > 100) throw new Error('source required checks must be configured')
		const requiredChecks = checks.map((check: unknown): GitHubRequiredCheck => {
			if (typeof check !== 'object' || check === null) throw new Error('invalid source required check')
			if (Reflect.get(check, 'kind') === 'check-run') {
				const parsed = mutationObject(check, ['kind', 'name', 'appId'])
				return { kind: 'check-run', name: checkName(parsed['name']), appId: positive(parsed['appId']) }
			}
			const parsed = mutationObject(check, ['kind', 'context'])
			if (parsed['kind'] !== 'status') throw new Error('invalid source required check')
			return { kind: 'status', context: checkName(parsed['context']) }
		})
		if (new Set(requiredChecks.map((check) => JSON.stringify(check))).size !== requiredChecks.length) {
			throw new Error('duplicate source required checks')
		}
		const ref = branchRef(data['ref'])
		const baseRef = branchRef(data['baseRef'])
		if (ref === baseRef) throw new Error('source builder branch must differ from base')
		return {
			appId: mutationIdentifier(data['appId']),
			env: mutationIdentifier(data['env']),
			registrationSha256: digest(data['registrationSha256']),
			connectionId: mutationIdentifier(data['connectionId']),
			githubAppId,
			credentialSha256: digest(data['credentialSha256']),
			installationId: positive(data['installationId']),
			repositoryId: positive(data['repositoryId']),
			owner,
			repository,
			ref,
			baseRef,
			allowedPaths,
			...(workspaceWritableDirectories === undefined ? {} : { workspaceWritableDirectories }),
			requiredChecks,
		}
	})
	if (new Set(bindings.map((binding) => `${binding.appId}/${binding.env}`)).size !== bindings.length) {
		throw new Error('duplicate source application binding')
	}
	return bindings
}

export function configuredSourceBuilderBinding(
	bindings: readonly SourceBuilderBinding[],
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
	provider: DeliverySourceBindingDto['provider'] = 'zerops',
): SourceBuilderBinding {
	if (source.provider !== provider || registration.provider !== provider) throw new SourceMutationError('forbidden')
	const binding = bindings.find((candidate) => candidate.appId === registration.appId && candidate.env === registration.env)
	if (
		binding === undefined || binding.registrationSha256 !== registration.sha256
		|| (source.provider === 'zerops' && binding.connectionId !== source.connectionId)
		|| binding.installationId !== source.installationId || binding.owner !== source.owner || binding.repository !== source.repository
		|| binding.ref !== source.ref || binding.baseRef !== source.baseRef
	) throw new SourceMutationError('forbidden')
	return binding
}
