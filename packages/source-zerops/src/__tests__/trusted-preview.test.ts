import { GitHubAppClient } from '@fabrika/github-app'
import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import { serializeZeropsSourceCredentialBundleV2, zeropsSourceCredentialEnvV2 } from '@fabrika/provider-zerops'
import { finalizeZeropsRuntimePlacement, planZeropsRuntimePlacement, zeropsRuntimeRolesFromAllocation } from '@fabrika/provider-zerops'
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { equipmentDefinition, id } from '../../../data-core/src/__tests__/sql-harness'
import { custodyDdl } from '../../../data-core/src/outbox-schema'
import { compileDefinitionInstall } from '../../../data-core/src/sql-schema'
import { allocation, config, descriptor } from '../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { compileFabrikaManifest } from '../../../provider-zerops/src/manifest'
import type { ZeropsRuntimePlacementState } from '../../../provider-zerops/src/namespace/runtime-placement'
import { GitHubConnection } from '../github-connection'
import { TarballRepositorySource } from '../repository'
import { createZeropsTrustedPreviewCollaborators, type ZeropsTrustedPreviewRegistration } from '../trusted-preview'
import { gitTar } from './archive-fixture'
import { SourceTestDatabase } from './mutation-database'

const revisionId = id(901), datasetId = id(902), generation = 'b'.repeat(64)
const receipt = { ...allocation, request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId } } }
const roles = zeropsRuntimeRolesFromAllocation(receipt)
const placement = finalizeZeropsRuntimePlacement(receipt, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
const manifest = compileFabrikaManifest({ ...config, target: { ...config.target, runtimeRoles: roles } }, 'preview', descriptor, placement)
const plan = planZeropsRuntimePlacement(manifest, placement)
const state: ZeropsRuntimePlacementState = {
	attemptId: 'attempt1',
	trustedProjectId: placement.trustedProjectId,
	executionProjectId: placement.executionProjectId,
	trustedServiceId: receipt.trustedServiceId,
	postgresServiceId: receipt.postgresServiceId,
	generatedServiceId: receipt.generatedServiceId,
	trustedVersionId: 'trusted-version',
	generatedVersionId: 'generated-version',
	processIds: [],
	userDataProcesses: [],
}
const databases: Database[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.close()
})

function sha256(text: string): string {
	return createHash('sha256').update(text).digest('hex')
}

