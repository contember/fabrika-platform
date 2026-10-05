import { deliveryModelRevisionSha256 } from '@fabrika/control-contract'
import { planZeropsRuntimePlacement, zeropsRuntimeAllocationSha256 } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MemoryBlobs } from '../../../builder-hosted-spike/src/persistence/test-harness'
import { compileZeropsTrustedManifest, TrustedCompiler } from '../../../builder-hosted-spike/src/trusted-compiler'
import { trustedCompilerFixture } from '../../../builder-hosted-spike/src/trusted-compiler.test'
import { initializeControlRuntimeAllocationFixture } from '../../../control/src/__tests__/helpers/runtime-allocation'
import type { DataDefinition } from '../../../data-contract/src'
import { SqlSourceMutationStore } from '../mutation-store'
import {
	createZeropsPreparedArtifactPort,
	type ZeropsCheckedCompilation,
	type ZeropsCheckedCompilationReadRequest,
	type ZeropsPreparedArtifactOptions,
} from '../prepared-artifact'
import { attachZeropsPreparedArtifacts, HttpZeropsPreparedArtifactClient } from '../prepared-transport'
import type { ZeropsTrustedInstallationPort } from '../trusted-installation'
import { trustedInstallationFixture } from './trusted-installation-fixture'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const signal = () => new AbortController().signal

