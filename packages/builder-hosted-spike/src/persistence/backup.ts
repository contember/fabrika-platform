import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import { boundCreationSchema, projectBindingSchema } from '../bindings'
import { idempotencyKeySchema } from '../consumer/inputs'
import { BuilderError, idSchema, projectSchema, reviewSchema, type Revision, revisionSchema } from '../model'
import {
	artifactSchema,
	creationInputDigest,
	digestSchema,
	operationInputHash,
	operationSchema,
	policyEvidenceSchema,
	sha256,
	validateRevision,
} from './contracts'
import { readOperation, type SqlBuilderStore } from './repository'

const backupInventorySchema = z.object({
	createdAt: z.string().datetime(),
	projects: z.array(projectSchema.strict()).max(100_000),
	revisions: z.array(revisionSchema.strict()).max(100_000),
	reviews: z.array(reviewSchema.strict()).max(100_000),
	operations: z.array(z.object({ operation: operationSchema, idempotencyKey: z.string(), inputHash: digestSchema }).strict()).max(100_000),
	policyEvidence: z.array(policyEvidenceSchema).max(100_000),
	artifacts: z.array(z.object({ binding: artifactSchema, base64: z.string().max(1_333_336) }).strict()).max(100_000),
}).strict()
const legacyBackupSchema = z.object({
	format: z.literal(1),
	...backupInventorySchema.shape,
	projects: z.array(projectSchema.strict().refine((project) => project.bindingId === undefined, 'Format 1 cannot contain bound projects')).max(
		100_000,
	),
	revisions: z.array(revisionSchema.strict().refine((revision) => revision.definition === undefined, 'Format 1 cannot contain data definitions')).max(
		100_000,
	),
}).strict()
const creationRecordSchema = z.object({
	actor: z.string().min(1).max(200),
	idempotencyKey: idempotencyKeySchema,
	inputHash: digestSchema,
	projectId: idSchema,
}).strict()
const boundBackupSchema = z.object({
	format: z.literal(2),
	...backupInventorySchema.shape,
	projectBindings: z.array(projectBindingSchema).max(100_000),
	projectCreations: z.array(creationRecordSchema).max(100_000),
}).strict()
export const backupSchema = z.discriminatedUnion('format', [legacyBackupSchema, boundBackupSchema])
export type BuilderBackup = z.infer<typeof backupSchema>
const MAX_BACKUP_BYTES = 150_000_000

async function hasBindingTables(db: SqlDatabase, dialect: 'postgres' | 'sqlite'): Promise<boolean> {
	const sql = dialect === 'postgres'
		? "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('builder_project_bindings', 'builder_project_creations')"
		: "SELECT name AS table_name FROM sqlite_master WHERE type = 'table' AND name IN ('builder_project_bindings', 'builder_project_creations')"
	const { results } = await db.prepare(sql).all<unknown>()
	const names = results.map((row) => z.object({ table_name: z.enum(['builder_project_bindings', 'builder_project_creations']) }).parse(row).table_name)
	if (new Set(names).size !== names.length || names.length === 1) throw new BuilderError('Builder binding migration is incomplete', 503)
	return names.length === 2
}

