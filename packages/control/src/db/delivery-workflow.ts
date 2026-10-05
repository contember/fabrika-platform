import {
	assertDeliveryPublicationIntent,
	assertDeliveryPublishedRevision,
	assertDeliverySourceOperationStatus,
	type DeliveryDecisionDto,
	type DeliveryDelegatedActorDto,
	type DeliveryPublicationIntentDto,
	type DeliveryRevisionDto,
	type DeliverySourceOperationIdentityDto,
	type DeliverySourceOperationRequestDto,
	type DeliverySourceOperationStatusDto,
	type DeliveryTrustedSourceBundleDto,
	parseCreateDeliveryPullRequestRequest,
	parseDeliveryDelegatedActor,
	parseDeliveryPublicationIntent,
	parseDeliverySourceOperationIdentity,
	parseDeliverySourceOperationStatus,
	parseDeliveryTrustedSourceBundle,
	parseMergeDeliveryPullRequestRequest,
	parsePublishDeliveryRevisionRequest,
} from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { parseDeliveryCompilationReservation } from '../delivery-compilation'
import { captureDeliveryRegistryFence, captureHostedBindingRegistryFence, type DeliveryRegistryFence } from './delivery-admission'
import type { RunRow } from './runs'

interface PublicationRow {
	operation_id: string
	publication_id: string
	input_json: string
	actor_json: string
	reservation_json: string
	intent_json: string | null
	bundle_json: string | null
}

interface CompilationRow {
	owner_id: string
	read_only: number
	output_sha256: string | null
	conflicted: number
}

export interface StoredDeliveryPublication {
	readonly operationId: string
	readonly inputJson: string
	readonly actor: DeliveryDelegatedActorDto
	readonly intent: DeliveryPublicationIntentDto
	readonly bundle: DeliveryTrustedSourceBundleDto
}

interface OperationRow {
	operation_id: string
	identity_json: string
	request_json: string
	state: string
	status_json: string | null
}

export interface StoredDeliveryOperation {
	readonly identity: DeliverySourceOperationIdentityDto
	readonly request: DeliverySourceOperationRequestDto
	readonly dispatched: boolean
	readonly status: DeliverySourceOperationStatusDto | null
}

export class DeliveryWorkflowConflict extends Error {
	constructor() {
		super('delivery operation identity changed')
	}
}

export class DeliveryWorkflowRepository {
	constructor(private readonly db: SqlDatabase) {}

	captureRegistryFence(appId: string, env: string): Promise<DeliveryRegistryFence> {
		return captureDeliveryRegistryFence(this.db, appId, env)
	}

	captureHostedEnrollmentFence(appId: string, env: string): Promise<DeliveryRegistryFence> {
		return captureHostedBindingRegistryFence(this.db, appId, env)
	}

	async admitRun(run: RunRow, fence: DeliveryRegistryFence, decision: DeliveryDecisionDto | null): Promise<boolean> {
		const decisionFence = decision === null
			? 'AND delivery_decision_id IS NULL AND NOT EXISTS (SELECT 1 FROM delivery_hosted_bindings WHERE app_id = runs.app_id AND env = runs.env)'
			: `AND EXISTS (SELECT 1 FROM delivery_decisions WHERE decision_id = runs.delivery_decision_id
			AND decision_json = ? AND revoked_at IS NULL)
			AND ? > ?
			AND EXISTS (SELECT 1 FROM delivery_platform_policy WHERE id = 1 AND revision = ?)
			AND COALESCE((SELECT revision FROM delivery_project_policy WHERE app_id = runs.app_id), 0) = ?
			AND (CAST(? AS TEXT) IS NULL OR EXISTS (SELECT 1 FROM delivery_approvals WHERE decision_id = runs.delivery_decision_id AND approval_id = ? AND revoked_at IS NULL))`
		const bindings = decision === null
			? []
			: [
				JSON.stringify(decision),
				decision.expiresAt,
				Math.floor(Date.now() / 1000),
				decision.policy.platformRevision,
				decision.policy.projectRevision ?? 0,
				decision.approvalId ?? null,
				decision.approvalId ?? null,
			]
		return await this.db.prepare(`SELECT id FROM runs WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL
			AND app_id = ? AND env = ? AND ref = ? AND trigger = ? AND (commit_sha = ? OR (commit_sha IS NULL AND CAST(? AS TEXT) IS NULL))
			AND ${fence.predicate} ${decisionFence}`)
			.bind(run.id, run.app_id, run.env, run.ref, run.trigger, run.commit_sha, run.commit_sha, ...fence.bindings, ...bindings).first<{ id: string }>()
			!== null
	}