export async function preparedFixture(
	fixtureOptions: Pick<Parameters<typeof initializeControlRuntimeAllocationFixture>[0], 'backend' | 'proxyArtifactBinding'> & {
		definition?: (original: DataDefinition) => DataDefinition
	} = {},
) {
	const base = await trustedCompilerFixture('cloudflare')
	const { definition: transformDefinition, ...allocationOptions } = fixtureOptions
	const definition = transformDefinition?.(base.definition) ?? base.definition
	const revision = transformDefinition
		? await base.store.applyChanges(base.project.id, base.revision.id, [], base.revision.plan, 'employee', definition)
		: base.revision
	const h = {
		...base,
		definition,
		revision,
		input: { ...base.input, revisionId: revision.id, revisionDigest: revision.digest, modelFiles: revision.files },
	}
	const allocationCustody = await initializeControlRuntimeAllocationFixture({
		binding: h.registration.binding,
		revision: h.revision,
		...allocationOptions,
	})
	const allocation = allocationCustody.receipt
	const action = h.definition.actions[0]
	if (!action) throw new Error('Health action missing')
	const registration = {
		...h.registration,
		source: allocationCustody.hosted.source,
		registration: allocationCustody.hosted.registration,
		deployment: {
			mode: 'full',
			publicHost: h.registration.deployment.publicHost,
			iamIssuer: h.registration.deployment.iamIssuer,
			iamAudience: h.registration.deployment.iamAudience,
			iamRegistrationId: h.registration.deployment.iamRegistrationId,
			credentialRefs: h.registration.deployment.credentialRefs,
			operatorPolicy: h.registration.deployment.operatorPolicy,
			provider: 'zerops',
			trustedProjectId: allocation.request.trustedProjectId,
			executionProjectId: allocation.request.executionProjectId,
			databaseCredentialRef: 'vault/database',
			proxyArtifactBinding: allocationCustody.proxyArtifactBinding,
			routes: [{ method: 'GET', path: '/health', actionId: action.id }],
		},
	} satisfies Parameters<typeof compileZeropsTrustedManifest>[0]
	const compiler = new TrustedCompiler({
		store: h.store,
		organizationId: h.registration.binding.organizationId,
		registrations: [registration],
		resolveZeropsAllocation: (binding, revision, signal) =>
			allocationCustody.allocations.read({
				bindingId: binding.id,
				operationId: allocationCustody.input.operationId,
				revisionId: revision.id,
				revisionDigest: revision.digest,
			}, signal),
		proxyArtifactBindings: allocationCustody.allocations,
	})
	const compilerInput = { ...h.input, source: registration.source, registration: registration.registration }
	const compiled = await compiler.compileEvidence(compilerInput)
	const manifest = compileZeropsTrustedManifest(registration, allocation, compiled.compiledFiles)
	const placementFile = compiled.compiledFiles.find(file => file.path === '.fabrika/placement.json')
	const migration = compiled.compiledFiles.find(file => file.path === 'migrations/0001_fresh_preview.sql')
	if (!placementFile || !migration) throw new Error('Missing compiler DATA files')
	const metadata: unknown = JSON.parse(placementFile.content)
	if (
		typeof metadata !== 'object' || metadata === null || !('datasetId' in metadata) || !('definitionDigest' in metadata)
		|| typeof metadata.datasetId !== 'string' || typeof metadata.definitionDigest !== 'string'
	) throw new Error('Invalid compiler DATA identity')
	const check = await h.store.accept({
		projectId: h.project.id,
		revisionId: h.revision.id,
		kind: 'check',
		actor: 'employee',
		idempotencyKey: 'prepared-check',
	})
	const claim = await h.store.claim(check.id, crypto.randomUUID(), 30_000)
	if (!claim) throw new Error('CHECK claim unavailable')
	const checkedBlobs = new MemoryBlobs(), bytes = new TextEncoder().encode('export default { fetch() { return new Response("checked") } }')
	const artifact = await h.store.reserveArtifact(claim, bytes)
	await checkedBlobs.put(artifact.key, bytes.buffer)
	await h.store.finishCheck(claim, checkedBlobs, artifact.id)
	const request = {
		operationId: crypto.randomUUID(),
		appId: manifest.app.id,
		env: manifest.app.env,
		revisionId: h.revision.id,
		revisionDigest: h.revision.digest,
		compilationDigest: digest(JSON.stringify(compiled.compiledFiles)),
		allocationId: allocation.request.allocationId,
		allocationSha256: zeropsRuntimeAllocationSha256(allocation),
	}
	const evidence: ZeropsCheckedCompilation = {
		revision: { id: h.revision.id, digest: h.revision.digest, files: h.revision.files },
		modelPaths: compiled.modelPaths,
		compiledFiles: compiled.compiledFiles,
		check: {
			checkId: check.id,
			state: 'passed',
			revisionId: h.revision.id,
			revisionDigest: h.revision.digest,
			modelDigest: await deliveryModelRevisionSha256(h.revision.files),
			compilationDigest: request.compilationDigest,
		},
		manifest,
		data: {
			datasetId: metadata.datasetId,
			generation: h.revision.digest,
			executionFence: 1,
			definitionSha256: metadata.definitionDigest,
			migration: { path: migration.path, sha256: digest(migration.content) },
		},
	}
	const db = allocationCustody.sourceDatabase, store = new SqlSourceMutationStore(db), blobs = new MemoryBlobs()
	await db.prepare('SELECT operation_id FROM source_mutation_intents WHERE 1 = 0').all()
	let puts = 0, lost = false, uploads = 0, lostUpload = false
	const archives: Uint8Array[] = []
	const uploadBytes: Uint8Array<ArrayBuffer>[] = []
	let uploadObserver: ((bytes: Uint8Array<ArrayBuffer>) => Promise<void>) | undefined
	let openDatabase: ZeropsPreparedArtifactOptions['openDatabase'] = async () => {
		throw new Error('SQL not requested')
	}
	let trustedInstallation: ZeropsTrustedInstallationPort | undefined
	const checkedCompilation = async (read?: ZeropsCheckedCompilationReadRequest) => {
		const completed = await h.store.checkedJob(h.project.id, h.revision.id, read?.checkId)
		if (completed.id !== check.id || !completed.artifact) throw new Error('CHECK identity changed')
		await h.store.readArtifact(checkedBlobs, completed.artifact)
		const live = await compiler.compileEvidence(compilerInput)
		if (digest(JSON.stringify(live.compiledFiles)) !== request.compilationDigest) throw new Error('Compiler drift')
		return evidence
	}
	const options: ZeropsPreparedArtifactOptions = {
		get trustedInstallation() {
			return trustedInstallation
		},
		store,
		blobs: {
			get: key => blobs.get(key),
			delete: key => blobs.delete(key),
			async put(key, bytes) {
				puts++
				await blobs.put(key, bytes)
				if (lost) throw new Error('lost completion')
			},
		},
		resolveCheckedCompilation: checkedCompilation,
		resolveAllocationReceipt: (request, signal) =>
			allocationCustody.allocations.read({
				bindingId: registration.binding.id,
				operationId: request.allocationId,
				revisionId: request.revisionId,
				revisionDigest: request.revisionDigest,
			}, signal),
		openDatabase: input => openDatabase(input),
		uploadFetch: async (_url, init) => {
			uploads++
			const bytes = new Uint8Array(await new Response(init.body).arrayBuffer())
			uploadBytes.push(bytes)
			archives.push(Bun.gunzipSync(bytes))
			await uploadObserver?.(bytes)
			if (lostUpload) throw new Error('lost upload completion')
			return new Response(null)
		},
	}
	const port = createZeropsPreparedArtifactPort(options)
	const key = 'prepared-private-key-'.repeat(3)
	const service = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
		port,
		provisioningKey: key,
		mutationRpcKey: 'mutation-private-key-'.repeat(3),
	})
	const client = new HttpZeropsPreparedArtifactClient({
		baseUrl: 'http://source',
		provisioningKey: key,
		fetch: async (input, init) => service.fetch(new Request(input, init)),
	})
	return {
		h: { ...h, compiler, input: compilerInput, registration },
		allocationCustody,
		registeredBinding: allocationCustody.proxyArtifactBinding,
		db,
		store,
		blobs,
		port,
		service,
		client,
		request,
		evidence,
		allocation,
		archives,
		uploadBytes,
		setUploadObserver: (observe: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>) => {
			uploadObserver = observe
		},
		checkedCompilation,
		checkedBlobs,
		check,
		checkedArtifact: artifact,
		restartPort: () => createZeropsPreparedArtifactPort(options),
		setOpenDatabase: (open: ZeropsPreparedArtifactOptions['openDatabase']) => {
			openDatabase = open
		},
		setTrustedInstallation: (port: ZeropsTrustedInstallationPort) => {
			trustedInstallation = port
		},
		uploadFetch: options.uploadFetch,
		counts: () => ({ puts, uploads }),
		losePut: () => {
			lost = true
		},
		loseUpload: () => {
			lostUpload = true
		},
		async close() {
			h.sqlite.close()
			await allocationCustody.close()
		},
	}
}

