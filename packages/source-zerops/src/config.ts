import { GitHubAppClient, type GitHubAppFetch } from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { parseZeropsRuntimeAllocationInventoryBindings, ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX } from '@fabrika/provider-zerops'
import { GitHubConnection, mintSourceBuilderRepositoryClient, mintSourceReadRepositoryClient } from './github-connection'
import { GitHubMetadataClient, type GitHubMetadataFetch } from './github-metadata'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import type { SourceBuilderBinding } from './mutation-config'
import { createSourceBindingResolver, parseSourceBuilderBindings } from './mutation-config'
import { SqlSourceMutationStore } from './mutation-store'
import { ZeropsSourceMutations } from './mutations'
import { ZeropsSourceObservations } from './observations'
import type { ZeropsPreparedArtifactPort } from './prepared-artifact'
import type { createZeropsRuntimeCandidateRegistry } from './prepared-candidate'
import { createDefaultZeropsPreparedArtifacts } from './prepared-runtime'
import { attachZeropsPreparedArtifacts } from './prepared-transport'
import { attachZeropsSourceProbeRelay } from './probe-relay'
import { createSourcePublishedArtifactPort } from './published-artifact'
import { attachSourcePublishedArtifacts } from './published-artifact-transport'
import type { ZeropsPublishedRuntimeArtifactPort } from './published-runtime'
import { createZeropsRecordedExecutionInventory } from './recorded-allocation'
import { attachZeropsRecordedAllocations } from './recorded-allocation-transport'
import { type RepositorySource, type SourceDownloadFetch, TarballRepositorySource } from './repository'
import { SqlSourceRevisionBindings } from './revision-binding'
import { createRevisionBoundSourceKernels } from './revision-binding-kernel'
import { attachSourceRevisionEnrollment } from './revision-binding-transport'
import { type SourceUploadFetch, ZeropsSourceService } from './service'
import { SourceGitWorkspaces } from './workspace-kernel'

const DEFAULT_PORT = 8080

export interface SourceEnvironment {
	readonly [name: string]: string | undefined
}

export interface SourceRuntimeOptions {
	env?: SourceEnvironment
	githubFetch?: GitHubAppFetch
	metadataFetch?: GitHubMetadataFetch
	downloadFetch?: SourceDownloadFetch
	uploadFetch?: SourceUploadFetch
	repository?: RepositorySource
	/** Shared durable SQL, injected by the source-service composition root. */
	mutationDatabase?: SqlDatabase
	builderBindings?: readonly SourceBuilderBinding[]
	createGitHubClient?: Parameters<typeof GitHubConnection.create>[0]['createClient']
	preparedArtifacts?: {
		readonly port: ZeropsPreparedArtifactPort
		readonly provisioningKey: string
		readonly candidates?: ReturnType<typeof createZeropsRuntimeCandidateRegistry>
		readonly relay?: Parameters<typeof attachZeropsSourceProbeRelay>[1]
		readonly publishedRuntime?: ZeropsPublishedRuntimeArtifactPort
	}
}

export interface SourceRuntime {
	port: number
	githubEnabled: boolean
	service: Pick<ZeropsSourceService, 'fetch'>
	close(): Promise<void>
}

