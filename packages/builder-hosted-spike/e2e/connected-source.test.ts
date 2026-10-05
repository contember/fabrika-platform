import { uuidv7 } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import {
	assertDeliveryPublicationIntent,
	type DeliveryPublicationIntentDto,
	deliveryPublicationIntentSha256,
	type DeliveryTrustedSourceBundleDto,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
} from '../../control-contract/src/index'
import { sourceRevisionCompilerArtifacts } from '../../source-zerops/src/revision-binding'
import { testPlan } from '../src/consumer/test-harness'
import { sha256 } from '../src/persistence/contracts'
import { connectedProjectSchema } from './connected-builder'
import { connectedProduct } from './connected-product'

for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
	test(`${provider}: private Control/Source enrollment pins actual compiler bytes and rejects freshly rehashed trusted bundle forgery`, async () => {
		const h = await connectedProduct(provider)
		try {
			const b = h.builder
			const created = connectedProjectSchema.parse(
				(await b.call('create_project', {
					bindingId: b.binding.id,
					name: 'Source acceptance',
					brief: 'Exact immutable Source enrollment',
					definition: h.model.definition,
					plan: testPlan,
					idempotencyKey: 'source-create',
				})).structuredContent,
			)
			const changed = connectedProjectSchema.parse(
				(await b.call('apply_changes', {
					projectId: created.project.id,
					baseRevision: created.revision.id,
					definition: h.model.definition,
					plan: testPlan,
					changes: h.model.files,
				})).structuredContent,
			)
			const configured = await h.compiler.registration(changed.project.id, changed.revision.id)
			const signal = new AbortController().signal
			const stored = await b.store.revision(changed.revision.id)
			if (h.runtimeAllocations) await h.runtimeAllocations.allocate(stored.projectId, stored.id, stored.digest, signal)
			const compilation = await h.compiler.compileEvidence({
				sourceBindingId: b.binding.sourceBindingId,
				source: configured.source,
				registration: h.registration,
				revisionId: changed.revision.id,
				revisionDigest: changed.revision.digest,
				modelFiles: stored.files,
				signal,
			})
			const placement = compilation.compiledFiles.find(file => file.path === '.fabrika/placement.json')
			if (!placement) throw new Error('Compiler dataset identity missing')
			const datasetId = z.object({ datasetId: z.string() }).parse(JSON.parse(placement.content)).datasetId
			const input = {
				identity: {
					operationId: uuidv7(),
					projectId: changed.project.id,
					revisionId: changed.revision.id,
					revisionDigest: changed.revision.digest,
					datasetId,
					compilationDigest: sha256(JSON.stringify(compilation)),
				},
				binding: b.binding,
				compilation,
				signal,
			}
			const receipt = await h.enrollRevision(input)
			expect(await h.enrollRevision(input)).toEqual(receipt)
			expect(receipt.source).toMatchObject({
				revisionId: changed.revision.id,
				revisionDigest: changed.revision.digest,
				...sourceRevisionCompilerArtifacts(receipt.compilation.bundle),
			})
			expect(receipt.compilation.bundle.compiledFiles).toEqual(compilation.compiledFiles)
			expect(h.source.github.calls).toHaveLength(0)
			const actor = { principalId: b.auth.fixture.principal.id, actorId: 'source-acceptance', delegationId: uuidv7() }
			async function request(bundle: DeliveryTrustedSourceBundleDto, modelFiles = compilation.revision.files) {
				const now = Math.floor(Date.now() / 1000), operationId = uuidv7(), decisionId = uuidv7(), publicationId = uuidv7()
				const person = { name: 'Source Acceptance', email: 'source@example.test', timestamp: now }
				const draft: DeliveryPublicationIntentDto = {
					publication: {
						publicationId,
						revisionId: changed.revision.id,
						source: configured.source,
						registration: h.registration,
						expectedBaseCommitSha: h.source.github.base,
						expectedHeadCommitSha: null,
						trustedConfigSha256: bundle.sha256,
						intentSha256: '0'.repeat(64),
					},
					modelFiles,
					commit: { message: 'Publish exact compiler revision', author: person, committer: person },
				}
				const intent = { ...draft, publication: { ...draft.publication, intentSha256: await deliveryPublicationIntentSha256(draft) } }
				await assertDeliveryPublicationIntent(intent, bundle)
				const decision = evaluateDeliveryAutomation({
					decisionId,
					policy: {
						version: 1,
						appId: h.registration.appId,
						organization: b.binding.repository.owner,
						revision: { platformRevision: 1, projectRevision: null },
						rules: { pullRequest: { enabled: true, approvalRequired: false }, merge: { enabled: true, approvalRequired: false }, deployments: {} },
					},
					subject: { kind: 'publish', publication: intent.publication },
					actor,
					now,
					expiresAt: now + 300,
				})
				return { operationId, publicationId, decisionId, sourceBinding: configured.source, intent, trustedSourceBundle: bundle, decision, signal }
			}
			const original = receipt.compilation.bundle
			const alteredFiles = original.compiledFiles.map(file =>
				file.path === 'fabrika.config.ts' ? { ...file, content: `${file.content}\nexport const injected = true\n` } : file
			)
			const forgedDraft = { ...original, compiledFiles: alteredFiles }
			const forged = { ...forgedDraft, sha256: await deliveryTrustedSourceBundleSha256(forgedDraft) }
			expect(forged.sha256).not.toBe(original.sha256)
			if (!h.source.port.mutations) throw new Error('Native Source mutation port missing')
			await expect(h.source.port.mutations.publishRevision(await request(forged))).rejects.toThrow('forbidden')
			const pathsDraft = { ...original, modelPaths: [...original.modelPaths, 'src/extra.ts'] }
			await expect(
				h.source.port.mutations.publishRevision(await request({ ...pathsDraft, sha256: await deliveryTrustedSourceBundleSha256(pathsDraft) })),
			).rejects.toThrow('forbidden')
			const alteredModel = compilation.revision.files.map(file =>
				file.path === 'src/server.ts' ? { ...file, content: `${file.content}\nexport const modelInjected = true\n` } : file
			)
			await expect(h.source.port.mutations.publishRevision(await request(original, alteredModel))).rejects.toThrow('forbidden')
			const { version: _version, ceilingSha256: _ceilingSha256, ...enrolledInput } = receipt.source
			for (
				const source of [
					{ ...receipt.source.source, installationId: 99 },
					{ ...receipt.source.source, baseRef: 'refs/heads/foreign' },
					{ ...receipt.source.source, repository: 'foreign' },
				]
			) {
				await expect(h.source.revisionBindings.enrollRevision({ ...enrolledInput, source })).rejects.toThrow('forbidden')
			}
			expect(h.source.github.calls).toHaveLength(0)
			b.restart()
			const valid = await request(original)
			const published = await h.source.port.mutations.publishRevision(valid)
			expect(published.revision.source).toEqual(configured.source)
			const calls = h.source.github.calls.length
			expect(await h.source.port.mutations.publishRevision(valid)).toEqual(published)
			expect(h.source.github.calls).toHaveLength(calls)
			const snapshot = JSON.stringify((await h.sourceDatabase.prepare('SELECT * FROM source_revision_bindings').all()).results)
			expect(snapshot).toContain(receipt.source.compiledFilesSha256)
			expect(snapshot).not.toContain(h.source.github.privateKeyPem)
			expect(snapshot).not.toContain('connected-private-github-token')
			const corrupted = { ...receipt, source: { ...receipt.source, compiledFilesSha256: 'f'.repeat(64) } }
			h.control.sqlite.query('UPDATE delivery_revision_source_enrollments SET receipt_json = ? WHERE binding_id = ? AND revision_id = ?')
				.run(JSON.stringify(corrupted), b.binding.id, changed.revision.id)
			await expect(h.enrollRevision(input)).rejects.toThrow('Connected revision provisioning refused')
			expect(h.enrollmentReceipts.at(-1)).toMatchObject({ status: 409 })
			expect(h.source.github.calls).toHaveLength(calls)
		} finally {
			await h.close()
		}
	}, 30000)
}
