import { deliveryModelRevisionSha256, type DeliveryTrustedSourceBundleDto, deliveryTrustedSourceBundleSha256 } from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { expect } from 'bun:test'
import type { SourceBuilderBinding } from '../mutation-config'
import {
	SOURCE_REVISION_BINDING_MIGRATIONS,
	type SourceRevisionBindingCeiling,
	sourceRevisionCompilerArtifacts,
	type SourceRevisionEnrollmentInput,
	SqlSourceRevisionBindings,
} from '../revision-binding'

export const revisionId = '019a042c-1122-7000-8000-000000000001'
export const revisionInput: SourceRevisionEnrollmentInput = {
	sourceBindingId: 'operator-source',
	revisionId,
	revisionDigest: 'a'.repeat(64),
	modelDigest: 'b'.repeat(64),
	modelPaths: ['src/app.ts'],
	compiledFilesSha256: 'e'.repeat(64),
	trustedSourceBundleSha256: 'f'.repeat(64),
	source: {
		provider: 'zerops',
		connectionId: 'connection',
		installationId: 42,
		owner: 'example',
		repository: 'app',
		ref: `refs/heads/fabrika/${revisionId}`,
		baseRef: 'refs/heads/main',
	},
	registration: { provider: 'zerops', appId: 'app', env: 'preview', sha256: 'c'.repeat(64) },
}
export const revisionCeiling: SourceRevisionBindingCeiling = {
	sourceBindingId: revisionInput.sourceBindingId,
	provider: 'zerops',
	binding: {
		appId: 'app',
		env: 'preview',
		registrationSha256: revisionInput.registration.sha256,
		connectionId: 'connection',
		githubAppId: '123',
		credentialSha256: 'd'.repeat(64),
		installationId: 42,
		repositoryId: 100,
		owner: 'example',
		repository: 'app',
		ref: 'refs/heads/fabrika/template',
		baseRef: 'refs/heads/main',
		allowedPaths: ['src/app.ts', 'fabrika.config.ts'],
		requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }],
	},
}

export async function verifyRevisionBindingPersistence(db: SqlDatabase) {
	for (const migration of SOURCE_REVISION_BINDING_MIGRATIONS) for (const statement of migration.statements) await db.prepare(statement).run()
	let ceilings: readonly SourceRevisionBindingCeiling[] = [revisionCeiling]
	const service = () => new SqlSourceRevisionBindings({ db, provider: 'zerops', ceilings: () => ceilings })
	await expect(service().resolverFor(revisionInput.source)).rejects.toThrow('forbidden')
	const [first, concurrent] = await Promise.all([service().enrollRevision(revisionInput), service().enrollRevision(revisionInput)])
	expect(concurrent).toEqual(first)
	expect(await service().enrollRevision(revisionInput)).toEqual(first)
	const resolver = await service().resolverFor(revisionInput.source, revisionId)
	expect(resolver.resolve(revisionInput.source, revisionInput.registration)).toEqual({
		...revisionCeiling.binding,
		ref: revisionInput.source.ref,
		allowedPaths: ['fabrika.config.ts', 'src/app.ts'],
	})
	await expect(service().resolverFor(revisionInput.source, 'different-revision')).rejects.toThrow('forbidden')
	for (
		const changed of [
			{ revisionDigest: 'f'.repeat(64) },
			{ modelDigest: 'f'.repeat(64) },
			{ modelPaths: [] },
			{ compiledFilesSha256: '0'.repeat(64) },
			{ trustedSourceBundleSha256: '0'.repeat(64) },
		]
	) {
		await expect(service().enrollRevision({ ...revisionInput, ...changed })).rejects.toThrow('conflict')
	}
	const changes: readonly Partial<SourceBuilderBinding>[] = [
		{ appId: 'different' },
		{ env: 'different' },
		{ registrationSha256: 'f'.repeat(64) },
		{ connectionId: 'different' },
		{ installationId: 43 },
		{ repositoryId: 101 },
		{ owner: 'different' },
		{ repository: 'different' },
		{ githubAppId: '124' },
		{ credentialSha256: 'f'.repeat(64) },
		{ baseRef: 'refs/heads/other' },
		{ ref: revisionInput.source.ref },
		{ allowedPaths: [...revisionCeiling.binding.allowedPaths, 'src/extra.ts'] },
		{ requiredChecks: [{ kind: 'check-run', name: 'test', appId: 12 }] },
	]
	for (const changed of changes) {
		ceilings = [{ ...revisionCeiling, binding: { ...revisionCeiling.binding, ...changed } }]
		expect(() => resolver.resolve(revisionInput.source, revisionInput.registration)).toThrow('forbidden')
		await expect(service().resolverFor(revisionInput.source)).rejects.toThrow('forbidden')
		await expect(service().enrollRevision(revisionInput)).rejects.toThrow()
	}
	ceilings = []
	expect(() => resolver.resolve(revisionInput.source, revisionInput.registration)).toThrow('forbidden')
	await expect(service().enrollRevision(revisionInput)).rejects.toThrow('forbidden')
	ceilings = [revisionCeiling]
	expect(await service().enrollRevision(revisionInput)).toEqual(first)
	const fresh = {
		...revisionInput,
		revisionId: '019a042c-1122-7000-8000-000000000002',
		source: { ...revisionInput.source, ref: 'refs/heads/fabrika/019a042c-1122-7000-8000-000000000002' },
	}
	await service().enrollRevision(fresh)
	const rows = await db.prepare('SELECT receipt_json FROM source_revision_bindings').all<{ receipt_json: string }>()
	expect(rows.results).toHaveLength(2)
	for (const row of rows.results) expect(JSON.parse(row.receipt_json)).toHaveProperty('ceilingSha256')
	const deletionRevisionId = '019a042c-1122-7000-8000-000000000003'
	const source = { ...revisionInput.source, ref: `refs/heads/fabrika/${deletionRevisionId}` }
	const modelFiles = [{ path: 'src/app.ts', content: null }]
	const modelDigest = await deliveryModelRevisionSha256(modelFiles)
	const draft: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: deletionRevisionId,
		source,
		registration: revisionInput.registration,
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'fabrika.config.ts', content: 'trusted config' }],
		sha256: '0'.repeat(64),
	}
	const bundle = { ...draft, sha256: await deliveryTrustedSourceBundleSha256(draft) }
	const deletion = { ...revisionInput, source, revisionId: deletionRevisionId, modelDigest, ...sourceRevisionCompilerArtifacts(bundle) }
	const receipt = await service().enrollRevision(deletion)
	expect(await service().enrollRevision(deletion)).toEqual(receipt)
	const deletionResolver = await service().resolverFor(source, deletionRevisionId, bundle, undefined, modelDigest)
	expect(deletionResolver.resolve(source, deletion.registration).ref).toBe(source.ref)
	for (const changed of [[], [{ path: 'src/app.ts', content: 'replacement bytes' }]]) {
		await expect(service().resolverFor(source, deletionRevisionId, bundle, undefined, await deliveryModelRevisionSha256(changed))).rejects.toThrow(
			'forbidden',
		)
	}
}