/** Postgres uses a real repeatable-read snapshot; SQLite batch() supplies its own read snapshot. */
export async function exportBuilderBackup(store: SqlBuilderStore, blobs: BlobStore, dialect: 'postgres' | 'sqlite'): Promise<BuilderBackup> {
	const bound = await hasBindingTables(store.db, dialect)
	const statements = [
		store.db.prepare('SELECT document FROM builder_projects ORDER BY id'),
		store.db.prepare('SELECT document FROM builder_revisions ORDER BY id'),
		store.db.prepare('SELECT document FROM builder_reviews ORDER BY id'),
		store.db.prepare("SELECT document FROM builder_artifacts WHERE state = 'available' ORDER BY id"),
		store.db.prepare('SELECT * FROM builder_operations ORDER BY id'),
		store.db.prepare('SELECT document FROM builder_policy_evidence ORDER BY id'),
		...(bound
			? [
				store.db.prepare('SELECT * FROM builder_project_bindings ORDER BY project_id'),
				store.db.prepare('SELECT * FROM builder_project_creations ORDER BY project_id'),
			]
			: []),
	]
	if (dialect === 'postgres') statements.unshift(store.db.prepare('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'))
	const results = await store.db.batch<unknown>(statements)
	const offset = dialect === 'postgres' ? 1 : 0
	const rowSchema = z.object({ document: z.string() })
	function documents(index: number): unknown[] {
		return (results[offset + index]?.results ?? []).map((row) => JSON.parse(rowSchema.parse(row).document))
	}
	const projects = documents(0).map((value) => projectSchema.parse(value))
	const revisions = documents(1).map(validateRevision)
	const reviews = documents(2).map((value) => reviewSchema.parse(value))
	const operations = (results[offset + 4]?.results ?? []).map((row) => {
		const fields = z.object({ idempotency_key: z.string(), input_hash: digestSchema }).parse(row)
		const original = readOperation(row)
		const operation = original.status === 'queued' || original.status === 'running'
			? operationSchema.parse({
				...original,
				status: 'failed',
				finishedAt: new Date(store.now()).toISOString(),
				message: 'Interrupted in logical backup; external effects excluded.',
			})
			: original
		return { operation, idempotencyKey: fields.idempotency_key, inputHash: fields.input_hash }
	})
	const policyEvidence = documents(5).map((value) => policyEvidenceSchema.parse(value))
	const projectBindings = (results[offset + 6]?.results ?? []).map((value) => {
		const row = z.object({
			project_id: idSchema,
			binding_id: idSchema,
			organization_id: z.string(),
			created_by: z.string(),
			app_id: z.string(),
			environment: z.string(),
			document: z.string(),
		}).parse(value)
		const metadata = projectBindingSchema.parse(JSON.parse(row.document))
		if (
			metadata.projectId !== row.project_id || metadata.binding.id !== row.binding_id || metadata.binding.organizationId !== row.organization_id
			|| metadata.createdBy !== row.created_by || metadata.binding.application.appId !== row.app_id
			|| metadata.binding.application.environment !== row.environment
		) throw new BuilderError('Backup binding row mismatch', 400)
		return metadata
	})
	const projectCreations = (results[offset + 7]?.results ?? []).map((value) => {
		const row = z.object({ actor: z.string(), idempotency_key: z.string(), input_hash: digestSchema, project_id: idSchema }).parse(value)
		return creationRecordSchema.parse({ actor: row.actor, idempotencyKey: row.idempotency_key, inputHash: row.input_hash, projectId: row.project_id })
	})
	const artifacts: BuilderBackup['artifacts'] = []
	let inventoryBytes = Buffer.byteLength(
		JSON.stringify({ projects, revisions, reviews, operations, policyEvidence, ...(bound ? { projectBindings, projectCreations } : {}) }),
	)
	for (const value of documents(3)) {
		const binding = artifactSchema.parse(value)
		inventoryBytes += Math.ceil(binding.bytes / 3) * 4 + Buffer.byteLength(JSON.stringify(binding))
		if (inventoryBytes > MAX_BACKUP_BYTES) throw new BuilderError('Backup exceeds input bound', 400)
		const bytes = await store.verifyBlob(blobs, binding)
		artifacts.push({ binding, base64: Buffer.from(bytes).toString('base64') })
	}
	return validateBuilderBackup({
		...(bound ? { format: 2, projectBindings, projectCreations } : { format: 1 }),
		createdAt: new Date(store.now()).toISOString(),
		projects,
		revisions,
		reviews,
		operations,
		policyEvidence,
		artifacts,
	})
}