test('prepared custody uses actual immutable compiler and CHECK, streams native roles without a Git identity', async () => {
	const h = await preparedFixture()
	try {
		expect(await h.client.inspect(h.request, signal())).toEqual({ state: 'not-found' })
		const receipt = await h.client.prepare(h.request, signal())
		expect(await h.port.resolveProxyArtifactBinding(receipt.sourceIdentity, h.request.allocationSha256, signal())).toEqual(h.registeredBinding)
		expect(await h.client.resolveTrustedEnvironment(receipt.sourceIdentity, h.request.allocationSha256, signal())).toEqual({
			formatVersion: 2,
			mode: 'full',
			requiredSecrets: [
				'FABRIKA_DATABASE_URL',
				'FABRIKA_CURSOR_KEY',
				'FABRIKA_IAM_RPC_KEY',
				'FABRIKA_DATA_IAM_KEY',
				'FABRIKA_CANDIDATE_PROBE_KEY',
				'FABRIKA_DATA_INSPECTION_KEY',
				'FABRIKA_PROBE_SOURCE_KEY',
			],
		})
		expect(await h.client.inspect(h.request, signal())).toEqual({ state: 'completed', receipt })
		expect(await h.client.prepare(h.request, signal())).toEqual(receipt)
		expect(h.counts().puts).toBe(1)
		const binding = await h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal())
		const manifest = await h.client.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal())
		const plan = planZeropsRuntimePlacement(manifest, binding)
		const installation = await trustedInstallationFixture(h), state = installation.state
		for (const role of ['trusted', 'generated']) {
			if (role !== 'trusted' && role !== 'generated') throw new Error('Invalid test role')
			const input: Parameters<typeof h.client.upload>[0] = {
				plan,
				state,
				role,
				source: { runId: 'prepared-run', repository: plan.repository, sourceIdentity: receipt.sourceIdentity },
				appVersionId: role === 'trusted' ? state.trustedVersionId : state.generatedVersionId,
				uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=prepared',
				descriptorSha256: receipt.descriptorSha256,
				signal: signal(),
			}
			const uploaded = await h.client.upload(input)
			expect(await h.restartPort().upload(input)).toEqual(uploaded)
		}
		const archives = h.archives.map(bytes => new TextDecoder().decode(bytes))
		expect(archives[0]).toContain('migrations/0001_fresh_preview.sql')
		expect(archives[1]).not.toContain('migrations/0001_fresh_preview.sql')
		expect(archives[1]).not.toContain('.fabrika/runtime/trusted-entry.ts')
		const generatedArchive = h.archives[1]
		if (generatedArchive === undefined) throw new Error('Generated archive missing')
		const generatedListing = Bun.spawnSync(['tar', '-tf', '-'], { stdin: generatedArchive })
		expect(generatedListing.exitCode).toBe(0)
		expect(new TextDecoder().decode(generatedListing.stdout).trim().split('\n')).not.toContain('.fabrika/installed-candidate.json')
		for (const archive of archives) {
			expect(archive).not.toContain('comment=')
			expect(archive).not.toContain('pax_global_header')
		}
		expect(h.counts()).toEqual({ puts: 1, uploads: 2 })
	} finally {
		await h.close()
	}
})

