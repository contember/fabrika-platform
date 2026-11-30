import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { type AuditedChanges, type AuditEventInput, AuditWriter, type SqlGuard } from './audit'
import type { OAuthGrantRow } from './oauth'
import { principalLockStatements } from './principals'

/** A row of `passkeys` (migration 0039). `sign_count` is a BIGINT on Postgres, which the driver may answer as text. */
export interface PasskeyRow {
	id: string
	principal_id: string
	credential_id: string
	public_key: string
	sign_count: number | string
	/** A JSON array of strings. */
	transports: string
	label: string
	created_at: number
	last_used_at: number | null
}

export type PasskeyChallengeKind = 'registration' | 'assertion'

/** A consumed challenge: what it was, what it was bound to and until when it could be answered. */
export interface ConsumedPasskeyChallenge {
	challenge: string
	binding: string
	expires_at: number
}

/** A step-up challenge answered on IAM's page and consumed by its issuer: its binding and the answer it recorded. */
export interface AnsweredPasskeyChallenge {
	binding: string
	expires_at: number
	answered_credential_id: string
	answered_at: number
}

/** A passkey that migration 0047 removed because it answered on the console's host, still to be recorded. */
export interface MovedPasskeyRow {
	id: string
	principal_id: string
	label: string
	created_at: number
}

export interface NewPasskey {
	id: string
	principalId: string
	credentialId: string
	publicKey: string
	signCount: number
	transports: readonly string[]
	label: string
	createdAt: number
}

/** Why a registration wrote nothing. */
export type PasskeyInsertRefusal = 'duplicate' | 'limit' | 'step_up_required'

/** How often a passkey's removal or reset reads its grants again after a redemption in between rolled it back. */
const REVOCATION_ATTEMPTS = 3

/**
 * A person's passkeys and the challenges of their ceremonies. A challenge is consumed by the DELETE that reads it, so it
 * answers once whatever the comparison after it says.
 */
export class PasskeyRepository {
	constructor(
		protected readonly db: SqlDatabase,
		private readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	async list(principalId: string): Promise<PasskeyRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM passkeys WHERE principal_id = ? ORDER BY created_at, id')
			.bind(principalId)
			.all<PasskeyRow>()
		return results
	}

	async findByCredentialId(principalId: string, credentialId: string): Promise<PasskeyRow | null> {
		return this.db
			.prepare('SELECT * FROM passkeys WHERE principal_id = ? AND credential_id = ?')
			.bind(principalId, credentialId)
			.first<PasskeyRow>()
	}

	/**
	 * Store a challenge for the principal, at most `maxOpen` unexpired ones at a time; null when the principal holds that
	 * many already.
	 */
	async issueChallenge(
		input: { principalId: string; kind: PasskeyChallengeKind; challenge: string; binding: string; now: number; expiresAt: number },
		maxOpen: number,
	): Promise<string | null> {
		const id = uuidv7()
		const row = await this.db
			.prepare(`INSERT INTO passkey_challenges (id, principal_id, kind, challenge, binding, created_at, expires_at)
				SELECT ?, ?, ?, ?, ?, ?, ?
				WHERE (SELECT COUNT(*) FROM passkey_challenges WHERE principal_id = ? AND expires_at > ?) < ?
				RETURNING id`)
			.bind(id, input.principalId, input.kind, input.challenge, input.binding, input.now, input.expiresAt, input.principalId, input.now, maxOpen)
			.first<{ id: string }>()
		return row === null ? null : row.id
	}

	/**
	 * Remove and answer the principal's unanswered challenge of `kind`; null when there is none, spent, answered on the
	 * step-up page or never issued.
	 */
	async consumeChallenge(principalId: string, kind: PasskeyChallengeKind, id: string): Promise<ConsumedPasskeyChallenge | null> {
		return this.db
			.prepare(`DELETE FROM passkey_challenges WHERE id = ? AND principal_id = ? AND kind = ? AND answered_at IS NULL
				RETURNING challenge, binding, expires_at`)
			.bind(id, principalId, kind)
			.first<ConsumedPasskeyChallenge>()
	}

