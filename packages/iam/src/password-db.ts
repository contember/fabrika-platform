import { type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { normalizeEmailIdentity } from './email-identity'
import type { StoredPasswordHash } from './password-crypto'
import { type AuditEventInput, auditEventStatement, AuditWriter, type SqlChange } from './repositories/audit'
import { principalLockStatements, type PrincipalRow } from './repositories/principals'

export type PasswordActionPurpose = 'enrollment' | 'reset'
export type PasswordAccountState = 'disabled' | 'pending' | 'enabled'

export interface PasswordAccountRow {
	principal_id: string
	state: PasswordAccountState
	created_at: number
	updated_at: number
}

export interface PasswordCredentialRow {
	principal_id: string
	algorithm: string
	parameters: string
	salt: string
	password_hash: string
	created_at: number
	updated_at: number
}

export interface PasswordActionTokenRow {
	id: string
	principal_id: string
	purpose: PasswordActionPurpose
	token_hash: string
	issued_by: string | null
	expires_at: number
	consumed_at: number | null
	consumption_id: string | null
	created_at: number
	/** The application the action keeps (`presentationFor`), or NULL for one on the installation itself. */
	app: string | null
	/** The language its mail was written in, which the page its link opens speaks too; NULL before migration 0031. */
	locale: string | null
}

/** A new action token: only its hash is stored. */
export interface ActionTokenInput {
	principalId: string
	purpose: PasswordActionPurpose
	tokenHash: string
	issuedBy?: string | null
	expiresAt: number
	app?: string | null
	locale?: string | null
}

export interface PasswordLoginThrottleRow {
	login_key_hash: string
	window_started_at: number
	attempt_count: number
	blocked_until: number | null
	updated_at: number
}

export type PasswordLoginLookup =
	| { status: 'missing' }
	| { status: 'ambiguous' }
	| { status: 'found'; principal: PrincipalRow; credential: PasswordCredentialRow }

export type PasswordActionUserLookup =
	| { status: 'missing' }
	| { status: 'ambiguous' }
	| { status: 'found'; principal: PrincipalRow; account: PasswordAccountRow | null }

/** A password action's lifetime, unless it is an administrator's enrollment for a person who has never signed in. */
export const ACTION_TTL_SECONDS = 60 * 60

/**
 * An enrollment sets a first password, so it is refused once the principal holds one, whatever set it. A link that lives
 * longer than an hour exists only for a person who had never signed in (`passwordActionLifetime`), and it is refused
 * once the principal is activated at all (an OIDC claim activates it), however that activation and the issuance
 * interleaved. A one-hour link may serve a person who signed in before it was issued (a password beside an IdP
 * sign-in), and is refused once the activation is not older than its issuance. Over the token `t` and its principal `p`
 * (ADR-0020).
 */
const ENROLLMENT_STILL_FIRST = `(t.purpose <> 'enrollment' OR (
	NOT EXISTS (SELECT 1 FROM password_credentials c WHERE c.principal_id = t.principal_id)
	AND (p.activated_at IS NULL OR (p.activated_at < t.created_at AND t.expires_at - t.created_at <= ${ACTION_TTL_SECONDS}))
))`

function unixNow(): number {
	return Math.floor(Date.now() / 1000)
}

/** The issuance of an action, by an administrator or a recovery request: its record, and the enrollment opt-in it turns on. */
export interface ActionIssuance {
	readonly audit: AuditEventInput
	readonly enableEnrollment: boolean
}

async function firstRow<T>(statement: SqlStatement): Promise<T> {
	const row = await statement.first<T>()
	if (row === null) {
		throw new Error('expected a row from a RETURNING statement, got none')
	}
	return row
}

export class PasswordRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	async getAccount(principalId: string): Promise<PasswordAccountRow | null> {
		return this.db.prepare('SELECT * FROM password_accounts WHERE principal_id = ?').bind(principalId).first<PasswordAccountRow>()
	}

	/** Metadata only: a closed link may have been used, replaced or revoked. */
	latestAction(principalId: string): Promise<Pick<PasswordActionTokenRow, 'purpose' | 'created_at' | 'expires_at' | 'consumed_at'> | null> {
		return this.db.prepare(`SELECT purpose, created_at, expires_at, consumed_at FROM password_action_tokens
			WHERE principal_id = ? ORDER BY id DESC LIMIT 1`).bind(principalId).first()
	}

	/** Preserve the administrator's opt-in independently of enrollment token lifetime. */
	async enableEnrollment(principalId: string): Promise<void> {
		await this.enableEnrollmentStatement(principalId).run()
	}

	private enableEnrollmentStatement(principalId: string): SqlStatement {
		const now = unixNow()
		return this.db.prepare(`INSERT INTO password_accounts (principal_id, state, created_at, updated_at)
			VALUES (?, 'pending', ?, ?)
			ON CONFLICT (principal_id) DO UPDATE SET
				state = CASE WHEN password_accounts.state = 'enabled' THEN 'enabled' ELSE 'pending' END,
				updated_at = excluded.updated_at`)
			.bind(principalId, now, now)
	}

	async getCredential(principalId: string): Promise<PasswordCredentialRow | null> {
		return this.db.prepare('SELECT * FROM password_credentials WHERE principal_id = ?').bind(principalId).first<PasswordCredentialRow>()
	}

	/** Match login email case-insensitively, but fail closed when legacy case variants collide. */
	async lookupLogin(email: string): Promise<PasswordLoginLookup> {
		const lookup = await this.lookupActionUser(email)
		if (lookup.status !== 'found') {
			return lookup
		}
		const { principal, account } = lookup
		if (principal.disabled_at !== null || principal.activated_at === null || account?.state !== 'enabled') {
			return { status: 'missing' }
		}
		const credential = await this.getCredential(principal.id)
		return credential === null ? { status: 'missing' } : { status: 'found', principal, credential }
	}

	/**
	 * Resolve enrollment/reset/bootstrap candidates by mailbox.
	 *
	 * Plain equality against the stored NORMALIZED mailbox, never `LOWER(email) = LOWER(?)`: SQLite's
	 * `LOWER()` folds ASCII only where Postgres's folds all of Unicode, so the engine used to decide
	 * whether `JOSÉ@x.cz` and `josé@x.cz` were one human. `LIMIT 2` stays as the fail-closed belt —
	 * the schema forbids two rows per mailbox, and if one ever appears this refuses rather than picks.
	 */
	async lookupActionUser(email: string): Promise<PasswordActionUserLookup> {
		const { results } = await this.db.prepare(`SELECT * FROM principals
			WHERE type = 'user' AND email = ?
			ORDER BY id
			LIMIT 2`)
			.bind(normalizeEmailIdentity(email))
			.all<PrincipalRow>()
		if (results.length === 0) {
			return { status: 'missing' }
		}
		if (results.length > 1) {
			return { status: 'ambiguous' }
		}
		const principal = results[0]
		if (principal === undefined) {
			return { status: 'missing' }
		}
		return { status: 'found', principal, account: await this.getAccount(principal.id) }
	}

	/** Replace the password, activate the principal, revoke prior password sessions, and write `audit`, atomically. */
	async upsertCredential(principalId: string, password: StoredPasswordHash, audit?: AuditEventInput): Promise<void> {
		const now = unixNow()
		await this.db.batch([
			...principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [principalId] }),
			this.db.prepare(`INSERT INTO password_accounts (principal_id, state, created_at, updated_at)
				VALUES (?, 'enabled', ?, ?)
				ON CONFLICT (principal_id) DO UPDATE SET state = 'enabled', updated_at = excluded.updated_at`)
				.bind(principalId, now, now),
			this.db.prepare(`INSERT INTO password_credentials
				(principal_id, algorithm, parameters, salt, password_hash, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (principal_id) DO UPDATE SET
					algorithm = excluded.algorithm,
					parameters = excluded.parameters,
					salt = excluded.salt,
					password_hash = excluded.password_hash,
					updated_at = excluded.updated_at`)
				.bind(principalId, password.algorithm, password.parameters, password.salt, password.passwordHash, now, now),
			this.db.prepare(`UPDATE principals SET activated_at = COALESCE(activated_at, ?)
				WHERE id = ? AND type = 'user'`).bind(now, principalId),
			this.revokePasswordSessionsStatement(principalId, now),
			...(audit === undefined ? [] : [auditEventStatement(this.db, audit)]),
		])
	}

	/**
	 * Replace the verifier a login just proved with `next`, derived from the same password by the current algorithm, and
	 * write `audit`, exactly when the stored verifier is still `proved`: a password changed or disabled since the login
	 * read it is never overwritten with the old password. The password is the same, so no session is revoked and the
	 * account is left as it is. One row, so no principal lock (`principalLockStatements`). True when it replaced it.
	 */
	async rehashCredential(principalId: string, proved: StoredPasswordHash, next: StoredPasswordHash, audit?: AuditEventInput): Promise<boolean> {
		const replace: SqlChange = {
			sql: `UPDATE password_credentials SET algorithm = ?, parameters = ?, salt = ?, password_hash = ?, updated_at = ?
				WHERE principal_id = ? AND algorithm = ? AND parameters = ? AND salt = ? AND password_hash = ?
				RETURNING principal_id`,
			binds: [
				next.algorithm,
				next.parameters,
				next.salt,
				next.passwordHash,
				unixNow(),
				principalId,
				proved.algorithm,
				proved.parameters,
				proved.salt,
				proved.passwordHash,
			],
		}
		return (await this.writer.run([replace], audit)).length > 0
	}

	/** Remove password login and revoke only sessions that originated from a password. */
	async disableCredential(principalId: string, audit?: AuditEventInput): Promise<void> {
		const now = unixNow()
		await this.db.batch([
			...principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [principalId] }),
			this.db.prepare(`INSERT INTO password_accounts (principal_id, state, created_at, updated_at)
				VALUES (?, 'disabled', ?, ?)
				ON CONFLICT (principal_id) DO UPDATE SET state = 'disabled', updated_at = excluded.updated_at`)
				.bind(principalId, now, now),
			this.db.prepare('DELETE FROM password_credentials WHERE principal_id = ?').bind(principalId),
			this.db.prepare(`UPDATE password_action_tokens SET consumed_at = ?
				WHERE principal_id = ? AND consumed_at IS NULL`).bind(now, principalId),
			this.revokePasswordSessionsStatement(principalId, now),
			...(audit === undefined ? [] : [auditEventStatement(this.db, audit)]),
		])
	}

	/**
	 * Password login switched off, as changes an audited group composes: the account disabled and the verifier deleted.
	 * Pending actions and sessions are the caller's to end in the same group.
	 */
	disableLoginChanges(principalId: string, now: number): SqlChange[] {
		return [
			{
				sql: `UPDATE password_accounts SET state = 'disabled', updated_at = ? WHERE principal_id = ? AND state <> 'disabled' RETURNING principal_id`,
				binds: [now, principalId],
			},
			{ sql: 'DELETE FROM password_credentials WHERE principal_id = ? RETURNING principal_id', binds: [principalId] },
		]
	}

	async revokePasswordSessions(principalId: string): Promise<number> {
		const result = await this.revokePasswordSessionsStatement(principalId, unixNow()).run()
		return result.meta.changes
	}

	private revokePasswordSessionsStatement(principalId: string, now: number): SqlStatement {
		return this.db.prepare(`UPDATE sessions SET revoked_at = ?
			WHERE principal_id = ? AND authentication_method = 'password' AND revoked_at IS NULL`).bind(now, principalId)
	}

	/** Supersede active tokens for the same action, then persist only the new token hash. */
	async issueActionToken(input: ActionTokenInput, issuance?: ActionIssuance): Promise<string> {
		const id = uuidv7()
		const now = unixNow()
		try {
			await this.replaceActionToken(id, now, input, issuance)
		} catch {
			// A concurrent issuer may win the active-token unique index; retry once for last-writer-wins.
			await this.replaceActionToken(id, now, input, issuance)
		}
		return id
	}

	private async replaceActionToken(
		id: string,
		now: number,
		input: ActionTokenInput,
		issuance: ActionIssuance | undefined,
	): Promise<void> {
		await this.db.batch([
			...principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [input.principalId] }),
			...(issuance?.enableEnrollment === true ? [this.enableEnrollmentStatement(input.principalId)] : []),
			this.db.prepare(`UPDATE password_action_tokens SET consumed_at = ?
				WHERE principal_id = ? AND purpose = ? AND consumed_at IS NULL`).bind(now, input.principalId, input.purpose),
			this.db.prepare(`INSERT INTO password_action_tokens
				(id, principal_id, purpose, token_hash, issued_by, expires_at, consumed_at, consumption_id, created_at, app, locale)
				VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`)
				.bind(
					id,
					input.principalId,
					input.purpose,
					input.tokenHash,
					input.issuedBy ?? null,
					input.expiresAt,
					now,
					input.app ?? null,
					input.locale ?? null,
				),
			...(issuance === undefined ? [] : [auditEventStatement(this.db, issuance.audit)]),
		])
	}

	/** Atomically mark one valid action token used and return it; concurrent consumers lose. */
	async consumeActionToken(tokenHash: string, purpose: PasswordActionPurpose): Promise<PasswordActionTokenRow | null> {
		const now = unixNow()
		return this.db.prepare(`UPDATE password_action_tokens SET consumed_at = ?
			WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?
			RETURNING *`).bind(now, tokenHash, purpose, now).first<PasswordActionTokenRow>()
	}

	/** Validate a scanner-safe GET without consuming the token. */
	async inspectActionToken(tokenHash: string, purpose: PasswordActionPurpose): Promise<PasswordActionTokenRow | null> {
		return this.db.prepare(`SELECT t.* FROM password_action_tokens t
			JOIN principals p ON p.id = t.principal_id
			JOIN password_accounts a ON a.principal_id = t.principal_id
			WHERE t.token_hash = ? AND t.purpose = ? AND t.consumed_at IS NULL AND t.expires_at > ?
				AND p.disabled_at IS NULL AND a.state <> 'disabled'
				AND ${ENROLLMENT_STILL_FIRST}`)
			.bind(tokenHash, purpose, unixNow())
			.first<PasswordActionTokenRow>()
	}

	/**
	 * Consume an action token and replace the credential as one race-safe transaction, with `audit` written exactly when
	 * this call consumed the token.
	 */
	async completeAction(input: {
		tokenHash: string
		purpose: PasswordActionPurpose
		password: StoredPasswordHash
	}, audit?: AuditEventInput): Promise<{ principalId: string } | null> {
		const now = unixNow()
		const consumptionId = uuidv7()
		const consume: SqlChange = {
			sql: `UPDATE password_action_tokens SET consumed_at = ?, consumption_id = ?
				WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?
					AND EXISTS (
						SELECT 1 FROM password_action_tokens t
						JOIN principals p ON p.id = t.principal_id
						JOIN password_accounts a ON a.principal_id = t.principal_id
						WHERE t.id = password_action_tokens.id
							AND p.disabled_at IS NULL AND a.state <> 'disabled'
							AND ${ENROLLMENT_STILL_FIRST}
					)
				RETURNING *`,
			binds: [now, consumptionId, input.tokenHash, input.purpose, now],
		}
		const consumed = this.writer.changed([consume], audit)
		// The principal before the token, as a promotion locks it (`principalLockStatements`).
		const lock = principalLockStatements(this.db, this.writer.dialect, {
			sql: 'SELECT principal_id FROM password_action_tokens WHERE token_hash = ?',
			binds: [input.tokenHash],
		})
		const results = await this.db.batch<PasswordActionTokenRow>([
			...lock,
			...consumed.statements,
			this.db.prepare(`INSERT INTO password_accounts (principal_id, state, created_at, updated_at)
				SELECT principal_id, 'enabled', ?, ? FROM password_action_tokens WHERE consumption_id = ?
				ON CONFLICT (principal_id) DO UPDATE SET state = 'enabled', updated_at = excluded.updated_at`)
				.bind(now, now, consumptionId),
			this.db.prepare(`INSERT INTO password_credentials
				(principal_id, algorithm, parameters, salt, password_hash, created_at, updated_at)
				SELECT principal_id, ?, ?, ?, ?, ?, ? FROM password_action_tokens WHERE consumption_id = ?
				ON CONFLICT (principal_id) DO UPDATE SET
					algorithm = excluded.algorithm,
					parameters = excluded.parameters,
					salt = excluded.salt,
					password_hash = excluded.password_hash,
					updated_at = excluded.updated_at`)
				.bind(input.password.algorithm, input.password.parameters, input.password.salt, input.password.passwordHash, now, now, consumptionId),
			this.db.prepare(`UPDATE principals SET activated_at = COALESCE(activated_at, ?)
				WHERE id = (SELECT principal_id FROM password_action_tokens WHERE consumption_id = ?)
					AND type = 'user'`).bind(now, consumptionId),
			this.db.prepare(`UPDATE sessions SET revoked_at = ?
				WHERE principal_id = (SELECT principal_id FROM password_action_tokens WHERE consumption_id = ?)
					AND authentication_method = 'password' AND revoked_at IS NULL`).bind(now, consumptionId),
		])
		const principalId = consumed.rows(results, lock.length)[0]?.principal_id
		return principalId === undefined ? null : { principalId }
	}

	async getLoginThrottle(loginKeyHash: string): Promise<PasswordLoginThrottleRow | null> {
		return this.db.prepare('SELECT * FROM password_login_throttles WHERE login_key_hash = ?')
			.bind(loginKeyHash)
			.first<PasswordLoginThrottleRow>()
	}

	/**
	 * Atomically record one failed login and establish a fixed-window block at the threshold. An attempt during the block
	 * changes nothing: were it to start a window, the full count would come along and block again when this block ends.
	 */
	async recordLoginFailure(input: {
		loginKeyHash: string
		windowSeconds: number
		maxAttempts: number
		blockSeconds: number
	}): Promise<PasswordLoginThrottleRow> {
		if (!Number.isSafeInteger(input.windowSeconds) || input.windowSeconds <= 0) {
			throw new Error('windowSeconds must be a positive integer')
		}
		if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts <= 0) {
			throw new Error('maxAttempts must be a positive integer')
		}
		if (!Number.isSafeInteger(input.blockSeconds) || input.blockSeconds <= 0) {
			throw new Error('blockSeconds must be a positive integer')
		}
		const now = unixNow()
		const windowCutoff = now - input.windowSeconds
		return firstRow<PasswordLoginThrottleRow>(
			this.db.prepare(`INSERT INTO password_login_throttles
				(login_key_hash, window_started_at, attempt_count, blocked_until, updated_at)
				VALUES (?, ?, 1, CASE WHEN ? <= 1 THEN ? ELSE NULL END, ?)
				ON CONFLICT (login_key_hash) DO UPDATE SET
					window_started_at = CASE
						WHEN password_login_throttles.blocked_until > ? THEN password_login_throttles.window_started_at
						WHEN password_login_throttles.window_started_at <= ? THEN excluded.window_started_at
						ELSE password_login_throttles.window_started_at END,
					attempt_count = CASE
						WHEN password_login_throttles.blocked_until > ? THEN password_login_throttles.attempt_count
						WHEN password_login_throttles.window_started_at <= ? THEN 1
						ELSE password_login_throttles.attempt_count + 1 END,
					blocked_until = CASE
						WHEN password_login_throttles.blocked_until > ? THEN password_login_throttles.blocked_until
						WHEN password_login_throttles.window_started_at <= ? AND ? <= 1 THEN ?
						WHEN password_login_throttles.window_started_at > ? AND password_login_throttles.attempt_count + 1 >= ? THEN ?
						ELSE NULL END,
					updated_at = excluded.updated_at
				RETURNING *`)
				.bind(
					input.loginKeyHash,
					now,
					input.maxAttempts,
					now + input.blockSeconds,
					now,
					now,
					windowCutoff,
					now,
					windowCutoff,
					now,
					windowCutoff,
					input.maxAttempts,
					now + input.blockSeconds,
					windowCutoff,
					input.maxAttempts,
					now + input.blockSeconds,
				),
		)
	}

	/**
	 * Take back one attempt that `recordLoginFailure` counted before anybody knew that it was a right one. A block stays: an
	 * attempt that reached it was refused, so there is none to take back.
	 */
	async takeBackLoginFailure(loginKeyHash: string): Promise<void> {
		// The first statement leaves nothing for the second: a row counts one attempt at least.
		await this.db.batch([
			this.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ? AND attempt_count = 1 AND blocked_until IS NULL')
				.bind(loginKeyHash),
			this.db.prepare(`UPDATE password_login_throttles SET attempt_count = attempt_count - 1
				WHERE login_key_hash = ? AND attempt_count > 1 AND blocked_until IS NULL`).bind(loginKeyHash),
		])
	}

	async clearLoginFailures(loginKeyHash: string): Promise<void> {
		await this.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(loginKeyHash).run()
	}

	async pruneLoginThrottles(olderThan: number): Promise<number> {
		const result = await this.db.prepare('DELETE FROM password_login_throttles WHERE updated_at < ? AND (blocked_until IS NULL OR blocked_until < ?)')
			.bind(olderThan, unixNow())
			.run()
		return result.meta.changes
	}

	async pruneActionTokens(olderThan: number): Promise<number> {
		const result = await this.db.prepare(`DELETE FROM password_action_tokens
			WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)`)
			.bind(olderThan, olderThan)
			.run()
		return result.meta.changes
	}
}
