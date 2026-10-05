import { deliveryTrustedSourceBundleSha256 } from '@fabrika/control-contract'
import { bindingSchema, canonicalJson } from '@fabrika/data-core'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { HostedTrustedCompiler } from '../../../builder-hosted-spike/src/hosted-compiler'
import { trustedCompilerFixture } from '../../../builder-hosted-spike/src/trusted-compiler.test'
import { createControlRepositories } from '../db'
import { RevisionSourceEnrollmentRepository } from '../db/revision-source-enrollments'
import { READ_ONLY_DELIVERY_COMPILATION } from '../delivery-compilation'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { deliveryEvidenceSha256 } from '../delivery-revision-evidence'
import { compileRevisionSource } from '../revision-source-compilation'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'

export async function revisionSourceFixture(backend: string) {
	const builder = await trustedCompilerFixture('cloudflare')
	const database: { db: SqlDatabase; close(): Promise<void> } = backend === 'postgres' ? await createPostgres('revision_source') : (() => {
		const h = createHarness()
		return { db: h.d1, close: async () => h.sqlite.close() }
	})()
	const repositories = createControlRepositories(database.db)
	const { binding, source } = builder.registration
	const { appId, environment } = binding.application
	await repositories.registry.createApp({
		id: appId,
		repoUrl: `github.com/${source.owner}/${source.repository}`,
		githubInstallationId: source.installationId,
	})
	await repositories.registry.upsertAppEnv({
		appId,
		env: environment,
		provider: 'cloudflare',
		namespaceId: null,
		providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
	})
	const registration = await deliveryRegistrationIdentity(repositories, appId, environment)
	const revisionSource = { ...source, ref: `refs/heads/fabrika/${builder.revision.id}` }
	const { projectId: _projectId, ...operatorRegistration } = builder.registration
	const actual = new HostedTrustedCompiler({
		store: builder.store,
		organizationId: binding.organizationId,
		registrations: [{ ...operatorRegistration, registration, source: { ...source, ref: 'refs/heads/fabrika/template' } }],
	})
	const hosted = { bindingId: binding.id, registration, source: { ...source, ref: 'refs/heads/fabrika/template' } }
	const data = {
		bindingId: binding.id,
		sourceBindingId: binding.sourceBindingId,
		dataRegistrationId: binding.dataRegistrationId,
		constraintsDigest: binding.dataConstraintsDigest,
		permissions: [{ action: 'records.read', scope: null }],
	}
	const evidence = await actual.compileEvidence({ ...builder.input, registration, source: revisionSource })
	const config = evidence.compiledFiles.find(file => file.path === '.fabrika/runtime/config.ts')
	const dataBindingText = config?.content.match(/^export const binding:.*? = (.+)$/m)?.[1]
	if (dataBindingText === undefined) throw new Error('Missing compiled data binding')
	const dataBinding = bindingSchema.parse(JSON.parse(dataBindingText))
	const input = {
		bindingId: binding.id,
		revisionId: builder.revision.id,
		revisionDigest: builder.revision.digest,
		datasetId: dataBinding.datasetId,
		modelDigest: await deliveryEvidenceSha256(canonicalJson(builder.definition)),
		revision: evidence.revision,
	}
	const options = {
		repositories,
		compiler: { compile: actual.compile.bind(actual), compilationSemantics: READ_ONLY_DELIVERY_COMPILATION },
		hostedBindings: () => JSON.stringify([hosted]),
		dataBindings: () => JSON.stringify([data]),
	}
	const storage = new RevisionSourceEnrollmentRepository(database.db)
	const reserve = async () => {
		const { compilation, fence } = await compileRevisionSource(options, input, AbortSignal.timeout(5000))
		return storage.reserve(compilation, fence)
	}
	return {
		builder,
		database,
		repositories,
		actual,
		options,
		input,
		storage,
		hosted,
		data,
		evidence,
		registration,
		reserve,
		close: async () => {
			builder.sqlite.close()
			await database.close()
		},
	}
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`compiler-pinned revision Source evidence on ${backend}`, () => {
		test('actual compiler output is durably pinned on the exact revision ref while the hosted marker stays static', async () => {
			const h = await revisionSourceFixture(backend)
			try {
				const registrationBefore = await deliveryRegistrationIdentity(h.repositories, h.registration.appId, h.registration.env)
				const compilation = await h.reserve()
				expect(compilation.bundle.source.ref).toBe(`refs/heads/fabrika/${h.input.revisionId}`)
				expect(compilation.bundle.source).toEqual({ ...h.hosted.source, ref: `refs/heads/fabrika/${h.input.revisionId}` })
				expect(compilation.bundle.compiledFiles).toEqual(h.evidence.compiledFiles)
				expect(compilation.bundle.modelPaths).toEqual(h.evidence.modelPaths)
				expect(compilation.bundle.sha256).toBe(await deliveryTrustedSourceBundleSha256(compilation.bundle))
				expect(await deliveryRegistrationIdentity(h.repositories, h.registration.appId, h.registration.env)).toEqual(registrationBefore)
				const marker = await h.database.db.prepare('SELECT binding_json FROM delivery_hosted_bindings').first<{ binding_json: string }>()
				expect(marker?.binding_json).toBe(JSON.stringify(h.hosted))
				const row = await h.database.db.prepare('SELECT compilation_json FROM delivery_revision_source_enrollments').first<{ compilation_json: string }>()
				expect(row?.compilation_json).toBe(JSON.stringify(compilation))
				await expect(compileRevisionSource(h.options, { ...h.input, modelPaths: ['malicious.ts'], compiledFiles: [] }, AbortSignal.timeout(5000)))
					.rejects.toBeDefined()
			} finally {
				await h.close()
			}
		})

		test('concurrent exact retries pin one output and a conflicting compiler output permanently blocks admission', async () => {
			const h = await revisionSourceFixture(backend)
			try {
				const results = await Promise.all(Array.from({ length: 3 }, h.reserve))
				for (const result of results) expect(result).toEqual(results[0])
				const before = await h.database.db.prepare('SELECT compilation_json FROM delivery_revision_source_enrollments').first<
					{ compilation_json: string }
				>()
				h.options.compiler.compile = async input => {
					const output = await h.actual.compile(input)
					return { ...output, compiledFiles: output.compiledFiles.map(file => ({ ...file, content: `${file.content}\n` })) }
				}
				await expect(h.reserve()).rejects.toMatchObject({ httpStatus: 409 })
				h.options.compiler.compile = h.actual.compile.bind(h.actual)
				await expect(h.reserve()).rejects.toMatchObject({ httpStatus: 409 })
				expect(await h.database.db.prepare('SELECT compilation_json FROM delivery_revision_source_enrollments').first<{ compilation_json: string }>())
					.toEqual(before)
			} finally {
				await h.close()
			}
		})

		test('registry drift during authoritative compilation refuses a reservation', async () => {
			const h = await revisionSourceFixture(backend)
			try {
				h.options.compiler.compile = async input => {
					const output = await h.actual.compile(input)
					await h.repositories.registry.updateApp(h.registration.appId, { buildCmd: 'changed' })
					return output
				}
				await expect(h.reserve()).rejects.toMatchObject({ httpStatus: 409 })
				expect((await h.database.db.prepare('SELECT * FROM delivery_revision_source_enrollments').all()).results).toHaveLength(0)
				expect(await h.repositories.delivery.hasHostedBinding(h.registration.appId, h.registration.env)).toBe(true)
			} finally {
				await h.close()
			}
		})
	})
}
