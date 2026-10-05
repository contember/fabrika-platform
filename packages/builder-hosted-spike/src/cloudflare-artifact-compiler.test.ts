import { uuidv7 } from '@fabrika/auth-core'
import { canonicalJson } from '@fabrika/data-core'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { deliveryModelRevisionSha256, deliveryTrustedSourceBundleSha256 } from '../../control-contract/src/index'
import { connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import { WorkerArtifactCustody } from '../../provider-execution-cloudflare/src/artifact-custody'
import {
	type PrivateWorkerBuildClient,
	workerBuildDigest,
	workerBuildReceiptSchema,
	workerBuildRequestSchema,
	workerBuildResultSchema,
} from '../../provider-execution-cloudflare/src/artifact-protocol'
import { artifactBuildFixture, dockerBuildFixture } from '../../provider-execution-cloudflare/tests/artifact-broker.local.test'
import { access, fixture as providerFixture } from '../../provider-execution-cloudflare/tests/harness'
import { parseProxyManifestJson } from '../../proxy-contract/src/index'
import { sourceRevisionCompilerArtifacts } from '../../source-zerops/src/revision-binding'
import { createHostedCloudflareArtifactCompiler, parseHostedPublishedDeploymentEvidence } from './cloudflare-artifact-compiler'
import { BuilderExecutionRuntime } from './execution-coordinator'
import type { HostedPublishedDeploymentEvidence } from './hosted-cloudflare-artifacts'
import { HostedTrustedCompiler } from './hosted-compiler'
import type { HostedOperation, HostedPreviewInput } from './hosted-lifecycle-contracts'
import { createHostedPublishedDeploymentHttpResolver } from './hosted-zerops-published-transport'
import { sha256 } from './persistence/contracts'
import { MemoryBlobs } from './persistence/test-harness'
import type { TrustedCompilerRegistration } from './trusted-compiler'
import { trustedCompilerFixture } from './trusted-compiler.test'

async function fixture() {
	const h = await trustedCompilerFixture()
	const environment = z.object({ FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).parse(process.env)
	const image = environment.FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE
	const catalog = image ? workerBuildReceiptSchema.parse(JSON.parse((await dockerBuildFixture(await artifactBuildFixture())).body)) : null
	const provider = await providerFixture(
		undefined,
		catalog && image
			? {
				brokerImage: `example/check-broker@${image}`,
				brokerSourceDigest: catalog.brokerSourceDigest,
				catalogDigest: catalog.catalogDigest,
			}
			: undefined,
	)
	const action = h.definition.actions[0]
	if (!action) throw new Error('Missing fixture action')
	const binding = {
		...h.registration.binding,
		id: uuidv7(),
		sourceBindingId: uuidv7(),
		application: { appId: 'artifactfixture', environment: 'preview' },
		dataRegistrationId: h.registration.deployment.iamRegistrationId,
		executionTarget: provider.first.encodeTarget({ operatorPresetReference: provider.config.operatorPresetReference }),
	}
	const project = await h.store.createBoundProject(
		{
			bindingId: binding.id,
			name: 'Native artifact fixture',
			brief: 'Artifact custody',
			plan: h.revision.plan,
			definition: h.definition,
			idempotencyKey: uuidv7(),
		},
		binding,
		'employee',
		h.revision.files,
	)
	const revision = await h.store.revision(project.currentRevision)
	const registration = {
		...h.registration,
		projectId: project.id,
		binding,
		registration: { ...h.registration.registration, appId: binding.application.appId },
		deployment: { ...h.registration.deployment, mode: 'full', routes: [{ path: '/', method: 'GET', actionId: action.id }] },
	} satisfies TrustedCompilerRegistration
	const { projectId: _projectId, ...hostedRegistration } = registration
	const compiler = new HostedTrustedCompiler({ store: h.store, organizationId: binding.organizationId, registrations: [hostedRegistration] })
	const registered = await compiler.registration(project.id, revision.id)
	const compilation = await compiler.compileEvidence({
		sourceBindingId: binding.sourceBindingId,
		source: registered.source,
		registration: registered.registration,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		modelFiles: revision.files,
		signal: access().signal,
	})
	const placement = JSON.parse(compilation.compiledFiles.find(file => file.path === '.fabrika/placement.json')?.content ?? '{}')
	const datasetId: string = placement.datasetId
	const modelDigest = sha256(canonicalJson(h.definition))
	const input: HostedPreviewInput = {
		binding,
		compilation,
		signal: access().signal,
		identity: {
			operationId: uuidv7(),
			projectId: project.id,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			compilationDigest: sha256(JSON.stringify(compilation.compiledFiles)),
			datasetId,
		},
	}
	const bundleDraft = {
		version: 1,
		bundleId: revision.id,
		source: registered.source,
		registration: registered.registration,
		modelPaths: compilation.modelPaths,
		compiledFiles: compilation.compiledFiles,
		sha256: '0'.repeat(64),
	} satisfies Parameters<typeof deliveryTrustedSourceBundleSha256>[0]
	const bundle = { ...bundleDraft, sha256: await deliveryTrustedSourceBundleSha256(bundleDraft) }
	const receiptId = uuidv7()
	const fileDigest = await deliveryModelRevisionSha256(revision.files)
	const inspection = placement.authorityInspection
	const connected = connectedRevisionReceiptSchema.parse({
		compilation: {
			input: { bindingId: binding.id, revisionId: revision.id, revisionDigest: revision.digest, datasetId, modelDigest, revision: compilation.revision },
			sourceBindingId: binding.sourceBindingId,
			configurationSha256: 'a'.repeat(64),
			modelFilesSha256: fileDigest,
			bundle,
		},
		iam: {
			version: 1,
			receiptId,
			bindingId: binding.id,
			sourceBindingId: binding.sourceBindingId,
			dataRegistrationId: binding.dataRegistrationId,
			provisioningRegistrationId: 'provisioner',
			configurationSha256: 'a'.repeat(64),
			registration: registered.registration,
			source: registered.source,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			datasetId,
			modelDigest,
			constraintsDigest: binding.dataConstraintsDigest,
			targets: [{
				requestId: `control-revision:${receiptId}:${action.id}`,
				dataRegistrationId: binding.dataRegistrationId,
				publishedSource: inspection.publishedSource,
				target: inspection.target,
				permissions: [{ action: action.permission, scope: null }],
				metadata: { actionModelDigest: modelDigest },
			}],
		},
		source: {
			version: 1,
			sourceBindingId: binding.sourceBindingId,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			modelDigest: fileDigest,
			modelPaths: compilation.modelPaths,
			compiledFilesSha256: sourceRevisionCompilerArtifacts(bundle).compiledFilesSha256,
			trustedSourceBundleSha256: bundle.sha256,
			source: registered.source,
			registration: registered.registration,
			ceilingSha256: 'b'.repeat(64),
		},
	})
	const blobs = new MemoryBlobs()
	const runtime = new BuilderExecutionRuntime({
		store: h.store,
		blobs,
		execution: provider.first.runtime,
		installationId: provider.config.installationId,
		target: binding.executionTarget,
	})
	const check = await runtime.check(revision, 'employee', uuidv7())
	await runtime.execute({ operationId: check.id })
	expect((await h.store.checkedJob(project.id, revision.id)).status).toBe('passed')
	const custody = new WorkerArtifactCustody(provider.db, provider.config)
	let sends = 0, pending = false
	const build: PrivateWorkerBuildClient = {
		checkedSource: (reference) => custody.checkedSource(reference),
		inspect: reference => custody.inspect(reference),
		async prepare(request) {
			const { row, admitted } = await custody.reserve(request)
			if (admitted && row.owner_token && !pending) {
				sends++
				const emitted = image ? workerBuildReceiptSchema.parse(JSON.parse((await dockerBuildFixture(request)).body)) : null
				const modules = await Promise.all(
					custody.outputs(request).map(async output => {
						const source = emitted
							? emitted.modules.find(module => module.role === output.role)?.source
							: `export default { fetch() { return new Response('${output.role}') } }`
						if (!source) throw new Error('Missing actual emitted Worker module')
						await provider.artifacts.put(output.key, source)
						return { ...output, digest: sha256(source) }
					}),
				)
				await custody.persist(
					request.reference,
					row.owner_token,
					workerBuildResultSchema.parse({
						reference: request.reference,
						requestDigest: emitted?.requestDigest ?? await workerBuildDigest(request),
						brokerSourceDigest: emitted?.brokerSourceDigest ?? provider.config.brokerSourceDigest,
						catalogDigest: emitted?.catalogDigest ?? provider.config.catalogDigest,
						bunVersion: '1.3.14',
						modules,
					}),
					provider.artifacts,
				)
			}
			return custody.inspect(request.reference)
		},
	}
	const admitted: HostedOperation = {
		id: input.identity.operationId,
		projectId: project.id,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		actor: 'employee',
		kind: 'preview',
		status: 'admitted',
		inputHash: 'a'.repeat(64),
		expectedVersion: 0,
		request: JSON.stringify(input.identity),
		result: null,
		createdAt: new Date().toISOString(),
		finishedAt: null,
	}
	let published: HostedPublishedDeploymentEvidence | null = null
	const artifacts = createHostedCloudflareArtifactCompiler({
		store: h.store,
		compiler,
		database: provider.db,
		artifacts: provider.artifacts,
		checkedArtifacts: blobs,
		build,
		pins: { brokerSourceDigest: provider.config.brokerSourceDigest, catalogDigest: provider.config.catalogDigest ?? '' },
		expectedProxyVersion: async () => 'initial',
		readPreviewAdmission: async () => admitted,
		resolvePublishedDeployment: async () => {
			if (!published) throw new Error('No admitted Control run')
			return published
		},
		resolveProbeEnrollment: async request => ({
			registrationId: request.dataRegistrationId,
			appId: request.target.appId,
			env: request.target.environment,
			datasetId: request.target.datasetId,
			revisionId: request.target.revisionId,
			actionId: request.target.actionId,
			constraintsDigest: request.target.constraintsDigest,
			actionModelDigest: modelDigest,
			iamGeneration: 'd'.repeat(64),
			enrollmentKey: 'c'.repeat(64),
			enabled: true,
			publishedSource: request.publishedSource,
			source: request.source,
		}),
	})
	const publishedEvidence = (runId: string): HostedPublishedDeploymentEvidence => {
		const pr = { number: 1, baseCommitSha: 'a'.repeat(40), headCommitSha: 'b'.repeat(40), mergeCommitSha: 'c'.repeat(40) }
		const proposedRevision = {
			revisionId: revision.id,
			source: registered.source,
			registration: registered.registration,
			baseCommitSha: pr.baseCommitSha,
			commitSha: pr.headCommitSha,
		}
		return {
			runId,
			connected,
			publication: {
				operationId: uuidv7(),
				decisionId: uuidv7(),
				publicationId: uuidv7(),
				actor: { principalId: 'employee', actorId: 'employee', delegationId: 'fixture-delegation' },
				intentSha256: 'a'.repeat(64),
				trustedConfigSha256: bundle.sha256,
				parentCommitSha: pr.baseCommitSha,
				revision: proposedRevision,
			},
			subject: {
				kind: 'deploy',
				revision: proposedRevision,
				expectedCommitSha: pr.mergeCommitSha,
				trigger: 'manual',
				ref: registered.source.baseRef,
				pullRequest: pr,
			},
			observation: {
				source: registered.source,
				registration: registered.registration,
				observedAt: Math.floor(Date.now() / 1000),
				baseCommitSha: pr.baseCommitSha,
				currentBaseCommitSha: pr.mergeCommitSha,
				headCommitSha: pr.headCommitSha,
				requiredChecks: [],
				checks: [],
				pullRequest: pr,
				protection: { baseCommitSha: pr.baseCommitSha, headCommitSha: pr.headCommitSha, state: 'satisfied' },
			},
			mergedFiles: [...revision.files, ...compilation.compiledFiles],
		}
	}
	return {
		...h,
		provider,
		checkedBlobs: blobs,
		input,
		connected,
		artifacts,
		sends: () => sends,
		pending: () => {
			pending = true
		},
		publishedEvidence,
		setPublished: (evidence: HostedPublishedDeploymentEvidence) => {
			published = evidence
		},
		close: () => {
			h.sqlite.close()
			provider.database.close()
		},
	}
}

test('callable factory binds actual successful CHECK and compiler receipt to immutable native references', async () => {
	const h = await fixture()
	try {
		const approval = await h.artifacts.prepareApproval(h.input, h.connected)
		const suffix = h.input.identity.operationId.replaceAll('-', '')
		expect(approval.operation).toBe(h.input.identity.operationId)
		expect(approval.reference).toBe(approval.operation)
		expect(approval.revision).toBe(h.input.identity.revisionId)
		expect(approval.trusted.name).toBe(`artifactfixture-t-${suffix}`)
		expect(approval.generated.name).toBe(`artifactfixture-g-${suffix}`)
		expect(approval.trusted.databaseName).toBe(`artifactfixture-d-${suffix}`)
		expect(approval.proxy.name).toBe('artifactfixture-proxy')
		const { FABRIKA_PROXY_MANIFEST_JSON: proxyManifest } = approval.proxy.variables
		if (!proxyManifest) throw new Error('Missing proxy manifest')
		const manifest = parseProxyManifestJson(proxyManifest)
		if (!manifest) throw new Error('Invalid proxy manifest')
		expect(manifest.apps[0]?.gates.rules).toEqual([{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }])
		expect(approval.registration.logicalDatasetId).toBe(h.input.identity.datasetId)
		expect(approval.registration.iamGeneration).toBe('d'.repeat(64))
		expect(approval.trusted.databaseIdBinding).toBe('FABRIKA_DATABASE_ID')
		if (h.registration.deployment.provider !== 'cloudflare') throw new Error('Native fixture requires Cloudflare deployment')
		expect(approval.trusted.services).toContainEqual({
			binding: 'IAM_DATA_ENROLLMENT_INSPECTION',
			service: h.registration.deployment.iamWorker,
			entrypoint: 'IamDataAuthorityInspection',
		})
		expect(
			approval.trusted.services.some(service => service.binding === 'IAM_DATA_INSPECTION' || service.entrypoint === 'IamDataAuthorityProvisioning'),
		)
			.toBe(false)
		expect(approval.generated.variables).toEqual({})
		expect(approval.generated.services).toEqual([{ binding: 'DATA', service: approval.trusted.name, entrypoint: 'Data' }])
		expect(approval.secretNames).toContain('FABRIKA_DATA_INSPECTION_KEY')
		expect(await h.artifacts.load(approval.reference, h.input.signal)).toEqual(approval)
		expect(await h.artifacts.prepareApproval(h.input, h.connected)).toEqual(approval)
		expect(h.sends()).toBe(1)
		await expect(h.artifacts.loadPublished(approval.reference, h.input.signal)).rejects.toThrow()
		await h.artifacts.withdraw(approval.reference, h.input.signal)
		expect((await h.artifacts.inspect(approval.reference, h.input.signal)).state).toBe('withdrawn')
		await expect(h.artifacts.load(approval.reference, h.input.signal)).rejects.toThrow()
	} finally {
		h.close()
	}
})

test('factory verifies original CHECK blob bytes before native artifact dispatch', async () => {
	const h = await fixture()
	try {
		const check = await h.store.checkedJob(h.input.identity.projectId, h.input.identity.revisionId)
		if (!check.artifact) throw new Error('Missing completed CHECK witness')
		const artifact = await h.store.artifact(check.artifact)
		await h.checkedBlobs.put(artifact.key, 'changed checked executable')
		await expect(h.artifacts.prepareApproval(h.input, h.connected)).rejects.toThrow()
		expect(h.sends()).toBe(0)
	} finally {
		h.close()
	}
})

test('private Control HTTP evidence client sends only run identity and refuses changed runs and duplicate file paths', async () => {
	const h = await fixture()
	try {
		const runId = uuidv7()
		let evidence: unknown = h.publishedEvidence(runId)
		let sends = 0
		const resolve = createHostedPublishedDeploymentHttpResolver({
			origin: 'http://control',
			key: 'private-control-evidence-reader-32-bytes',
			fetch: async (input, init) => {
				sends++
				expect(String(input)).toBe('http://control/private/published-deployments/resolve')
				expect(JSON.parse(String(init?.body))).toEqual({ runId })
				expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-control-evidence-reader-32-bytes')
				return Response.json({ result: evidence })
			},
		})
		expect((await resolve(runId, h.input.signal)).runId).toBe(runId)
		evidence = h.publishedEvidence(uuidv7())
		await expect(resolve(runId, h.input.signal)).rejects.toThrow('run changed')
		const valid = h.publishedEvidence(runId)
		evidence = { ...valid, mergedFiles: [...valid.mergedFiles, ...valid.mergedFiles] }
		await expect(resolve(runId, h.input.signal)).rejects.toThrow()
		expect(sends).toBe(3)
	} finally {
		h.close()
	}
})

test('unknown native build cannot issue approval or blindly re-admit another send', async () => {
	const h = await fixture()
	try {
		h.pending()
		await expect(h.artifacts.prepareApproval(h.input, h.connected)).rejects.toThrow()
		expect((await h.artifacts.inspect(h.input.identity.operationId, h.input.signal)).state).toBe('unknown')
		await expect(h.artifacts.prepareApproval(h.input, h.connected)).rejects.toThrow()
		expect(h.sends()).toBe(0)
	} finally {
		h.close()
	}
})

test('published evidence parser rejects nullable Git bytes and incomplete connected receipts', () => {
	expect(() => parseHostedPublishedDeploymentEvidence({ runId: uuidv7(), connected: {}, mergedFiles: [{ path: 'src/app.ts', content: null }] }))
		.toThrow()
})

test('published approval uses only authoritative merged evidence and cannot load preview custody', async () => {
	const h = await fixture()
	try {
		const runId = uuidv7()
		const evidence = h.publishedEvidence(runId)
		h.setPublished({ ...evidence, observation: { ...evidence.observation, currentBaseCommitSha: 'e'.repeat(40) } })
		await expect(h.artifacts.preparePublishedApproval({ runId, signal: h.input.signal })).rejects.toThrow()
		h.setPublished({
			...evidence,
			mergedFiles: evidence.mergedFiles.map(file => file.path === 'src/app.ts' ? { ...file, content: 'tampered merge' } : file),
		})
		await expect(h.artifacts.preparePublishedApproval({ runId, signal: h.input.signal })).rejects.toThrow()
		h.setPublished(evidence)
		const published = await h.artifacts.preparePublishedApproval({ runId, signal: h.input.signal })
		expect(published.source.commitSha).toBe(evidence.subject.expectedCommitSha)
		expect(published.approval.reference).toBe(runId)
		expect(published.approval.sourceDigest).not.toBe(h.input.identity.revisionDigest)
		expect(await h.artifacts.loadPublished(runId, h.input.signal)).toEqual(published)
		expect(h.sends()).toBe(1)
	} finally {
		h.close()
	}
})

test('preview and publication of the same real revision keep separate operation names, custody and immutable retries', async () => {
	const h = await fixture()
	try {
		const preview = await h.artifacts.prepareApproval(h.input, h.connected)
		const runId = uuidv7()
		const evidence = h.publishedEvidence(runId)
		h.setPublished(evidence)
		const published = await h.artifacts.preparePublishedApproval({ runId, signal: h.input.signal })
		const approval = published.approval
		expect(approval.reference).toBe(runId)
		expect(approval.operation).toBe(runId)
		expect(approval.revision).toBe(preview.revision)
		expect(approval.registration.revision).toBe(preview.registration.revision)
		expect(approval.registration.logicalDatasetId).toBe(preview.registration.logicalDatasetId)
		expect(approval.registration.actionModelDigest).toBe(preview.registration.actionModelDigest)
		expect(approval.registration.iamGeneration).toBe(preview.registration.iamGeneration)
		expect(approval.trusted.name).toBe(`artifactfixture-t-${runId.replaceAll('-', '')}`)
		expect(approval.generated.name).toBe(`artifactfixture-g-${runId.replaceAll('-', '')}`)
		expect(approval.trusted.databaseName).toBe(`artifactfixture-d-${runId.replaceAll('-', '')}`)
		expect(approval.trusted.name).not.toBe(preview.trusted.name)
		expect(approval.generated.name).not.toBe(preview.generated.name)
		expect(approval.registration.datasetName).not.toBe(preview.registration.datasetName)
		expect(approval.proxy.name).toBe(preview.proxy.name)
		expect(approval.proxy.variables).toEqual(preview.proxy.variables)
		expect(await h.artifacts.preparePublishedApproval({ runId, signal: h.input.signal })).toEqual(published)
		expect(await h.artifacts.prepareApproval(h.input, h.connected)).toEqual(preview)
		expect(await h.artifacts.loadPublished(runId, h.input.signal)).toEqual(published)
		expect(await h.artifacts.load(preview.reference, h.input.signal)).toEqual(preview)
		await expect(h.artifacts.loadPublished(preview.reference, h.input.signal)).rejects.toThrow()
		const row = z.object({ request_json: z.string() }).parse(
			await h.provider.db.prepare(
				'SELECT request_json FROM execution_cloudflare_worker_approvals WHERE reference = ?',
			).bind(runId).first(),
		)
		const plan = z.object({ request: workerBuildRequestSchema }).parse(JSON.parse(row.request_json))
		expect(plan.request.reference).toBe(approval.operation)
		expect(plan.request.revisionId).toBe(preview.revision)
		expect(workerBuildRequestSchema.safeParse({ ...plan.request, operation: uuidv7() }).success).toBe(false)
		expect(workerBuildRequestSchema.safeParse({ ...plan.request, probe: { ...plan.request.probe, operationId: uuidv7() } }).success).toBe(false)
		expect(h.sends()).toBe(2)
	} finally {
		h.close()
	}
})