/** Assemble the credential-owning runtime and import its private key before listening. */
export async function createSourceRuntime(
	options: SourceRuntimeOptions = {},
): Promise<SourceRuntime> {
	const env = options.env ?? process.env
	const rpcKey = required(env, 'FABRIKA_SOURCE_RPC_KEY')
	const privateKeys = [
		'FABRIKA_SOURCE_RPC_KEY',
		'FABRIKA_SOURCE_REVISION_PROVISIONING_KEY',
		'FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY',
		'FABRIKA_SOURCE_PUBLISHED_ARTIFACT_KEY',
		'FABRIKA_SOURCE_PUBLISHED_RUNTIME_KEY',
		'FABRIKA_SOURCE_PROBE_RELAY_KEY',
		'FABRIKA_SOURCE_CANDIDATE_PROBE_KEY',
		'FABRIKA_SOURCE_CHECKED_COMPILATION_KEY',
		'FABRIKA_SOURCE_RUNTIME_PREVIEW_KEY',
		'FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY',
	].map(name => optional(env, name)).filter((value): value is string => value !== undefined)
	if (new Set(privateKeys).size !== privateKeys.length) throw new Error('Source private authorities require separate keys')
	const inventoryKey = optional(env, 'FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY'),
		inventoryBindings = optional(env, 'FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS')
	if ((inventoryKey === undefined) !== (inventoryBindings === undefined)) {
		throw new Error('Source allocation inventory requires a separate key and operator bindings')
	}
	const bindings = () => {
		const text = required(env, 'FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS')
		if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Source allocation inventory bindings exceed byte limit')
		return parseZeropsRuntimeAllocationInventoryBindings(JSON.parse(text))
	}
	if (inventoryKey !== undefined) bindings()
	const port = parsePort(optional(env, 'PORT'))
	const credentialSlotsV2 = sourceCredentialSlotsV2(env)
	const createGitHubClient = options.createGitHubClient ?? ((input) =>
		GitHubAppClient.create({
			...input,
			...(options.githubFetch === undefined ? {} : { fetch: options.githubFetch }),
		}))
	const github = await GitHubConnection.create({
		...(credentialSlotsV2.length === 0 ? {} : { credentialSlotsV2 }),
		createClient: createGitHubClient,
	})
	const repository = options.repository
		?? new TarballRepositorySource({
			github,
			metadata: new GitHubMetadataClient({
				...(options.metadataFetch === undefined ? {} : { fetch: options.metadataFetch }),
			}),
			...(options.downloadFetch === undefined ? {} : { downloadFetch: options.downloadFetch }),
		})
	const mutations = await sourceMutations(options, env, github)
	try {
		if (options.preparedArtifacts !== undefined && optional(env, 'FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY') !== undefined) {
			throw new Error('prepared artifact configuration is ambiguous')
		}
		const prepared = options.preparedArtifacts ?? (optional(env, 'FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY') === undefined
			? undefined
			: mutations.database === undefined
			? missingPreparedDatabase()
			: await createDefaultZeropsPreparedArtifacts(env, mutations.database, repository))
		if (prepared !== undefined && prepared.provisioningKey === optional(env, 'FABRIKA_SOURCE_REVISION_PROVISIONING_KEY')) {
			throw new Error('prepared artifacts require a separate private key')
		}
		const service = new ZeropsSourceService({
			rpcKey,
			repository,
			github,
			...(mutations.owner === undefined ? {} : { mutations: mutations.owner }),
			...(mutations.observations === undefined ? {} : { observations: mutations.observations }),
			...(mutations.gitWorkspaces === undefined ? {} : { gitWorkspaces: mutations.gitWorkspaces }),
			...(options.uploadFetch === undefined
				? {}
				: { uploadFetch: options.uploadFetch }),
		})
		const enrolled = mutations.revisions === undefined ? service : attachSourceRevisionEnrollment(service, {
			enrollment: mutations.revisions,
			provisioningKey: required(env, 'FABRIKA_SOURCE_REVISION_PROVISIONING_KEY'),
			mutationRpcKey: rpcKey,
		})
		const preparedService = prepared === undefined ? enrolled : attachZeropsPreparedArtifacts(enrolled, { ...prepared, mutationRpcKey: rpcKey })
		const relayed = prepared?.relay === undefined ? preparedService : attachZeropsSourceProbeRelay(preparedService, prepared.relay)
		const publishedKey = optional(env, 'FABRIKA_SOURCE_PUBLISHED_ARTIFACT_KEY')
		if (publishedKey !== undefined && (mutations.database === undefined || mutations.revisions === undefined)) {
			throw new Error('published artifact reads require enrolled revisions and durable Source custody')
		}
		const published = publishedKey === undefined || mutations.database === undefined || mutations.revisions === undefined
			? relayed
			: attachSourcePublishedArtifacts(relayed, {
				port: createSourcePublishedArtifactPort({
					database: mutations.database,
					store: new SqlSourceMutationStore(mutations.database),
					revisions: mutations.revisions,
					github,
					metadata: new GitHubMetadataClient({ ...(options.metadataFetch === undefined ? {} : { fetch: options.metadataFetch }) }),
				}),
				readKey: publishedKey,
				otherPrivateKeys: [
					rpcKey,
					required(env, 'FABRIKA_SOURCE_REVISION_PROVISIONING_KEY'),
					...(prepared === undefined ? [] : [prepared.provisioningKey]),
				],
			})
		return {
			port,
			githubEnabled: github.hasAnySnapshot(),
			service: inventoryKey === undefined
				? published
				: mutations.database === undefined
				? missingPreparedDatabase()
				: attachZeropsRecordedAllocations(published, {
					port: createZeropsRecordedExecutionInventory({ database: mutations.database, bindings }),
					readKey: inventoryKey,
					otherPrivateKeys: privateKeys.filter(key => key !== inventoryKey),
				}),
			close: mutations.close,
		}
	} catch (error) {
		await mutations.close()
		throw error
	}
}