async function fixture(privateRepository = false) {
	const definition = equipmentDefinition()
	definition.relations = []
	const compiled = await compileDefinitionInstall({ definition, dialect: 'postgres', datasetId, revisionId, generation, executionFence: 1 })
	const migration = compiled.statements.map(statement => {
		let index = 0
		const text = statement.text.replaceAll('?', () => {
			const value = statement.values[index++]
			if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
			if (typeof value === 'number') return String(value)
			throw new Error('Invalid compiled fixture literal')
		})
		return `${text};`
	}).concat(custodyDdl.map(text => `${text};`)).join('\n')
	const files = [
		{ path: 'zerops.yaml', content: descriptor.contents },
		{ path: '.fabrika/trusted.js', content: 'platform-owned trusted runtime' },
		{ path: 'src/server.js', content: 'generated runtime' },
		{ path: '.fabrika/install.sql', content: migration },
		{ path: 'operator-private.txt', content: 'must-not-upload' },
	]
	const registrations = files.map(file => ({ path: file.path, sha256: sha256(file.content) }))
	const registration: ZeropsTrustedPreviewRegistration = {
		placement: structuredClone(placement),
		schema: manifest.app.schema,
		datasetId,
		generation,
		executionFence: 1,
		definitionSha256: compiled.definitionDigest,
		migration: { path: '.fabrika/install.sql', contents: migration, sha256: sha256(migration) },
		files: {
			trusted: registrations.filter(file => file.path.startsWith('.fabrika/') || file.path === 'zerops.yaml'),
			generated: registrations.filter(file => file.path.startsWith('src/') || file.path === 'zerops.yaml'),
		},
	}
	const sqlite = new Database(':memory:')
	databases.push(sqlite)
	sqlite.exec('PRAGMA foreign_keys = ON')
	sqlite.exec('CREATE TABLE seed (value TEXT)')
	// The native SQL port accepts a whole migration as one transactional statement; SQLite's test driver needs exec for that statement.
	const single = new SourceTestDatabase(sqlite)
	const database: SqlDatabase = {
		prepare(text) {
			if (text !== migration) return single.prepare(text)
			const statement: SqlStatement = {
				bind: () => statement,
				first: async () => null,
				async all<T>(): Promise<SqlQueryResult<T>> {
					sqlite.exec(text.replaceAll(' COLLATE "C"', ''))
					return { results: [] }
				},
				async run() {
					sqlite.exec(text.replaceAll(' COLLATE "C"', ''))
					return { meta: { changes: 0 } }
				},
			}
			return statement
		},
		batch: statements => single.batch(statements),
	}
	let opened = 0, closed = 0, uploads = 0, downloads = 0
	let uploaded: Uint8Array | undefined
	let uploadFailure: 'none' | 'lost' | 'early' | 'cancel' = 'none'
	let databaseFailure: 'none' | 'lost' | 'foreign' = 'none'
	const controller = new AbortController()
	let tokenMints = 0
	let github: GitHubConnection | undefined
	if (privateRepository) {
		const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
		const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
		Object.assign(registration, { githubInstallationId: 1, privateSourceBinding: { connectionId: 'connection1', installationId: 1 } })
		github = await GitHubConnection.create({
			credentialSlotsV2: [{
				name: await zeropsSourceCredentialEnvV2('connection1'),
				credentialBundle: serializeZeropsSourceCredentialBundleV2({
					version: 2,
					connectionId: 'connection1',
					githubAppId: '123',
					privateKeyPem,
				}),
			}],
			createClient: input =>
				GitHubAppClient.create({
					...input,
					fetch: async (url, init) => {
						expect(String(url)).toBe('https://api.github.com/app/installations/1/access_tokens')
						expect(init?.method).toBe('POST')
						expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
						expect(init?.body).toBe(JSON.stringify({ repositories: [plan.repository.name], permissions: { contents: 'read' } }))
						tokenMints++
						return Response.json({
							token: 'source-only-read-token',
							expires_at: new Date(Date.now() + 3600_000).toISOString(),
							permissions: { contents: 'read' },
						})
					},
				}),
		})
	}
	const repository = new TarballRepositorySource({
		...(github === undefined ? {} : { github }),
		downloadFetch: async (url, init) => {
			downloads++
			expect(new Headers(init.headers).get('authorization')).toBe(
				privateRepository && url.startsWith('https://api.github.com/') ? 'Bearer source-only-read-token' : null,
			)
			if (url.startsWith('https://api.github.com/')) {
				return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/example/demo/tar.gz/aaaa' } })
			}
			return new Response(await gitTar(files, plan.commitSha))
		},
	})
	const ports = createZeropsTrustedPreviewCollaborators({
		resolveRegistration: async () => registration,
		openDatabase: async () => {
			opened++
			return {
				projectId: placement.trustedProjectId,
				serviceId: databaseFailure === 'foreign' ? 'foreign' : receipt.postgresServiceId,
				database: databaseFailure === 'lost'
					? {
						...database,
						async batch(statements) {
							await database.batch(statements)
							throw new Error('private-dsn lost reply')
						},
					}
					: database,
				async close() {
					closed++
				},
			}
		},
		repository,
		uploadFetch: async (url, init) => {
			uploads++
			expect(String(url)).toContain('https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?')
			expect(init.method).toBe('PUT')
			expect(init.redirect).toBe('error')
			expect(new Headers(init.headers).get('authorization')).toBeNull()
			if (uploadFailure === 'early') return new Response(null)
			const body = init.body
			if (!(body instanceof ReadableStream)) throw new Error('Missing role archive')
			uploaded = new Uint8Array(await new Response(body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
			if (uploadFailure === 'lost') throw new Error('secret upload-url reply lost')
			if (uploadFailure === 'cancel') controller.abort()
			return new Response(null)
		},
	})
	const install = () => ports.installData({ plan, state, schema: manifest.app.schema, signal: controller.signal })
	const upload = (role: 'trusted' | 'generated' = 'generated') =>
		ports.upload({
			plan,
			state,
			role,
			source: {
				runId: 'run1',
				repository: plan.repository,
				sourceIdentity: plan.sourceIdentity,
				...(privateRepository ? { githubInstallationId: 1 } : {}),
			},
			appVersionId: role === 'trusted' ? state.trustedVersionId : state.generatedVersionId,
			descriptorSha256: descriptor.sha256,
			signal: controller.signal,
			uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=secret',
		})
	return {
		registration,
		sqlite,
		ports,
		install,
		upload,
		controller,
		counts: () => ({ opened, closed, uploads, downloads }),
		tokenMints: () => tokenMints,
		archive: () => uploaded,
		setUploadFailure: (fault: typeof uploadFailure) => {
			uploadFailure = fault
		},
		setDatabaseFailure: (fault: typeof databaseFailure) => {
			databaseFailure = fault
		},
	}
}

function archiveText(bytes: Uint8Array | undefined): string {
	if (bytes === undefined) throw new Error('Archive missing')
	return new TextDecoder().decode(bytes)
}

describe('concrete private Zerops preview SQL and role Source upload', () => {
	test('installs the real compiled fresh DATA schema and durably binds the complete migration identity', async () => {
		const h = await fixture()
		expect(await h.install()).toMatchObject({
			state: 'installed',
			revisionId,
			postgresServiceId: receipt.postgresServiceId,
			appId: plan.appId,
			env: plan.env,
			datasetId,
			generation,
			migrationSha256: h.registration.migration.sha256,
		})
		const row = h.sqlite.query<{ evidence_json: string }, []>('SELECT evidence_json FROM fabrika_preview_install').get()
		if (!row) throw new Error('Receipt missing')
		const evidence: unknown = JSON.parse(row.evidence_json)
		expect(evidence).toMatchObject({
			appId: plan.appId,
			env: plan.env,
			revisionId,
			datasetId,
			generation,
			migrationSha256: h.registration.migration.sha256,
			commitSha: plan.commitSha,
			sourceDescriptorSha256: descriptor.sha256,
		})
		expect(h.sqlite.query('SELECT * FROM data_dataset_state').all()).toHaveLength(1)
		expect(h.counts()).toMatchObject({ opened: 1, closed: 1, uploads: 0 })
		await expect(h.install()).rejects.toThrow('outcome-unknown')
		expect(h.sqlite.query('SELECT * FROM fabrika_preview_install').all()).toHaveLength(1)
	})
	const mismatches: ('generation' | 'definition' | 'migration' | 'environment' | 'dataset')[] = [
		'generation',
		'definition',
		'migration',
		'environment',
		'dataset',
	]
	for (const mismatch of mismatches) {
		test(`refuses ${mismatch} drift without confirming an installation`, async () => {
			const h = await fixture()
			if (mismatch === 'generation') Object.assign(h.registration, { generation: 'c'.repeat(64) })
			if (mismatch === 'definition') Object.assign(h.registration, { definitionSha256: 'd'.repeat(64) })
			if (mismatch === 'migration') Object.assign(h.registration.migration, { contents: 'DROP TABLE seed;' })
			if (mismatch === 'environment') Object.assign(h.registration.placement, { env: 'prod' })
			if (mismatch === 'dataset') Object.assign(h.registration, { datasetId: id(903) })
			await expect(h.install()).rejects.toThrow()
			expect(h.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'fabrika_preview_install'").all()).toEqual([])
			expect(h.sqlite.query('SELECT * FROM seed').all()).toEqual([])
		})
	}
	test('lost SQL completion retains its exact receipt; foreign backend coordinates cannot install', async () => {
		const lost = await fixture()
		lost.setDatabaseFailure('lost')
		await expect(lost.install()).rejects.toThrow('outcome-unknown')
		expect(lost.sqlite.query('SELECT * FROM fabrika_preview_install').all()).toHaveLength(1)
		expect(lost.counts().closed).toBe(1)
		const foreign = await fixture()
		foreign.setDatabaseFailure('foreign')
		await expect(foreign.install()).rejects.toThrow('outcome-unknown')
		expect(foreign.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'data_dataset_state'").all()).toEqual([])
	})
	test('streams only generated compiler-attested files and never trusted SQL/code or private repository files', async () => {
		const h = await fixture()
		expect(await h.upload()).toEqual({
			appVersionId: state.generatedVersionId,
			sourceIdentity: plan.sourceIdentity,
			descriptorSha256: descriptor.sha256,
		})
		const tar = archiveText(h.archive())
		expect(tar).toContain('src/server.js')
		expect(tar).toContain('zerops.yaml')
		expect(tar).not.toContain('.fabrika/trusted.js')
		expect(tar).not.toContain('CREATE TABLE')
		expect(tar).not.toContain('must-not-upload')
		expect(h.counts()).toMatchObject({ uploads: 1, downloads: 2, opened: 0 })
	})
	test('trusted role receives its own exact runtime and migration; generated source is excluded', async () => {
		const h = await fixture()
		await h.upload('trusted')
		const tar = archiveText(h.archive())
		expect(tar).toContain('.fabrika/trusted.js')
		expect(tar).toContain('.fabrika/install.sql')
		expect(tar).not.toContain('src/server.js')
		expect(tar).not.toContain('must-not-upload')
	})
	test('private role upload uses the real Source connection and read-only App client; tokens never reach codeload or Zerops', async () => {
		const h = await fixture(true)
		await h.install()
		await h.upload()
		expect(h.tokenMints()).toBe(2)
		expect(archiveText(h.archive())).not.toContain('source-only-read-token')
	})
	test('wrong file digests and missing selected files break upload before a receipt is returned', async () => {
		for (const file of [{ path: 'src/server.js', sha256: 'f'.repeat(64) }, { path: 'missing.js', sha256: 'e'.repeat(64) }]) {
			const h = await fixture()
			Object.assign(h.registration.files, { generated: [file] })
			await expect(h.upload()).rejects.toThrow('outcome-unknown')
		}
	})
	test('refuses generated SQL projection and changed source identity before download or PUT', async () => {
		const h = await fixture()
		Object.assign(h.registration.files, { generated: [{ path: h.registration.migration.path, sha256: h.registration.migration.sha256 }] })
		await expect(h.upload()).rejects.toThrow('refused')
		expect(h.counts()).toEqual({ opened: 0, closed: 0, downloads: 0, uploads: 0 })
	})
	test('the migration digest must match the immutable repository commit before SQL opens', async () => {
		const h = await fixture()
		const changed = `${h.registration.migration.contents}\nINSERT INTO seed VALUES ('drift');`
		Object.assign(h.registration.migration, { contents: changed, sha256: sha256(changed) })
		Object.assign(h.registration.files, {
			trusted: h.registration.files.trusted.map(file => file.path === h.registration.migration.path ? { ...file, sha256: sha256(changed) } : file),
		})
		await expect(h.install()).rejects.toThrow()
		expect(h.counts().opened).toBe(0)
		expect(h.sqlite.query('SELECT * FROM seed').all()).toEqual([])
	})
	test('refuses changed candidate IDs, versions, commits, and upload destinations before dispatch', async () => {
		const h = await fixture()
		const input = {
			plan,
			state,
			role: 'generated',
			source: { runId: 'run1', repository: plan.repository, sourceIdentity: plan.sourceIdentity },
			appVersionId: state.generatedVersionId,
			descriptorSha256: descriptor.sha256,
			signal: h.controller.signal,
			uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=secret',
		}
		await expect(h.ports.upload({ ...input, role: 'generated', state: { ...state, generatedServiceId: 'foreign' } })).rejects.toThrow('refused')
		await expect(h.ports.upload({ ...input, role: 'generated', appVersionId: 'foreign-version' })).rejects.toThrow('refused')
		await expect(
			h.ports.upload({ ...input, role: 'generated', source: { ...input.source, sourceIdentity: { kind: 'published', commitSha: 'c'.repeat(40) } } }),
		).rejects.toThrow('refused')
		await expect(h.ports.upload({ ...input, role: 'generated', uploadUrl: 'https://example.com/upload?secret=secret' })).rejects.toThrow()
		expect(h.counts()).toEqual({ opened: 0, closed: 0, downloads: 0, uploads: 0 })
	})
	const faults: ('lost' | 'early' | 'cancel')[] = ['lost', 'early', 'cancel']
	for (const fault of faults) {
		test(`a ${fault} upload response cannot produce completion`, async () => {
			const h = await fixture()
			h.setUploadFailure(fault)
			await expect(h.upload()).rejects.toThrow('outcome-unknown')
			expect(h.counts().uploads).toBe(1)
		})
	}
	test('cancellation before dispatch causes no backend, download, or upload calls', async () => {
		const h = await fixture()
		h.controller.abort()
		await expect(h.install()).rejects.toThrow()
		await expect(h.upload()).rejects.toThrow()
		expect(h.counts()).toEqual({ opened: 0, closed: 0, downloads: 0, uploads: 0 })
	})
})
