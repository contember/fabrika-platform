import { deliveryModelRevisionSha256, type DeliveryTrustedSourceBundleDto, deliveryTrustedSourceBundleSha256 } from '@fabrika/control-contract'
import { afterEach, expect, test } from 'bun:test'
import { createSourceBindingResolver } from '../mutation-config'
import { SOURCE_REVISION_BINDING_MIGRATIONS, sourceRevisionCompilerArtifacts, SqlSourceRevisionBindings } from '../revision-binding'
import { SourceTestDatabase } from './mutation-database'
import { revisionCeiling, revisionInput, verifyRevisionBindingPersistence } from './revision-binding-fixture'

const databases: SourceTestDatabase[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})
function database() {
	const db = new SourceTestDatabase()
	databases.push(db)
	return db
}

test('SQLite exact revision enrollment survives new composition, concurrent retries, conflicts and operator ceiling removal', async () => {
	await verifyRevisionBindingPersistence(database())
})

test('the original static binding rejects a real revision and private enrollment never installs its own migration', async () => {
	const staticResolver = createSourceBindingResolver({ provider: 'zerops', bindings: [revisionCeiling.binding] })
	expect(() => staticResolver.resolve(revisionInput.source, revisionInput.registration)).toThrow('forbidden')
	const db = database()
	const port = new SqlSourceRevisionBindings({ db, provider: 'zerops', ceilings: () => [revisionCeiling] })
	await expect(port.enrollRevision(revisionInput)).rejects.toThrow('unavailable')
	expect(db.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'source_revision_bindings'").get()).toBeNull()
})

test('private enrollment refuses arbitrary refs, forged coordinates, opaque IDs and provider changes before persistence', async () => {
	const db = database()
	const port = new SqlSourceRevisionBindings({ db, provider: 'zerops', ceilings: () => [revisionCeiling] })
	for (
		const source of [
			{ ...revisionInput.source, ref: 'refs/heads/fabrika/019a042c-1122-7000-8000-000000000002' },
			{ ...revisionInput.source, ref: 'refs/heads/other' },
			{ ...revisionInput.source, baseRef: 'refs/heads/other' },
			{ ...revisionInput.source, repository: 'other' },
			{ ...revisionInput.source, installationId: 99 },
		]
	) await expect(port.enrollRevision({ ...revisionInput, source })).rejects.toThrow('forbidden')
	await expect(port.enrollRevision({ ...revisionInput, sourceBindingId: 'other' })).rejects.toThrow('forbidden')
	await expect(port.enrollRevision({ ...revisionInput, registration: { ...revisionInput.registration, sha256: 'f'.repeat(64) } })).rejects.toThrow(
		'forbidden',
	)
	const foreign = new SqlSourceRevisionBindings({ db, provider: 'cloudflare', ceilings: () => [revisionCeiling] })
	await expect(foreign.enrollRevision(revisionInput)).rejects.toThrow('forbidden')
	expect(db.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'source_revision_bindings'").get()).toBeNull()
})

test('the synchronous enrolled resolver pins compiler model paths and trusted file bytes even after a fabricated bundle recomputes its own digest', async () => {
	const db = database()
	for (const migration of SOURCE_REVISION_BINDING_MIGRATIONS) for (const sql of migration.statements) await db.prepare(sql).run()
	const draft: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: revisionInput.revisionId,
		source: revisionInput.source,
		registration: revisionInput.registration,
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'fabrika.config.ts', content: 'trusted config' }],
		sha256: '0'.repeat(64),
	}
	const bundle = { ...draft, sha256: await deliveryTrustedSourceBundleSha256(draft) }
	const modelDigest = await deliveryModelRevisionSha256([{ path: 'src/app.ts', content: 'approved model' }])
	const input = { ...revisionInput, modelDigest, ...sourceRevisionCompilerArtifacts(bundle) }
	const port = new SqlSourceRevisionBindings({ db, provider: 'zerops', ceilings: () => [revisionCeiling] })
	await port.enrollRevision(input)
	const resolver = await port.resolverFor(input.source, input.revisionId, bundle, undefined, modelDigest)
	resolver.resolve(input.source, input.registration)
	bundle.compiledFiles = [{ path: 'fabrika.config.ts', content: 'fabricated config' }]
	bundle.sha256 = await deliveryTrustedSourceBundleSha256(bundle)
	expect(() => resolver.resolve(input.source, input.registration)).toThrow('forbidden')
	await expect(port.resolverFor(input.source, input.revisionId, bundle, undefined, modelDigest)).rejects.toThrow('forbidden')
	await expect(port.enrollRevision({ ...input, modelPaths: ['src/extra.ts'] })).rejects.toThrow('forbidden')
})