	async matchesRegistryFence(fence: DeliveryRegistryFence): Promise<boolean> {
		return await this.db.prepare(`SELECT 1 AS valid WHERE ${fence.predicate}`).bind(...fence.bindings).first<{ valid: number }>() !== null
	}

	async hasPublicationForApp(appId: string): Promise<boolean> {
		return await this.db.prepare('SELECT operation_id FROM delivery_publications WHERE app_id = ? LIMIT 1').bind(appId)
			.first<{ operation_id: string }>() !== null
	}

	async reservePublication(input: {
		operationId: string
		publicationId: string
		revisionId: string
		appId: string
		env: string
		inputJson: string
		actor: DeliveryDelegatedActorDto
		reservationJson: string
		compilerOwnerId: string
		readOnlyCompiler: boolean
	}): Promise<boolean> {
		const results = await this.db.batch<{ operation_id: string }>([
			this.db.prepare(`INSERT INTO delivery_publications
			(operation_id, publication_id, revision_id, app_id, env, input_json, actor_json, reservation_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (operation_id) DO NOTHING RETURNING operation_id`)
				.bind(
					input.operationId,
					input.publicationId,
					input.revisionId,
					input.appId,
					input.env,
					input.inputJson,
					JSON.stringify(input.actor),
					input.reservationJson,
				),
			this.db.prepare(`INSERT INTO delivery_compilation_claims (operation_id, owner_id, read_only)
				SELECT operation_id, ?, ? FROM delivery_publications WHERE operation_id = ? AND publication_id = ?
				ON CONFLICT (operation_id) DO NOTHING`)
				.bind(input.compilerOwnerId, input.readOnlyCompiler ? 1 : 0, input.operationId, input.publicationId),
		])
		return results[0]?.results.length === 1
	}

	async pendingCompilation(operationId: string) {
		const publication = await this.db.prepare('SELECT * FROM delivery_publications WHERE operation_id = ?').bind(operationId).first<PublicationRow>()
		if (publication === null || publication.intent_json !== null) return null
		const claim = await this.compilationClaim(operationId)
		if (claim === null) return null
		if (claim.conflicted !== 0) throw new DeliveryWorkflowConflict()
		return {
			publicationId: publication.publication_id,
			reservation: parseDeliveryCompilationReservation(JSON.parse(publication.reservation_json)),
			ownerId: claim.owner_id,
			readOnly: claim.read_only === 1,
		}
	}

	async reclaimReadOnlyCompilation(operationId: string, priorOwnerId: string, ownerId: string): Promise<boolean> {
		return await this.db.prepare(`UPDATE delivery_compilation_claims SET owner_id = ?
			WHERE operation_id = ? AND owner_id = ? AND read_only = 1 AND conflicted = 0
			AND EXISTS (SELECT 1 FROM delivery_publications WHERE operation_id = ? AND intent_json IS NULL)
			RETURNING operation_id`).bind(ownerId, operationId, priorOwnerId, operationId).first<{ operation_id: string }>() !== null
	}

	async conflictCompilation(operationId: string): Promise<void> {
		await this.db.prepare('UPDATE delivery_compilation_claims SET conflicted = 1 WHERE operation_id = ?').bind(operationId).run()
	}

	private compilationClaim(operationId: string): Promise<CompilationRow | null> {
		return this.db.prepare('SELECT owner_id, read_only, output_sha256, conflicted FROM delivery_compilation_claims WHERE operation_id = ?')
			.bind(operationId).first<CompilationRow>()
	}

	async publicationRetry(
		operationId: string,
		inputJson: string,
		actor: DeliveryDelegatedActorDto,
	): Promise<StoredDeliveryPublication | null | 'pending'> {
		const row = await this.db.prepare('SELECT * FROM delivery_publications WHERE operation_id = ?').bind(operationId).first<PublicationRow>()
		if (row === null) return null
		if (row.input_json !== inputJson || row.actor_json !== JSON.stringify(parseDeliveryDelegatedActor(actor))) throw new DeliveryWorkflowConflict()
		return row.intent_json === null ? 'pending' : this.decodePublication(row)
	}

	async getPublication(publicationId: string): Promise<StoredDeliveryPublication | null> {
		const row = await this.db.prepare('SELECT * FROM delivery_publications WHERE publication_id = ?').bind(publicationId).first<PublicationRow>()
		return row === null || row.intent_json === null ? null : this.decodePublication(row)
	}