/** Validate every reference and object digest before touching a destination database or bucket. */
export function validateBuilderBackup(value: unknown): BuilderBackup {
	const backup = backupSchema.parse(value)
	if (Buffer.byteLength(JSON.stringify(backup)) > MAX_BACKUP_BYTES) throw new BuilderError('Backup exceeds input bound', 400)
	const projects = new Map(backup.projects.map((project) => [project.id, project]))
	const revisions = new Map(backup.revisions.map((revision) => [revision.id, validateRevision(revision)]))
	const operations = new Map(backup.operations.map((item) => [item.operation.id, item.operation]))
	if (operations.size !== backup.operations.length || new Set(backup.policyEvidence.map((item) => item.id)).size !== backup.policyEvidence.length) {
		throw new BuilderError('Duplicate backup operation or policy ID', 400)
	}
	if (
		projects.size !== backup.projects.length || revisions.size !== backup.revisions.length
		|| new Set(backup.reviews.map((review) => review.id)).size !== backup.reviews.length
		|| new Set(backup.artifacts.map((item) => item.binding.id)).size !== backup.artifacts.length
	) throw new BuilderError('Duplicate backup inventory ID', 400)
	if (new Set(backup.artifacts.map((item) => item.binding.key)).size !== backup.artifacts.length) {
		throw new BuilderError('Duplicate backup artifact object key', 400)
	}
	for (const revision of revisions.values()) {
		if (!projects.has(revision.projectId) || (revision.parentId !== null && revisions.get(revision.parentId)?.projectId !== revision.projectId)) {
			throw new BuilderError('Backup revision reference mismatch', 400)
		}
	}
	for (const project of projects.values()) {
		if (revisions.get(project.currentRevision)?.projectId !== project.id) throw new BuilderError('Backup project reference mismatch', 400)
	}
	if (backup.format === 2) {
		const roots = new Map<string, { revision: Revision; count: number }>()
		for (const revision of revisions.values()) {
			if (revision.parentId === null) roots.set(revision.projectId, { revision, count: (roots.get(revision.projectId)?.count ?? 0) + 1 })
		}
		const bindings = new Map(backup.projectBindings.map((metadata) => [metadata.projectId, metadata]))
		const creations = new Map(backup.projectCreations.map((creation) => [creation.projectId, creation]))
		const bindingIds = new Set(backup.projectBindings.map((metadata) => metadata.binding.id))
		const destinations = new Set(
			backup.projectBindings.map((metadata) => JSON.stringify([metadata.binding.application.appId, metadata.binding.application.environment])),
		)
		const creationKeys = new Set(backup.projectCreations.map((creation) => JSON.stringify([creation.actor, creation.idempotencyKey])))
		if (
			bindings.size !== backup.projectBindings.length || bindingIds.size !== bindings.size || destinations.size !== bindings.size
			|| creations.size !== backup.projectCreations.length || creationKeys.size !== creations.size || creations.size !== bindings.size
		) throw new BuilderError('Duplicate backup binding, destination or creation identity', 400)
		for (const metadata of bindings.values()) {
			const project = projects.get(metadata.projectId)
			if (
				!project || project.bindingId !== metadata.binding.id || project.organizationId !== metadata.binding.organizationId
				|| project.createdBy !== metadata.createdBy || !creations.has(project.id)
			) throw new BuilderError('Backup project binding reference mismatch', 400)
		}
		for (const project of projects.values()) {
			if ((project.bindingId !== undefined) !== bindings.has(project.id)) throw new BuilderError('Backup project binding inventory is incomplete', 400)
		}
		for (const revision of revisions.values()) {
			if (bindings.has(revision.projectId) && !revision.definition) throw new BuilderError('Backup bound revision definition missing', 400)
		}
		for (const creation of creations.values()) {
			const metadata = bindings.get(creation.projectId)
			const project = projects.get(creation.projectId)
			const entry = roots.get(creation.projectId)
			const root = entry?.revision
			if (
				!metadata || !project || entry?.count !== 1 || !root || root.createdBy !== creation.actor || project.createdBy !== creation.actor
				|| root.createdAt !== project.createdAt
			) {
				throw new BuilderError('Backup project creation reference mismatch', 400)
			}
			const input = boundCreationSchema.parse({
				bindingId: metadata.binding.id,
				name: project.name,
				brief: project.brief,
				plan: root.plan,
				definition: root.definition,
				idempotencyKey: creation.idempotencyKey,
			})
			const hash = creationInputDigest(input, metadata.binding, root.files)
			if (hash !== creation.inputHash) throw new BuilderError('Backup bound creation input hash mismatch', 400)
		}
	}
	for (const review of backup.reviews) {
		if (revisions.get(review.revisionId)?.projectId !== review.projectId) throw new BuilderError('Backup review reference mismatch', 400)
	}
	const keys = new Set<string>()
	for (const { operation, idempotencyKey, inputHash } of backup.operations) {
		const key = JSON.stringify([operation.actor, idempotencyKey])
		if (keys.has(key) || operationInputHash(operation) !== inputHash) throw new BuilderError('Backup idempotency inventory mismatch', 400)
		keys.add(key)
		if (revisions.get(operation.revisionId)?.projectId !== operation.projectId) throw new BuilderError('Backup operation reference mismatch', 400)
	}
	for (const evidence of backup.policyEvidence) {
		if (!operations.has(evidence.operationId)) throw new BuilderError('Backup policy reference mismatch', 400)
	}
	for (const { binding, base64 } of backup.artifacts) {
		const bytes = Buffer.from(base64, 'base64')
		if (
			bytes.toString('base64') !== base64 || bytes.byteLength !== binding.bytes || sha256(bytes) !== binding.digest
			|| binding.key !== `builder/artifacts/${binding.id}/${binding.digest}`
			|| revisions.get(binding.revisionId)?.digest !== binding.revisionDigest || operations.get(binding.operationId)?.revisionId !== binding.revisionId
			|| operations.get(binding.operationId)?.kind !== 'check'
		) throw new BuilderError('Backup artifact inventory mismatch', 400)
	}
	const artifacts = new Map(backup.artifacts.map((item) => [item.binding.id, item.binding]))
	for (const operation of operations.values()) {
		if (operation.artifactId === null) continue
		const binding = artifacts.get(operation.artifactId)
		if (!binding || operation.kind !== 'check' || binding.operationId !== operation.id || binding.revisionId !== operation.revisionId) {
			throw new BuilderError('Backup operation artifact reference mismatch', 400)
		}
	}
	return backup
}

