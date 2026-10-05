import { parseInspectDataAuthorityEnrollmentInput, parseInspectDataAuthorityEnrollmentResult } from '@fabrika/auth-core'
import { querySchema } from '@fabrika/data-contract'
import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import {
	deliveryModelRevisionSha256,
	deliveryTrustedSourceBundleSha256,
	parseDeliveryAutomationSubject,
	parseDeliveryPublishedRevision,
	parseDeliverySourceBinding,
	parseDeliverySourceObservation,
} from '../../control-contract/src/index'
import { type ConnectedRevisionReceipt, connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import { nativeCanonical, nativeDigest } from '../../provider-cloudflare/src/runtime-rollout-native'
import {
	type NativeCompiledWorkerReference,
	type NativeRuntimeRolloutApproval,
	parseNativeRuntimeRolloutApproval,
} from '../../provider-cloudflare/src/runtime-rollout-native-session'
import {
	type PrivateWorkerBuildClient,
	type WorkerBuildRequest,
	workerBuildRequestSchema,
	type WorkerBuildResult,
} from '../../provider-execution-cloudflare/src/artifact-protocol'
import { BASE_BUN_IMAGE, digestSchema, uuidSchema } from '../../provider-execution-cloudflare/src/schemas'
import { encodeProxyManifestJson } from '../../proxy-contract/src/index'
import type { BuilderBinding } from './bindings'
import type {
	HostedCloudflareArtifactCompiler,
	HostedCloudflareArtifactInspection,
	HostedProbeEnrollmentResolver,
	HostedPublishedArtifactReceipt,
	HostedPublishedDeploymentEvidence,
	HostedPublishedDeploymentResolver,
} from './hosted-cloudflare-artifacts'
import type { HostedTrustedCompiler } from './hosted-compiler'
import type { HostedOperation, HostedPreviewInput } from './hosted-lifecycle-contracts'
import { parseHostedPublishedDeploymentEvidence } from './hosted-published-deployment-evidence'
import { BuilderError } from './model'
import type { SqlBuilderStore } from './persistence/repository'
import { type TrustedRuntimeConfiguration, trustedRuntimeFiles } from './templates/trusted-runtime'

export interface HostedCloudflareArtifactCompilerOptions {
	readonly store: SqlBuilderStore
	readonly compiler: HostedTrustedCompiler
	readonly database: SqlDatabase
	readonly artifacts: BlobStore
	readonly checkedArtifacts: BlobStore
	readonly build: PrivateWorkerBuildClient
	readonly pins: { readonly brokerSourceDigest: string; readonly catalogDigest: string }
	readonly expectedProxyVersion: (binding: BuilderBinding, signal: AbortSignal) => Promise<string>
	readonly resolvePublishedDeployment: HostedPublishedDeploymentResolver
	readonly readPreviewAdmission: (operationId: string, signal: AbortSignal) => Promise<HostedOperation>
	readonly resolveProbeEnrollment: HostedProbeEnrollmentResolver
}

const pinSchema = z.object({ key: z.string().min(1), digest: digestSchema }).strict()
const publicationPinSchema = z.object({
	runId: uuidSchema,
	publicationId: z.string().min(1),
	revisionId: uuidSchema,
	revisionDigest: digestSchema,
	commitSha: z.string().regex(/^[a-f0-9]{40}$/),
	binding: z.unknown().transform(parseDeliverySourceBinding),
	modelDigest: digestSchema,
	trustedSourceBundleSha256: digestSchema,
}).strict()
const planSchema = z.object({
	kind: z.enum(['preview', 'published']),
	request: workerBuildRequestSchema,
	sourceDigest: digestSchema,
	appId: z.string().min(1),
	environment: z.string().min(1),
	trustedName: z.string().min(1),
	generatedName: z.string().min(1),
	proxyName: z.string().min(1),
	databaseName: z.string().min(1),
	iamService: z.string().min(1),
	iamGeneration: z.string().min(1),
	expectedProxyVersion: z.string().min(1),
	datasetId: uuidSchema,
	modelDigest: digestSchema,
	checkedArtifact: pinSchema.extend({
		executionReference: uuidSchema,
		recipeDigest: digestSchema,
		format: z.literal('bun-server-js-v1'),
	}).strict(),
	migrations: z.array(pinSchema).min(1),
	secretNames: z.array(z.string().min(1)),
	proxyVariables: z.record(z.string(), z.string()),
	published: publicationPinSchema.nullable(),
}).strict()
type ArtifactPlan = z.infer<typeof planSchema>
const rowSchema = z.object({
	reference: uuidSchema,
	request_digest: digestSchema,
	request_json: z.string(),
	approval_json: z.string().nullable(),
	withdrawn: z.union([z.literal(0), z.literal(1)]),
})

export { parseHostedPublishedDeploymentEvidence } from './hosted-published-deployment-evidence'

function refused(): BuilderError {
	return new BuilderError('Cloudflare artifact custody refused or preparation outcome unknown.', 409)
}
function same(left: unknown, right: unknown): boolean {
	return nativeCanonical(left) === nativeCanonical(right)
}
async function deterministicDataset(projectId: string, revisionId: string): Promise<string> {
	const digest = await nativeDigest(`fabrika-preview-dataset-v1:${projectId}:${revisionId}`)
	return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export function createHostedCloudflareArtifactCompiler(options: HostedCloudflareArtifactCompilerOptions): HostedCloudflareArtifactCompiler {
	const pins = z.object({ brokerSourceDigest: digestSchema, catalogDigest: digestSchema }).strict().parse(options.pins)
	async function row(reference: string) {
		const value = await options.database.prepare('SELECT * FROM execution_cloudflare_worker_approvals WHERE reference = ?')
			.bind(uuidSchema.parse(reference)).first<unknown>()
		if (value === null) return null
		const stored = rowSchema.parse(value)
		if (await nativeDigest(stored.request_json) !== stored.request_digest) throw refused()
		const plan = planSchema.parse(JSON.parse(stored.request_json))
		if (plan.request.reference !== reference) throw refused()
		return { stored, plan }
	}
	async function reserve(plan: ArtifactPlan) {
		const json = JSON.stringify(planSchema.parse(plan))
		await options.database.prepare(`INSERT INTO execution_cloudflare_worker_approvals (reference, request_digest, request_json)
			VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(plan.request.reference, await nativeDigest(json), json).run()
		const existing = await row(plan.request.reference)
		if (!existing || existing.stored.request_json !== json || existing.stored.withdrawn) throw refused()
		return existing
	}
	async function pinText(reference: string, name: string, source: string) {
		const digest = await nativeDigest(source)
		const key = `builder/cloudflare-artifacts/${reference}/${name}/${digest}`
		const existing = await options.artifacts.get(key)
		if (existing && await nativeDigest(await existing.text()) !== digest) throw refused()
		if (!existing) await options.artifacts.put(key, source)
		return { key, digest }
	}
	async function assertPins(plan: ArtifactPlan, result: WorkerBuildResult) {
		if (
			result.reference !== plan.request.reference || result.brokerSourceDigest !== pins.brokerSourceDigest
			|| result.catalogDigest !== pins.catalogDigest || result.requestDigest !== await nativeDigest(JSON.stringify(plan.request))
		) throw refused()
		for (const module of result.modules) {
			const object = await options.artifacts.get(module.key)
			if (!object || await nativeDigest(await object.text()) !== module.digest) throw refused()
		}
	}
	async function finish(plan: ArtifactPlan, result: WorkerBuildResult): Promise<NativeRuntimeRolloutApproval> {
		await assertPins(plan, result)
		function module(role: WorkerBuildResult['modules'][number]['role']) {
			const output = result.modules.find(module => module.role === role)
			if (!output) throw refused()
			return { key: output.key, digest: output.digest }
		}
		function worker(role: 'trusted' | 'generated' | 'proxy'): NativeCompiledWorkerReference {
			return {
				...module(role),
				format: 'cloudflare-worker-esm-v1',
				name: role === 'trusted' ? plan.trustedName : role === 'generated' ? plan.generatedName : plan.proxyName,
				module: 'index.js',
				compatibilityDate: '2026-07-02',
				compatibilityFlags: [],
				databaseName: role === 'trusted' ? plan.databaseName : null,
				variables: role === 'proxy' ? plan.proxyVariables : {},
				...(role === 'proxy' ? {} : { versionMetadataBinding: 'FABRIKA_VERSION' }),
				...(role === 'trusted' ? { databaseIdBinding: 'FABRIKA_DATABASE_ID', candidateIdentityBinding: 'FABRIKA_CANDIDATE_IDENTITY_JSON' } : {}),
				services: role === 'generated'
					? [{ binding: 'DATA', service: plan.trustedName, entrypoint: 'Data' }]
					: role === 'proxy'
					? [{ binding: 'APP', service: plan.trustedName }, { binding: 'IAM', service: plan.iamService }]
					: [{ binding: 'GENERATED', service: plan.generatedName }, { binding: 'IAM', service: plan.iamService }, {
						binding: 'IAM_DATA_AUTHORITY',
						service: plan.iamService,
						entrypoint: 'IamDataAuthority',
					}, { binding: 'IAM_DATA_ENROLLMENT_INSPECTION', service: plan.iamService, entrypoint: 'IamDataAuthorityInspection' }],
			}
		}
		const approval = parseNativeRuntimeRolloutApproval({
			reference: plan.request.reference,
			operation: plan.request.reference,
			appId: plan.appId,
			environment: plan.environment,
			revision: plan.request.revisionId,
			sourceDigest: plan.sourceDigest,
			compilationDigest: plan.request.compilationDigest,
			expectedProxyVersion: plan.expectedProxyVersion,
			checkedArtifact: plan.checkedArtifact,
			bootstrap: module('bootstrap'),
			trusted: worker('trusted'),
			generated: worker('generated'),
			proxy: worker('proxy'),
			migrations: plan.migrations,
			secretNames: plan.secretNames,
			registration: {
				revision: plan.request.revisionId,
				logicalDatasetId: plan.datasetId,
				datasetName: plan.databaseName,
				actionModelDigest: plan.modelDigest,
				bootstrapDigest: module('bootstrap').digest,
				trustedDigest: module('trusted').digest,
				generatedDigest: module('generated').digest,
				iamGeneration: plan.iamGeneration,
			},
		})
		const json = JSON.stringify(approval)
		await options.database.prepare(`UPDATE execution_cloudflare_worker_approvals SET approval_json = ?
			WHERE reference = ? AND request_json = ? AND withdrawn = 0 AND (approval_json IS NULL OR approval_json = ?)`)
			.bind(json, plan.request.reference, JSON.stringify(plan), json).run()
		const stored = await row(plan.request.reference)
		if (stored?.stored.approval_json !== json || stored.stored.withdrawn) throw refused()
		return approval
	}
	async function inspect(reference: string, signal: AbortSignal): Promise<HostedCloudflareArtifactInspection> {
		signal.throwIfAborted()
		const existing = await row(reference)
		if (!existing) return { state: 'not-found', approval: null }
		if (existing.stored.withdrawn) return { state: 'withdrawn', approval: null }
		const build = await options.build.inspect(reference, signal)
		if (build.state !== 'ready') return { state: build.state, approval: null }
		const approval = await finish(existing.plan, build.result)
		if (existing.stored.approval_json !== null && !same(JSON.parse(existing.stored.approval_json), approval)) throw refused()
		return { state: 'ready', approval }
	}
	async function prepare(
		input: HostedPreviewInput,
		connected: ConnectedRevisionReceipt,
		kind: 'preview' | 'published',
		published: ArtifactPlan['published'],
	) {
		input.signal.throwIfAborted()
		connected = connectedRevisionReceiptSchema.parse(connected)
		const { identity } = input
		if (kind === 'preview') {
			const admitted = await options.readPreviewAdmission(identity.operationId, input.signal)
			if (
				admitted.kind !== 'preview' || !['admitted', 'unknown', 'completed'].includes(admitted.status)
				|| admitted.projectId !== identity.projectId || admitted.revisionId !== identity.revisionId || admitted.revisionDigest !== identity.revisionDigest
				|| admitted.request === null || !same(JSON.parse(admitted.request), identity)
			) throw refused()
		}
		const registration = await options.compiler.registration(identity.projectId, identity.revisionId)
		const deployment = registration.deployment
		if (deployment.provider !== 'cloudflare' || deployment.mode !== 'full' || !same(registration.binding, input.binding)) throw refused()
		const evidence = await options.compiler.compileEvidence({
			sourceBindingId: registration.binding.sourceBindingId,
			source: registration.source,
			registration: registration.registration,
			revisionId: identity.revisionId,
			revisionDigest: identity.revisionDigest,
			modelFiles: input.compilation.revision.files,
			signal: input.signal,
		})
		const modelDigest = await deliveryModelRevisionSha256(evidence.revision.files)
		if (
			!same(evidence, input.compilation) || await nativeDigest(JSON.stringify(evidence.compiledFiles)) !== identity.compilationDigest
			|| connected.compilation.input.bindingId !== input.binding.id || connected.compilation.input.revisionId !== identity.revisionId
			|| connected.compilation.input.revisionDigest !== identity.revisionDigest || connected.compilation.input.datasetId !== identity.datasetId
			|| connected.compilation.modelFilesSha256 !== modelDigest
			|| connected.compilation.bundle.sha256 !== await deliveryTrustedSourceBundleSha256(connected.compilation.bundle)
			|| !same(connected.compilation.bundle.compiledFiles, evidence.compiledFiles) || !same(connected.compilation.bundle.modelPaths, evidence.modelPaths)
			|| identity.datasetId !== await deterministicDataset(identity.projectId, identity.revisionId)
		) throw refused()
		const definition = evidence.revision.definition
		if (!definition || await nativeDigest(nativeCanonical(definition)) !== connected.compilation.input.modelDigest) throw refused()
		const placementFile = evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!placementFile) throw refused()
		const placement = z.object({ authorityInspection: z.unknown() }).parse(JSON.parse(placementFile.content))
		const inspectionInput = parseInspectDataAuthorityEnrollmentInput(placement.authorityInspection)
		if (!inspectionInput) throw refused()
		const target = inspectionInput.target
		const enrolledTarget = connected.iam.targets.find(entry =>
			same(entry.target, target) && entry.dataRegistrationId === inspectionInput.dataRegistrationId
			&& same(entry.publishedSource, inspectionInput.publishedSource)
		)
		const route = deployment.routes.find(route => route.method === 'GET' && route.actionId === target.actionId)
		const action = definition.actions.find(action => action.id === target.actionId && action.mode === 'read' && action.input.length === 0)
		const entityAccess = action?.access.find(access => access.operations.includes('read'))
		if (!route || !enrolledTarget || !action || !entityAccess) throw refused()
		const health = {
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
		}
		const inspected = parseInspectDataAuthorityEnrollmentResult({
			ok: true,
			enrollment: await options.resolveProbeEnrollment(inspectionInput, input.signal),
		})
		if (!inspected?.ok) throw refused()
		const enrollment = inspected.enrollment
		if (
			enrollment.registrationId !== inspectionInput.dataRegistrationId || enrollment.appId !== target.appId || enrollment.env !== target.environment
			|| enrollment.datasetId !== identity.datasetId || enrollment.revisionId !== identity.revisionId || enrollment.actionId !== target.actionId
			|| enrollment.constraintsDigest !== target.constraintsDigest || enrollment.actionModelDigest !== connected.compilation.input.modelDigest
			|| !same(enrollment.publishedSource, inspectionInput.publishedSource) || !same(enrollment.source, inspectionInput.source)
		) throw refused()
		const check = await options.store.checkedJob(identity.projectId, identity.revisionId)
		if (!check.artifact || check.status !== 'passed') throw refused()
		const artifact = await options.store.artifact(check.artifact)
		const attempts = await options.store.executionAttempts(check.id)
		const attempt = attempts.find(attempt =>
			attempt.stopped && attempt.artifactId === artifact.id && attempt.handle?.provider === 'cloudflare-execution'
		)
		if (!attempt?.handle || artifact.executionProvider !== 'cloudflare-execution' || artifact.format !== 'bun-server-js-v1') throw refused()
		const checkReference = z.object({ reference: uuidSchema }).strict().parse(attempt.handle.payload).reference
		const checkInput = await options.build.checkedSource(checkReference, input.signal)
		if (
			await deliveryModelRevisionSha256(checkInput.files) !== modelDigest || artifact.revisionDigest !== identity.revisionDigest
			|| checkInput.recipeDigest !== artifact.recipeDigest || checkInput.recipe.image !== BASE_BUN_IMAGE
		) throw refused()
		const checkedBytes = await options.store.readArtifact(options.checkedArtifacts, artifact.id)
		const checkedSource = new TextDecoder('utf-8', { fatal: true }).decode(checkedBytes)
		if (await nativeDigest(checkedSource) !== artifact.digest) throw refused()
		const checkedPin = await pinText(identity.operationId, 'checked-source', checkedSource)
		const configuration: TrustedRuntimeConfiguration = {
			mode: 'full',
			binding: {
				projectId: identity.projectId,
				appId: registration.binding.application.appId,
				environment: registration.binding.application.environment,
				datasetId: identity.datasetId,
				revisionId: identity.revisionId,
				generation: identity.revisionDigest,
				executionFence: 1,
				constraintsDigest: input.binding.dataConstraintsDigest,
			},
			definition,
			operatorPolicy: deployment.operatorPolicy,
			routes: deployment.routes,
			issuer: deployment.iamIssuer,
			audience: deployment.iamAudience,
			allowedOrigins: [`https://${deployment.publicHost}`],
			dataEndpoint: `https://${deployment.publicHost}/data`,
			generatedOrigin: 'https://generated.invalid',
			privateCandidateHost: null,
			candidatePlacement: null,
			dataIamRegistrationId: deployment.iamRegistrationId,
			integrationPlans: registration.integrations ?? [],
		}
		for (const file of trustedRuntimeFiles(configuration, 'cloudflare')) {
			if (!evidence.compiledFiles.some(compiled => compiled.path === file.path && compiled.content === file.content)) throw refused()
		}
		const suffix = identity.operationId.replaceAll('-', '')
		const appId = registration.binding.application.appId
		const migration = evidence.compiledFiles.find(file => file.path === '.fabrika/trusted/migrations/0001_fresh_preview.sql')
		if (!migration) throw refused()
		const request = workerBuildRequestSchema.parse({
			reference: identity.operationId,
			projectId: identity.projectId,
			revisionId: identity.revisionId,
			revisionDigest: identity.revisionDigest,
			compilationDigest: identity.compilationDigest,
			compilerReceiptDigest: await nativeDigest(nativeCanonical(connected)),
			checkReference,
			checkInput,
			configuration: z.json().parse(JSON.parse(JSON.stringify(configuration))),
			probe: z.json().parse(JSON.parse(JSON.stringify({ inspectionInput, enrollment, health }))),
		})
		const previous = await row(identity.operationId)
		const plan = planSchema.parse({
			kind,
			request,
			sourceDigest: published ? await nativeDigest(nativeCanonical(published)) : identity.revisionDigest,
			appId,
			environment: registration.binding.application.environment,
			trustedName: `${appId}-t-${suffix}`,
			generatedName: `${appId}-g-${suffix}`,
			proxyName: `${appId}-proxy`,
			databaseName: `${appId}-d-${suffix}`,
			iamService: deployment.iamWorker,
			iamGeneration: enrollment.iamGeneration,
			expectedProxyVersion: previous?.plan.expectedProxyVersion ?? await options.expectedProxyVersion(input.binding, input.signal),
			datasetId: identity.datasetId,
			modelDigest: connected.compilation.input.modelDigest,
			checkedArtifact: { ...checkedPin, executionReference: checkReference, recipeDigest: artifact.recipeDigest, format: 'bun-server-js-v1' },
			migrations: [await pinText(identity.operationId, 'migration', migration.content)],
			secretNames: [
				'FABRIKA_DATA_IAM_KEY',
				'FABRIKA_CURSOR_KEY',
				'FABRIKA_DATA_INSPECTION_ID',
				'FABRIKA_DATA_INSPECTION_KEY',
				'FABRIKA_PROBE_SOURCE_KEY',
				...new Set((registration.integrations ?? []).flatMap(plan => plan.headerBindings.map(binding => binding.secretName))),
			],
			proxyVariables: {
				FABRIKA_IAM_ISSUER: deployment.iamIssuer,
				FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
					apps: [{
						id: appId,
						hosts: [deployment.publicHost],
						scheme: 'https',
						upstream: 'APP',
						gates: { rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
					}],
				}),
			},
			published,
		})
		await reserve(plan)
		const result = await options.build.prepare(request, input.signal)
		if (result.state !== 'ready') throw refused()
		return finish(plan, result.result)
	}
	return {
		prepareApproval: (input, connected) => prepare(input, connected, 'preview', null),
		async preparePublishedApproval({ runId, signal }) {
			const evidence = parseHostedPublishedDeploymentEvidence(await options.resolvePublishedDeployment(uuidSchema.parse(runId), signal))
			const publication = parseDeliveryPublishedRevision(evidence.publication)
			const subject = parseDeliveryAutomationSubject(evidence.subject)
			const observation = parseDeliverySourceObservation(evidence.observation)
			const connected = evidence.connected
			if (
				evidence.runId !== runId || subject.kind !== 'deploy' || observation.pullRequest === null
				|| observation.pullRequest.mergeCommitSha !== subject.expectedCommitSha || observation.currentBaseCommitSha !== subject.expectedCommitSha
				|| !same(subject.pullRequest, observation.pullRequest) || !same(subject.revision, publication.revision)
				|| publication.revision.revisionId !== connected.compilation.input.revisionId
				|| publication.trustedConfigSha256 !== connected.compilation.bundle.sha256
				|| !same(publication.revision.source, connected.compilation.bundle.source)
				|| !same(publication.revision.registration, connected.compilation.bundle.registration)
				|| publication.revision.commitSha !== observation.headCommitSha || publication.parentCommitSha !== observation.baseCommitSha
				|| !same(observation.source, connected.compilation.bundle.source) || !same(observation.registration, connected.compilation.bundle.registration)
			) throw refused()
			const revision = await options.store.revision(connected.compilation.input.revisionId)
			const registration = await options.compiler.registration(revision.projectId, revision.id)
			const compilation = await options.compiler.compileEvidence({
				sourceBindingId: registration.binding.sourceBindingId,
				source: registration.source,
				registration: registration.registration,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				modelFiles: revision.files,
				signal,
			})
			const expected = [...revision.files, ...compilation.compiledFiles]
			if (
				new Set(evidence.mergedFiles.map(file => file.path)).size !== evidence.mergedFiles.length
				|| expected.some(file => !evidence.mergedFiles.some(merged => merged.path === file.path && merged.content === file.content))
			) throw refused()
			const source = publicationPinSchema.parse({
				runId,
				publicationId: publication.publicationId,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				commitSha: subject.expectedCommitSha,
				binding: observation.source,
				modelDigest: connected.compilation.modelFilesSha256,
				trustedSourceBundleSha256: connected.compilation.bundle.sha256,
			})
			const approval = await prepare(
				{
					identity: {
						operationId: runId,
						projectId: revision.projectId,
						revisionId: revision.id,
						revisionDigest: revision.digest,
						datasetId: connected.compilation.input.datasetId,
						compilationDigest: await nativeDigest(JSON.stringify(compilation.compiledFiles)),
					},
					binding: registration.binding,
					compilation,
					signal,
				},
				connected,
				'published',
				source,
			)
			return { kind: 'published', approval, source }
		},
		async loadPublished(reference, signal): Promise<HostedPublishedArtifactReceipt> {
			const result = await inspect(reference, signal)
			const existing = await row(reference)
			if (result.state !== 'ready' || existing?.plan.kind !== 'published' || existing.plan.published === null) throw refused()
			return { kind: 'published', approval: result.approval, source: existing.plan.published }
		},
		async load(reference, signal) {
			const result = await inspect(reference, signal)
			if (result.state !== 'ready') throw refused()
			return result.approval
		},
		inspect,
		async withdraw(reference, signal) {
			signal.throwIfAborted()
			await options.database.prepare('UPDATE execution_cloudflare_worker_approvals SET withdrawn = 1 WHERE reference = ?').bind(
				uuidSchema.parse(reference),
			).run()
		},
	}
}
