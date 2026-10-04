import type { SqlDatabase } from '@fabrika/platform'
import { uuidv7 } from '@fabrika/platform-node'
import type { ExecutionAttempt, ExecutionInput, JsonValue } from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	type Admission,
	type AdmissionKind,
	admissionRowSchema,
	admissionSchema,
	attemptSchema,
	type CustodyHandle,
	type CustodyRow,
	custodyRowSchema,
	executionInputSchema,
	handleSchema,
	laneRowSchema,
	type StoredInput,
	storedInputSchema,
	type SwarmTarget,
	targetSchema,
} from './custody-schemas'
import { decodeBase64, encodeBase64 } from './encoding'
import { CustodyError, normalizeCustodyError } from './errors'

const optionsSchema = z.strictObject({ installationId: z.string().min(1).max(512), poolBindingId: z.string().min(1).max(512) })
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)

function parse<T>(schema: z.ZodType<T>, value: unknown, category: CustodyError['category'] = 'invalid-input'): T {
	const result = schema.safeParse(value)
	if (!result.success) throw new CustodyError(category)
	return result.data
}

function json(value: string): unknown {
	try {
		return JSON.parse(value)
	} catch {
		throw new CustodyError('corrupt-record')
	}
}

function canonical(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
	if (value !== null && typeof value === 'object') {
		return `{${
			Object.keys(value).sort().map((key) => {
				const entry = value[key]
				if (entry === undefined) throw new CustodyError('invalid-input')
				return `${JSON.stringify(key)}:${canonical(entry)}`
			}).join(',')
		}}`
	}
	return JSON.stringify(value)
}