	async findPublishedPublication(revision: DeliveryRevisionDto, actor?: DeliveryDelegatedActorDto): Promise<StoredDeliveryPublication | null> {
		const rows = await this.db.prepare(
			`SELECT p.* FROM delivery_publications p WHERE revision_id = ? AND app_id = ? AND env = ? AND intent_json IS NOT NULL
			AND EXISTS (SELECT 1 FROM delivery_operation_outbox o WHERE o.publication_id = p.publication_id AND o.status_json IS NOT NULL)`,
		)
			.bind(revision.revisionId, revision.registration.appId, revision.registration.env).all<PublicationRow>()
		let selected: StoredDeliveryPublication | null = null
		for (const row of rows.results) {
			if (actor !== undefined && JSON.stringify(parseDeliveryDelegatedActor(JSON.parse(row.actor_json))) !== JSON.stringify(actor)) continue
			if (JSON.stringify(await this.publishedRevision(row.publication_id)) !== JSON.stringify(revision)) continue
			const stored = await this.decodePublication(row)
			if (selected !== null) throw new DeliveryWorkflowConflict()
			selected = stored
		}
		return selected
	}

	async publishedRevision(publicationId: string) {
		return (await this.publishedReceipt(publicationId))?.revision ?? null
	}

	async publishedReceipt(publicationId: string) {
		const rows = await this.db.prepare('SELECT * FROM delivery_operation_outbox WHERE publication_id = ? AND status_json IS NOT NULL')
			.bind(publicationId).all<OperationRow>()
		for (const row of rows.results) {
			if (row.status_json === null) continue
			const operation = await this.getOperation(row.operation_id)
			if (operation === null || operation.request.kind !== 'publish') continue
			const status = parseDeliverySourceOperationStatus(JSON.parse(row.status_json))
			assertDeliverySourceOperationStatus(operation.identity, status)
			if (status.state === 'completed' && status.operation === 'publish' && status.result.publicationId === publicationId) {
				return assertDeliveryPublishedRevision(operation.request.request, operation.request.intent, operation.identity.actor, status.result)
			}
		}
		return null
	}

	async completePublication(
		operationId: string,
		intent: DeliveryPublicationIntentDto,
		bundle: DeliveryTrustedSourceBundleDto,
		compilerOwnerId: string,
	): Promise<boolean> {
		const parsed = await assertDeliveryPublicationIntent(intent, bundle)
		// Every reader, including a fenced predecessor, must agree with the first validated output.
		await this.db.prepare(`UPDATE delivery_compilation_claims SET output_sha256 = COALESCE(output_sha256, ?),
			conflicted = CASE WHEN output_sha256 IS NOT NULL AND output_sha256 <> ? THEN 1 ELSE conflicted END WHERE operation_id = ?`)
			.bind(bundle.sha256, bundle.sha256, operationId).run()
		const claim = await this.compilationClaim(operationId)
		if (claim === null || claim.conflicted !== 0 || claim.output_sha256 !== bundle.sha256) throw new DeliveryWorkflowConflict()
		const row = await this.db.prepare(`UPDATE delivery_publications SET intent_json = ?, bundle_json = ?
			WHERE operation_id = ? AND publication_id = ? AND intent_json IS NULL
			AND EXISTS (SELECT 1 FROM delivery_compilation_claims WHERE operation_id = ? AND owner_id = ? AND output_sha256 = ? AND conflicted = 0)
			RETURNING operation_id`)
			.bind(
				JSON.stringify(parsed),
				JSON.stringify(parseDeliveryTrustedSourceBundle(bundle)),
				operationId,
				parsed.publication.publicationId,
				operationId,
				compilerOwnerId,
				bundle.sha256,
			)
			.first<{ operation_id: string }>()
		return row !== null
	}

	async reserveOperation(identity: DeliverySourceOperationIdentityDto, request: DeliverySourceOperationRequestDto): Promise<StoredDeliveryOperation> {
		const identityJson = JSON.stringify(parseDeliverySourceOperationIdentity(identity))
		const requestJson = JSON.stringify(parseOperation(request))
		await this.db.prepare(`INSERT INTO delivery_operation_outbox (operation_id, identity_json, request_json, state, publication_id)
			VALUES (?, ?, ?, 'ready', ?) ON CONFLICT (operation_id) DO NOTHING`)
			.bind(identity.operationId, identityJson, requestJson, request.kind === 'publish' ? request.request.publicationId : null).run()
		const stored = await this.getOperation(identity.operationId)
		if (stored === null || JSON.stringify(stored.identity) !== identityJson || JSON.stringify(stored.request) !== requestJson) {
			throw new DeliveryWorkflowConflict()
		}
		return stored
	}

	async getOperation(operationId: string): Promise<StoredDeliveryOperation | null> {
		const row = await this.db.prepare('SELECT * FROM delivery_operation_outbox WHERE operation_id = ?').bind(operationId).first<OperationRow>()
		if (row === null) return null
		const identity = parseDeliverySourceOperationIdentity(JSON.parse(row.identity_json))
		const request = parseOperation(JSON.parse(row.request_json))
		if (identity.operationId !== row.operation_id || request.request.operationId !== row.operation_id) {
			throw new Error('delivery outbox identity mismatch')
		}
		if (row.state !== 'ready' && row.state !== 'dispatched') throw new Error('invalid delivery outbox state')
		return {
			identity,
			request,
			dispatched: row.state === 'dispatched',
			status: row.status_json === null ? null : parseDeliverySourceOperationStatus(JSON.parse(row.status_json)),
		}
	}