/** The caller supplies a fresh, migrated database and a separate restore bucket. No external jobs are restored. */
export async function restoreBuilderBackup(store: SqlBuilderStore, blobs: BlobStore, value: unknown): Promise<void> {
	const backup = validateBuilderBackup(value)
	const counts = z.object({
		projects: z.coerce.number().int().nonnegative(),
		operations: z.coerce.number().int().nonnegative(),
		artifacts: z.coerce.number().int().nonnegative(),
		executions: z.coerce.number().int().nonnegative(),
	}).parse(
		await store.db.prepare(
			'SELECT (SELECT COUNT(*) FROM builder_projects) AS projects, (SELECT COUNT(*) FROM builder_operations) AS operations, (SELECT COUNT(*) FROM builder_artifacts) AS artifacts, (SELECT COUNT(*) FROM builder_execution_attempts) AS executions',
		).first<unknown>(),
	)
	if (counts.executions) throw new BuilderError('Restore destination contains execution custody; operator recovery required', 503)
	if (counts.projects || counts.operations || counts.artifacts) throw new BuilderError('Restore destination must be empty')
	if (backup.format === 2) {
		const boundCounts = z.object({ bindings: z.coerce.number().int().nonnegative(), creations: z.coerce.number().int().nonnegative() }).parse(
			await store.db.prepare(
				'SELECT (SELECT COUNT(*) FROM builder_project_bindings) AS bindings, (SELECT COUNT(*) FROM builder_project_creations) AS creations',
			).first<unknown>(),
		)
		if (boundCounts.bindings || boundCounts.creations) throw new BuilderError('Restore destination contains binding or creation identities')
	}
	const sourceBytes = backup.revisions.reduce((sum, revision) => sum + Buffer.byteLength(JSON.stringify(revision)), 0)
		+ (backup.format === 2 ? backup.projectBindings.reduce((sum, metadata) => sum + Buffer.byteLength(JSON.stringify(metadata)), 0) : 0)
	const artifactBytes = backup.artifacts.reduce((sum, item) => sum + item.binding.bytes, 0)
	if (
		backup.projects.length > store.limits.maxProjects || sourceBytes > store.limits.maxSourceBytes || artifactBytes > store.limits.maxArtifactBytes
		|| backup.operations.length > store.limits.maxOperations || backup.reviews.length > store.limits.maxReviews
	) throw new BuilderError('Restore inventory exceeds configured quota')
	// Fresh keys are destination-owned; the source bucket must never be supplied as the restore bucket.
	for (const { binding, base64 } of backup.artifacts) await blobs.put(binding.key, new Uint8Array(Buffer.from(base64, 'base64')).buffer)
	const statements = [
		...backup.projects.map((project) =>
			store.db.prepare('INSERT INTO builder_projects VALUES (?, ?, ?)').bind(project.id, project.currentRevision, JSON.stringify(project))
		),
		...backup.revisions.map((revision) =>
			store.db.prepare('INSERT INTO builder_revisions VALUES (?, ?, ?)').bind(revision.id, revision.projectId, JSON.stringify(revision))
		),
		...backup.reviews.map((review) =>
			store.db.prepare('INSERT INTO builder_reviews VALUES (?, ?, ?, ?)').bind(review.id, review.projectId, review.revisionId, JSON.stringify(review))
		),
		...backup.projects.flatMap((project) =>
			['preview', 'staging'].map((kind) => store.db.prepare('INSERT INTO builder_selections VALUES (?, ?, 0, NULL)').bind(project.id, kind))
		),
	]
	if (backup.format === 2) {
		for (const metadata of backup.projectBindings) {
			statements.push(
				store.db.prepare(
					'INSERT INTO builder_project_bindings (project_id, binding_id, organization_id, created_by, app_id, environment, document) VALUES (?, ?, ?, ?, ?, ?, ?)',
				).bind(
					metadata.projectId,
					metadata.binding.id,
					metadata.binding.organizationId,
					metadata.createdBy,
					metadata.binding.application.appId,
					metadata.binding.application.environment,
					JSON.stringify(metadata),
				),
			)
		}
		for (const creation of backup.projectCreations) {
			statements.push(
				store.db.prepare('INSERT INTO builder_project_creations (actor, idempotency_key, input_hash, project_id) VALUES (?, ?, ?, ?)').bind(
					creation.actor,
					creation.idempotencyKey,
					creation.inputHash,
					creation.projectId,
				),
			)
		}
	}
	for (const { operation, idempotencyKey, inputHash } of backup.operations) {
		const status = operation.status === 'queued' || operation.status === 'running' ? 'failed' : operation.status
		statements.push(
			store.db.prepare(
				`INSERT INTO builder_operations (id, project_id, revision_id, kind, actor, idempotency_key, input_hash, status, attempts, fence, holder, lease_until, cancel_requested, artifact_id, created_at, finished_at, message)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?)`,
			).bind(
				operation.id,
				operation.projectId,
				operation.revisionId,
				operation.kind,
				operation.actor,
				idempotencyKey,
				inputHash,
				status,
				operation.attempts,
				operation.fence,
				operation.cancelRequested ? 1 : 0,
				operation.artifactId,
				operation.createdAt,
				operation.finishedAt ?? backup.createdAt,
				operation.status === status ? operation.message : 'Interrupted by isolated restore; external effects disabled.',
			),
		)
	}
	for (const evidence of backup.policyEvidence) {
		statements.push(
			store.db.prepare('INSERT INTO builder_policy_evidence VALUES (?, ?, ?, ?)').bind(
				evidence.id,
				evidence.operationId,
				evidence.fence,
				JSON.stringify(evidence),
			),
		)
	}
	for (const { binding } of backup.artifacts) {
		statements.push(
			store.db.prepare("INSERT INTO builder_artifacts VALUES (?, ?, ?, ?, 'available', ?)").bind(
				binding.id,
				binding.operationId,
				binding.revisionId,
				binding.bytes,
				JSON.stringify(binding),
			),
		)
	}
	statements.push(
		store.db.prepare('UPDATE builder_quota SET projects = ?, source_bytes = ?, artifact_bytes = ?, active_operations = 0 WHERE id = 1').bind(
			backup.projects.length,
			sourceBytes,
			artifactBytes,
		),
	)
	await store.db.batch(statements)
}

export async function writeBuilderBackup(path: string, backup: BuilderBackup): Promise<void> {
	validateBuilderBackup(backup)
	await Bun.write(path, JSON.stringify(backup))
}

export async function readBuilderBackup(path: string): Promise<BuilderBackup> {
	if (Bun.file(path).size > MAX_BACKUP_BYTES) throw new BuilderError('Backup exceeds input bound', 400)
	const value: unknown = await Bun.file(path).json()
	return validateBuilderBackup(value)
}

export async function builderRestoreHasNoReplays(db: SqlDatabase): Promise<boolean> {
	const row = z.object({ count: z.coerce.number().int().nonnegative() }).parse(
		await db.prepare(
			"SELECT (SELECT COUNT(*) FROM builder_outbox) + (SELECT COUNT(*) FROM builder_operations WHERE status IN ('queued', 'running')) + (SELECT COUNT(*) FROM builder_selections WHERE candidate_id IS NOT NULL) + (SELECT COUNT(*) FROM builder_execution_attempts WHERE stopped = 0) AS count",
		).first<unknown>(),
	)
	return row.count === 0
}