test('prepared unknown survives a restart without replaying blob PUT', async () => {
	const h = await preparedFixture()
	try {
		h.losePut()
		await expect(h.client.prepare(h.request, signal())).rejects.toThrow('outcome-unknown')
		expect(await h.client.inspect(h.request, signal())).toEqual({ state: 'unknown' })
		await expect(h.client.prepare(h.request, signal())).rejects.toThrow('outcome-unknown')
		expect(h.counts()).toEqual({ puts: 1, uploads: 0 })
	} finally {
		await h.close()
	}
})

test('prepared native role upload with a lost PUT reply stays unknown after restart and cannot dispatch a second upload', async () => {
	const h = await preparedFixture()
	try {
		const receipt = await h.client.prepare(h.request, signal())
		const binding = await h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal())
		const manifest = await h.client.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal())
		const plan = planZeropsRuntimePlacement(manifest, binding)
		const input: Parameters<typeof h.client.upload>[0] = {
			plan,
			role: 'generated',
			state: {
				attemptId: 'lost-native-upload',
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: h.allocation.trustedServiceId,
				generatedServiceId: h.allocation.generatedServiceId,
				postgresServiceId: h.allocation.postgresServiceId,
				trustedVersionId: 'trusted-code',
				generatedVersionId: 'generated-code',
				processIds: [],
				userDataProcesses: [],
			},
			source: { runId: 'lost-native-upload', repository: plan.repository, sourceIdentity: receipt.sourceIdentity },
			appVersionId: 'generated-code',
			descriptorSha256: receipt.descriptorSha256,
			uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=prepared',
			signal: signal(),
		}
		h.loseUpload()
		await expect(h.client.upload(input)).rejects.toThrow('outcome-unknown')
		await expect(h.restartPort().upload(input)).rejects.toThrow('outcome-unknown')
		expect(h.counts()).toEqual({ puts: 1, uploads: 1 })
		expect(h.archives).toHaveLength(1)
		const intents = await h.db.prepare('SELECT intent FROM source_mutation_intents').all<{ intent: string }>()
		expect(JSON.stringify(intents)).not.toContain('signature=prepared')
	} finally {
		await h.close()
	}
})