	/** A dispatch claim is never reset by time or response loss. Source status owns recovery. */
	async claimOperation(operationId: string, decision: DeliveryDecisionDto, now: number, fence?: DeliveryRegistryFence): Promise<boolean> {
		const identity = decision.subject.kind === 'publish' ? decision.subject.publication : decision.subject.revision
		return await this.db.prepare(`UPDATE delivery_operation_outbox SET state = 'dispatched'
			WHERE operation_id = ? AND state = 'ready' AND ? > ?
			AND EXISTS (SELECT 1 FROM delivery_decisions WHERE decision_id = ? AND decision_json = ? AND revoked_at IS NULL)
			AND EXISTS (SELECT 1 FROM delivery_platform_policy WHERE id = 1 AND revision = ?)
			AND COALESCE((SELECT revision FROM delivery_project_policy WHERE app_id = ?), 0) = ?
			AND (CAST(? AS TEXT) IS NULL OR EXISTS (SELECT 1 FROM delivery_approvals WHERE decision_id = ? AND approval_id = ? AND revoked_at IS NULL))
			AND NOT EXISTS (SELECT 1 FROM delivery_compilation_claims c JOIN delivery_publications p ON p.operation_id = c.operation_id
				WHERE p.publication_id = delivery_operation_outbox.publication_id AND c.conflicted = 1)
			${fence === undefined ? '' : `AND ${fence.predicate}`} RETURNING operation_id`)
			.bind(
				operationId,
				decision.expiresAt,
				now,
				decision.decisionId,
				JSON.stringify(decision),
				decision.policy.platformRevision,
				identity.registration.appId,
				decision.policy.projectRevision ?? 0,
				decision.approvalId ?? null,
				decision.decisionId,
				decision.approvalId ?? null,
				...(fence?.bindings ?? []),
			).first<{ operation_id: string }>() !== null
	}

	async storeOperationStatus(status: DeliverySourceOperationStatusDto): Promise<void> {
		const parsed = parseDeliverySourceOperationStatus(status)
		const identity = JSON.stringify(parseDeliverySourceOperationIdentity({
			operationId: parsed.operationId,
			source: parsed.source,
			actor: parsed.actor,
			requestSha256: parsed.requestSha256,
		}))
		const statusJson = JSON.stringify(parsed)
		const row = await this.db.prepare(`UPDATE delivery_operation_outbox SET status_json = ?
			WHERE operation_id = ? AND identity_json = ? AND (status_json IS NULL OR status_json = ?
			OR (status_json NOT LIKE '%"state":"completed"%' AND status_json NOT LIKE '%"state":"failed"%')) RETURNING operation_id`)
			.bind(statusJson, parsed.operationId, identity, statusJson).first<{ operation_id: string }>()
		if (row === null) throw new DeliveryWorkflowConflict()
	}

	private async decodePublication(row: PublicationRow): Promise<StoredDeliveryPublication> {
		if ((await this.compilationClaim(row.operation_id))?.conflicted === 1) throw new DeliveryWorkflowConflict()
		if (row.intent_json === null || row.bundle_json === null) throw new Error('publication artifact is incomplete')
		const intent = parseDeliveryPublicationIntent(JSON.parse(row.intent_json))
		const bundle = parseDeliveryTrustedSourceBundle(JSON.parse(row.bundle_json))
		await assertDeliveryPublicationIntent(intent, bundle)
		if (intent.publication.publicationId !== row.publication_id) throw new Error('publication identity mismatch')
		return { operationId: row.operation_id, inputJson: row.input_json, actor: parseDeliveryDelegatedActor(JSON.parse(row.actor_json)), intent, bundle }
	}
}

function parseOperation(value: unknown): DeliverySourceOperationRequestDto {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid delivery outbox request')
	const kind: unknown = Reflect.get(value, 'kind')
	if (kind === 'publish') {
		return {
			kind,
			request: parsePublishDeliveryRevisionRequest(Reflect.get(value, 'request')),
			intent: parseDeliveryPublicationIntent(Reflect.get(value, 'intent')),
		}
	}
	if (kind === 'pull-request') return { kind, request: parseCreateDeliveryPullRequestRequest(Reflect.get(value, 'request')) }
	if (kind === 'merge') return { kind, request: parseMergeDeliveryPullRequestRequest(Reflect.get(value, 'request')) }
	throw new Error('invalid delivery outbox operation')
}