	/** The principal's unanswered assertion challenge, read without spending it; null when there is none. */
	async openAssertionChallenge(principalId: string, id: string): Promise<ConsumedPasskeyChallenge | null> {
		return this.db
			.prepare(`SELECT challenge, binding, expires_at FROM passkey_challenges
				WHERE id = ? AND principal_id = ? AND kind = 'assertion' AND answered_at IS NULL`)
			.bind(id, principalId)
			.first<ConsumedPasskeyChallenge>()
	}

	/** Record the answer of an open assertion challenge; false when it was answered, spent or expired meanwhile. */
	async markAnswered(principalId: string, id: string, credentialId: string, at: number): Promise<boolean> {
		const row = await this.db
			.prepare(`UPDATE passkey_challenges SET answered_credential_id = ?, answered_at = ?
				WHERE id = ? AND principal_id = ? AND kind = 'assertion' AND answered_at IS NULL AND expires_at > ? RETURNING id`)
			.bind(credentialId, at, id, principalId, at)
			.first<{ id: string }>()
		return row !== null
	}

	/** Spend one of the principal's unanswered challenges; an answer recorded meanwhile stays for its issuer. */
	async dropChallenge(principalId: string, id: string): Promise<void> {
		await this.db.prepare('DELETE FROM passkey_challenges WHERE id = ? AND principal_id = ? AND answered_at IS NULL').bind(id, principalId).run()
	}

	/** Remove and answer the principal's answered assertion challenge; null when it is unanswered, spent or never issued. */
	async consumeAnswered(principalId: string, id: string): Promise<AnsweredPasskeyChallenge | null> {
		return this.db
			.prepare(`DELETE FROM passkey_challenges WHERE id = ? AND principal_id = ? AND kind = 'assertion' AND answered_at IS NOT NULL
				RETURNING binding, expires_at, answered_credential_id, answered_at`)
			.bind(id, principalId)
			.first<AnsweredPasskeyChallenge>()
	}

