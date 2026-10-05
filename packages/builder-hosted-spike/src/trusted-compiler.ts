import { parseInspectDataAuthorityEnrollmentInput } from '@fabrika/auth-core'
import { querySchema } from '@fabrika/data-contract'
import { z } from 'zod'
import {
	DELIVERY_PUBLICATION_MAX_FILE_BYTES,
	DELIVERY_PUBLICATION_MAX_TOTAL_BYTES,
	deliveryModelRevisionSha256,
	parseCreateDeliveryPublicationRequest,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
	parseDeliveryTrustedSourceBundle,
} from '../../control-contract/src/index'
import type { DeliveryRegistrationIdentityDto, DeliverySourceBindingDto } from '../../control-contract/src/index'
import type { DeliverySourceCompilerPort } from '../../control/src/source-connection-port'
import { operatorPolicySchema } from '../../data-core/src/invocation-schema'
import { custodyDdl } from '../../data-core/src/outbox-schema'
import { compileDefinitionInstall } from '../../data-core/src/sql-schema'
import { defineApp } from '../../provider-zerops/src/authoring'
import { renderYaml } from '../../provider-zerops/src/compile'
import { FABRIKA_MANIFEST_VERSION, parseFabrikaManifest } from '../../provider-zerops/src/manifest'
import { parseZeropsProxyArtifactBinding } from '../../provider-zerops/src/proxy-artifact-inspector'
import {
	assertZeropsRuntimeRoleManifest,
	parseZeropsRuntimeAllocationReceipt,
	type ZeropsRuntimeAllocationReceipt,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimeRolesFromAllocation,
} from '../../provider-zerops/src/runtime-placement'
import { zeropsSharedServiceHostname } from '../../provider-zerops/src/service-names'
import { zeropsTrustedEnvironmentContract } from '../../provider-zerops/src/trusted-environment'
import {
	parseZeropsCompiledCandidateProbe,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH,
	type ZeropsCompiledCandidateProbe,
} from '../../provider-zerops/src/trusted-startup'
import type { ZeropsProxySpec, ZeropsServiceSpec, ZeropsYamlSpec } from '../../provider-zerops/src/types'
import { type BuilderBinding, builderBindingSchema } from './bindings'
import { hostedZeropsProxyArtifactBindingLookupSchema, type HostedZeropsProxyArtifactBindingReader } from './hosted-zerops-proxy-artifact-contract'
import { BuilderError, type Revision, sourcePathSchema } from './model'
import { sha256, validateRevision } from './persistence/contracts'
import { SqlBuilderStore } from './persistence/repository'
import type { RepositoryFile } from './templates/contracts'
import { type TrustedIntegrationPlan, trustedIntegrationPlansSchema, trustedRuntimeFiles } from './templates/trusted-runtime'

const reference = z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/)
const host = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/)
const secureOrigin = z.url().refine(value => {
	const url = new URL(value)
	return url.protocol === 'https:' && url.origin === value && !url.username && !url.password
})
const route = z.object({
	path: z.string().min(1).max(2048),
	method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
	actionId: z.string().uuid(),
}).strict()
const commonDeployment = {
	mode: z.enum(['bootstrap', 'full']),
	publicHost: host,
	iamIssuer: secureOrigin,
	iamAudience: z.string().min(1).max(2048),
	iamRegistrationId: reference,
	credentialRefs: z.object({ dataIamKey: reference, cursorKey: reference, iamRpcKey: reference }).strict(),
	operatorPolicy: operatorPolicySchema,
	routes: z.array(route).max(128),
}
export const trustedDeploymentSchema = z.discriminatedUnion('provider', [
	z.object({ ...commonDeployment, provider: z.literal('cloudflare'), iamWorker: z.literal('propustka-worker') }).strict(),
	z.object({
		...commonDeployment,
		provider: z.literal('zerops'),
		trustedProjectId: reference,
		executionProjectId: reference,
		databaseCredentialRef: reference,
		proxyArtifactBinding: z.unknown().transform(parseZeropsProxyArtifactBinding),
	}).strict(),
])
export type TrustedDeployment = z.infer<typeof trustedDeploymentSchema>

