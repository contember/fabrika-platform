import { decodeZeropsTrustedStartupManifest, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import { expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { hasPostgres, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { mutationObject } from '../mutation-codecs'
import { createPreparedRoleArchive } from '../prepared-archive'
import { createTarRewrite } from '../tar'
import { materializeZeropsTrustedUpload, zeropsTrustedInstallationOperationId } from '../trusted-installation'
import { gitTar } from './archive-fixture'
import { preparedFixture } from './prepared-artifact.test'
import { trustedInstallationFixture } from './trusted-installation-fixture'

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
if (!hasPostgres) console.warn(`trusted-installation-postgres.test.ts ${skipReason}`)

test.skipIf(!hasPostgres)(
	'trusted installation persists actual assignment and original CHECK before native PUT without a candidate row',
	async () => {
		const h = await preparedFixture({ backend: 'postgres' })
		try {
			const installation = await trustedInstallationFixture(h)
			const operationId = zeropsTrustedInstallationOperationId(installation.state.trustedServiceId, installation.state.trustedVersionId)
			let recordedManifest: string | undefined
			h.setUploadObserver(async bytes => {
				const row = await h.store.read(operationId)
				expect(row?.state).toBe('unknown')
				expect(row?.receipt).toBeNull()
				if (row === null) throw new Error('Installation must be durable before native PUT')
				const { input } = mutationObject(JSON.parse(row.intent), ['kind', 'input'])
				const { assignment, manifest, installationManifestSha256, trustedUploadSha256, preparedReceipt } = mutationObject(
					input,
					['assignment', 'preparedReceipt', 'manifest', 'installationManifestSha256', 'trustedUploadSha256'],
				)
				recordedManifest = JSON.stringify(manifest)
				expect(assignment).toEqual(installation.assignment)
				expect(installationManifestSha256).toBe(digest(recordedManifest))
				expect(trustedUploadSha256).toBe(digest(bytes))
				expect(preparedReceipt).toMatchObject({ checkId: h.check.id, sourceIdentity: installation.input.plan.sourceIdentity })
				expect(await h.db.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS count FROM source_zerops_prepared_candidates').first<unknown>()).toEqual({
					count: 0,
				})
			})
			const receipt = await h.client.upload(installation.input)
			expect(Object.keys(receipt).sort()).toEqual([
				'appVersionId',
				'descriptorSha256',
				'installationManifestSha256',
				'sourceIdentity',
				'trustedUploadSha256',
			])
			expect(recordedManifest).toBeDefined()
			if (recordedManifest === undefined) throw new Error('Manifest capture missing')
			const manifest = decodeZeropsTrustedStartupManifest(recordedManifest)
			const originals = Array.from({ length: 256 }, (_, index) => ({ path: `native/nested/file-${index}.ts`, content: `original ${index}\n` }))
			const nativeArchive = createPreparedRoleArchive(originals, manifest)
			const archiveBytes = new Uint8Array(await new Response(nativeArchive.body).arrayBuffer())
			await nativeArchive.completed
			const listing = Bun.spawnSync(['tar', '-tf', '-'], { stdin: archiveBytes })
			expect(listing.exitCode).toBe(0)
			const paths = new TextDecoder().decode(listing.stdout).trim().split('\n')
			expect(paths.filter(path => !path.endsWith('/'))).toHaveLength(257)
			expect(paths.filter(path => path === 'native/')).toHaveLength(1)
			expect(paths.filter(path => path === 'native/nested/')).toHaveLength(1)
			expect(paths.indexOf('native/')).toBeLessThan(paths.indexOf('native/nested/'))
			expect(paths.indexOf('native/nested/')).toBeLessThan(paths.indexOf(originals[0]?.path ?? 'missing'))
			expect(paths.indexOf('.fabrika/')).toBeLessThan(paths.indexOf(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH))
			const extracted = Bun.spawnSync(['tar', '-xOf', '-', ...originals.map(file => file.path)], { stdin: archiveBytes })
			expect(extracted.exitCode).toBe(0)
			expect(new TextDecoder().decode(extracted.stdout)).toBe(originals.map(file => file.content).join(''))
			for (
				const files of [
					[...originals, { path: 'one-too-many.ts', content: '' }],
					[{ path: ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, content: 'collision' }],
					[{ path: '../outside.ts', content: '' }],
					[{ path: 'native', content: '' }, { path: 'native/child.ts', content: '' }],
				]
			) expect(() => createPreparedRoleArchive(files, manifest)).toThrow('refused')
			expect(manifest.inspection.registrationId).toBe('candidate-inspector')
			expect(manifest.enrollment).toEqual(await installation.probe.inspectEnrollment())
			expect(manifest.candidate.trustedVersionId).toBe(installation.state.trustedVersionId)
			expect(manifest.candidate.generatedVersionId).toBe(installation.state.generatedVersionId)
			expect(manifest.candidate.sourceDescriptorSha256).toBe(h.evidence.manifest.target.sourceDescriptor.sha256)
			expect(new TextDecoder().decode(h.archives[0])).toContain(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)
			const nextCheck = await h.h.store.accept({
				projectId: h.h.project.id,
				revisionId: h.request.revisionId,
				kind: 'check',
				actor: 'employee',
				idempotencyKey: 'newer-installation-check',
			})
			const claim = await h.h.store.claim(nextCheck.id, crypto.randomUUID(), 30_000)
			if (!claim) throw new Error('Second actual CHECK claim missing')
			const checkedBytes = new TextEncoder().encode('export default { fetch() { return new Response("later CHECK") } }')
			const artifact = await h.h.store.reserveArtifact(claim, checkedBytes)
			await h.checkedBlobs.put(artifact.key, checkedBytes.buffer)
			await h.h.store.finishCheck(claim, h.checkedBlobs, artifact.id)
			expect((await h.h.store.checkedJob(h.h.project.id, h.request.revisionId)).id).toBe(nextCheck.id)
			const inspections = installation.counts().inspectionReads
			installation.probe.disableEnrollment()
			expect(await h.restartPort().upload(installation.input)).toEqual(receipt)
			expect(installation.counts().inspectionReads).toBe(inspections)
			expect(h.counts().uploads).toBe(1)
			const completed = await h.store.read(operationId)
			if (completed === null || completed.receipt === null) throw new Error('Completed receipt missing')
			await h.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?')
				.bind(JSON.stringify({ ...receipt, trustedUploadSha256: 'f'.repeat(64) }), operationId).run()
			await expect(h.client.upload(installation.input)).rejects.toThrow('conflict')
			await h.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?').bind(completed.receipt, operationId).run()
			for (
				const drift of [
					{ ...installation.input, state: { ...installation.state, generatedVersionId: 'foreign-version' } },
					{ ...installation.input, state: { ...installation.state, attemptId: crypto.randomUUID() } },
					{ ...installation.input, descriptorSha256: 'f'.repeat(64) },
					{
						...installation.input,
						source: { ...installation.input.source, sourceIdentity: { ...manifest.candidate.sourceIdentity, preparedArtifactSha256: 'f'.repeat(64) } },
					},
				]
			) {
				await expect(h.client.upload(drift)).rejects.toThrow()
			}
			expect(h.counts().uploads).toBe(1)
			const intents = await h.db.prepare('SELECT intent FROM source_mutation_intents WHERE operation_id = ?').bind(operationId).all<{ intent: string }>()
			for (const privateValue of ['candidate-inspection-secret-', 'private-data-registration-secret', 'signature=', 'sourceJwt', 'PROBE_SOURCE_KEY']) {
				expect(JSON.stringify(intents)).not.toContain(privateValue)
			}
		} finally {
			await h.close()
		}
	},
	120_000,
)

test.skipIf(!hasPostgres)('trusted upload lost completion retains one stable unknown installation and cannot resend after restart', async () => {
	const h = await preparedFixture({ backend: 'postgres' })
	try {
		const installation = await trustedInstallationFixture(h)
		h.loseUpload()
		await expect(h.client.upload(installation.input)).rejects.toThrow('outcome-unknown')
		await expect(h.restartPort().upload(installation.input)).rejects.toThrow('outcome-unknown')
		const operationId = zeropsTrustedInstallationOperationId(installation.state.trustedServiceId, installation.state.trustedVersionId)
		const row = await h.store.read(operationId)
		expect(row?.state).toBe('unknown')
		expect(row?.workerId).toBeNull()
		const workerId = crypto.randomUUID()
		await h.store.claim(operationId, workerId)
		const recovered = await h.store.recoverStoppedWorker({
			operationId,
			workerId,
			confirmedStoppedWorkerId: workerId,
			operatorId: 'test-operator',
			stopEvidenceId: 'explicit-stopped-worker-evidence',
		})
		expect(recovered.state).toBe('unknown')
		await expect(h.restartPort().upload(installation.input)).rejects.toThrow('outcome-unknown')
		expect(h.counts().uploads).toBe(1)
		h.h.sqlite.run("UPDATE builder_operations SET status = 'failed' WHERE id = ?", [h.check.id])
		await expect(h.restartPort().upload(installation.input)).rejects.toThrow()
		h.h.sqlite.run("UPDATE builder_operations SET status = 'passed' WHERE id = ?", [h.check.id])
	} finally {
		await h.close()
	}
}, 120_000)

test('reserved installation path in an original exact-commit archive refuses every role projection', async () => {
	const commitSha = 'a'.repeat(40), descriptor = 'zerops: []\n', content = 'export default {}'
	for (const rolePath of ['trusted.ts', 'generated.ts']) {
		const rewrite = createTarRewrite({ commitSha, descriptorSha256: digest(descriptor), files: [{ path: rolePath, sha256: digest(content) }] })
		const archive = await gitTar([
			{ path: 'zerops.yaml', content: descriptor },
			{ path: rolePath, content },
			{ path: ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, content: 'collision' },
		], commitSha)
		const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(controller) {
				controller.enqueue(archive)
				controller.close()
			},
		}).pipeThrough(new DecompressionStream('gzip'))
		await expect(new Response(body.pipeThrough(rewrite.transform)).arrayBuffer()).rejects.toThrow()
		await expect(rewrite.completed).rejects.toThrow()
	}
})

test('trusted materialization refuses oversized expanded projection even when compression is tiny', async () => {
	let cancelled = false
	const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
		pull(controller) {
			controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1))
		},
		cancel() {
			cancelled = true
		},
	})
	await expect(materializeZeropsTrustedUpload(body, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' })
	expect(cancelled).toBe(true)
})

test('trusted materialization independently bounds GZIP for a legal expanded payload', async () => {
	const bytes = randomBytes(8 * 1024 * 1024)
	const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller) {
			controller.enqueue(new Uint8Array(bytes))
			controller.close()
		},
	})
	await expect(materializeZeropsTrustedUpload(body, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' })
})
