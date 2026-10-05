import { GitHubAppClient, type GitHubAppFetch } from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import {
	createSourceBindingResolver,
	createSourceRepositoryClientFactory,
	parseSourceBuilderBindings,
	SourceMutations,
	SourceObservations,
} from '@fabrika/source-zerops/kernel'
import { SOURCE_MUTATION_MIGRATIONS, SourceMutationError, SqlSourceMutationStore } from '@fabrika/source-zerops/mutation-store'
import {
	createSourcePublishedArtifactKernel,
	createSourcePublishedRepositoryFiles,
	type SourcePublishedArtifactPort,
} from '@fabrika/source-zerops/published-artifact'
import {
	SOURCE_REVISION_BINDING_MIGRATIONS,
	type SourceRevisionBindingCeiling,
	type SourceRevisionEnrollmentPort,
	SqlSourceRevisionBindings,
} from '@fabrika/source-zerops/revision-binding'
import { createRevisionBoundSourceKernels } from '@fabrika/source-zerops/revision-binding-kernel'
import { z } from 'zod'
import type { SourceConnectionPort, SourceMutationPort, SourceObservationPort } from './source-connection-port'

/** Install through private operator D1 migrations, never from a request or mutation kernel. */
export const CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS = SOURCE_MUTATION_MIGRATIONS
export const CLOUDFLARE_SOURCE_REVISION_BINDING_MIGRATIONS = SOURCE_REVISION_BINDING_MIGRATIONS

export const CLOUDFLARE_DELIVERY_MODEL_PATHS: readonly string[] = Object.freeze([
	'src/app.ts',
	'src/server.ts',
	'src/app.test.ts',
	'.fabrika/intent/brief.md',
])

export interface CloudflareSourceBindings {
	GITHUB_APP_ID?: string
	GITHUB_APP_PRIVATE_KEY?: string
	FABRIKA_SOURCE_CONNECTION_ID?: string
	FABRIKA_SOURCE_CAPABILITY?: string
	FABRIKA_SOURCE_BUILDER_BINDINGS?: string
	FABRIKA_SOURCE_REVISION_BINDINGS?: string
	SOURCE_MUTATION_DB?: SqlDatabase
}

const connectionIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const revisionBindingSchema = z.array(
	z.object({
		sourceBindingId: connectionIdSchema,
		appId: connectionIdSchema,
		env: connectionIdSchema,
	}).strict(),
).max(100)

export interface CloudflareDeliverySource extends SourceConnectionPort {
	/** Private composition only. Do not route this port through Source's public mutation API. */
	readonly revisionBindings?: SourceRevisionEnrollmentPort
	readonly publishedArtifacts?: SourcePublishedArtifactPort
}