	/**
	 * Store a verified passkey with its record. Without `stepUp` it is written only while the principal has no passkey;
	 * with it, only while the principal has fewer than `max`. The principal row is locked first on Postgres, so two
	 * first registrations cannot both see none.
	 */
	async insert(passkey: NewPasskey, options: { steppedUp: boolean; max: number }, audit: AuditEventInput): Promise<PasskeyRow | PasskeyInsertRefusal> {
		const id = passkey.id
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [passkey.principalId] })
		const firstOnly = options.steppedUp ? '' : ' AND NOT EXISTS (SELECT 1 FROM passkeys WHERE principal_id = ?)'
		const change = this.writer.changed([{
			sql: `INSERT INTO passkeys (id, principal_id, credential_id, public_key, sign_count, transports, label, created_at, last_used_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
				WHERE (SELECT COUNT(*) FROM passkeys WHERE principal_id = ?) < ?${firstOnly}
				ON CONFLICT (credential_id) DO NOTHING
				RETURNING *`,
			binds: [
				id,
				passkey.principalId,
				passkey.credentialId,
				passkey.publicKey,
				passkey.signCount,
				JSON.stringify(passkey.transports),
				passkey.label,
				passkey.createdAt,
				passkey.principalId,
				options.max,
				...(options.steppedUp ? [] : [passkey.principalId]),
			],
		}], audit)
		const rows = change.rows(await this.db.batch<PasskeyRow>([...lock, ...change.statements]), lock.length)
		const inserted = rows[0]
		if (inserted !== undefined) return inserted
		// Nothing was written; say why, from a read after the fact (the answer only words the refusal).
		const existing = await this.db
			.prepare('SELECT principal_id FROM passkeys WHERE credential_id = ?')
			.bind(passkey.credentialId)
			.first<{ principal_id: string }>()
		if (existing !== null) return 'duplicate'
		const held = await this.list(passkey.principalId)
		return !options.steppedUp && held.length > 0 ? 'step_up_required' : 'limit'
	}

	/**
	 * Move the counter of an accepted assertion from `previous` to `next` and stamp its use. False when another
	 * assertion moved it in between, which refuses this one.
	 */
	async recordUse(id: string, previous: number, next: number, at: number): Promise<boolean> {
		const row = await this.db
			.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ? AND sign_count = ? RETURNING id')
			.bind(next, at, id, previous)
			.first<{ id: string }>()
		return row !== null
	}

	/**
	 * Remove one of the principal's passkeys with its `removal` record, and end what that passkey confirmed (ADR-0090 §5):
	 * its live agent grants, each with its own `revocation` record, and its approved attempts not yet redeemed. A grant
	 * confirmed before IAM recorded which passkey answered names none and stays. False when the principal has no such
	 * passkey. On Postgres the passkey row is locked first, so an approval it confirms commits before or not at all.
	 */
	async remove(
		principalId: string,
		passkeyId: string,
		audit: { removal: AuditEventInput; revocation: (grant: OAuthGrantRow) => AuditEventInput },
		now: number,
	): Promise<boolean> {
		const confirmedByRemoved = 'passkey_credential_id = (SELECT credential_id FROM passkeys WHERE id = ? AND principal_id = ?)'
		const live: SqlGuard = {
			sql: `principal_id = ? AND revoked_at IS NULL AND expires_at > ? AND ${confirmedByRemoved}`,
			binds: [principalId, now, passkeyId, principalId],
		}
		return this.overLiveGrants(live, async (grants) => {
			const lock = this.writer.dialect === 'postgres'
				? [this.db.prepare('SELECT id FROM passkeys WHERE id = ? AND principal_id = ? FOR UPDATE').bind(passkeyId, principalId)]
				: []
			const attempts = this.db
				.prepare(`UPDATE oauth_device_authorizations SET status = 'denied' WHERE principal_id = ? AND status = 'approved' AND ${confirmedByRemoved}`)
				.bind(principalId, passkeyId, principalId)
			const revocations = this.revocations(principalId, grants, live, now, audit.revocation)
			const removal = this.writer.changed([{
				sql: 'DELETE FROM passkeys WHERE id = ? AND principal_id = ? RETURNING id',
				binds: [passkeyId, principalId],
			}], audit.removal)
			// The grants are matched against the passkey before the removal, so it runs last.
			const leading = [...lock, attempts, ...revocations.statements]
			const results = await this.db.batch([...leading, ...removal.statements])
			return removal.rows(results, leading.length).length > 0
		})
	}

	/**
	 * Remove every passkey and open challenge of the principal, with one record when a passkey was removed, and end what
	 * those passkeys confirmed (ADR-0090 §5): the live agent grants, each with its own `revocation` record, and the
	 * approved attempts not yet redeemed, which a poll then finds denied. A grant confirmed before IAM recorded which
	 * passkey answered (no credential id) ends too when the principal still holds a passkey. On Postgres the principal and
	 * its passkeys are locked first, so an approval one of them confirms commits before or not at all, and no passkey is
	 * registered meanwhile. Answers how many passkeys it removed and how many grants it revoked.
	 */
	async reset(
		principalId: string,
		audit: { reset: AuditEventInput; revocation: (grant: OAuthGrantRow) => AuditEventInput },
		now: number,
	): Promise<{ removed: number; revoked: number }> {
		const confirmedByHeld =
			'passkey_confirmed_at IS NOT NULL AND EXISTS (SELECT 1 FROM passkeys p WHERE p.principal_id = ? AND (passkey_credential_id IS NULL OR p.credential_id = passkey_credential_id))'
		const live: SqlGuard = {
			sql: `principal_id = ? AND revoked_at IS NULL AND expires_at > ? AND ${confirmedByHeld}`,
			binds: [principalId, now, principalId],
		}
		return this.overLiveGrants(live, async (grants) => {
			const lock = this.writer.dialect === 'postgres'
				? [
					...principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [principalId] }),
					this.db.prepare('SELECT id FROM passkeys WHERE principal_id = ? FOR UPDATE').bind(principalId),
				]
				: []
			const challenges = this.db.prepare('DELETE FROM passkey_challenges WHERE principal_id = ?').bind(principalId)
			const attempts = this.db
				.prepare(`UPDATE oauth_device_authorizations SET status = 'denied' WHERE principal_id = ? AND status = 'approved' AND ${confirmedByHeld}`)
				.bind(principalId, principalId)
			const revocations = this.revocations(principalId, grants, live, now, audit.revocation)
			const removal = this.writer.changed([{ sql: 'DELETE FROM passkeys WHERE principal_id = ? RETURNING id', binds: [principalId] }], audit.reset)
			// The grants are matched against the passkeys before the removal, so it runs last.
			const leading = [...lock, challenges, attempts, ...revocations.statements]
			const results = await this.db.batch([...leading, ...removal.statements])
			return { revoked: revocations.rows(results, lock.length + 2).length, removed: removal.rows(results, leading.length).length }
		})
	}

	/**
	 * The revocation of each grant in `grants` that `live` still matches, with its own record, then a guard whose NOT NULL
	 * violation rolls the batch back when a grant `live` matches is left: one redeemed after `grants` was read.
	 */
	private revocations(
		principalId: string,
		grants: readonly OAuthGrantRow[],
		live: SqlGuard,
		now: number,
		revocation: (grant: OAuthGrantRow) => AuditEventInput,
	): AuditedChanges {
		const each = this.writer.changedEach(
			grants,
			(grant) => ({ sql: `UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND ${live.sql} RETURNING id`, binds: [now, grant.id, ...live.binds] }),
			revocation,
		)
		const complete = this.db
			.prepare(`INSERT INTO contract_apps (app, created_at) SELECT ?, NULL WHERE EXISTS (SELECT 1 FROM oauth_grants WHERE ${live.sql})`)
			.bind(`${principalId}#passkey-grant-left-live`, ...live.binds)
		return { statements: [...each.statements, complete], rows: each.rows }
	}

	/**
	 * Run `revoke` over the live grants `live` matches, read first because each one's record needs its own id. When its
	 * batch fails and a matching grant appeared since the read, it runs again over a fresh read.
	 */
	private async overLiveGrants<T>(live: SqlGuard, revoke: (grants: OAuthGrantRow[]) => Promise<T>): Promise<T> {
		const read = async () =>
			(await this.db.prepare(`SELECT * FROM oauth_grants WHERE ${live.sql} ORDER BY id`).bind(...live.binds).all<OAuthGrantRow>()).results
		for (let attempt = 1;; attempt += 1) {
			const grants = await read()
			try {
				return await revoke(grants)
			} catch (cause) {
				const known = new Set(grants.map((grant) => grant.id))
				const appeared = (await read()).some((grant) => !known.has(grant.id))
				if (!appeared || attempt === REVOCATION_ATTEMPTS) throw cause
			}
		}
	}

	/** The passkeys migration 0047 removed and nothing has recorded yet, oldest first, at most `limit`. */
	async listMoved(limit: number): Promise<MovedPasskeyRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM passkeys_rp_moved ORDER BY created_at, id LIMIT ?')
			.bind(limit)
			.all<MovedPasskeyRow>()
		return results
	}

	/** Record one removed passkey and forget it; false when another pass recorded it first. */
	async recordMoved(id: string, audit: AuditEventInput): Promise<boolean> {
		const rows = await this.writer.run([{ sql: 'DELETE FROM passkeys_rp_moved WHERE id = ? RETURNING id', binds: [id] }], audit)
		return rows.length > 0
	}

	/** Drop the challenges nobody answered in time. */
	async pruneChallenges(nowSeconds: number): Promise<number> {
		const rows = await this.db.prepare('DELETE FROM passkey_challenges WHERE expires_at <= ? RETURNING id').bind(nowSeconds).all<{ id: string }>()
		return rows.results.length
	}
}