test('prepared private transport refuses caller artifact locations, Git identities and wrong admission keys', async () => {
	const h = await preparedFixture()
	try {
		for (const extra of [{ artifactUrl: 'https://untrusted/artifact' }, { storageKey: 'other' }, { commitSha: 'a'.repeat(40) }]) {
			await expect(h.client.prepare({ ...h.request, ...extra }, signal())).rejects.toThrow('invalid source mutation fields')
		}
		const response = await h.service.fetch(
			new Request('http://source/private/zerops/prepared-artifacts/prepare', {
				method: 'POST',
				headers: { authorization: 'Bearer incorrect', 'content-type': 'application/json' },
				body: JSON.stringify(h.request),
			}),
		)
		expect(response.status).toBe(401)
		expect(h.counts()).toEqual({ puts: 0, uploads: 0 })
	} finally {
		await h.close()
	}
})

test('prepared first-writer CHECK custody survives a newer passed CHECK and refuses original SQL or blob tampering', async () => {
	const h = await preparedFixture()
	try {
		const receipt = await h.client.prepare(h.request, signal())
		const originalBytes = await h.h.store.readArtifact(h.checkedBlobs, h.checkedArtifact.id)
		const next = await h.h.store.accept({
			projectId: h.h.project.id,
			revisionId: h.request.revisionId,
			kind: 'check',
			actor: 'employee',
			idempotencyKey: 'later-passed-check',
		})
		const claim = await h.h.store.claim(next.id, crypto.randomUUID(), 30_000)
		if (!claim) throw new Error('Second CHECK claim missing')
		const bytes = new TextEncoder().encode('export default { fetch() { return new Response("second CHECK") } }')
		const artifact = await h.h.store.reserveArtifact(claim, bytes)
		await h.checkedBlobs.put(artifact.key, bytes.buffer)
		await h.h.store.finishCheck(claim, h.checkedBlobs, artifact.id)
		expect((await h.h.store.checkedJob(h.h.project.id, h.request.revisionId)).id).toBe(next.id)
		expect(await h.client.prepare(h.request, signal())).toEqual(receipt)
		expect(await h.client.inspect(h.request, signal())).toEqual({ state: 'completed', receipt })
		expect((await h.client.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, signal())).migration.sha256)
			.toBe(h.evidence.data.migration.sha256)
		await h.checkedBlobs.put(h.checkedArtifact.key, new TextEncoder().encode('changed original CHECK source').buffer)
		await expect(h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal())).rejects.toThrow()
		await h.checkedBlobs.put(h.checkedArtifact.key, new Uint8Array(originalBytes).buffer)
		h.h.sqlite.run("UPDATE builder_operations SET status = 'failed' WHERE id = ?", [h.check.id])
		await expect(h.client.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, signal())).rejects.toThrow()
		h.h.sqlite.run("UPDATE builder_operations SET status = 'passed' WHERE id = ?", [h.check.id])
		await h.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?')
			.bind(JSON.stringify({ ...receipt, checkId: next.id }), `prepared-${h.request.operationId}`).run()
		await expect(h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal())).rejects.toThrow()
		await h.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?')
			.bind(JSON.stringify(receipt), `prepared-${h.request.operationId}`).run()
		expect(await h.client.prepare(h.request, signal())).toEqual(receipt)
		expect(h.counts()).toEqual({ puts: 1, uploads: 0 })
	} finally {
		await h.close()
	}
})