export async function requestDigest(value: JsonValue): Promise<string> {
	const bytes = new TextEncoder().encode(canonical(parse(z.json(), value)))
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
	return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function storedInput(input: ExecutionInput): StoredInput {
	const parsed = parse(executionInputSchema, input)
	if (parsed.kind === 'check') return parsed
	const { content, ...fields } = parsed
	return { ...fields, contentBase64: encodeBase64(content) }
}

export interface CustodyRecord {
	handle: CustodyHandle
	attempt: ExecutionAttempt
	target: SwarmTarget
	input: StoredInput | null
	inputHash: string | null
	tombstoned: boolean
	activeAdmissionId: string | null
	containerId: string | null
	owned: boolean
	terminationRecord: CustodyRow['termination_record']
	createdAt: number
}

export interface CustodyStoreOptions {
	db: SqlDatabase
	installationId: string
	poolBindingId: string
	leaseKey: CryptoKey
	now?: () => number
}

interface PreparationInput {
	attempt: ExecutionAttempt
	target: SwarmTarget
	input?: ExecutionInput
}
interface InventoryQuery {
	after?: string
	limit: number
}
interface AllocationCoordinates {
	containerId: string
	lease: string
}
type CleanupProof = 'deleted' | 'released-reset' | 'stopped'

export class CustodyStore {
	readonly #db: SqlDatabase
	readonly #config: z.infer<typeof optionsSchema>
	readonly #key: CryptoKey
	readonly #now: () => number
	readonly #unsent = new Map<string, string>()

	constructor(options: CustodyStoreOptions) {
		this.#db = options.db
		this.#config = parse(optionsSchema, { installationId: options.installationId, poolBindingId: options.poolBindingId })
		if (
			options.leaseKey.algorithm.name !== 'AES-GCM' || options.leaseKey.type !== 'secret' || !options.leaseKey.usages.includes('encrypt')
			|| !options.leaseKey.usages.includes('decrypt')
		) throw new CustodyError('invalid-input')
		this.#key = options.leaseKey
		this.#now = options.now ?? (() => Math.floor(Date.now() / 1000))
	}

	prepare(input: PreparationInput): Promise<CustodyHandle> {
		return this.#boundary(() => this.#prepare(input))
	}
	bindInput(handle: CustodyHandle, input: ExecutionInput): Promise<void> {
		return this.#boundary(() => this.#bindInput(handle, input))
	}
	read(handle: CustodyHandle): Promise<CustodyRecord> {
		return this.#boundary(() => this.#read(handle))
	}
	inventory(options: InventoryQuery): Promise<CustodyRecord[]> {
		return this.#boundary(() => this.#inventory(options))
	}
	admit(handle: CustodyHandle, kind: AdmissionKind, digest: string): Promise<Admission> {
		return this.#boundary(() => this.#admit(handle, kind, digest))
	}
	closeNotSent(admission: Admission): Promise<void> {
		return this.#boundary(() => this.#closeNotSent(admission))
	}
	completeAllocation(admission: Admission, resource: AllocationCoordinates): Promise<void> {
		return this.#boundary(() => this.#completeAllocation(admission, resource))
	}
	complete(admission: Admission): Promise<void> {
		return this.#boundary(() => this.#complete(admission))
	}
	completeCleanup(admission: Admission, proof: CleanupProof): Promise<void> {
		return this.#boundary(() => this.#completeCleanup(admission, proof))
	}
	tombstone(handle: CustodyHandle): Promise<{ active: boolean }> {
		return this.#boundary(() => this.#tombstone(handle))
	}
	stopped(handle: CustodyHandle): Promise<'confirmed' | 'unknown'> {
		return this.#boundary(() => this.#stopped(handle))
	}
	lease(handle: CustodyHandle): Promise<string> {
		return this.#boundary(() => this.#lease(handle))
	}
	admissions(handle: CustodyHandle): Promise<Omit<Admission, 'ownerToken'>[]> {
		return this.#boundary(() => this.#admissions(handle))
	}

	async #boundary<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation()
		} catch (error) {
			throw normalizeCustodyError(error)
		}
	}

	async #prepare(input: PreparationInput): Promise<CustodyHandle> {
		const attempt = parse(attemptSchema, input.attempt)
		const target = parse(targetSchema, input.target)
		if (attempt.installationId !== this.#config.installationId || target.poolBindingId !== this.#config.poolBindingId) {
			throw new CustodyError('binding-mismatch')
		}
		const completeInput = input.input === undefined ? null : storedInput(input.input)
		const preparationHash = await requestDigest({ attempt, target })
		const reference = uuidv7()
		await this.#db.batch([
			this.#db.prepare(`INSERT INTO execution_swarmvm_lanes (installation_id, project_id) VALUES (?, ?)
				ON CONFLICT (installation_id, project_id) DO NOTHING`).bind(attempt.installationId, attempt.projectId),
			this.#db.prepare(`INSERT INTO execution_swarmvm_custody
			(reference, installation_id, project_id, attempt_id, pool_binding_id, attempt_json, target_json, input_json, input_hash, preparation_hash, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, attempt_id) DO NOTHING`)
				.bind(
					reference,
					attempt.installationId,
					attempt.projectId,
					attempt.attemptId,
					target.poolBindingId,
					JSON.stringify(attempt),
					JSON.stringify(target),
					null,
					null,
					preparationHash,
					this.#timestamp(),
				),
		])
		const existing = await this.#db.prepare('SELECT * FROM execution_swarmvm_custody WHERE installation_id = ? AND attempt_id = ?')
			.bind(attempt.installationId, attempt.attemptId).first<unknown>()
		if (existing === null) throw new CustodyError('corrupt-record')
		const row = parse(custodyRowSchema, existing, 'corrupt-record')
		if (row.pool_binding_id !== this.#config.poolBindingId) throw new CustodyError('binding-mismatch')
		if (row.preparation_hash !== preparationHash) throw new CustodyError('input-mismatch')
		const handle = { reference: row.reference }
		if (completeInput !== null) await this.#bindStoredInput(handle.reference, completeInput)
		return handle
	}

	async #bindInput(handle: CustodyHandle, input: ExecutionInput): Promise<void> {
		const reference = parse(handleSchema, handle).reference
		await this.#bindStoredInput(reference, storedInput(input))
	}

	async #bindStoredInput(reference: string, boundInput: StoredInput): Promise<void> {
		const inputHash = await requestDigest(boundInput)
		await this.#db.prepare(`UPDATE execution_swarmvm_custody SET input_json = ?, input_hash = ?
			WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND input_hash IS NULL AND tombstoned = 0 AND active_admission_id IS NULL`)
			.bind(JSON.stringify(boundInput), inputHash, reference, this.#config.installationId, this.#config.poolBindingId).run()
		const row = await this.#row({ reference })
		if (row.input_hash === null) throw new CustodyError('admission-denied')
		if (row.input_hash !== inputHash) throw new CustodyError('input-mismatch')
	}

	async #read(handle: CustodyHandle): Promise<CustodyRecord> {
		return this.#record(await this.#row(handle))
	}

	async #inventory(options: InventoryQuery): Promise<CustodyRecord[]> {
		const input = parse(z.strictObject({ after: z.uuid().optional(), limit: z.number().int().min(1).max(1000) }), options)
		const rows = await this.#db.prepare(`SELECT * FROM execution_swarmvm_custody
			WHERE installation_id = ? AND pool_binding_id = ? AND reference > ? ORDER BY reference LIMIT ?`)
			.bind(this.#config.installationId, this.#config.poolBindingId, input.after ?? '', input.limit).all<unknown>()
		return Promise.all(rows.results.map((row) => this.#record(parse(custodyRowSchema, row, 'corrupt-record'))))
	}

	async #admit(handle: CustodyHandle, kind: AdmissionKind, digest: string): Promise<Admission> {
		const reference = parse(handleSchema, handle).reference
		const custody = await this.#row({ reference })
		const admission: Admission = {
			id: uuidv7(),
			custodyReference: reference,
			installationId: this.#config.installationId,
			projectId: custody.project_id,
			ownerToken: crypto.randomUUID(),
			kind: parse(admissionSchema.shape.kind, kind),
			requestDigest: parse(digestSchema, digest),
			state: 'active',
			outcome: null,
			createdAt: this.#timestamp(),
			closedAt: null,
		}
		await this.#db.batch([
			this.#lockLane(admission.projectId),
			this.#db.prepare(`UPDATE execution_swarmvm_custody SET active_admission_id = ?
				WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND active_admission_id IS NULL
				AND EXISTS (SELECT 1 FROM execution_swarmvm_lanes WHERE installation_id = ? AND project_id = ? AND active_admission_id IS NULL)
				AND NOT EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE installation_id = ? AND project_id = ? AND state = 'active')
				AND input_hash IS NOT NULL AND input_json IS NOT NULL
				AND ((? = 'cleanup' AND tombstoned = 1 AND owned = 1 AND container_id IS NOT NULL AND encrypted_lease IS NOT NULL)
				OR (? <> 'cleanup' AND tombstoned = 0 AND termination_record IS NULL
				AND ((? = 'allocate' AND container_id IS NULL) OR (? <> 'allocate' AND owned = 1 AND container_id IS NOT NULL AND encrypted_lease IS NOT NULL))))`)
				.bind(
					admission.id,
					reference,
					this.#config.installationId,
					this.#config.poolBindingId,
					admission.installationId,
					admission.projectId,
					admission.installationId,
					admission.projectId,
					admission.kind,
					admission.kind,
					admission.kind,
					admission.kind,
				),
			this.#db.prepare(`INSERT INTO execution_swarmvm_admissions
				(id, custody_reference, installation_id, project_id, owner_token, kind, request_digest, state, outcome, created_at, closed_at)
				SELECT ?, reference, installation_id, project_id, ?, ?, ?, 'active', NULL, ?, NULL FROM execution_swarmvm_custody
				WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND active_admission_id = ?`)
				.bind(
					admission.id,
					admission.ownerToken,
					admission.kind,
					admission.requestDigest,
					admission.createdAt,
					reference,
					this.#config.installationId,
					this.#config.poolBindingId,
					admission.id,
				),
			this.#db.prepare(`UPDATE execution_swarmvm_lanes SET active_admission_id = ?
				WHERE installation_id = ? AND project_id = ? AND active_admission_id IS NULL
				AND EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE id = ? AND installation_id = ? AND project_id = ? AND state = 'active')`)
				.bind(admission.id, admission.installationId, admission.projectId, admission.id, admission.installationId, admission.projectId),
		])
		const admitted = await this.#db.prepare('SELECT * FROM execution_swarmvm_admissions WHERE id = ?').bind(admission.id).first<unknown>()
		if (admitted === null) throw new CustodyError('admission-denied')
		const result = this.#admission(admitted)
		this.#unsent.set(result.id, result.ownerToken)
		return result
	}

	/** Call synchronously before handing the request to fetch, even if fetch subsequently rejects. */
	markSent(admission: Admission): void {
		try {
			const parsed = this.#owned(admission)
			if (this.#unsent.get(parsed.id) !== parsed.ownerToken) throw new CustodyError('owner-mismatch')
			this.#unsent.delete(parsed.id)
		} catch (error) {
			throw normalizeCustodyError(error, 'invalid-input')
		}
	}

	async #closeNotSent(admission: Admission): Promise<void> {
		const parsed = this.#owned(admission)
		if (this.#unsent.get(parsed.id) !== parsed.ownerToken) throw new CustodyError('owner-mismatch')
		// Revoking the local send capability before awaiting SQL makes this declaration irreversible.
		this.#unsent.delete(parsed.id)
		await this.#close(parsed, 'not-sent', null)
	}

	async #completeAllocation(admission: Admission, resource: AllocationCoordinates): Promise<void> {
		const owned = this.#owned(admission)
		if (owned.kind !== 'allocate') throw new CustodyError('owner-mismatch')
		const parsed = parse(z.strictObject({ containerId: z.string().min(1).max(512), lease: z.string().min(1).max(8192) }), resource)
		const encrypted = await this.#encrypt(owned.custodyReference, parsed.lease)
		await this.#close(owned, 'completed', { containerId: parsed.containerId, encryptedLease: encrypted, termination: null })
	}

	async #complete(admission: Admission): Promise<void> {
		const owned = this.#owned(admission)
		if (owned.kind !== 'execute' && owned.kind !== 'renew') throw new CustodyError('owner-mismatch')
		await this.#close(owned, 'completed', null)
	}

	async #completeCleanup(admission: Admission, proof: CleanupProof): Promise<void> {
		const owned = this.#owned(admission)
		if (owned.kind !== 'cleanup') throw new CustodyError('owner-mismatch')
		const termination = parse(z.enum(['deleted', 'released-reset', 'stopped']), proof)
		const row = await this.#row({ reference: owned.custodyReference })
		if (row.container_id === null || row.encrypted_lease === null || row.owned !== 1) throw new CustodyError('owner-mismatch')
		await this.#close(owned, 'completed', {
			containerId: row.container_id,
			encryptedLease: termination === 'stopped' ? row.encrypted_lease : null,
			termination,
		})
	}

	async #tombstone(handle: CustodyHandle): Promise<{ active: boolean }> {
		const reference = parse(handleSchema, handle).reference
		const custody = await this.#row({ reference })
		const results = await this.#db.batch<unknown>([
			this.#lockLane(custody.project_id),
			this.#db.prepare(`UPDATE execution_swarmvm_custody SET tombstoned = 1,
			termination_record = CASE WHEN active_admission_id IS NULL AND container_id IS NULL
			AND NOT EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE custody_reference = ? AND (state = 'active' OR outcome = 'completed'))
			THEN 'never-allocated' ELSE termination_record END
			WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? RETURNING *`)
				.bind(reference, reference, this.#config.installationId, this.#config.poolBindingId),
			this.#db.prepare('SELECT * FROM execution_swarmvm_lanes WHERE installation_id = ? AND project_id = ?')
				.bind(this.#config.installationId, custody.project_id),
		])
		const row = results[1]?.results[0]
		const lane = results[2]?.results[0]
		if (row === undefined) throw new CustodyError('not-found')
		parse(custodyRowSchema, row, 'corrupt-record')
		return { active: parse(laneRowSchema, lane, 'corrupt-record').active_admission_id !== null }
	}

	async #stopped(handle: CustodyHandle): Promise<'confirmed' | 'unknown'> {
		const reference = parse(handleSchema, handle).reference
		const row = await this.#db.prepare(`SELECT * FROM execution_swarmvm_custody
			WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND tombstoned = 1
			AND active_admission_id IS NULL AND termination_record IS NOT NULL
			AND EXISTS (SELECT 1 FROM execution_swarmvm_lanes WHERE installation_id = execution_swarmvm_custody.installation_id
				AND project_id = execution_swarmvm_custody.project_id AND active_admission_id IS NULL)
			AND NOT EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE installation_id = execution_swarmvm_custody.installation_id
				AND project_id = execution_swarmvm_custody.project_id AND state = 'active')`)
			.bind(reference, this.#config.installationId, this.#config.poolBindingId).first<unknown>()
		if (row === null) return 'unknown'
		parse(custodyRowSchema, row, 'corrupt-record')
		return 'confirmed'
	}

	async #lease(handle: CustodyHandle): Promise<string> {
		const row = await this.#row(handle)
		if (row.encrypted_lease === null || row.owned !== 1) throw new CustodyError('not-found')
		try {
			const sealed = parse(z.strictObject({ iv: z.string(), ciphertext: z.string() }), json(row.encrypted_lease), 'corrupt-record')
			const plaintext = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: decodeBase64(sealed.iv), additionalData: this.#aad(row.reference) },
				this.#key,
				decodeBase64(sealed.ciphertext),
			)
			return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
		} catch {
			throw new CustodyError('corrupt-record')
		}
	}

	async #admissions(handle: CustodyHandle): Promise<Omit<Admission, 'ownerToken'>[]> {
		const parsed = parse(handleSchema, handle)
		await this.#row(parsed)
		const rows = await this.#db.prepare('SELECT * FROM execution_swarmvm_admissions WHERE custody_reference = ? AND installation_id = ? ORDER BY id')
			.bind(parsed.reference, this.#config.installationId).all<unknown>()
		return rows.results.map((row) => {
			const { ownerToken: _ownerToken, ...record } = this.#admission(row)
			return record
		})
	}

	#owned(admission: Admission): Admission {
		const parsed = parse(admissionSchema, admission)
		if (parsed.installationId !== this.#config.installationId || parsed.state !== 'active' || parsed.outcome !== null || parsed.closedAt !== null) {
			throw new CustodyError('owner-mismatch')
		}
		return parsed
	}

	async #close(
		admission: Admission,
		outcome: 'completed' | 'not-sent',
		resource: { containerId: string; encryptedLease: string | null; termination: 'deleted' | 'released-reset' | 'stopped' | null } | null,
	): Promise<void> {
		const coordinates = resource === null ? '' : ', container_id = ?, encrypted_lease = ?, owned = ?, termination_record = ?'
		const values = resource === null
			? []
			: [
				resource.containerId,
				resource.encryptedLease,
				resource.termination === null || resource.termination === 'stopped' ? 1 : 0,
				resource.termination,
			]
		const results = await this.#db.batch<unknown>([
			this.#lockLane(admission.projectId),
			this.#db.prepare(`UPDATE execution_swarmvm_custody SET active_admission_id = NULL, closed_admission_id = ?${coordinates}
				WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND active_admission_id = ?
				AND project_id = ? AND EXISTS (SELECT 1 FROM execution_swarmvm_lanes WHERE installation_id = ? AND project_id = ? AND active_admission_id = ?)
				AND EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE id = ? AND custody_reference = ? AND installation_id = ? AND project_id = ? AND owner_token = ? AND kind = ? AND request_digest = ? AND state = 'active') RETURNING *`)
				.bind(
					admission.id,
					...values,
					admission.custodyReference,
					this.#config.installationId,
					this.#config.poolBindingId,
					admission.id,
					admission.projectId,
					admission.installationId,
					admission.projectId,
					admission.id,
					admission.id,
					admission.custodyReference,
					admission.installationId,
					admission.projectId,
					admission.ownerToken,
					admission.kind,
					admission.requestDigest,
				),
			this.#db.prepare(`UPDATE execution_swarmvm_admissions SET state = 'closed', outcome = ?, closed_at = ?
				WHERE id = ? AND custody_reference = ? AND installation_id = ? AND project_id = ? AND owner_token = ? AND kind = ? AND request_digest = ? AND state = 'active'
				AND EXISTS (SELECT 1 FROM execution_swarmvm_custody WHERE reference = ? AND installation_id = ? AND pool_binding_id = ? AND closed_admission_id = ?) RETURNING *`)
				.bind(
					outcome,
					this.#timestamp(),
					admission.id,
					admission.custodyReference,
					admission.installationId,
					admission.projectId,
					admission.ownerToken,
					admission.kind,
					admission.requestDigest,
					admission.custodyReference,
					this.#config.installationId,
					this.#config.poolBindingId,
					admission.id,
				),
			this.#db.prepare(`UPDATE execution_swarmvm_lanes SET active_admission_id = NULL, closed_admission_id = ?
				WHERE installation_id = ? AND project_id = ? AND active_admission_id = ?
				AND EXISTS (SELECT 1 FROM execution_swarmvm_admissions WHERE id = ? AND installation_id = ? AND project_id = ?
					AND custody_reference = ? AND owner_token = ? AND kind = ? AND request_digest = ? AND state = 'closed' AND outcome = ?) RETURNING *`)
				.bind(
					admission.id,
					admission.installationId,
					admission.projectId,
					admission.id,
					admission.id,
					admission.installationId,
					admission.projectId,
					admission.custodyReference,
					admission.ownerToken,
					admission.kind,
					admission.requestDigest,
					outcome,
				),
		])
		const custody = results[1]?.results[0]
		const row = results[2]?.results[0]
		const lane = results[3]?.results[0]
		if (custody === undefined || row === undefined || lane === undefined) throw new CustodyError('owner-mismatch')
		parse(custodyRowSchema, custody, 'corrupt-record')
		parse(laneRowSchema, lane, 'corrupt-record')
		const closed = this.#admission(row)
		if (
			closed.state !== 'closed' || closed.outcome !== outcome || closed.ownerToken !== admission.ownerToken
			|| closed.custodyReference !== admission.custodyReference || closed.installationId !== admission.installationId || closed.kind !== admission.kind
			|| closed.requestDigest !== admission.requestDigest
			|| closed.projectId !== admission.projectId
		) throw new CustodyError('owner-mismatch')
		this.#unsent.delete(admission.id)
	}

	#lockLane(projectId: string) {
		// A real row update serializes all references in this project on both supported SQL dialects.
		return this.#db.prepare(`UPDATE execution_swarmvm_lanes SET project_id = project_id WHERE installation_id = ? AND project_id = ?`)
			.bind(this.#config.installationId, projectId)
	}

	async #row(handle: CustodyHandle): Promise<CustodyRow> {
		const reference = parse(handleSchema, handle).reference
		const row = await this.#db.prepare('SELECT * FROM execution_swarmvm_custody WHERE reference = ? AND installation_id = ? AND pool_binding_id = ?')
			.bind(reference, this.#config.installationId, this.#config.poolBindingId).first<unknown>()
		if (row === null) throw new CustodyError('not-found')
		return parse(custodyRowSchema, row, 'corrupt-record')
	}
	async #record(row: CustodyRow): Promise<CustodyRecord> {
		const attempt = parse(attemptSchema, json(row.attempt_json), 'corrupt-record')
		const target = parse(targetSchema, json(row.target_json), 'corrupt-record')
		const input = row.input_json === null ? null : parse(storedInputSchema, json(row.input_json), 'corrupt-record')
		if (
			attempt.installationId !== row.installation_id || attempt.attemptId !== row.attempt_id || attempt.projectId !== row.project_id
			|| target.poolBindingId !== row.pool_binding_id
		) {
			throw new CustodyError('corrupt-record')
		}
		if (input?.kind === 'preview') {
			try {
				decodeBase64(input.contentBase64)
			} catch {
				throw new CustodyError('corrupt-record')
			}
		}
		if (
			(input === null ? row.input_hash !== null : await requestDigest(input) !== row.input_hash)
			|| await requestDigest({ attempt, target }) !== row.preparation_hash
		) {
			throw new CustodyError('corrupt-record')
		}
		return {
			handle: { reference: row.reference },
			attempt,
			target,
			input,
			inputHash: row.input_hash,
			tombstoned: row.tombstoned === 1,
			activeAdmissionId: row.active_admission_id,
			containerId: row.container_id,
			owned: row.owned === 1,
			terminationRecord: row.termination_record,
			createdAt: row.created_at,
		}
	}
	#admission(value: unknown): Admission {
		const row = parse(admissionRowSchema, value, 'corrupt-record')
		const admission = {
			id: row.id,
			custodyReference: row.custody_reference,
			installationId: row.installation_id,
			projectId: row.project_id,
			ownerToken: row.owner_token,
			kind: row.kind,
			requestDigest: row.request_digest,
			state: row.state,
			outcome: row.outcome,
			createdAt: row.created_at,
			closedAt: row.closed_at,
		}
		if (
			admission.state === 'active'
				? admission.outcome !== null || admission.closedAt !== null
				: admission.outcome === null || admission.closedAt === null
		) throw new CustodyError('corrupt-record')
		return admission
	}
	#timestamp(): number {
		return parse(z.number().int().safe().min(0), this.#now())
	}
	#aad(reference: string): Uint8Array<ArrayBuffer> {
		return new TextEncoder().encode(JSON.stringify([this.#config.installationId, this.#config.poolBindingId, reference]))
	}
	async #encrypt(reference: string, lease: string): Promise<string> {
		const iv = crypto.getRandomValues(new Uint8Array(12))
		try {
			const ciphertext = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv, additionalData: this.#aad(reference) },
				this.#key,
				new TextEncoder().encode(lease),
			)
			return JSON.stringify({ iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) })
		} catch {
			throw new CustodyError('invalid-input')
		}
	}
}
