import { GitHubAppClient, type GitHubAppFetch } from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX } from '@fabrika/provider-zerops'
import { GitHubConnection } from './github-connection'
import { GitHubMetadataClient, type GitHubMetadataFetch } from './github-metadata'
import type { SourceBuilderBinding } from './mutation-config'
import { parseSourceBuilderBindings } from './mutation-config'
import { SqlSourceMutationStore } from './mutation-store'
import { ZeropsSourceMutations } from './mutations'
import { ZeropsSourceObservations } from './observations'
import { type RepositorySource, type SourceDownloadFetch, TarballRepositorySource } from './repository'
import { type SourceUploadFetch, ZeropsSourceService } from './service'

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
}

export interface SourceRuntime {
	port: number
	githubEnabled: boolean
	service: ZeropsSourceService
	close(): Promise<void>
}

/** Assemble the credential-owning runtime and import its private key before listening. */
export async function createSourceRuntime(
	options: SourceRuntimeOptions = {},
): Promise<SourceRuntime> {
	const env = options.env ?? process.env
	const rpcKey = required(env, 'FABRIKA_SOURCE_RPC_KEY')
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
	const service = new ZeropsSourceService({
		rpcKey,
		repository,
		github,
		...(mutations.owner === undefined ? {} : { mutations: mutations.owner }),
		...(mutations.observations === undefined ? {} : { observations: mutations.observations }),
		...(options.uploadFetch === undefined
			? {}
			: { uploadFetch: options.uploadFetch }),
	})
	return {
		port: parsePort(optional(env, 'PORT')),
		githubEnabled: github.hasAnySnapshot(),
		service,
		close: mutations.close,
	}
}

async function sourceMutations(
	options: SourceRuntimeOptions,
	env: SourceEnvironment,
	github: GitHubConnection,
): Promise<{ owner?: ZeropsSourceMutations; observations?: ZeropsSourceObservations; close(): Promise<void> }> {
	const encoded = optional(env, 'FABRIKA_SOURCE_BUILDER_BINDINGS')
	let bindings: unknown = options.builderBindings
	if (encoded !== undefined) {
		if (bindings !== undefined || encoded.length > 256 * 1024) throw new Error('source builder configuration is invalid')
		bindings = JSON.parse(encoded)
	}
	const databaseUrl = optional(env, 'FABRIKA_SOURCE_DATABASE_URL')
	if (bindings === undefined && options.mutationDatabase === undefined && databaseUrl === undefined) return { close: async () => {} }
	if (
		bindings === undefined || (options.mutationDatabase === undefined && databaseUrl === undefined)
		|| (options.mutationDatabase !== undefined && databaseUrl !== undefined)
	) throw new Error('source builder bindings require one shared durable mutation database')
	const parsed = parseSourceBuilderBindings(bindings)
	const postgres = databaseUrl === undefined ? undefined : PostgresDatabase.connect(databaseUrl, { max: 4, connectionTimeout: 10, idleTimeout: 30 })
	const database = options.mutationDatabase ?? postgres
	if (database === undefined) throw new Error('source mutation database is unavailable')
	const close = async (): Promise<void> => {
		await postgres?.close()
	}
	try {
		const store = new SqlSourceMutationStore(database)
		await store.initialize()
		return {
			owner: new ZeropsSourceMutations({ github, store, bindings: parsed }),
			observations: new ZeropsSourceObservations({ github, bindings: parsed }),
			close,
		}
	} catch {
		await close()
		throw new Error('source mutation database initialization failed')
	}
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