/** Operator-owned registration. Neither model source nor the private request can choose placement or credentials. */
export interface TrustedCompilerRegistration {
	readonly projectId: string
	readonly allowedActors: readonly string[]
	readonly binding: BuilderBinding
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly deployment: TrustedDeployment
	readonly integrations?: readonly TrustedIntegrationPlan[]
}
export const trustedCompilerRegistrationSchema = z.object({
	projectId: z.string().uuid(),
	allowedActors: z.array(z.string().min(1).max(200)).min(1),
	binding: builderBindingSchema,
	source: z.unknown().transform(parseDeliverySourceBinding),
	registration: z.unknown().transform(parseDeliveryRegistrationIdentity),
	deployment: trustedDeploymentSchema,
	integrations: trustedIntegrationPlansSchema.default([]),
}).strict()
type ConfiguredTrustedCompilerRegistration = z.infer<typeof trustedCompilerRegistrationSchema>
export interface TrustedCompilerOptions {
	readonly store: SqlBuilderStore
	readonly organizationId: string
	readonly registrations: readonly TrustedCompilerRegistration[]
	readonly proxyArtifactBindings?: HostedZeropsProxyArtifactBindingReader
	/** Read only an already completed durable allocation. Compilation never allocates or bootstraps. */
	readonly resolveZeropsAllocation?: (
		binding: BuilderBinding,
		revision: Pick<Revision, 'id' | 'projectId' | 'digest'>,
		signal: AbortSignal,
	) => Promise<ZeropsRuntimeAllocationReceipt>
}
export type TrustedCompileRequest = Omit<Parameters<DeliverySourceCompilerPort['compile']>[0], 'signal'>
export interface TrustedCompilationEvidence {
	readonly revision: Pick<Revision, 'id' | 'digest' | 'files' | 'plan' | 'definition'>
	readonly modelPaths: readonly string[]
	readonly compiledFiles: readonly RepositoryFile[]
}

export function parseTrustedCompileRequest(value: unknown): TrustedCompileRequest {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BuilderError('Invalid compilation request', 400)
	const keys = ['sourceBindingId', 'source', 'registration', 'revisionId', 'revisionDigest', 'modelFiles']
	if (Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) {
		throw new BuilderError('Invalid compilation request', 400)
	}
	const publication = parseCreateDeliveryPublicationRequest({
		operationId: 'private-compile',
		sourceBindingId: Reflect.get(value, 'sourceBindingId'),
		revisionId: Reflect.get(value, 'revisionId'),
		revisionDigest: Reflect.get(value, 'revisionDigest'),
		modelFiles: Reflect.get(value, 'modelFiles'),
		commitMessage: 'Compile immutable revision',
	})
	return {
		sourceBindingId: publication.sourceBindingId,
		revisionId: publication.revisionId,
		revisionDigest: publication.revisionDigest,
		modelFiles: publication.modelFiles,
		source: parseDeliverySourceBinding(Reflect.get(value, 'source')),
		registration: parseDeliveryRegistrationIdentity(Reflect.get(value, 'registration')),
	}
}

function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