async function sourceMutations(
	options: SourceRuntimeOptions,
	env: SourceEnvironment,
	github: GitHubConnection,
): Promise<
	{
		owner?: ZeropsSourceMutations
		gitWorkspaces?: SourceGitWorkspaces
		observations?: ZeropsSourceObservations
		revisions?: SqlSourceRevisionBindings
		database?: SqlDatabase
		close(): Promise<void>
	}
> {
	const encoded = optional(env, 'FABRIKA_SOURCE_BUILDER_BINDINGS')
	let bindings: unknown = options.builderBindings
	if (encoded !== undefined) {
		if (bindings !== undefined || encoded.length > 256 * 1024) throw new Error('source builder configuration is invalid')
		bindings = JSON.parse(encoded)
	}
	const databaseUrl = optional(env, 'FABRIKA_SOURCE_DATABASE_URL')
	const revisionScopes = optional(env, 'FABRIKA_SOURCE_REVISION_BINDINGS')
	const preparedEnabled = optional(env, 'FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY') !== undefined || options.preparedArtifacts !== undefined
		|| optional(env, 'FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY') !== undefined
	const provisioningKey = optional(env, 'FABRIKA_SOURCE_REVISION_PROVISIONING_KEY')
	if ((revisionScopes === undefined) !== (provisioningKey === undefined)) {
		throw new Error('source revision enrollment requires scopes and a separate private key')
	}
	if (revisionScopes !== undefined && (bindings === undefined || (options.mutationDatabase === undefined && databaseUrl === undefined))) {
		throw new Error('source revision enrollment requires static builder ceilings and one durable database')
	}
	if (bindings === undefined && options.mutationDatabase === undefined && databaseUrl === undefined) return { close: async () => {} }
	if (
		(bindings === undefined && !preparedEnabled) || (options.mutationDatabase === undefined && databaseUrl === undefined)
		|| (options.mutationDatabase !== undefined && databaseUrl !== undefined)
	) throw new Error('source builder bindings require one shared durable mutation database')
	const parsed = bindings === undefined ? undefined : parseSourceBuilderBindings(bindings)
	const scopes = revisionScopes === undefined || parsed === undefined ? undefined : parseRevisionScopes(revisionScopes, parsed)
	const postgres = databaseUrl === undefined ? undefined : PostgresDatabase.connect(databaseUrl, { max: 4, connectionTimeout: 10, idleTimeout: 30 })
	const database = options.mutationDatabase ?? postgres
	if (database === undefined) throw new Error('source mutation database is unavailable')
	const close = async (): Promise<void> => {
		await postgres?.close()
	}
	try {
		const store = new SqlSourceMutationStore(database)
		if (parsed === undefined) {
			await database.prepare('SELECT operation_id FROM source_mutation_intents WHERE 1 = 0').all()
			return { database, close }
		}
		await store.initialize()
		const gitWorkspaces = new SourceGitWorkspaces({
			store,
			bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: parsed }),
			repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(github, binding, signal),
			readRepositoryClient: (binding, signal) => mintSourceReadRepositoryClient(github, binding, signal),
		})
		if (scopes !== undefined) {
			const bindings = () => parseSourceBuilderBindings(options.builderBindings ?? JSON.parse(required(env, 'FABRIKA_SOURCE_BUILDER_BINDINGS')))
			const revisions = new SqlSourceRevisionBindings({
				db: database,
				provider: 'zerops',
				ceilings: () => {
					const currentBindings = bindings()
					return parseRevisionScopes(required(env, 'FABRIKA_SOURCE_REVISION_BINDINGS'), currentBindings).map(scope => {
						const matching = currentBindings.filter(binding => binding.appId === scope.appId && binding.env === scope.env)
						if (matching.length !== 1 || matching[0] === undefined) throw new Error('source revision ceiling is unavailable')
						return { sourceBindingId: scope.sourceBindingId, provider: 'zerops', binding: matching[0] }
					})
				},
			})
			await database.prepare('SELECT enrollment_id FROM source_revision_bindings WHERE 1 = 0').all()
			const kernels = createRevisionBoundSourceKernels({
				provider: 'zerops',
				store,
				bindings,
				revisions,
				repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(github, binding, signal),
			})
			return { owner: kernels.mutations, observations: kernels.observations, gitWorkspaces, revisions, database, close }
		}
		return {
			database,
			gitWorkspaces,
			owner: new ZeropsSourceMutations({ github, store, bindings: parsed }),
			observations: new ZeropsSourceObservations({ github, bindings: parsed }),
			close,
		}
	} catch {
		await close()
		throw new Error('source mutation database initialization failed')
	}
}

