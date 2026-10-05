import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { finalizeZeropsRuntimePlacement, planZeropsRuntimePlacement, zeropsRuntimeRolesFromAllocation } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { equipmentDefinition, id } from '../../../data-core/src/__tests__/sql-harness'
import { custodyDdl } from '../../../data-core/src/outbox-schema'
import { compileDefinitionInstall } from '../../../data-core/src/sql-schema'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { allocation, config, descriptor } from '../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { compileFabrikaManifest } from '../../../provider-zerops/src/manifest'
import { TarballRepositorySource } from '../repository'
import { createZeropsTrustedPreviewCollaborators, type ZeropsTrustedPreviewRegistration } from '../trusted-preview'
import { gitTar } from './archive-fixture'

if (!hasPostgres) console.warn(`trusted-preview-postgres.test.ts ${skipReason}`)

const revisionId = id(951), datasetId = id(952), generation = 'b'.repeat(64)
const allocated = { ...allocation, request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId } } }
const roles = zeropsRuntimeRolesFromAllocation(allocated)
const placement = finalizeZeropsRuntimePlacement(allocated, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
const manifest = compileFabrikaManifest({ ...config, target: { ...config.target, runtimeRoles: roles } }, 'preview', descriptor, placement)
const plan = planZeropsRuntimePlacement(manifest, placement)
const state = {
	attemptId: 'postgres-install',
	trustedProjectId: placement.trustedProjectId,
	executionProjectId: placement.executionProjectId,
	trustedServiceId: allocated.trustedServiceId,
	postgresServiceId: allocated.postgresServiceId,
	generatedServiceId: allocated.generatedServiceId,
	trustedVersionId: 'trusted-version',
	generatedVersionId: 'generated-version',
	processIds: [],
	userDataProcesses: [],
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

async function fixture() {
	const pg = await createPostgres('source_preview')
	try {
		const row = await pg.db.prepare('SELECT current_schema() AS schema').first<{ schema: string }>()
		if (row === null || postgresUrl === null) throw new Error('Missing isolated PostgreSQL schema')
		const url = postgresUrl, schema = row.schema
		const reopen = () => PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 1 })
		const definition = equipmentDefinition()
		definition.relations = []
		const compiled = await compileDefinitionInstall({ definition, dialect: 'postgres', datasetId, revisionId, generation, executionFence: 1 })
		const migration = compiled.statements.map(statement => {
			let index = 0
			const text = statement.text.replaceAll('?', () => {
				const value = statement.values[index++]
				if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
				if (typeof value === 'number') return String(value)
				throw new Error('Invalid compiled migration literal')
			})
			return `${text};`
		}).concat(custodyDdl.map(text => `${text};`)).join('\n')
		const registration: ZeropsTrustedPreviewRegistration = {
			placement,
			schema: manifest.app.schema,
			datasetId,
			generation,
			executionFence: 1,
			definitionSha256: compiled.definitionDigest,
			migration: { path: '.fabrika/install.sql', contents: migration, sha256: digest(migration) },
			files: {
				trusted: [{ path: '.fabrika/install.sql', sha256: digest(migration) }],
				generated: [{ path: 'src/server.js', sha256: digest('generated') }],
			},
		}
		const archive = await gitTar(
			[{ path: 'zerops.yaml', content: descriptor.contents }, { path: registration.migration.path, content: migration }],
			plan.commitSha,
		)
		let opened = 0, closed = 0, batches = 0, loseCompletion = false
		const ports = createZeropsTrustedPreviewCollaborators({
			resolveRegistration: async () => registration,
			repository: new TarballRepositorySource({
				downloadFetch: async (url, init) => {
					expect(new Headers(init.headers).get('authorization')).toBeNull()
					if (url.startsWith('https://api.github.com/')) {
						expect(url).toBe(`https://api.github.com/repos/${plan.repository.owner}/${plan.repository.name}/tarball/${plan.commitSha}`)
						return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/example/demo/tar.gz/aaaa' } })
					}
					expect(url).toBe('https://codeload.github.com/example/demo/tar.gz/aaaa')
					return new Response(archive)
				},
			}),
			openDatabase: async () => {
				opened++
				const connection = reopen()
				const database: SqlDatabase = {
					prepare: text => connection.prepare(text),
					async batch<T>(statements: Parameters<SqlDatabase['batch']>[0]) {
						batches++
						const result = await connection.batch<T>(statements)
						if (loseCompletion) throw new Error('SQL completion lost')
						return result
					},
				}
				return {
					projectId: placement.trustedProjectId,
					serviceId: allocated.postgresServiceId,
					database,
					async close() {
						closed++
						await connection.close()
					},
				}
			},
		})
		return {
			pg,
			reopen,
			registration,
			install: () => ports.installData({ plan, state, schema: manifest.app.schema, signal: new AbortController().signal }),
			counts: () => ({ opened, closed, batches }),
			loseCompletion: () => {
				loseCompletion = true
			},
		}
	} catch (error) {
		await pg.close()
		throw error
	}
}