function datasetId(projectId: string, revisionId: string): string {
	const hash = sha256(`fabrika-preview-dataset-v1:${projectId}:${revisionId}`)
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

function roleNames(appId: string, revisionId: string) {
	const prefix = appId
	const suffix = revisionId.replaceAll('-', '')
	return { trusted: `${prefix}-t-${suffix}`, generated: `${prefix}-g-${suffix}`, database: `${prefix}-d-${suffix}`, proxy: `${appId}-proxy` }
}

function jsonFile(path: string, value: unknown): RepositoryFile {
	return { path, content: `${JSON.stringify(value)}\n` }
}

function sqlLiteral(value: string | number | null): string {
	if (value === null) return 'NULL'
	return typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`
}

function authorityInspection(registration: ConfiguredTrustedCompilerRegistration, revision: Revision, dataset: string) {
	const actions = revision.definition?.actions ?? []
	const readActionIds = new Set(
		registration.deployment.routes.filter(route =>
			route.method === 'GET' && actions.some(action => action.id === route.actionId && action.mode === 'read')
		).map(route => route.actionId),
	)
	if (registration.deployment.mode !== 'full' || readActionIds.size !== 1) return null
	const [actionId] = readActionIds
	const inspection = parseInspectDataAuthorityEnrollmentInput({
		dataRegistrationId: registration.deployment.iamRegistrationId,
		publishedSource: { sourceBindingId: registration.binding.sourceBindingId, registrationSha256: registration.registration.sha256 },
		target: {
			appId: registration.binding.application.appId,
			environment: registration.binding.application.environment,
			datasetId: dataset,
			revisionId: revision.id,
			actionId,
			constraintsDigest: registration.binding.dataConstraintsDigest,
		},
		source: { app: registration.binding.application.appId, audience: registration.deployment.iamAudience },
	})
	if (!inspection) throw new BuilderError('Trusted health enrollment identity unavailable.', 409)
	return inspection
}

function compiledCandidateProbe(
	registration: ConfiguredTrustedCompilerRegistration,
	revision: Revision,
	inspectionInput: ReturnType<typeof authorityInspection>,
): ZeropsCompiledCandidateProbe | null {
	if (!inspectionInput) return null
	const route = registration.deployment.routes.find(route => route.method === 'GET' && route.actionId === inspectionInput.target.actionId)
	const action = revision.definition?.actions.find(action =>
		action.id === inspectionInput.target.actionId && action.mode === 'read' && action.input.length === 0
	)
	const entityAccess = action?.access.find(access => access.operations.includes('read'))
	if (!route || !action || !entityAccess) return null
	return parseZeropsCompiledCandidateProbe({
		inspectionInput,
		health: {
			path: route.path,
			actionId: action.id,
			input: {},
			query: querySchema.parse({
				entityId: entityAccess.entityId,
				fields: [...entityAccess.readFields],
				where: { all: [] },
				orderBy: [],
				relations: [],
				count: false,
				page: { limit: 25, cursor: null },
			}),
		},
	})
}

export class TrustedCompiler implements DeliverySourceCompilerPort {
	private readonly registrations: readonly ConfiguredTrustedCompilerRegistration[]
	constructor(private readonly options: TrustedCompilerOptions) {
		this.registrations = options.registrations.map(value => {
			let parsed: ConfiguredTrustedCompilerRegistration
			try {
				parsed = trustedCompilerRegistrationSchema.parse(value)
			} catch {
				throw new Error('Invalid trusted compiler registration')
			}
			const { binding, source, registration, deployment, integrations } = parsed
			if (
				binding.organizationId !== options.organizationId
				|| binding.application.appId !== registration.appId || binding.application.environment !== registration.env
				|| registration.provider !== deployment.provider || source.provider !== deployment.provider
				|| source.owner !== binding.repository.owner || source.repository !== binding.repository.name
				|| source.baseRef !== `refs/heads/${binding.repository.baseBranch}`
				|| (source.provider === 'zerops' && source.connectionId !== binding.repository.connectionId)
				|| (deployment.provider === 'zerops' && deployment.trustedProjectId === deployment.executionProjectId)
				|| (deployment.provider === 'zerops' && deployment.proxyArtifactBinding.projectId !== deployment.trustedProjectId)
				|| !/^[a-z0-9][a-z0-9-]*$/.test(binding.application.appId)
				|| (deployment.provider === 'cloudflare' && binding.application.appId.length > 20)
				|| (deployment.operatorPolicy.integrationIds ?? []).some(id => !integrations.some(plan => plan.id === id))
			) throw new Error('Invalid trusted compiler registration')
			return parsed
		})
		if (new Set(this.registrations.map(value => value.binding.sourceBindingId)).size !== this.registrations.length) {
			throw new Error('Duplicate trusted compiler source registration')
		}
	}

	async compile(input: Parameters<DeliverySourceCompilerPort['compile']>[0]) {
		const evidence = await this.compileEvidence(input)
		return { modelPaths: evidence.modelPaths, compiledFiles: evidence.compiledFiles }
	}

	async compileEvidence(input: Parameters<DeliverySourceCompilerPort['compile']>[0]): Promise<TrustedCompilationEvidence> {
		input.signal.throwIfAborted()
		const { signal: _signal, ...body } = input
		const request = parseTrustedCompileRequest(body)
		const configured = this.registrations.find(value => value.binding.sourceBindingId === request.sourceBindingId)
		if (!configured || !same(configured.source, request.source) || !same(configured.registration, request.registration)) {
			throw new BuilderError('Compilation binding mismatch', 403)
		}
		const [stored, project, metadata] = await Promise.all([
			this.options.store.revision(request.revisionId),
			this.options.store.project(configured.projectId),
			this.options.store.binding(configured.projectId),
		])
		input.signal.throwIfAborted()
		const revision = validateRevision(stored)
		if (
			revision.id !== request.revisionId || revision.projectId !== configured.projectId || revision.digest !== request.revisionDigest
			|| !revision.definition || metadata === null || !same(metadata.binding, configured.binding)
			|| project.organizationId !== this.options.organizationId || !configured.allowedActors.includes(project.createdBy)
			|| !configured.allowedActors.includes(revision.createdBy)
		) throw new BuilderError('Immutable revision binding mismatch', 409)
		const modelPaths: string[] = [...sourcePathSchema.options].sort()
		if (
			request.modelFiles.length !== modelPaths.length || request.modelFiles.some(file => file.content === null || !modelPaths.includes(file.path))
			|| await deliveryModelRevisionSha256(revision.files) !== await deliveryModelRevisionSha256(request.modelFiles)
		) throw new BuilderError('Model files do not match immutable revision', 409)
		let allocationReceipt: ZeropsRuntimeAllocationReceipt | undefined
		if (configured.deployment.provider === 'zerops') {
			if (!this.options.resolveZeropsAllocation) throw new BuilderError('Zerops allocation receipt unavailable', 503)
			const receipt = parseZeropsRuntimeAllocationReceipt(
				await this.options.resolveZeropsAllocation(structuredClone(configured.binding), {
					id: revision.id,
					projectId: revision.projectId,
					digest: revision.digest,
				}, input.signal),
			)
			const allocation = receipt.request
			if (
				allocation.appId !== configured.binding.application.appId || allocation.env !== configured.binding.application.environment
				|| allocation.roles.revisionId !== revision.id
				|| !same(allocation.repository, { owner: configured.binding.repository.owner, name: configured.binding.repository.name })
				|| allocation.trustedProjectId !== configured.deployment.trustedProjectId
				|| allocation.executionProjectId !== configured.deployment.executionProjectId
			) {
				throw new BuilderError('Zerops allocation receipt mismatch', 409)
			}
			allocationReceipt = receipt
			if (!this.options.proxyArtifactBindings) throw new BuilderError('Zerops registered proxy artifact binding reader unavailable', 503)
			const lookup = hostedZeropsProxyArtifactBindingLookupSchema.parse({
				bindingId: configured.binding.id,
				operationId: allocation.allocationId,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				appId: configured.binding.application.appId,
				env: configured.binding.application.environment,
				allocationSha256: zeropsRuntimeAllocationSha256(receipt),
				proxyArtifactBinding: configured.deployment.proxyArtifactBinding,
			})
			const registeredProxy = parseZeropsProxyArtifactBinding(await this.options.proxyArtifactBindings.resolveProxyArtifactBinding(lookup, input.signal))
			input.signal.throwIfAborted()
			if (
				!same(registeredProxy, configured.deployment.proxyArtifactBinding)
				|| registeredProxy.projectId !== allocation.trustedProjectId || registeredProxy.proxyServiceId !== allocation.proxyServiceId
			) {
				throw new BuilderError('Zerops registered proxy artifact binding changed', 409)
			}
		}
		const compiledFiles = await compileFiles(configured, revision, allocationReceipt)
		input.signal.throwIfAborted()
		let bytes = 0
		for (const file of [...revision.files, ...compiledFiles]) {
			const length = new TextEncoder().encode(file.content).byteLength
			if (length > DELIVERY_PUBLICATION_MAX_FILE_BYTES) throw new BuilderError('Publication file too large', 413)
			bytes += length
		}
		if (bytes > DELIVERY_PUBLICATION_MAX_TOTAL_BYTES) throw new BuilderError('Publication source too large', 413)
		const bundle = parseDeliveryTrustedSourceBundle({
			version: 1,
			bundleId: revision.id,
			source: request.source,
			registration: request.registration,
			modelPaths,
			compiledFiles,
			sha256: '0'.repeat(64),
		})
		return {
			revision: { id: revision.id, digest: revision.digest, files: revision.files, plan: revision.plan, definition: revision.definition },
			modelPaths: bundle.modelPaths,
			compiledFiles: bundle.compiledFiles,
		}
	}
}

async function compileFiles(
	registration: ConfiguredTrustedCompilerRegistration,
	revision: Revision,
	allocation?: ZeropsRuntimeAllocationReceipt,
): Promise<RepositoryFile[]> {
	const definition = revision.definition
	if (!definition) throw new BuilderError('Data definition missing', 409)
	const { binding, deployment } = registration
	const runtimeRoles = allocation ? zeropsRuntimeRolesFromAllocation(allocation) : undefined
	for (const action of definition.actions) {
		if (
			action.integrationIds.some(id =>
				!registration.integrations.some(plan => plan.id === id)
				|| !(deployment.operatorPolicy.integrationIds ?? []).includes(id)
			) || (action.mode !== 'write' && action.integrationIds.length !== 0)
		) {
			throw new BuilderError('Action integration is not registered and permitted', 409)
		}
	}
	const dataset = datasetId(revision.projectId, revision.id)
	if (deployment.provider === 'zerops' && !runtimeRoles) throw new BuilderError('Zerops allocation receipt unavailable', 503)
	const names = runtimeRoles
		? {
			trusted: runtimeRoles.trusted,
			generated: runtimeRoles.generated,
			database: runtimeRoles.postgres,
			proxy: deployment.provider === 'zerops'
				? deployment.proxyArtifactBinding.proxyHostname
				: zeropsSharedServiceHostname(binding.application.appId, 'proxy'),
		}
		: roleNames(binding.application.appId, revision.id)
	const dataBinding = {
		projectId: revision.projectId,
		appId: binding.application.appId,
		environment: binding.application.environment,
		datasetId: dataset,
		revisionId: revision.id,
		generation: revision.digest,
		executionFence: 1,
		constraintsDigest: binding.dataConstraintsDigest,
	}
	const install = await compileDefinitionInstall({
		definition,
		dialect: deployment.provider === 'cloudflare' ? 'sqlite' : 'postgres',
		datasetId: dataset,
		revisionId: revision.id,
		generation: revision.digest,
		executionFence: 1,
	})
	for (const route of deployment.routes) {
		const url = new URL(route.path, 'https://generated.invalid')
		const action = definition.actions.find(action => action.id === route.actionId)
		if (
			!action || url.origin !== 'https://generated.invalid' || url.pathname !== route.path || url.search || url.hash
			|| ((route.method === 'GET' || route.method === 'HEAD') && action.mode !== 'read')
		) throw new BuilderError('Invalid trusted action route', 409)
	}
	if (new Set(deployment.routes.map(route => `${route.method} ${route.path}`)).size !== deployment.routes.length) {
		throw new BuilderError('Duplicate trusted action route', 409)
	}
	const migration = install.statements.map(statement => {
		if (statement.values.length === 0) return `${statement.text};`
		let index = 0
		const text = statement.text.replaceAll('?', () => {
			const value = statement.values[index++]
			if (value === undefined) throw new Error('Invalid trusted migration')
			return sqlLiteral(value)
		})
		if (index !== statement.values.length) throw new Error('Invalid trusted migration')
		return `${text};`
	}).concat(custodyDdl.map(text => `${text};`)).join('\n')
	const inspectionInput = authorityInspection(registration, revision, dataset)
	const candidateProbe = deployment.provider === 'zerops' ? compiledCandidateProbe(registration, revision, inspectionInput) : null
	const files: RepositoryFile[] = [
		...trustedRuntimeFiles({
			mode: deployment.mode,
			binding: dataBinding,
			definition,
			operatorPolicy: deployment.operatorPolicy,
			routes: deployment.routes,
			issuer: deployment.iamIssuer,
			audience: deployment.iamAudience,
			allowedOrigins: [`https://${deployment.publicHost}`],
			dataEndpoint: runtimeRoles ? `${runtimeRoles.dataOrigin}/data` : `https://${deployment.publicHost}/data`,
			generatedOrigin: runtimeRoles?.generatedOrigin ?? 'https://generated.invalid',
			privateCandidateHost: runtimeRoles ? `${runtimeRoles.trusted}:8080` : null,
			candidatePlacement: allocation && runtimeRoles
				? {
					appId: allocation.request.appId,
					env: allocation.request.env,
					repository: allocation.request.repository,
					allocationSha256: runtimeRoles.allocationSha256,
					trustedProjectId: allocation.request.trustedProjectId,
					executionProjectId: allocation.request.executionProjectId,
					trustedServiceId: allocation.trustedServiceId,
					postgresServiceId: allocation.postgresServiceId,
					generatedServiceId: allocation.generatedServiceId,
					trustedHostname: runtimeRoles.trusted,
					generatedHostname: runtimeRoles.generated,
				}
				: null,
			dataIamRegistrationId: deployment.iamRegistrationId,
			integrationPlans: registration.integrations,
			...(deployment.provider === 'zerops' ? { proxyArtifactBinding: deployment.proxyArtifactBinding, candidateProbe } : {}),
		}, deployment.provider),
		jsonFile('package.json', {
			name: 'fabrika-trusted-application',
			private: true,
			type: 'module',
			scripts: { build: 'bun .fabrika/build.ts', test: 'bun test src/app.test.ts' },
			dependencies: {
				'@fabrika/auth': '0.0.4',
				'@fabrika/data-core': '0.0.4',
				'@fabrika/data-contract': '0.0.4',
				'@fabrika/platform': '0.0.4',
				[`@fabrika/provider-${deployment.provider}`]: '0.0.4',
				...(deployment.provider === 'zerops' ? { '@fabrika/platform-node': '0.0.4' } : {}),
			},
		}),
		{
			path: deployment.provider === 'cloudflare' ? '.fabrika/trusted/migrations/0001_fresh_preview.sql' : 'migrations/0001_fresh_preview.sql',
			content: `${migration}\n`,
		},
		jsonFile('.fabrika/placement.json', {
			version: 1,
			provider: deployment.provider,
			projectId: revision.projectId,
			revisionId: revision.id,
			datasetId: dataset,
			definitionDigest: install.definitionDigest,
			schemaRevisionId: definition.schemaRevisionId,
			runtimeRoles: names,
			...(runtimeRoles ? { allocation: runtimeRoles } : {}),
			dataRegistrationId: binding.dataRegistrationId,
			authorityInspection: inspectionInput,
			...(deployment.provider === 'zerops'
				? {
					candidateProbe,
					proxyArtifactBinding: deployment.proxyArtifactBinding,
					trustedEnvironment: zeropsTrustedEnvironmentContract(deployment.mode, integrationSecretNames(registration)),
				}
				: {}),
			requiredAuthorityTarget: {
				registrationId: deployment.iamRegistrationId,
				appId: binding.application.appId,
				environment: binding.application.environment,
				datasetId: dataset,
				revisionId: revision.id,
				constraintsDigest: binding.dataConstraintsDigest,
				actionIds: definition.actions.map(action => action.id),
				integrations: registration.integrations.map(plan => ({
					integrationId: plan.id,
					targetId: plan.targetId,
					maxPayloadBytes: plan.maxPayloadBytes,
					maxAttempts: plan.maxAttempts,
					maxAgeSeconds: plan.maxAgeSeconds,
				})),
				requiresOperatorApproval: true,
			},
			credentialRefs: deployment.credentialRefs,
			integrationSecretNames: integrationSecretNames(registration),
			...(deployment.provider === 'zerops'
				? {
					trustedProjectId: deployment.trustedProjectId,
					executionProjectId: deployment.executionProjectId,
					databaseCredentialRef: deployment.databaseCredentialRef,
				}
				: {}),
			migration: { kind: 'fresh-preview-install', existingDatasetEvolution: 'requires-approved-migration-and-restore-witness' },
			publicationPrerequisite: 'Publish the public 0.0.4 workspace source packages before network deployment',
		}),
		{
			path: '.fabrika/trusted/entry.ts',
			content: "export { default } from '../runtime/trusted-entry'\n"
				+ (deployment.provider === 'cloudflare' ? "export { Data } from '../runtime/trusted-entry'\n" : '')
				+ (deployment.mode === 'full'
					? "export { candidateRuntime, mountCandidateProbe } from '../runtime/trusted-entry'\n"
					: ''),
		},
		{
			path: '.fabrika/generated/entry.ts',
			content: "export { default } from '../runtime/generated-entry'\n",
		},
		{
			path: '.fabrika/build.ts',
			content: `const selectedRole = process.argv[2]
if (selectedRole !== undefined && selectedRole !== 'trusted' && selectedRole !== 'generated') throw new Error('Invalid runtime role')
for (const role of selectedRole === undefined ? ['trusted', 'generated'] : [selectedRole]) {
	const result = await Bun.build({ entrypoints: [\`.fabrika/runtime/\${role}-entry.ts\`], outdir: \`${
				deployment.provider === 'cloudflare' ? '.fabrika' : 'dist'
			}/\${role}\`, naming: 'entry.js', target: '${deployment.provider === 'cloudflare' ? 'browser' : 'bun'}', external: ['cloudflare:workers'] })
	if (!result.success) throw new Error('Runtime compilation failed')
}
export {}
`,
		},
	]
	return [
		...files,
		...(deployment.provider === 'cloudflare'
			? cloudflareConfig(registration, names)
			: zeropsConfig(registration, names, revision.files, files, allocation)),
	]
}

