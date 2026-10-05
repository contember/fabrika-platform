import { PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { canonicalJson } from '@fabrika/data-core'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
	deliveryTrustedSourceBundleSha256,
	parseDeliveryAutomationSubject,
	parseDeliveryDecision,
	parseDeliveryPublication,
	parseDeliveryPublishedRevision,
	parseDeliverySourceMutationResult,
	parseDeliverySourceObservation,
	parseDeliveryTrustedSourceBundle,
} from '../../control-contract/src/index'
import { initializeControlRuntimeAllocationFixture } from '../../control/src/__tests__/helpers/runtime-allocation'
import { connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import { deriveRevisionEnrollmentReceipt, revisionEnrollmentInputSchema } from '../../control/src/revision-provisioning'
import type { ZeropsRuntimeAllocationReceipt } from '../../provider-zerops/src/runtime-placement'
import { zeropsRuntimeAllocationSha256 } from '../../provider-zerops/src/runtime-placement'
import { SqlSourceMutationStore } from '../../source-zerops/src/mutation-store'
import { createZeropsPreparedArtifactPort } from '../../source-zerops/src/prepared-artifact'
import { sourceRevisionCompilerArtifacts } from '../../source-zerops/src/revision-binding'
import { CHECKED_COMPILATION_PATH, createCheckedCompilationHttp } from './consumer/checked-compilation-http'
import { testAuth } from './consumer/test-harness'
import type { HostedPublishedDeploymentEvidence } from './hosted-cloudflare-artifacts'
import { HostedTrustedCompiler } from './hosted-compiler'
import { HostedBuilderLifecycle } from './hosted-lifecycle'
import type { HostedCandidate, HostedPreviewPort, HostedZeropsAllocationPort } from './hosted-lifecycle-contracts'
import { createHostedZeropsPublishedArtifacts } from './hosted-zerops-published-artifacts'
import { handleMcp } from './mcp'
import { sha256 } from './persistence/contracts'
import { HostedLifecycleStore } from './persistence/hosted-lifecycle'
import { SqlBuilderStore } from './persistence/repository'
import { MemoryBlobs } from './persistence/test-harness'
import { BuilderService } from './service'
import { lifecycleHarness } from './testing/hosted-lifecycle'

test('Zerops allocation is admitted before effects and recovered by inspection before readonly compilation and runtime admission', async () => {
	const h = await lifecycleHarness('staging')
	const allocationFixtures = new Map<string, Awaited<ReturnType<typeof initializeControlRuntimeAllocationFixture>>>()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		const original = await h.compiler.registration(projectId, revisionId)
		const { projectId: _projectId, ...template } = original
		const receipts = new Map<string, ZeropsRuntimeAllocationReceipt>()
		let allocations = 0
		let prepares = 0
		let reads = 0
		const compiler = new HostedTrustedCompiler({
			store: h.store,
			blobs: h.blobs,
			organizationId: h.binding.organizationId,
			registrations: [{
				...template,
				registration: { ...original.registration, provider: 'zerops' },
				source: { ...original.source, provider: 'zerops', connectionId: h.binding.repository.connectionId },
				deployment: {
					mode: 'full',
					provider: 'zerops',
					publicHost: original.deployment.publicHost,
					iamIssuer: original.deployment.iamIssuer,
					iamAudience: original.deployment.iamAudience,
					iamRegistrationId: original.deployment.iamRegistrationId,
					credentialRefs: original.deployment.credentialRefs,
					operatorPolicy: original.deployment.operatorPolicy,
					routes: original.deployment.routes,
					trustedProjectId: 'trustedproject'.padEnd(22, '0'),
					executionProjectId: 'executionproject'.padEnd(22, '0'),
					databaseCredentialRef: 'vault/database',
					proxyArtifactBinding: {
						namespaceId: `${h.binding.application.appId}-${h.binding.application.environment}`,
						projectId: 'trustedproject'.padEnd(22, '0'),
						proxyServiceId: 'proxyservice'.padEnd(22, '0'),
						proxyHostname: 'proxy',
					},
				},
			}],
			resolveZeropsAllocation: async (binding, revision, signal) => {
				reads++
				const custody = allocationFixtures.get(revision.id)
				if (!custody) throw new Error('Completed allocation missing')
				return custody.allocations.read({
					bindingId: binding.id,
					projectId: revision.projectId,
					revisionId: revision.id,
					revisionDigest: revision.digest,
				}, signal)
			},
			proxyArtifactBindings: {
				async resolveProxyArtifactBinding(input, signal) {
					const custody = allocationFixtures.get(input.revisionId)
					if (!custody) throw new Error('Reserved allocation missing')
					return custody.allocations.resolveProxyArtifactBinding(input, signal)
				},
			},
		})
		let candidate: HostedCandidate | null = null
		const preview: HostedPreviewPort = {
			async prepare(input) {
				prepares++
				const operation = await lifecycle.journal.get(input.identity.operationId)
				expect(operation.status).toBe('admitted')
				expect(z.object({ phase: z.string() }).parse(JSON.parse(operation.request ?? '{}')).phase).toBe('runtime')
				expect(input.binding.application.environment).toBe('staging')
				candidate = {
					...input.identity,
					reference: input.identity.operationId,
					runtime: 'trusted-generated-data-v1',
					url: 'https://candidate.example.com/',
				}
				return candidate
			},
			async inspect() {
				return { state: 'pending', candidate }
			},
			async stop() {},
			async forward() {
				throw new Error('Runtime not selected')
			},
		}
		const allocation: HostedZeropsAllocationPort = {
			async allocate(input) {
				allocations++
				const operation = await lifecycle.journal.get(input.identity.operationId)
				expect(operation.status).toBe('admitted')
				expect(z.object({ phase: z.string() }).parse(JSON.parse(operation.request ?? '{}')).phase).toBe('allocation')
				expect(reads).toBe(0)
				const custody = await initializeControlRuntimeAllocationFixture({
					binding: input.binding,
					revision: await h.store.revision(input.identity.revisionId),
					operationId: input.identity.operationId,
				})
				allocationFixtures.set(input.identity.revisionId, custody)
				receipts.set(input.identity.revisionId, custody.receipt)
				throw new Error('Lost allocation response')
			},
			async inspect(input): Promise<Awaited<ReturnType<HostedZeropsAllocationPort['inspect']>>> {
				const custody = allocationFixtures.get(input.identity.revisionId)
				if (!custody) return { state: 'unknown' }
				const observed = await custody.allocations.inspect(custody.input, input.signal)
				if (observed.state === 'completed' && 'receipt' in observed) return { state: 'completed', receipt: observed.receipt }
				return { state: 'unknown' }
			},
		}
		const lifecycle = new HostedBuilderLifecycle({ ...h.lifecycle.options, compiler, preview, zeropsAllocation: allocation })
		const lost = await lifecycle.preview(projectId, revisionId, 'employee', 'allocate-before-compile')
		expect(lost.status).toBe('unknown')
		expect(reads).toBe(0)
		expect(prepares).toBe(0)
		const restarted = new HostedBuilderLifecycle(lifecycle.options)
		await restarted.recoverPreviews(25)
		expect((await restarted.journal.get(lost.id)).status).toBe('admitted')
		expect(prepares).toBe(1)
		expect(reads).toBe(1)
		const admitted = await restarted.journal.get(lost.id)
		const identity = z.object({ identity: z.object({ compilationDigest: z.string() }) }).parse(JSON.parse(admitted.request ?? '{}')).identity
		const receipt = receipts.get(revisionId)
		if (!receipt) throw new Error('Completed allocation missing')
		const request = {
			operationId: lost.id,
			appId: h.binding.application.appId,
			env: h.binding.application.environment,
			revisionId,
			revisionDigest: admitted.revisionDigest,
			compilationDigest: identity.compilationDigest,
			allocationId: receipt.request.allocationId,
			allocationSha256: zeropsRuntimeAllocationSha256(receipt),
		}
		const custody = allocationFixtures.get(revisionId)
		if (!custody) throw new Error('Reserved allocation missing')
		const prepared = createZeropsPreparedArtifactPort({
			store: new SqlSourceMutationStore(custody.sourceDatabase),
			blobs: new MemoryBlobs(),
			resolveCheckedCompilation: (input, signal) => compiler.checkedZeropsCompilation(input, signal),
			resolveAllocationReceipt: (input, signal) => compiler.completedZeropsAllocation(input, signal),
			async openDatabase() {
				throw new Error('Preparation cannot open the runtime database')
			},
		})
		const pin = await prepared.prepare(request, new AbortController().signal)
		expect(pin.checkId).toBe((await h.store.checkedJob(projectId, revisionId)).id)
		expect(pin.sourceIdentity.kind).toBe('preview')
		expect(pin.sourceIdentity.compilationDigest).toBe(identity.compilationDigest)
		const repeatedCheck = await h.service.check(h.auth, projectId, revisionId, 'repeat-check-after-preparation')
		await h.runtime.execute({ operationId: repeatedCheck.id })
		expect((await h.store.checkedJob(projectId, revisionId)).id).toBe(repeatedCheck.id)
		expect((await compiler.checkedZeropsCompilation(request, new AbortController().signal)).check.checkId).toBe(repeatedCheck.id)
		expect((await compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).check.checkId).toBe(
			pin.checkId,
		)
		let privateReads = 0
		const checkedKey = 'private-source-checked-compilation-test-key-32-bytes'
		const checkedHttp = createCheckedCompilationHttp({
			key: checkedKey,
			load(input, signal) {
				privateReads++
				return compiler.checkedZeropsCompilation(input, signal)
			},
		})
		const readChecked = (input: unknown, key = checkedKey) =>
			checkedHttp.fetch(
				new Request(`http://builder.local${CHECKED_COMPILATION_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(input),
				}),
			)
		for (const checkId of ['', 'not-a-uuid', null, 123]) {
			expect((await readChecked({ ...request, checkId })).status).toBe(400)
		}
		expect((await readChecked({ ...request, checkId: pin.checkId, modelSelector: 'latest' })).status).toBe(400)
		expect((await readChecked({ ...request, checkId: pin.checkId }, 'foreign-private-key')).status).toBe(403)
		expect(privateReads).toBe(0)
		const privatePinned = await readChecked({ ...request, checkId: pin.checkId })
		expect(privatePinned.status).toBe(200)
		expect(z.object({ result: z.object({ check: z.object({ checkId: z.string() }) }) }).parse(await privatePinned.json()).result.check.checkId).toBe(
			pin.checkId,
		)
		expect(await prepared.prepare(request, new AbortController().signal)).toEqual(pin)
		const observed = await prepared.inspect(request, new AbortController().signal)
		expect(observed).toEqual({ state: 'completed', receipt: pin })
		const manifest = await prepared.resolveManifest(pin.sourceIdentity, request.allocationSha256, new AbortController().signal)
		expect(manifest.app.env).toBe('staging')
		expect(manifest.app.id).toBe(h.binding.application.appId)
		const data = await prepared.resolveDataRegistration(pin.sourceIdentity, request.allocationSha256, new AbortController().signal)
		expect(data.placement.runtimeRoles.revisionId).toBe(revisionId)
		expect(data.generation).toBe(admitted.revisionDigest)
		await expect(compiler.checkedZeropsCompilation({ ...request, compilationDigest: 'f'.repeat(64) }, new AbortController().signal)).rejects.toThrow(
			'identity changed',
		)
		await expect(compiler.completedZeropsAllocation({ ...request, env: 'preview' }, new AbortController().signal)).rejects.toThrow('identity changed')
		expect(allocations).toBe(1)
		await restarted.recoverPreviews(25)
		expect(allocations).toBe(1)
		expect(prepares).toBe(1)
		expect(await restarted.selection(projectId)).toBeNull()
		if (!candidate) throw new Error('Candidate missing')
		expect(await restarted.journal.select(admitted, candidate)).toBe(true)
		await verifyPublishedZeropsCustody(h, compiler, restarted, request, prepared, pin.sourceIdentity)
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: uuidv7() }, new AbortController().signal)).rejects.toThrow('exact revision')
		const originalRevision = await h.store.revision(revisionId)
		const changedRevision = await h.store.applyChanges(projectId, revisionId, [], originalRevision.plan, 'employee', originalRevision.definition)
		const foreignCheck = await h.service.check(h.auth, projectId, changedRevision.id, 'check-another-revision')
		await h.runtime.execute({ operationId: foreignCheck.id })
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: foreignCheck.id }, new AbortController().signal)).rejects.toThrow(
			'exact revision',
		)
		expect((await readChecked({ ...request, checkId: foreignCheck.id })).status).toBe(503)
		const { projectId: _revokedProjectId, ...capturedRegistration } = await compiler.registration(projectId, revisionId)
		const revokedCompiler = new HostedTrustedCompiler({
			store: h.store,
			organizationId: h.binding.organizationId,
			registrations: [{ ...capturedRegistration, allowedActors: ['another-actor'] }],
			blobs: h.blobs,
		})
		await expect(revokedCompiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow(
			'binding not found',
		)
		h.sqlite.run("UPDATE builder_operations SET status = 'failed' WHERE id = ?", [pin.checkId])
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow(
			'exact revision',
		)
		await expect(prepared.resolveBinding(pin.sourceIdentity, request.allocationSha256, new AbortController().signal)).rejects.toThrow('exact revision')
		h.sqlite.run("UPDATE builder_operations SET status = 'passed' WHERE id = ?", [pin.checkId])
		const checked = await h.store.operation(pin.checkId)
		if (!checked.artifactId) throw new Error('CHECK artifact missing')
		const artifact = await h.store.artifact(checked.artifactId)
		for (
			const changedArtifact of [
				{ ...artifact, recipeDigest: 'f'.repeat(64) },
				{ ...artifact, operationId: repeatedCheck.id },
				{ ...artifact, revisionId: changedRevision.id },
			]
		) {
			h.sqlite.run('UPDATE builder_artifacts SET document = ? WHERE id = ?', [JSON.stringify(changedArtifact), artifact.id])
			await expect(compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow()
			await expect(prepared.resolveBinding(pin.sourceIdentity, request.allocationSha256, new AbortController().signal)).rejects.toThrow()
		}
		h.sqlite.run('UPDATE builder_artifacts SET document = ? WHERE id = ?', [JSON.stringify(artifact), artifact.id])
		h.sqlite.run("UPDATE builder_artifacts SET state = 'deleting' WHERE id = ?", [artifact.id])
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow(
			'exact revision',
		)
		h.sqlite.run("UPDATE builder_artifacts SET state = 'available' WHERE id = ?", [artifact.id])
		const originalBlob = await h.store.readArtifact(h.blobs, artifact.id)
		await h.blobs.delete(artifact.key)
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow(
			'Artifact object missing',
		)
		await h.blobs.put(artifact.key, new Uint8Array(originalBlob).buffer)
		await h.blobs.put(artifact.key, 'corrupt CHECK output')
		await expect(compiler.checkedZeropsCompilation({ ...request, checkId: pin.checkId }, new AbortController().signal)).rejects.toThrow(
			'Artifact digest mismatch',
		)
		await expect(prepared.resolveBinding(pin.sourceIdentity, request.allocationSha256, new AbortController().signal)).rejects.toThrow(
			'Artifact digest mismatch',
		)
	} finally {
		await Promise.all([...allocationFixtures.values()].map(fixture => fixture.close()))
		await h.close()
	}
}, 60_000)

async function verifyPublishedZeropsCustody(
	h: Awaited<ReturnType<typeof lifecycleHarness>>,
	compiler: HostedTrustedCompiler,
	lifecycle: HostedBuilderLifecycle,
	request: Parameters<HostedTrustedCompiler['checkedZeropsCompilation']>[0],
	prepared: ReturnType<typeof createZeropsPreparedArtifactPort>,
	preparedSourceIdentity: Awaited<ReturnType<typeof prepared.prepare>>['sourceIdentity'],
) {
	h.sqlite.exec(readFileSync(`${import.meta.dir}/persistence/migrations/0005_hosted_published_artifacts.sql`, 'utf8'))
	const revision = await h.store.revision(request.revisionId)
	const configured = await compiler.registration(revision.projectId, revision.id)
	const captured = await prepared.inspect(request, new AbortController().signal)
	if (captured.state !== 'completed') throw new Error('Prepared custody missing')
	const checked = await compiler.checkedZeropsCompilation({ ...request, checkId: captured.receipt.checkId }, new AbortController().signal)
	const source = { ...configured.source, ref: `refs/heads/fabrika/${revision.id}` }
	if (source.provider !== 'zerops') throw new Error('Zerops source missing')
	const bundleDraft = parseDeliveryTrustedSourceBundle({
		version: 1,
		bundleId: revision.id,
		source,
		registration: configured.registration,
		modelPaths: checked.modelPaths,
		compiledFiles: checked.compiledFiles,
		sha256: '0'.repeat(64),
	})
	const bundle = { ...bundleDraft, sha256: await deliveryTrustedSourceBundleSha256(bundleDraft) }
	const enrollmentInput = revisionEnrollmentInputSchema.parse({
		bindingId: h.binding.id,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		datasetId: checked.data.datasetId,
		modelDigest: checked.data.definitionSha256,
		revision: { id: revision.id, digest: revision.digest, files: revision.files, plan: revision.plan, definition: revision.definition },
	})
	const configurationSha256 = '1'.repeat(64)
	const iam = deriveRevisionEnrollmentReceipt({
		input: enrollmentInput,
		configurationSha256,
		provisioningRegistrationId: 'test-enroller',
		configuration: {
			hosted: { bindingId: h.binding.id, registration: configured.registration, source },
			data: {
				bindingId: h.binding.id,
				sourceBindingId: h.binding.sourceBindingId,
				dataRegistrationId: configured.deployment.iamRegistrationId,
				constraintsDigest: h.binding.dataConstraintsDigest,
				permissions: h.definition.actions.map(action => ({ action: action.permission, scope: null })),
			},
		},
	}, uuidv7())
	const connected = connectedRevisionReceiptSchema.parse({
		compilation: {
			input: enrollmentInput,
			sourceBindingId: h.binding.sourceBindingId,
			configurationSha256,
			modelFilesSha256: checked.check.modelDigest,
			bundle,
		},
		iam,
		source: {
			version: 1,
			sourceBindingId: h.binding.sourceBindingId,
			source,
			registration: configured.registration,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			modelDigest: checked.check.modelDigest,
			...sourceRevisionCompilerArtifacts(bundle),
			ceilingSha256: '2'.repeat(64),
		},
	})
	const origin = await lifecycle.journal.accept({
		projectId: revision.projectId,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		actor: 'employee',
		kind: 'publication',
		idempotencyKey: 'published-origin',
		payload: {},
	})
	await lifecycle.journal.transition(origin, 'completed', {
		request: JSON.stringify({ flow: { publicationOperationId: origin.id }, previewOperationId: request.operationId }),
	})
	const published = await lifecycle.journal.accept({
		projectId: revision.projectId,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		actor: 'employee',
		kind: 'publish',
		idempotencyKey: 'published-source',
		payload: {},
	})
	const publication = {
		operationId: published.id,
		decisionId: uuidv7(),
		publicationId: uuidv7(),
		actor: { principalId: 'employee', actorId: 'hosted-builder', delegationId: 'delegation' },
		intentSha256: '3'.repeat(64),
		trustedConfigSha256: bundle.sha256,
		parentCommitSha: 'b'.repeat(40),
		revision: { revisionId: revision.id, source, registration: configured.registration, baseCommitSha: 'b'.repeat(40), commitSha: 'a'.repeat(40) },
	}
	await lifecycle.journal.transition(published, 'completed', {
		request: JSON.stringify({ flow: { publicationOperationId: origin.id } }),
		result: JSON.stringify(publication),
	})
	const merged = { number: 1, baseCommitSha: 'b'.repeat(40), headCommitSha: 'a'.repeat(40), mergeCommitSha: 'c'.repeat(40) }
	const subject = {
		kind: 'deploy',
		revision: publication.revision,
		expectedCommitSha: merged.mergeCommitSha,
		pullRequest: merged,
		ref: source.baseRef,
		trigger: 'manual',
	}
	const observation = {
		source,
		registration: configured.registration,
		observedAt: Math.floor(Date.now() / 1000),
		baseCommitSha: merged.baseCommitSha,
		headCommitSha: merged.headCommitSha,
		currentBaseCommitSha: merged.mergeCommitSha,
		requiredChecks: [],
		checks: [],
		pullRequest: merged,
		protection: { baseCommitSha: merged.baseCommitSha, headCommitSha: merged.headCommitSha, state: 'satisfied' },
	}
	const runId = uuidv7()
	let evidence: unknown = { runId, connected, publication, subject, observation, mergedFiles: [...checked.revision.files, ...checked.compiledFiles] }
	let resolutions = 0
	const evidenceSchema = z.object({
		runId: z.string(),
		connected: z.unknown().transform(value => connectedRevisionReceiptSchema.parse(value)),
		publication: z.unknown().transform(parseDeliveryPublishedRevision),
		subject: z.unknown().transform(value => {
			const subject = parseDeliveryAutomationSubject(value)
			if (subject.kind !== 'deploy') throw new Error('Deploy subject missing')
			return subject
		}),
		observation: z.unknown().transform(parseDeliverySourceObservation),
		mergedFiles: z.array(z.object({ path: z.string(), content: z.string() })),
	})
	const artifacts = createHostedZeropsPublishedArtifacts({
		store: h.store,
		compiler,
		prepared,
		async resolvePublishedDeployment(id, signal): Promise<HostedPublishedDeploymentEvidence> {
			signal.throwIfAborted()
			expect(id).toBe(runId)
			resolutions++
			return evidenceSchema.parse(evidence)
		},
	})
	const identity = { kind: 'published', commitSha: merged.mergeCommitSha }
	const publishedIdentity = z.object({ kind: z.literal('published'), commitSha: z.string() }).parse(identity)
	const signal = new AbortController().signal
	await expect(artifacts.resolveRegistration(publishedIdentity, request.allocationSha256, signal)).rejects.toThrow('custody identity')
	const originalEvidence = evidence
	evidence = { ...evidenceSchema.parse(originalEvidence), mergedFiles: checked.compiledFiles }
	await expect(artifacts.prepare({ runId, signal })).rejects.toThrow('custody identity')
	evidence = { ...evidenceSchema.parse(originalEvidence), observation: { ...observation, currentBaseCommitSha: 'd'.repeat(40) } }
	await expect(artifacts.prepare({ runId, signal })).rejects.toThrow('custody identity')
	evidence = originalEvidence
	const registration = await artifacts.prepare({ runId, signal })
	expect(registration.preparedSourceIdentity).toEqual(preparedSourceIdentity)
	expect(registration.registration.placement.commitSha).toBe(merged.mergeCommitSha)
	expect(registration.registration.datasetId).toBe(checked.data.datasetId)
	expect(registration.registration.privateSourceBinding).toEqual({ connectionId: source.connectionId, installationId: source.installationId })
	expect((await artifacts.prepare({ runId, signal })).sourceGeneration).toBe(registration.sourceGeneration)
	const beforeRead = resolutions
	expect(await artifacts.resolveRegistration(publishedIdentity, request.allocationSha256, signal)).toEqual(registration)
	expect(resolutions).toBe(beforeRead)
	await expect(artifacts.resolveRegistration({ ...publishedIdentity, commitSha: 'd'.repeat(40) }, request.allocationSha256, signal)).rejects.toThrow(
		'custody identity',
	)
	await expect(artifacts.resolveRegistration(publishedIdentity, 'f'.repeat(64), signal)).rejects.toThrow('custody identity')
	await h.store.db.prepare('UPDATE builder_hosted_published_artifacts SET document = ?').bind('{}').run()
	await expect(artifacts.resolveRegistration(publishedIdentity, request.allocationSha256, signal)).rejects.toThrow('custody identity')
}

async function createdAndChecked(h: Awaited<ReturnType<typeof lifecycleHarness>>) {
	const created = await h.service.create(
		h.auth,
		'Inventory',
		'Inventory application.',
		h.revision.plan,
		h.binding.id,
		h.definition,
		'create-inventory',
	)
	const entity = h.definition.entities[0]
	const field = entity?.fields[0]
	if (!entity || !field) throw new Error('Model missing')
	const applied = await h.service.apply(
		h.auth,
		created.project.id,
		created.revision.id,
		[{
			path: 'src/server.ts',
			content: `import type { GeneratedDataClient } from '@fabrika/data-core'
export default { async fetch(request: Request, data: GeneratedDataClient): Promise<Response> {
	if (request.method === 'POST') return Response.json(await data.mutate({ idempotencyKey: crypto.randomUUID(), steps: [{ type: 'create', key: 'item', entityId: ${
				JSON.stringify(entity.id)
			}, values: [{ fieldId: ${JSON.stringify(field.id)}, value: 'equipment?' }], links: [] }] }))
	return Response.json(await data.query({ entityId: ${JSON.stringify(entity.id)}, fields: [${
				JSON.stringify(field.id)
			}], where: { all: [] }, orderBy: [], relations: [], count: false, page: { limit: 25, cursor: null } }))
} }
`,
		}],
		h.revision.plan,
		h.definition,
	)
	const job = await h.service.check(h.auth, created.project.id, applied.revision.id, 'check-inventory')
	await h.runtime.execute({ operationId: job.id })
	expect((await h.service.job(h.auth, created.project.id, job.id)).status).toBe('passed')
	return { projectId: created.project.id, revisionId: applied.revision.id }
}

for (const environment of ['preview', 'staging']) {
	test(
		`service lifecycle preserves the selected ${environment} binding through isolated preview and Control publication/PR/merge/deploy`,
		async () => {
			const h = await lifecycleHarness(environment)
			try {
				const { projectId, revisionId } = await createdAndChecked(h)
				const started = await h.service.preview(h.auth, projectId, revisionId, 'preview-inventory')
				expect(started.status).toBe('completed')
				expect((await h.service.preview(h.auth, projectId, revisionId, 'preview-inventory')).id).toBe(started.id)
				expect(h.preview.prepares).toBe(1)
				const connected = await h.control.repositories.revisionSources.accepted(h.binding.id, revisionId)
				const healthAction = h.definition.actions.find(action => action.mode === 'read')
				const inspection = connected?.iam.inspectionTargets?.find(target => target.exactInput.target.actionId === healthAction?.id)
				if (!connected || !healthAction || !inspection) throw new Error('Exact health inspection enrollment missing')
				expect(Object.keys(h.iam.inspection)).toEqual(['inspectEnrollment'])
				expect(await h.iam.inspection.inspectEnrollment(h.iam.inspector, inspection.exactInput)).toMatchObject({
					ok: true,
					enrollment: {
						datasetId: inspection.exactInput.target.datasetId,
						revisionId,
						actionId: healthAction.id,
						actionModelDigest: sha256(canonicalJson(h.definition)),
						source: inspection.exactInput.source,
						publishedSource: inspection.exactInput.publishedSource,
					},
				})
				expect(
					await h.iam.inspection.inspectEnrollment(h.iam.inspector, {
						...inspection.exactInput,
						target: { ...inspection.exactInput.target, revisionId: uuidv7() },
					}),
				).toEqual({ ok: false, code: 'forbidden' })
				expect(
					await h.iam.provisioning.enrollInspectionTarget(h.iam.inspector, {
						...inspection,
						requestId: uuidv7(),
					}),
				).toEqual({ ok: false, code: 'unauthenticated' })
				const provisioningPolicy = h.iam.env.DATA_AUTHORITY_PROVISIONING_CONFIG
				h.iam.env.DATA_AUTHORITY_PROVISIONING_CONFIG = '[]'
				expect(await h.iam.inspection.inspectEnrollment(h.iam.inspector, inspection.exactInput)).toEqual({ ok: false, code: 'forbidden' })
				h.iam.env.DATA_AUTHORITY_PROVISIONING_CONFIG = provisioningPolicy
				const token = await h.token()
				const read = () => h.lifecycle.forward(projectId, new Request('https://preview.example.com/', { headers: { [PROXY_TOKEN_HEADER]: token } }))
				expect((await h.lifecycle.forward(projectId, new Request('https://preview.example.com/'))).status).toBe(403)
				const page = z.object({ type: z.literal('query'), page: z.object({ rows: z.array(z.unknown()) }) })
				expect(page.parse(await (await read()).json()).page.rows).toHaveLength(0)
				const write = await h.lifecycle.forward(
					projectId,
					new Request('https://preview.example.com/', {
						method: 'POST',
						headers: { [PROXY_TOKEN_HEADER]: token, 'content-type': 'application/json', origin: 'https://equipment.example.com' },
						body: '{}',
					}),
				)
				expect(write.status).toBe(200)
				expect(page.parse(await (await read()).json()).page.rows).toHaveLength(1)
				const publication = await h.service.publication(h.auth, projectId, revisionId, {
					idempotencyKey: 'publication-inventory',
					commitMessage: 'Publish checked inventory',
				})
				expect(publication.status).toBe('completed')
				expect(parseDeliveryPublication(publication.result).publication.registration.env).toBe(environment)
				const compiled = await h.compiler.compileEvidence({
					sourceBindingId: h.binding.sourceBindingId,
					source: parseDeliveryPublication(publication.result).publication.source,
					registration: parseDeliveryPublication(publication.result).publication.registration,
					revisionId,
					revisionDigest: (await h.store.revision(revisionId)).digest,
					modelFiles: (await h.store.revision(revisionId)).files,
					signal: new AbortController().signal,
				})
				expect(compiled.compiledFiles.find(file => file.path === '.fabrika/runtime/config.ts')?.content).toContain(`"environment":"${environment}"`)
				const decide = async (action: 'publish' | 'pull-request' | 'merge' | 'deploy', upstreamOperationId: string) => {
					const result = await h.service.decideDelivery(h.auth, projectId, revisionId, {
						idempotencyKey: `decide-${action}`,
						upstreamOperationId,
						action,
						method: 'merge',
						checks: [],
					})
					expect(result.status).toBe('completed')
					return parseDeliveryDecision(result.result)
				}
				const publicationDecision = await decide('publish', publication.id)
				expect(publicationDecision.outcome).toBe('approval-required')
				await h.service.review(
					{ ...h.auth, authentication: { kind: 'session', sessionId: 'review-session' } },
					projectId,
					revisionId,
					'approve',
					'Developer feedback only',
				)
				await expect(
					h.service.publish(h.auth, projectId, revisionId, {
						upstreamOperationId: publication.id,
						decisionId: publicationDecision.decisionId,
						idempotencyKey: 'publish-inventory',
					}),
				).rejects.toThrow('live allowed Control')
				expect(h.counts.publish).toBe(0)
				await h.approve(publicationDecision.decisionId)
				const published = await h.service.publish(h.auth, projectId, revisionId, {
					upstreamOperationId: publication.id,
					decisionId: publicationDecision.decisionId,
					idempotencyKey: 'publish-inventory',
				})
				expect(published.status).toBe('completed')
				const prDecision = await decide('pull-request', published.id)
				await h.approve(prDecision.decisionId)
				const pr = await h.service.pullRequest(h.auth, projectId, revisionId, {
					upstreamOperationId: published.id,
					decisionId: prDecision.decisionId,
					idempotencyKey: 'pr-inventory',
					title: 'Inventory',
					body: 'Checked immutable inventory',
				})
				expect(pr.status).toBe('completed')
				const mergeDecision = await decide('merge', pr.id)
				await expect(
					h.service.merge(h.auth, projectId, revisionId, {
						upstreamOperationId: pr.id,
						decisionId: prDecision.decisionId,
						idempotencyKey: 'wrong-merge',
						method: 'merge',
						checks: [],
					}),
				).rejects.toThrow('decision binding')
				const merged = await h.service.merge(h.auth, projectId, revisionId, {
					upstreamOperationId: pr.id,
					decisionId: mergeDecision.decisionId,
					idempotencyKey: 'merge-inventory',
					method: 'merge',
					checks: [],
				})
				expect(merged.status).toBe('completed')
				expect(parseDeliverySourceMutationResult(merged.result).pullRequest.mergeCommitSha).toBe('c'.repeat(40))
				const deployDecision = await decide('deploy', merged.id)
				const deployed = await h.service.deploy(h.auth, projectId, revisionId, {
					upstreamOperationId: merged.id,
					decisionId: deployDecision.decisionId,
					idempotencyKey: 'deploy-inventory',
				})
				expect(deployed.status).toBe('completed')
				expect(z.object({ env: z.literal(environment) }).parse(deployed.result).env).toBe(environment)
				expect(await h.control.repositories.runs.listRuns({ appId: h.binding.application.appId, env: 'prod', limit: 10 })).toHaveLength(0)
				expect(z.object({ status: z.literal('pending'), commitSha: z.string() }).parse(deployed.result).commitSha).toBe('c'.repeat(40))
				expect(h.counts).toEqual({ publish: 1, pr: 1, merge: 1, deploy: 1 })
				expect(h.capabilities).toEqual(expect.arrayContaining(['publication', 'decision', 'publish', 'pull-request', 'merge', 'deploy']))
				const journal = JSON.stringify(h.sqlite.query('SELECT * FROM builder_hosted_operations').all())
				for (const secret of [token, 'runtime-private-data-key', 'runtime-private-iam-key', 'private-git-secret']) expect(journal).not.toContain(secret)
			} finally {
				await h.close()
			}
		},
		60_000,
	)
}

test('candidate health and current revision fences preserve the previous preview; each new revision starts with fresh data', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		const first = await h.service.preview(h.auth, projectId, revisionId, 'healthy-preview')
		h.preview.nextState = 'unhealthy'
		const failed = await h.service.preview(h.auth, projectId, revisionId, 'unhealthy-preview')
		expect(failed.status).toBe('failed')
		expect((await h.lifecycle.selection(projectId))?.operationId).toBe(first.id)
		h.preview.nextState = 'pending'
		const pending = await h.service.preview(h.auth, projectId, revisionId, 'pending-preview')
		expect(pending.status).toBe('admitted')
		const next = await h.service.apply(h.auth, projectId, revisionId, [], { ...h.revision.plan, summary: 'New immutable plan' }, h.definition)
		h.preview.states.set(pending.id, 'healthy')
		expect((await h.service.reconcileLifecycle(h.auth, projectId, pending.id)).status).toBe('failed')
		expect((await h.lifecycle.selection(projectId))?.operationId).toBe(first.id)
		const job = await h.service.check(h.auth, projectId, next.revision.id, 'check-next')
		await h.runtime.execute({ operationId: job.id })
		h.preview.nextState = 'healthy'
		const selected = await h.service.preview(h.auth, projectId, next.revision.id, 'next-preview')
		expect(selected.status).toBe('completed')
		const firstCandidate = h.preview.candidates.get(first.id)
		const nextCandidate = h.preview.candidates.get(selected.id)
		expect(firstCandidate?.datasetId).not.toBe(nextCandidate?.datasetId)
		const token = await h.token()
		const response = await h.lifecycle.forward(projectId, new Request('https://preview.example.com/', { headers: { [PROXY_TOKEN_HEADER]: token } }))
		expect(z.object({ page: z.object({ rows: z.array(z.unknown()) }) }).parse(await response.json()).page.rows).toHaveLength(0)
	} finally {
		await h.close()
	}
}, 60_000)

test('lost preview and Git responses recover by inspection across coordinator restarts without duplicate sends', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		h.preview.loseResponse = true
		const unknown = await h.service.preview(h.auth, projectId, revisionId, 'lost-preview')
		expect(unknown.status).toBe('unknown')
		const flows: string[] = []
		const lifecycle = new HostedBuilderLifecycle({
			...h.lifecycle.options,
			delivery: {
				async connect(auth, binding, capability, flow, sourceJwt) {
					const publication = await h.lifecycle.journal.get(flow.publicationOperationId)
					expect(publication.kind).toBe('publication')
					expect(publication.status).toBe(capability === 'publication' ? 'accepted' : 'completed')
					flows.push(flow.publicationOperationId)
					const session = await h.lifecycle.options.delivery.connect(auth, binding, capability, flow, sourceJwt)
					return flow.observer ? { ...session, actor: { ...session.actor, delegationId: 'fresh-observer-delegation' } } : session
				},
			},
		})
		const service = new BuilderService(h.store, h.runtime, { bindings: [h.binding], lifecycle })
		expect((await service.preview(h.auth, projectId, revisionId, 'lost-preview')).id).toBe(unknown.id)
		expect(h.preview.prepares).toBe(1)
		expect((await service.reconcileLifecycle(h.auth, projectId, unknown.id)).status).toBe('completed')
		const publication = await service.publication(h.auth, projectId, revisionId, { idempotencyKey: 'lost-pub-intent', commitMessage: 'Publish' })
		const decision = parseDeliveryDecision(
			(await service.decideDelivery(h.auth, projectId, revisionId, {
				idempotencyKey: 'lost-pub-decision',
				action: 'publish',
				upstreamOperationId: publication.id,
				checks: [],
			})).result,
		)
		await h.approve(decision.decisionId)
		h.faults.losePublish = true
		const input = { upstreamOperationId: publication.id, decisionId: decision.decisionId, idempotencyKey: 'lost-git-send' }
		const send = await service.publish(h.auth, projectId, revisionId, input)
		expect(send.status).toBe('unknown')
		expect((await service.publish(h.auth, projectId, revisionId, input)).status).toBe('unknown')
		expect(h.counts.publish).toBe(1)
		const mutationRequest = (await lifecycle.journal.get(send.id)).request
		expect((await service.reconcileLifecycle(h.auth, projectId, send.id)).status).toBe('completed')
		expect((await lifecycle.journal.get(send.id)).request).toBe(mutationRequest)
		expect(h.counts.publish).toBe(1)
		expect(new Set(flows)).toEqual(new Set([publication.id]))
		await expect(service.publication(h.auth, projectId, revisionId, { idempotencyKey: 'lost-pub-intent', commitMessage: 'Different intent' })).rejects
			.toThrow('idempotency input mismatch')
	} finally {
		await h.close()
	}
}, 60_000)

test('public project permissions and MCP OAuth fence lifecycle tools before privileged composition', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		const denied = { ...h.auth, can: () => false }
		await expect(h.service.preview(denied, projectId, revisionId, 'deny-preview')).rejects.toThrow('Project not found')
		await expect(h.service.publication(denied, projectId, revisionId, { idempotencyKey: 'deny-publication', commitMessage: 'Denied' })).rejects.toThrow(
			'Project not found',
		)
		await expect(
			h.service.merge(denied, projectId, revisionId, {
				idempotencyKey: 'deny-merge',
				upstreamOperationId: projectId,
				decisionId: 'forged',
				method: 'merge',
				checks: [],
			}),
		).rejects.toThrow('Project not found')
		await expect(
			h.service.deploy(denied, projectId, revisionId, { idempotencyKey: 'deny-deploy', upstreamOperationId: projectId, decisionId: 'forged' }),
		).rejects.toThrow('Project not found')
		expect(h.preview.prepares).toBe(0)
		const request = new Request('https://builder.example.com/mcp', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': '2026-07-28',
				'Mcp-Method': 'tools/list',
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/list',
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': { name: 'lifecycle-test', version: '1.0.0' },
						'io.modelcontextprotocol/clientCapabilities': {},
					},
				},
			}),
		})
		await expect(handleMcp(request, h.service, testAuth('session'))).rejects.toThrow('OAuth')
		const response = await handleMcp(request, h.service, h.auth)
		expect(response.status).toBe(200)
		const toolNames = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) }).parse(await response.json()).result.tools.map(
			tool => tool.name,
		)
		expect(toolNames).toEqual(
			expect.arrayContaining([
				'create_publication',
				'decide_delivery',
				'publish_revision',
				'create_pull_request',
				'merge_pull_request',
				'deploy_revision',
				'reconcile_lifecycle',
			]),
		)
	} finally {
		await h.close()
	}
}, 60_000)

test('native recovery inspects competing preview candidates and selects only one without preparing again', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		h.preview.nextState = 'pending'
		const first = await h.service.preview(h.auth, projectId, revisionId, 'competing-first')
		const second = await h.service.preview(h.auth, projectId, revisionId, 'competing-second')
		expect(first.status).toBe('admitted')
		expect(second.status).toBe('admitted')
		h.preview.states.set(first.id, 'healthy')
		h.preview.states.set(second.id, 'healthy')
		const restarted = new HostedBuilderLifecycle(h.lifecycle.options)
		await restarted.recoverPreviews(25)
		expect((await restarted.selection(projectId))?.operationId).toBe(first.id)
		expect((await restarted.journal.get(first.id)).status).toBe('completed')
		expect((await restarted.journal.get(second.id)).status).toBe('failed')
		await restarted.recoverPreviews(25)
		expect(h.preview.prepares).toBe(2)
		expect(
			(await restarted.forward(projectId, new Request('https://preview.example.com/', { headers: { [PROXY_TOKEN_HEADER]: await h.token() } }))).status,
		).toBe(200)
	} finally {
		await h.close()
	}
}, 60_000)

test('lost deploy response remains unknown across retries and native recovery without sending another deploy', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		await h.service.preview(h.auth, projectId, revisionId, 'deploy-loss-preview')
		const publication = await h.service.publication(h.auth, projectId, revisionId, {
			idempotencyKey: 'deploy-loss-publication',
			commitMessage: 'Publish',
		})
		const decision = async (action: 'publish' | 'pull-request' | 'merge' | 'deploy', upstreamOperationId: string) => {
			const result = parseDeliveryDecision(
				(await h.service.decideDelivery(h.auth, projectId, revisionId, {
					idempotencyKey: `deploy-loss-${action}-decision`,
					action,
					upstreamOperationId,
					checks: [],
					method: 'merge',
				})).result,
			)
			if (result.outcome === 'approval-required') await h.approve(result.decisionId)
			return result.decisionId
		}
		const published = await h.service.publish(h.auth, projectId, revisionId, {
			upstreamOperationId: publication.id,
			decisionId: await decision('publish', publication.id),
			idempotencyKey: 'deploy-loss-publish',
		})
		const pr = await h.service.pullRequest(h.auth, projectId, revisionId, {
			upstreamOperationId: published.id,
			decisionId: await decision('pull-request', published.id),
			idempotencyKey: 'deploy-loss-pr',
			title: 'Publish',
			body: '',
		})
		const merged = await h.service.merge(h.auth, projectId, revisionId, {
			upstreamOperationId: pr.id,
			decisionId: await decision('merge', pr.id),
			idempotencyKey: 'deploy-loss-merge',
			checks: [],
			method: 'merge',
		})
		const input = { upstreamOperationId: merged.id, decisionId: await decision('deploy', merged.id), idempotencyKey: 'deploy-loss-send' }
		h.faults.loseDeploy = true
		const operation = await h.service.deploy(h.auth, projectId, revisionId, input)
		expect(operation.status).toBe('unknown')
		const lifecycle = new HostedBuilderLifecycle(h.lifecycle.options)
		const service = new BuilderService(h.store, h.runtime, { bindings: [h.binding], lifecycle })
		expect((await service.deploy(h.auth, projectId, revisionId, input)).id).toBe(operation.id)
		expect((await service.reconcileLifecycle(h.auth, projectId, operation.id)).status).toBe('unknown')
		await lifecycle.recoverPreviews(25)
		expect(h.counts.deploy).toBe(1)
		expect(await h.control.repositories.runs.listRuns({ appId: h.binding.application.appId, env: 'preview', limit: 10 })).toHaveLength(1)
		expect(JSON.stringify(await lifecycle.journal.get(operation.id))).not.toContain('private-deploy-secret')
	} finally {
		await h.close()
	}
}, 60_000)

for (const status of [200, 503]) {
	test(`a generated ${status} response without a Data query cannot replace the healthy preview`, async () => {
		const h = await lifecycleHarness()
		try {
			const { projectId, revisionId } = await createdAndChecked(h)
			const selected = await h.service.preview(h.auth, projectId, revisionId, 'runtime-health-selected')
			const changed = await h.service.apply(
				h.auth,
				projectId,
				revisionId,
				[{ path: 'src/server.ts', content: `export default { fetch: () => new Response('No data access', { status: ${status} }) }\n` }],
				h.revision.plan,
				h.definition,
			)
			const job = await h.service.check(h.auth, projectId, changed.revision.id, 'runtime-health-check')
			await h.runtime.execute({ operationId: job.id })
			expect(h.preview.nextState).toBe('healthy')
			const failed = await h.service.preview(h.auth, projectId, changed.revision.id, 'runtime-health-failing')
			expect(failed.status).toBe('failed')
			expect((await h.lifecycle.selection(projectId))?.operationId).toBe(selected.id)
		} finally {
			await h.close()
		}
	}, 60_000)
}

test('stored publication receipt tampering is rejected before delivery authorization or effects', async () => {
	const h = await lifecycleHarness()
	try {
		const { projectId, revisionId } = await createdAndChecked(h)
		await h.service.preview(h.auth, projectId, revisionId, 'receipt-tamper-preview')
		const publication = await h.service.publication(h.auth, projectId, revisionId, {
			idempotencyKey: 'receipt-tamper-publication',
			commitMessage: 'Publish',
		})
		const receipt = parseDeliveryPublication(publication.result)
		const stored = await h.lifecycle.journal.get(publication.id)
		const changed = { ...receipt, publication: { ...receipt.publication, source: { ...receipt.publication.source, repository: 'retargeted' } } }
		await h.lifecycle.journal.transition(stored, 'completed', { result: JSON.stringify(changed) })
		const capabilities = h.capabilities.length
		await expect(
			h.service.decideDelivery(h.auth, projectId, revisionId, {
				idempotencyKey: 'receipt-tamper-decision',
				upstreamOperationId: publication.id,
				action: 'publish',
				checks: [],
			}),
		).rejects.toThrow('Publication prerequisite receipt changed')
		expect(h.capabilities).toHaveLength(capabilities)
		expect(h.counts).toEqual({ publish: 0, pr: 0, merge: 0, deploy: 0 })
	} finally {
		await h.close()
	}
}, 60_000)

test('unknown admitted operations retain active capacity across a journal restart while exact retries keep their ID', async () => {
	const h = await lifecycleHarness()
	try {
		const store = new SqlBuilderStore(h.store.db, { maxActiveOperations: 1 })
		const journal = new HostedLifecycleStore(store)
		const input = {
			projectId: h.project.id,
			revisionId: h.revision.id,
			revisionDigest: h.revision.digest,
			actor: 'employee',
			kind: 'preview',
			idempotencyKey: 'quota-first',
			payload: {},
		} satisfies Parameters<typeof journal.accept>[0]
		const accepted = await journal.accept(input)
		const admitted = await journal.transition(accepted, 'admitted')
		if (!admitted) throw new Error('Admission missing')
		const unknown = await journal.transition(admitted, 'unknown')
		if (!unknown) throw new Error('Unknown outcome missing')
		const restarted = new HostedLifecycleStore(store)
		expect((await restarted.accept(input)).id).toBe(unknown.id)
		await expect(restarted.accept({ ...input, idempotencyKey: 'quota-second' })).rejects.toThrow('capacity exceeded')
		await restarted.transition(unknown, 'failed')
		expect((await restarted.accept({ ...input, idempotencyKey: 'quota-second' })).status).toBe('accepted')
	} finally {
		await h.close()
	}
})