function missingPreparedDatabase(): never {
	throw new Error('prepared artifacts require a durable Source database')
}

function parseRevisionScopes(
	encoded: string,
	bindings: readonly SourceBuilderBinding[],
): readonly { sourceBindingId: string; appId: string; env: string }[] {
	if (encoded.length > 64 * 1024) throw new Error('source revision scopes are invalid')
	const raw: unknown = JSON.parse(encoded)
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 128) throw new Error('source revision scopes are invalid')
	const scopes = raw.map((value: unknown) => {
		const scope = mutationObject(value, ['sourceBindingId', 'appId', 'env'])
		return {
			sourceBindingId: mutationIdentifier(scope['sourceBindingId']),
			appId: mutationIdentifier(scope['appId']),
			env: mutationIdentifier(scope['env']),
		}
	})
	if (
		new Set(scopes.map(scope => scope.sourceBindingId)).size !== scopes.length
		|| new Set(scopes.map(scope => `${scope.appId}/${scope.env}`)).size !== scopes.length
		|| scopes.some(scope =>
			bindings.filter(binding => binding.appId === scope.appId && binding.env === scope.env && binding.ref === 'refs/heads/fabrika/template').length
				!== 1
		)
	) {
		throw new Error('source revision scopes do not match the static builder ceilings')
	}
	return scopes
}

function sourceCredentialSlotsV2(env: SourceEnvironment): readonly { readonly name: string; readonly credentialBundle: string }[] {
	const slots: { name: string; credentialBundle: string }[] = []
	for (const [name, value] of Object.entries(env)) {
		if (!name.startsWith(ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX)) continue
		if (value === undefined || value.length === 0) throw new Error('GitHub App configuration is invalid')
		slots.push({ name, credentialBundle: value })
	}
	return slots
}

function required(env: SourceEnvironment, name: string): string {
	const value = optional(env, name)
	if (value === undefined) throw new Error(`${name} is required`)
	return value
}

function optional(env: SourceEnvironment, name: string): string | undefined {
	const value = env[name]
	return value === undefined || value.length === 0 ? undefined : value
}

function parsePort(value: string | undefined): number {
	if (value === undefined) return DEFAULT_PORT
	if (!/^[1-9][0-9]{0,4}$/.test(value)) throw new Error('PORT is invalid')
	const port = Number(value)
	if (!Number.isSafeInteger(port) || port > 65_535) {
		throw new Error('PORT is invalid')
	}
	return port
}