type RoleNames = ReturnType<typeof roleNames>

function integrationSecretNames(registration: ConfiguredTrustedCompilerRegistration): string[] {
	return [...new Set(registration.integrations.flatMap(plan => plan.headerBindings.map(header => header.secretName)))].sort()
}

function zeropsTrustedProxy(hostname: string): ZeropsProxySpec {
	return {
		upstream: `${hostname}:8080`,
		gates: { rules: [{ path: '/data', kind: 'public' }, { path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
	}
}

export function compileZeropsTrustedManifest(
	registration: TrustedCompilerRegistration,
	allocation: ZeropsRuntimeAllocationReceipt,
	compiledFiles: readonly RepositoryFile[],
) {
	const configured = trustedCompilerRegistrationSchema.parse(registration)
	if (configured.deployment.provider !== 'zerops') throw new BuilderError('Zerops compiler registration required.', 409)
	const roles = zeropsRuntimeRolesFromAllocation(allocation)
	const descriptor = compiledFiles.find(file => file.path === 'zerops.yaml')
	if (!descriptor) throw new BuilderError('Trusted source descriptor missing.', 409)
	const manifest = parseFabrikaManifest({
		manifestVersion: FABRIKA_MANIFEST_VERSION,
		app: {
			id: configured.binding.application.appId,
			env: configured.binding.application.environment,
			pipeline: { vars: [], secrets: ['FABRIKA_DATA_IAM_KEY', 'FABRIKA_CURSOR_KEY', 'FABRIKA_IAM_RPC_KEY', ...integrationSecretNames(configured)] },
		},
		target: {
			platform: 'zerops',
			runtimeRoles: roles,
			importDocument: allocation.request.document,
			deployService: roles.generated,
			zeropsSetup: roles.generated,
			proxy: zeropsTrustedProxy(roles.trusted),
			sourceDescriptor: { path: descriptor.path, contents: descriptor.content, sha256: sha256(descriptor.content) },
		},
	})
	assertZeropsRuntimeRoleManifest(manifest, roles)
	return manifest
}

function cloudflareConfig(registration: ConfiguredTrustedCompilerRegistration, names: RoleNames): RepositoryFile[] {
	const deployment = registration.deployment
	if (deployment.provider !== 'cloudflare') throw new Error('Invalid provider')
	return [{
		path: 'fabrika.config.ts',
		content: `import { defineApp, createCloudflareProxyWorker, Worker, D1Database, ServiceReference } from '@fabrika/provider-cloudflare'
export default defineApp({ id: ${JSON.stringify(registration.binding.application.appId)},
	runtimeRoles: ${JSON.stringify({ trusted: names.trusted, generated: names.generated })},
	pipeline: { workerDir: '.', build: 'bun .fabrika/build.ts', secrets: ${
			JSON.stringify([
				'FABRIKA_DATA_IAM_KEY',
				'FABRIKA_CURSOR_KEY',
				...(deployment.mode === 'full' ? ['FABRIKA_CANDIDATE_PROBE_KEY'] : []),
				...integrationSecretNames(registration),
			])
		} },
	resources: () => {
		const proxy = createCloudflareProxyWorker({ name: ${JSON.stringify(names.proxy)}, appId: ${
			JSON.stringify(registration.binding.application.appId)
		}, appHost: ${JSON.stringify(deployment.publicHost)}, domain: ${JSON.stringify(deployment.publicHost)}, iamUrl: ${
			JSON.stringify(deployment.iamIssuer)
		},
		gates: { rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] }, app: new Worker({ dir: '.fabrika/trusted', name: ${
			JSON.stringify(names.trusted)
		}, main: './entry.js', compatibility_date: '2026-07-02', workers_dev: false, preview_urls: false, routes: [],${
			deployment.mode === 'full' ? " triggers: { crons: ['* * * * *'] }," : ''
		}
			bindings: { IAM: new ServiceReference(${JSON.stringify(deployment.iamWorker)}), IAM_DATA_AUTHORITY: new ServiceReference(${
			JSON.stringify(deployment.iamWorker)
		}, 'IamDataAuthority'), DB: new D1Database({ name: ${JSON.stringify(names.database)}, migrationsDir: './migrations' }),
				GENERATED: new Worker({ dir: '.fabrika/generated', name: ${
			JSON.stringify(names.generated)
		}, main: './entry.js', compatibility_date: '2026-07-02', workers_dev: false, preview_urls: false, routes: [], bindings: { DATA: new ServiceReference(${
			JSON.stringify(names.trusted)
		}, 'Data') } }),
			},
		}),
		})
		return new Worker({ ...proxy.options, dir: 'node_modules/@fabrika/provider-cloudflare/src' })
	},
})
`,
	}]
}

function zeropsConfig(
	registration: ConfiguredTrustedCompilerRegistration,
	names: RoleNames,
	modelFiles: readonly RepositoryFile[],
	compiledFiles: readonly RepositoryFile[],
	allocation?: ZeropsRuntimeAllocationReceipt,
): RepositoryFile[] {
	const { deployment, binding } = registration
	if (deployment.provider !== 'zerops' || !allocation) throw new Error('Invalid provider allocation')
	const runtimeRoles = zeropsRuntimeRolesFromAllocation(allocation)
	const services = allocation.request.document.services.map(service =>
		Object.fromEntries(
			Object.entries(service)
				.filter(([key]) => !['envIsolation', 'override'].includes(key)),
		)
	)
	const selectedGeneratedServices = services.filter(service => {
		const hostname: unknown = Reflect.get(service, 'hostname')
		return hostname === runtimeRoles.generated
	})
	const generatedService = selectedGeneratedServices[0]
	const generatedType: unknown = generatedService ? Reflect.get(generatedService, 'type') : undefined
	if (selectedGeneratedServices.length !== 1 || generatedType !== 'alpine/bun@1.3') {
		throw new BuilderError('Compiler requires an allocated Bun generated service', 409)
	}
	const trustedServices: ZeropsServiceSpec[] = [
		{ hostname: names.database, type: 'postgresql:single@18', profile: 'oltp-hobby', priority: 100, enableSubdomainAccess: false },
		{ hostname: names.trusted, type: 'alpine/bun@1.3', enableSubdomainAccess: false, minContainers: 1, maxContainers: 1 },
	]
	const generatedServices: ZeropsServiceSpec[] = [
		{ hostname: names.generated, type: 'alpine/bun@1.3', enableSubdomainAccess: false, minContainers: 1, maxContainers: 1 },
	]
	const trusted = defineApp({
		id: binding.application.appId,
		pipeline: { secrets: ['FABRIKA_DATA_IAM_KEY', 'FABRIKA_CURSOR_KEY', 'FABRIKA_IAM_RPC_KEY', ...integrationSecretNames(registration)] },
		target: {
			platform: 'zerops',
			runtimeRoles,
			services: () => [...trustedServices, ...generatedServices],
			deployService: names.generated,
			zeropsSetup: names.generated,
			proxy: zeropsTrustedProxy(names.trusted),
		},
	})
	const sharedPaths = ['package.json', '.fabrika/build.ts', '.fabrika/runtime/config.ts']
	const trustedPaths = [
		...sharedPaths,
		...compiledFiles.filter(file =>
			file.path.startsWith('.fabrika/runtime/')
			&& !['.fabrika/runtime/config.ts', '.fabrika/runtime/generated.ts', '.fabrika/runtime/generated-entry.ts'].includes(file.path)
		).map(file => file.path),
		'migrations/0001_fresh_preview.sql',
	].sort()
	const generatedPaths = [...sharedPaths, '.fabrika/runtime/generated.ts', '.fabrika/runtime/generated-entry.ts', ...modelFiles.map(file => file.path)]
		.sort()
	function fileEvidence(paths: readonly string[]) {
		return paths.map(path => {
			const file = [...compiledFiles, ...modelFiles].find(file => file.path === path)
			if (!file) throw new BuilderError('Runtime role file missing', 409)
			return { path, sha256: sha256(file.content) }
		})
	}
	const descriptor: ZeropsYamlSpec = {
		zerops: [
			{
				setup: names.trusted,
				build: {
					base: ['alpine/bun@1.3'],
					buildCommands: ['bun install', 'bun .fabrika/build.ts trusted'],
					deployFiles: ['dist/trusted', 'migrations', ...(deployment.mode === 'full' ? [ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH] : [])],
				},
				run: {
					base: 'alpine/bun@1.3',
					start: 'bun dist/trusted/entry.js',
					ports: [{ port: 8080, httpSupport: true }],
					envVariables: { FABRIKA_GENERATED_URL: runtimeRoles.generatedOrigin },
				},
			},
			{
				setup: names.generated,
				build: { base: ['alpine/bun@1.3'], buildCommands: ['bun install', 'bun .fabrika/build.ts generated'], deployFiles: ['dist/generated'] },
				run: {
					base: 'alpine/bun@1.3',
					start: 'bun dist/generated/entry.js',
					ports: [{ port: 8080, httpSupport: true }],
					envVariables: { FABRIKA_DATA_URL: `${runtimeRoles.dataOrigin}/data` },
				},
			},
		],
	}
	return [
		{ path: 'zerops.yaml', content: renderYaml(descriptor) },
		{
			path: 'fabrika.config.ts',
			content:
				`import { defineApp } from '@fabrika/provider-zerops'\nimport type { ZeropsServiceSpec } from '@fabrika/provider-zerops'\nconst allocatedServices: ZeropsServiceSpec[] = ${
					JSON.stringify(services)
				}\nexport default defineApp({ id: ${JSON.stringify(binding.application.appId)}, pipeline: ${
					JSON.stringify(trusted.pipeline)
				}, target: { platform: 'zerops', runtimeRoles: ${JSON.stringify(runtimeRoles)}, services: () => ${'allocatedServices'}, deployService: ${
					JSON.stringify(names.generated)
				}, zeropsSetup: ${JSON.stringify(names.generated)}, proxy: ${JSON.stringify(trusted.target.proxy)} } })\n`,
		},
		{
			path: '.fabrika/execution.config.ts',
			content:
				`import { defineApp } from '@fabrika/provider-zerops'\nimport type { ZeropsServiceSpec } from '@fabrika/provider-zerops'\nconst allocatedServices: ZeropsServiceSpec[] = ${
					JSON.stringify(selectedGeneratedServices)
				}\nexport default defineApp({ id: ${
					JSON.stringify(binding.application.appId)
				}, target: { platform: 'zerops', services: () => allocatedServices, deployService: ${JSON.stringify(names.generated)}, zeropsSetup: ${
					JSON.stringify(names.generated)
				} } })\n`,
		},
		jsonFile('.fabrika/companion-services.json', {
			version: 1,
			companionServiceRoles: [
				{
					role: 'trusted',
					hostname: names.trusted,
					projectId: deployment.trustedProjectId,
					configPath: 'fabrika.config.ts',
					entrypoint: 'dist/trusted/entry.js',
					packageIdentity: 'fabrika-trusted-application',
					files: fileEvidence(trustedPaths),
					publicRoute: 'proxy-only',
					secretNames: zeropsTrustedEnvironmentContract(deployment.mode, integrationSecretNames(registration)).requiredSecrets,
				},
				{
					role: 'generated',
					hostname: names.generated,
					projectId: deployment.executionProjectId,
					configPath: '.fabrika/execution.config.ts',
					entrypoint: 'dist/generated/entry.js',
					packageIdentity: 'fabrika-trusted-application',
					files: fileEvidence(generatedPaths),
					publicRoute: null,
				},
			],
			transport: { protocol: 'https', endpoint: `${runtimeRoles.dataOrigin}/data`, proxyGate: 'public', independentCapabilityRequired: true },
		}),
	]
}