test.skipIf(!hasPostgres)(
	'real PostgreSQL atomically installs the compiler migration and receipt; identical retry cannot adopt or reinstall',
	async () => {
		const h = await fixture()
		try {
			const installed = await h.install()
			expect(installed).toMatchObject({
				state: 'installed',
				datasetId,
				generation,
				revisionId,
				executionFence: 1,
				definitionSha256: h.registration.definitionSha256,
				migrationSha256: h.registration.migration.sha256,
			})
			const data = await h.pg.db.prepare('SELECT dataset_id, active_revision, generation, execution_fence FROM data_dataset_state').all()
			expect(data.results).toEqual([{ dataset_id: datasetId, active_revision: revisionId, generation, execution_fence: 1 }])
			const evidence = await h.pg.db.prepare('SELECT evidence_json FROM fabrika_preview_install').first<{ evidence_json: string }>()
			if (evidence === null) throw new Error('Missing installation evidence')
			expect(digest(evidence.evidence_json)).toBe(installed.evidenceSha256)
			expect(JSON.parse(evidence.evidence_json)).toMatchObject({
				datasetId,
				revisionId,
				generation,
				executionFence: 1,
				definitionSha256: installed.definitionSha256,
				migrationSha256: installed.migrationSha256,
				allocationSha256: roles.allocationSha256,
				commitSha: plan.commitSha,
				sourceDescriptorSha256: descriptor.sha256,
				postgresServiceId: allocated.postgresServiceId,
			})
			await expect(h.install()).rejects.toThrow('outcome-unknown')
			expect(await h.pg.db.prepare('SELECT evidence_json FROM fabrika_preview_install').first<{ evidence_json: string }>()).toEqual(evidence)
			expect((await h.pg.db.prepare('SELECT * FROM data_assertions').all()).results).toEqual([])
			expect(h.counts()).toEqual({ opened: 2, closed: 2, batches: 2 })
		} finally {
			await h.pg.close()
		}
	},
)

for (const mismatch of ['datasetId', 'generation', 'executionFence', 'definitionSha256']) {
	test.skipIf(!hasPostgres)(`real PostgreSQL rolls the complete migration and receipt back on ${mismatch} assertion failure`, async () => {
		const h = await fixture()
		try {
			Object.assign(h.registration, { [mismatch]: mismatch === 'datasetId' ? id(953) : mismatch === 'executionFence' ? 2 : 'c'.repeat(64) })
			await expect(h.install()).rejects.toThrow('outcome-unknown')
			const tables = await h.pg.db.prepare(
				"SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('data_dataset_state', 'data_definitions', 'fabrika_preview_install')",
			).all()
			expect(tables.results).toEqual([])
			expect(h.counts()).toEqual({ opened: 1, closed: 1, batches: 1 })
		} finally {
			await h.pg.close()
		}
	})
}

test.skipIf(!hasPostgres)('migration digest drift refuses before opening PostgreSQL', async () => {
	const h = await fixture()
	try {
		const contents = `${h.registration.migration.contents}\nSELECT 'foreign migration';`
		Object.assign(h.registration, {
			migration: { ...h.registration.migration, contents, sha256: digest(contents) },
			files: { ...h.registration.files, trusted: [{ path: h.registration.migration.path, sha256: digest(contents) }] },
		})
		await expect(h.install()).rejects.toThrow()
		expect(h.counts()).toEqual({ opened: 0, closed: 0, batches: 0 })
	} finally {
		await h.pg.close()
	}
})

test.skipIf(!hasPostgres)('lost real SQL completion remains unknown and its exact receipt resolves on a reopened connection', async () => {
	const h = await fixture()
	try {
		h.loseCompletion()
		await expect(h.install()).rejects.toThrow('outcome-unknown')
		expect(h.counts()).toEqual({ opened: 1, closed: 1, batches: 1 })
		const restarted = h.reopen()
		try {
			const row = await restarted.prepare('SELECT evidence_json FROM fabrika_preview_install WHERE dataset_id = ?').bind(datasetId).first<
				{ evidence_json: string }
			>()
			if (row === null) throw new Error('Lost completion has no durable receipt')
			expect(JSON.parse(row.evidence_json)).toMatchObject({
				datasetId,
				revisionId,
				generation,
				executionFence: 1,
				migrationSha256: h.registration.migration.sha256,
				definitionSha256: h.registration.definitionSha256,
				commitSha: plan.commitSha,
				sourceDescriptorSha256: descriptor.sha256,
				allocationSha256: roles.allocationSha256,
			})
			expect((await restarted.prepare('SELECT * FROM data_dataset_state').all()).results).toHaveLength(1)
		} finally {
			await restarted.close()
		}
	} finally {
		await h.pg.close()
	}
})
