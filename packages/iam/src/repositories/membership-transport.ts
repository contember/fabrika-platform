import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { type AuditEventInput, auditEventStatement } from './audit'

/** One live membership transport key (the `membership_transport_keys` table); only its hash is stored. */
export interface MembershipTransportKeyRow {
	id: string
	app: string
	key_hash: string
	expires_at: number
	created_at: number
}

/**
 * The keys an application environment authenticates IAM's membership transport with (`src/membership-http.ts`). A key
 * names the one IAM application id it acts for and nothing else: it is no principal and holds no grant.
 */
export class MembershipTransportKeyRepository {
	constructor(protected readonly db: SqlDatabase) {}

	/**
	 * Record a new key of `app`, numbered after every earlier one, and delete each key numbered below `keep` or issued on
	 * top of a key below it, in one batch. The key the caller recorded stays valid until the caller replaces it, and so
	 * does a key a concurrent issuer issued on top of it, which that issuer may record. Without a known `keep` nothing is
	 * deleted: a key no record names then lives until its expiry or the reconcile that leaves the app no membership use.
	 * Two concurrent issuances are numbered one after the other (the counter row's lock on Postgres), not by a clock.
	 */
	async issue(
		input: { app: string; keyHash: string; expiresAt: number; keep: string | null; now: number },
		audit?: (keyId: string) => AuditEventInput,
	): Promise<string> {
		const id = uuidv7()
		const kept = { sql: 'SELECT COALESCE(seq, 0) FROM membership_transport_keys WHERE id = ? AND app = ?', binds: [input.keep ?? '', input.app] }
		await this.db.batch([
			this.db
				.prepare(`INSERT INTO membership_transport_key_counters (app, key_seq) VALUES (?, 1)
					ON CONFLICT (app) DO UPDATE SET key_seq = membership_transport_key_counters.key_seq + 1`)
				.bind(input.app),
			this.db
				.prepare(`INSERT INTO membership_transport_keys (id, app, key_hash, expires_at, created_at, seq, parent_seq)
					SELECT ?, ?, ?, ?, ?, c.key_seq, (${kept.sql}) FROM membership_transport_key_counters c WHERE c.app = ?`)
				.bind(id, input.app, input.keyHash, input.expiresAt, input.now, ...kept.binds, input.app),
			// Without a known `keep` the comparisons are NULL, and nothing is deleted.
			this.db
				.prepare(`DELETE FROM membership_transport_keys WHERE app = ? AND id <> ? AND id <> ?
					AND (COALESCE(seq, 0) < (${kept.sql}) OR parent_seq < (${kept.sql}))`)
				.bind(input.app, input.keep ?? '', id, ...kept.binds, ...kept.binds),
			...(audit === undefined ? [] : [auditEventStatement(this.db, audit(id))]),
		])
		return id
	}

	/** The application id a live key acts for, or null for an unknown or expired key. */
	async appOfKey(keyHash: string, now: number): Promise<string | null> {
		const row = await this.db
			.prepare('SELECT app FROM membership_transport_keys WHERE key_hash = ? AND expires_at > ?')
			.bind(keyHash, now)
			.first<{ app: string }>()
		return row?.app ?? null
	}
}