export async function cloudflareSourceCredentialSha256(appId: string, privateKeyPem: string): Promise<string> {
	const input = new TextEncoder().encode(JSON.stringify({ version: 1, githubAppId: appId, privateKeyPem }))
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
	return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Static Cloudflare custody: operator secrets select credentials; Delivery requests select no credential source. */
export function createCloudflareDeliverySource(bindings: CloudflareSourceBindings, transport?: GitHubAppFetch): CloudflareDeliverySource {
	const connectionId = connectionIdSchema.parse(bindings.FABRIKA_SOURCE_CONNECTION_ID ?? 'cloudflare')
	const capability = z.enum(['source-read', 'builder-write']).parse(bindings.FABRIKA_SOURCE_CAPABILITY ?? 'source-read')
	const appId = bindings.GITHUB_APP_ID ?? ''
	const privateKeyPem = bindings.GITHUB_APP_PRIVATE_KEY ?? ''
	const configured = appId !== '' && privateKeyPem !== ''
	let client: Promise<GitHubAppClient> | undefined
	let digest: Promise<string> | undefined
	const github = () => {
		if (!configured) throw new Error('Cloudflare source credentials unavailable')
		client ??= GitHubAppClient.create({ appId, privateKeyPem, capability, ...(transport === undefined ? {} : { fetch: transport }) })
		return client
	}
	const credentialDigest = () => {
		if (!configured) throw new Error('Cloudflare source credentials unavailable')
		digest ??= cloudflareSourceCredentialSha256(appId, privateKeyPem)
		return digest
	}
	async function bound(input: { connectionId: string; credentialSha256?: string; signal: AbortSignal }) {
		input.signal.throwIfAborted()
		if (input.connectionId !== connectionId || (input.credentialSha256 !== undefined && input.credentialSha256 !== await credentialDigest())) {
			throw new Error('Cloudflare source connection mismatch')
		}
		return github()
	}
	let delivery: (SourceMutationPort & SourceObservationPort) | undefined
	let revisionBindings: SourceRevisionEnrollmentPort | undefined
	let publishedArtifacts: SourcePublishedArtifactPort | undefined
	if (capability === 'builder-write') {
		if (!configured || bindings.SOURCE_MUTATION_DB === undefined || bindings.FABRIKA_SOURCE_BUILDER_BINDINGS === undefined) {
			throw new Error('Cloudflare builder-write requires credentials, private D1 and exact source bindings')
		}
		if (new TextEncoder().encode(bindings.FABRIKA_SOURCE_BUILDER_BINDINGS).byteLength > 65536) throw new Error('source bindings exceed byte limit')
		const raw: unknown = JSON.parse(bindings.FABRIKA_SOURCE_BUILDER_BINDINGS)
		const allowed = parseSourceBuilderBindings(raw)
		if (allowed.some(binding => binding.connectionId !== connectionId || binding.githubAppId !== appId)) {
			throw new Error('source credential binding mismatch')
		}
		const bindingResolver = createSourceBindingResolver({ provider: 'cloudflare', bindings: allowed })
		const ceilings = (): readonly SourceRevisionBindingCeiling[] => {
			if (bindings.FABRIKA_SOURCE_REVISION_BINDINGS === undefined) return []
			if (new TextEncoder().encode(bindings.FABRIKA_SOURCE_REVISION_BINDINGS).byteLength > 65536) throw new SourceMutationError('forbidden')
			const entries = revisionBindingSchema.parse(JSON.parse(bindings.FABRIKA_SOURCE_REVISION_BINDINGS))
			const current = bindings.FABRIKA_SOURCE_BUILDER_BINDINGS === undefined
				? []
				: parseSourceBuilderBindings(JSON.parse(bindings.FABRIKA_SOURCE_BUILDER_BINDINGS))
			return entries.map(entry => {
				const binding = current.find(candidate => candidate.appId === entry.appId && candidate.env === entry.env)
				if (binding === undefined || binding.connectionId !== connectionId || binding.githubAppId !== appId) throw new SourceMutationError('forbidden')
				return { sourceBindingId: entry.sourceBindingId, provider: 'cloudflare', binding }
			})
		}
		const revisions = bindings.FABRIKA_SOURCE_REVISION_BINDINGS === undefined
			? undefined
			: new SqlSourceRevisionBindings({ db: bindings.SOURCE_MUTATION_DB, provider: 'cloudflare', ceilings })
		if (revisions !== undefined) {
			ceilings()
			revisionBindings = {
				enrollRevision: async input => {
					const ceiling = ceilings().find(entry => entry.sourceBindingId === input.sourceBindingId)
					if (ceiling === undefined || ceiling.binding.credentialSha256 !== await credentialDigest()) throw new SourceMutationError('forbidden')
					return revisions.enrollRevision(input)
				},
			}
		}
		const repositoryClient = createSourceRepositoryClientFactory({
			resolveConnection: async (binding, signal) => {
				signal.throwIfAborted()
				const sha256 = await credentialDigest()
				if (binding.credentialSha256 !== sha256) throw new SourceMutationError('forbidden')
				const app = await github()
				const identity = await app.getAuthenticatedApp(signal)
				return {
					state: 'active',
					connectionId,
					githubAppId: appId,
					credentialSha256: sha256,
					capability,
					permissions: identity.permissions,
					mintBuilderRepositoryClient: input => app.mintBuilderRepositoryClient(input),
				}
			},
		})
		const store = new SqlSourceMutationStore(bindings.SOURCE_MUTATION_DB)
		if (revisions !== undefined) {
			publishedArtifacts = createSourcePublishedArtifactKernel({
				store,
				database: bindings.SOURCE_MUTATION_DB,
				revisions,
				repositoryClient,
				repositoryFiles: createSourcePublishedRepositoryFiles({
					resolveGitHubClient: (binding, signal) => bound({ connectionId: binding.connectionId, credentialSha256: binding.credentialSha256, signal }),
					...(transport === undefined ? {} : { fetch: transport }),
				}),
			})
		}
		const { mutations, observations } = revisions === undefined
			? {
				mutations: new SourceMutations({ repositoryClient, bindingResolver, store }),
				observations: new SourceObservations({ repositoryClient, bindingResolver }),
			}
			: createRevisionBoundSourceKernels({
				provider: 'cloudflare',
				repositoryClient,
				store,
				bindings: () => parseSourceBuilderBindings(JSON.parse(bindings.FABRIKA_SOURCE_BUILDER_BINDINGS ?? '[]')),
				revisions,
			})
		delivery = {
			publishRevision: async ({ signal, ...input }) => {
				if (
					input.intent.modelFiles.some(file => !CLOUDFLARE_DELIVERY_MODEL_PATHS.includes(file.path))
					|| input.trustedSourceBundle.modelPaths.some(path => !CLOUDFLARE_DELIVERY_MODEL_PATHS.includes(path))
				) throw new SourceMutationError('forbidden')
				return mutations.publishRevision(input, signal)
			},
			createPullRequest: ({ signal, ...input }) => mutations.createPullRequest(input, signal),
			mergePullRequest: ({ signal, ...input }) => mutations.mergePullRequest(input, signal),
			status: ({ signal, ...input }) => mutations.status(input, signal),
			observe: ({ signal, ...input }) => observations.observe(input, signal),
		}
	} else if (bindings.FABRIKA_SOURCE_BUILDER_BINDINGS !== undefined || bindings.FABRIKA_SOURCE_REVISION_BINDINGS !== undefined) {
		throw new Error('source builder bindings require explicit builder-write capability')
	}
	const operatorManaged = () => Promise.reject(new Error('Cloudflare source credentials are operator-managed'))
	return {
		provider: 'cloudflare',
		...(revisionBindings === undefined ? {} : { revisionBindings }),
		...(publishedArtifacts === undefined ? {} : { publishedArtifacts }),
		...(delivery === undefined ? {} : { mutations: delivery, observations: delivery }),
		inspect: async signal => {
			signal.throwIfAborted()
			return { state: 'anonymous' }
		},
		prepareCredential: operatorManaged,
		activate: operatorManaged,
		status: async input => {
			if (!configured) {
				input.signal.throwIfAborted()
				return { state: 'anonymous' }
			}
			const app = await bound(input)
			const identity = await app.getAuthenticatedApp(input.signal)
			if (identity.owner.type !== 'Organization') throw new Error('Cloudflare source requires an organization-owned GitHub App')
			return {
				state: 'active',
				credentialSha256: await credentialDigest(),
				githubApp: { ...identity, owner: { login: identity.owner.login, type: identity.owner.type } },
			}
		},
		configureWebhook: async input => {
			const app = await bound(input)
			const webhook = await app.updateWebhookConfig(input)
			if (webhook.contentType !== 'json' || webhook.insecureSsl !== '0') throw new Error('invalid Cloudflare source webhook settings')
			return {
				connectionId,
				credentialSha256: await credentialDigest(),
				webhook: { url: webhook.url, contentType: webhook.contentType, insecureSsl: webhook.insecureSsl },
			}
		},
		verifyInstallations: async input => {
			const app = await bound(input)
			const installations = input.scope.kind === 'organization'
				? [await app.resolveOrganizationInstallation(input.scope.organization, input.signal)]
				: await Promise.all(input.scope.repositories.map(repo => app.resolveRepositoryInstallation(repo.owner, repo.name, input.signal)))
			const first = installations[0]
			if (!first || installations.some(installation => !installation || installation.id !== first.id)) return { status: 'missing' }
			return { status: 'installed', installationId: first.id, accountLogin: first.accountLogin, repositorySelection: first.repositorySelection }
		},
	}
}
