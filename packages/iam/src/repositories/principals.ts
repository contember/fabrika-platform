import type { PrincipalAffiliation } from '@fabrika/auth-core'
import { type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { emailAddressHash, normalizeEmailIdentity } from '../email-identity'
import { accessChange } from './access-changes'
import { type AuditEventInput, auditEventStatement, AuditWriter, type SqlChange, type SqlDialect, type SqlGuard } from './audit'
import { endAttemptsChange, endPersonAttemptsChange } from './email-sign-in'
import { mailboxMoveChanges } from './mailbox-move'
import { firstRow, queryStatement, unixNow } from './sql'

export interface PrincipalRow {
	id: string
	type: 'user' | 'service'
	external_id: string | null
	/** THE NORMALIZED MAILBOX (`normalizeEmailIdentity`), never the display spelling — see `PrincipalRepository`. */
	email: string | null
	/** Display text: the mailbox as the IdP or the inviting admin spelled it. */
	label: string
	disabled_at: number | null
	activated_at: number | null
	created_at: number
	/** `external`: a person from outside the organization, who holds only roles declared external (ADR-0051). */
	affiliation: PrincipalAffiliation
	/** Moved on by every removal of one of its grants (`grantRemovalStatement`); an acceptance writes only under the one it checked. */
	grant_revision: number
	/** Moved on by whatever ends the principal's waiting sign-ins (`endWaitingSignIns`); one opens only under the revision it began with. */
	sign_in_revision: number
	/**
	 * The language the person reads IAM in, as an accepted invitation named it (`InvitationOptions.locale`), or NULL for
	 * none: their application's then. Parsed at read; a value IAM no longer speaks counts as none.
	 */
	locale: string | null
	/** When the person was allowed to sign in by mail (ADR-0102); NULL is not allowed. `maySignInByEmail` reads it beside the installation's switch. */
	email_sign_in_at: number | null
}

/** Derived principal status — invited (not activated) → active → disabled. */
export type PrincipalStatus = 'invited' | 'active' | 'disabled'

export function principalStatus(row: PrincipalRow): PrincipalStatus {
	if (row.disabled_at !== null) {
		return 'disabled'
	}
	if (row.type === 'user' && row.activated_at === null) {
		return 'invited'
	}
	return 'active'
}

/**
 * IAM persistence capabilities over the `SqlDatabase` port — never a cloud-specific handle.
 * Portable operations use prepared statements via `db.prepare(...).bind(...)`; a runtime composition
 * root may replace one complete capability when its operation shape must differ by dialect.
 *
 * **ONE MAILBOX RULE.** `principals.email` holds the NORMALIZED mailbox and nothing else, so every
 * comparison is plain equality and no query asks the engine to case-fold (SQLite's `LOWER()` is
 * ASCII-only where Postgres's is full Unicode — the same input used to resolve differently per
 * backend). This class is the single place that applies `normalizeEmailIdentity`: callers hand over
 * whatever spelling they hold, the mailbox lands in `email` and the spelling in `label`.
 */
/**
 * On Postgres, the first statement of every transaction that writes more than one of a principal's rows among
 * `principals`, `password_accounts`, `password_credentials`, `password_action_tokens` and `sessions`: it takes the
 * principal row `FOR NO KEY UPDATE`, so every such writer waits at the same row before it locks anything else, and two
 * of them never hold each other's rows. The writers: `promoteToInternal`, `refreshUserLabel`, `disableEmailSignIn`, an
 * administrator's disabling (`updatePrincipalUseCase`), `SessionRepository`'s `createMailSession` and
 * `createWaitingSession`, `SignOutRepository`'s `confirm`, and `PasswordRepository`'s `upsertCredential`,
 * `completeAction` and action-token issuance; a writer that begins with `endWaitingSignIns` takes the lock there. A new
 * one must start here too. `FOR NO KEY UPDATE` leaves a foreign-key check (an inserted session, token or grant)
 * unblocked. `principalId` is SQL that yields the id, with its binds. SQLite and D1 run one writer at a time and need
 * none.
 */
export function principalLockStatements(db: SqlDatabase, dialect: SqlDialect, principalId: SqlChange): SqlStatement[] {
	if (dialect !== 'postgres') return []
	return [db.prepare(`SELECT id FROM principals WHERE id = (${principalId.sql}) FOR NO KEY UPDATE`).bind(...principalId.binds)]
}

/** An enabled external person with an address who may not sign in by mail yet (ADR-0102). */
const EXTERNAL_WITHOUT_EMAIL_SIGN_IN =
	"type = 'user' AND affiliation = 'external' AND email IS NOT NULL AND disabled_at IS NULL AND email_sign_in_at IS NULL"

/**
 * End every sign-in of the principal that waits for its second factor. Part of each transaction that ends all of its
 * sign-ins, changes its password, removes its second factor or disables it; a change that updates the principal row
 * moves `sign_in_revision` on itself, because one Postgres statement updates a row once. On Postgres it locks the
 * principal row as `principalLockStatements` does, so without a `guard` it stands for that lock as the first statement.
 */
export function endWaitingSignIns(db: SqlDatabase, principalId: string, guard?: SqlGuard): SqlStatement {
	return db
		.prepare(`UPDATE principals SET sign_in_revision = sign_in_revision + 1 WHERE id = ?${guard === undefined ? '' : ` AND EXISTS (${guard.sql})`}`)
		.bind(principalId, ...guard?.binds ?? [])
}

const NO_WORKLOAD = 'NOT EXISTS (SELECT 1 FROM workload_principals w WHERE w.principal_id = principals.id)'
const NO_TERMINAL = 'NOT EXISTS (SELECT 1 FROM terminals t WHERE t.principal_id = principals.id)'

export class PrincipalRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	// ── Principals ──────────────────────────────────────────────────────────

	async getUserByExternalId(sub: string): Promise<PrincipalRow | null> {
		return this.db
			.prepare(`SELECT * FROM principals WHERE type = 'user' AND external_id = ?`)
			.bind(sub)
			.first<PrincipalRow>()
	}

	async getServiceByExternalId(commonName: string): Promise<PrincipalRow | null> {
		return this.db
			.prepare(`SELECT * FROM principals WHERE type = 'service' AND external_id = ?`)
			.bind(commonName)
			.first<PrincipalRow>()
	}

	async getPrincipalById(id: string): Promise<PrincipalRow | null> {
		return this.db.prepare('SELECT * FROM principals WHERE id = ?').bind(id).first<PrincipalRow>()
	}

	/**
	 * The service principal behind an API key, or null. The one rule of `listPrincipals` with `withoutWorkloads` and
	 * `withoutTerminals`, for one id.
	 */
	async getApiKeyPrincipal(id: string): Promise<PrincipalRow | null> {
		return this.db
			.prepare(`SELECT * FROM principals WHERE id = ? AND type = 'service' AND ${NO_WORKLOAD} AND ${NO_TERMINAL}`)
			.bind(id)
			.first<PrincipalRow>()
	}

	/**
	 * Keep `locale` as the language the person reads IAM in. It picks words and nothing else, so it is written alone,
	 * outside any principal's lock order, and leaves no audit record: no grant, credential or session depends on it.
	 */
	async setLocale(id: string, locale: string): Promise<void> {
		await this.db.prepare('UPDATE principals SET locale = ? WHERE id = ?').bind(locale, id).run()
	}

	/** Resolve a user by mailbox. `email` is normalized here, so any spelling of it finds the same row. */
	async getUserByEmail(email: string): Promise<PrincipalRow | null> {
		return this.db
			.prepare(`SELECT * FROM principals WHERE type = 'user' AND email = ?`)
			.bind(normalizeEmailIdentity(email))
			.first<PrincipalRow>()
	}

	/**
	 * Refresh a returning user's mailbox/label if the token's email changed. No-op when unchanged.
	 *
	 * `IS DISTINCT FROM` is the null-safe `<>` — it must treat a NULL email as "different" so the
	 * first login of an invited row still fills it in. SQLite's `IS NOT <expr>` means the same
	 * thing but does not exist in Postgres (there `IS NOT` only takes NULL/TRUE/FALSE/UNKNOWN/
	 * DISTINCT FROM/DOCUMENT/JSON); `IS DISTINCT FROM` is standard and valid in both (SQLite ≥ 3.39).
	 *
	 * The reservation moves WITH the mailbox: leaving a stale claim behind would let the next invite
	 * of the new address create a second principal for the same human. Another mailbox, not another spelling of it, also
	 * ends what `mailboxMoveChanges` names, as a move over SCIM does, and what the old one opened by mail: the permission to
	 * sign in with it (`changeMailbox`) and its open mails. A move from `passwordStaysFrom` leaves the password login. The
	 * ends test the stored mailbox, so on SQLite, where they run in order, they come before the move.
	 *
	 * Returns the `sign_in_revision` this transaction left, for the login that brought the address: a move ends the
	 * sign-ins that wait for a code, and that login may have to wait for one itself.
	 */
	async refreshUserLabel(id: string, email: string, audit?: AuditEventInput, passwordStaysFrom: string | null = null): Promise<number> {
		const mailbox = normalizeEmailIdentity(email)
		const { change, claim } = this.changeMailbox(id, email)
		const moves = 'EXISTS (SELECT 1 FROM principals WHERE id = ? AND email IS DISTINCT FROM ?)'
		const refresh = this.writer.changed([
			endAttemptsChange({ sql: `principal_id = ? AND ${moves}`, binds: [id, id, mailbox] }),
			...mailboxMoveChanges(id, mailbox, passwordStaysFrom),
			change,
		], audit)
		const results = await this.db.batch<Pick<PrincipalRow, 'sign_in_revision'>>([
			...this.lockStatements(id),
			...refresh.statements,
			claim,
			this.db.prepare('SELECT sign_in_revision FROM principals WHERE id = ?').bind(id),
		])
		const principal = results.at(-1)?.results[0]
		if (principal === undefined) throw new Error(`principal ${id} is gone`)
		return principal.sign_in_revision
	}

	/**
	 * Take away a person's permission to sign in by mail and end what it opened, in one transaction (ADR-0102): their sessions
	 * of the method, application ones included, and the mails still open. `audit` is written when any of it changed
	 * something. On Postgres the principal row is locked first (`principalLockStatements`).
	 */
	async disableEmailSignIn(person: Pick<PrincipalRow, 'id' | 'email'>, audit?: AuditEventInput): Promise<void> {
		const { id, email } = person
		const change = this.writer.changed([
			endPersonAttemptsChange(id, email === null ? null : await emailAddressHash(email)),
			{
				sql: `UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND authentication_method = 'email' AND revoked_at IS NULL RETURNING id`,
				binds: [unixNow(), id],
			},
			{ sql: 'UPDATE principals SET email_sign_in_at = NULL WHERE id = ? AND email_sign_in_at IS NOT NULL RETURNING id', binds: [id] },
		], audit)
		await this.db.batch([...this.lockStatements(id), ...change.statements])
	}

	/**
	 * Claim an invited row in one statement: bind `external_id = sub`, activate it, and set the
	 * display label, but only while still unclaimed (`external_id IS NULL`) to avoid a race claiming
	 * a row twice, and only an internal one: an IdP never claims an external principal (ADR-0051). The mailbox is untouched — it is what matched this row in the first place.
	 * Returns the claimed row, or null if the row was concurrently claimed / not found.
	 */
	async claimInvitedUser(id: string, sub: string, label: string, audit?: AuditEventInput): Promise<PrincipalRow | null> {
		const claim: SqlChange = {
			sql: `UPDATE principals SET external_id = ?, label = ?, activated_at = COALESCE(activated_at, ?)
				WHERE id = ? AND type = 'user' AND external_id IS NULL AND affiliation = 'internal'
				RETURNING *`,
			binds: [sub, label, unixNow(), id],
		}
		const [claimed] = await this.writer.run<PrincipalRow>([claim], audit)
		return claimed ?? null
	}

	/** Lazy-create a user keyed by the verified `sub`, reserving its mailbox and writing `audit` in the same transaction. */
	async createUser(sub: string, email: string, audit?: (principalId: string) => AuditEventInput): Promise<PrincipalRow> {
		const id = uuidv7()
		const now = unixNow()
		const mailbox = normalizeEmailIdentity(email)
		return this.insertUser([
			this.db
				.prepare(`INSERT INTO principals (id, type, external_id, email, label, activated_at, created_at)
					VALUES (?, 'user', ?, ?, ?, ?, ?) RETURNING *`)
				.bind(id, sub, mailbox, email, now, now),
			this.claimMailboxStatement(mailbox, id),
			...(audit === undefined ? [] : [auditEventStatement(this.db, audit(id))]),
		])
	}

	/**
	 * Invite a user by mailbox (external_id NULL = unclaimed), reserving it and writing `audit` in the same transaction.
	 * An installation or a user administrator (ADR-0058) creates an `external` one; OIDC never claims it (ADR-0051).
	 * `emailSignIn` gives them the permission to sign in by mail from the start (ADR-0102).
	 */
	async inviteUser(
		email: string,
		label: string = email,
		audit?: (principalId: string) => AuditEventInput,
		affiliation: PrincipalAffiliation = 'internal',
		emailSignIn: boolean = false,
	): Promise<PrincipalRow> {
		const id = uuidv7()
		const mailbox = normalizeEmailIdentity(email)
		const now = unixNow()
		return this.insertUser([
			this.db
				.prepare(`INSERT INTO principals (id, type, external_id, email, label, created_at, affiliation, email_sign_in_at)
					VALUES (?, 'user', NULL, ?, ?, ?, ?, ?) RETURNING *`)
				.bind(id, mailbox, label, now, affiliation, emailSignIn ? now : null),
			this.claimMailboxStatement(mailbox, id),
			...(audit === undefined ? [] : [auditEventStatement(this.db, audit(id))]),
		])
	}

	/**
	 * Reserve one mailbox for one principal. `principal_email_claims` is a second lock over the same
	 * rule `idx_principals_uq_email` enforces, and it moves with a principal whose address changes —
	 * every user row that carries a mailbox carries a claim for it.
	 */
	private claimMailboxStatement(mailbox: string, principalId: string): SqlStatement {
		return this.db
			.prepare(`INSERT INTO principal_email_claims (normalized_email, principal_id) VALUES (?, ?)
				ON CONFLICT (principal_id) DO UPDATE SET normalized_email = excluded.normalized_email`)
			.bind(mailbox, principalId)
	}

	/** Run a principal INSERT + its mailbox reservation as one transaction and return the new row. */
	private async insertUser(statements: SqlStatement[]): Promise<PrincipalRow> {
		const results = await this.db.batch<PrincipalRow>(statements)
		const principal = results[0]?.results[0]
		if (principal === undefined) throw new Error('expected a row from a RETURNING statement, got none')
		return principal
	}

	/**
	 * Create a native service (machine) principal. `external_id` is NULL — a native service is resolved
	 * through its `px_` credential (credential.principal_id → principal), never an external id. (The
	 * legacy CF service-token path still resolves existing services by their stored external_id.)
	 */
	async createService(label: string): Promise<PrincipalRow> {
		return firstRow<PrincipalRow>(this.createServiceStatement(uuidv7(), label))
	}

	/** The INSERT of a native service principal with a caller-generated id, for a batch that also writes its key. */
	createServiceStatement(id: string, label: string): SqlStatement {
		const now = unixNow()
		return this.db
			.prepare(`INSERT INTO principals (id, type, external_id, email, label, activated_at, created_at)
				VALUES (?, 'service', NULL, NULL, ?, ?, ?) RETURNING *`)
			.bind(id, label, now, now)
	}

	/**
	 * One page of principals, newest first.
	 *
	 * `status` is evaluated in SQL rather than by filtering a full table in memory. It is derived from
	 * exactly two columns (`disabled_at`, `activated_at` — see `principalStatus`), so expressing it
	 * here costs nothing and is what makes the page a real page: filtering after the read returned a
	 * short page from a long table and made `limit` mean nothing (SEC-22).
	 *
	 * Ordering is by `id DESC` alone. `created_at` is whole seconds, so rows written in the same second
	 * have no order of their own; the id is a monotonic UUIDv7, so it both orders and paginates
	 * (`before` is a keyset cursor that can neither skip nor repeat a row).
	 */
	async listPrincipals(filter: {
		type?: 'user' | 'service'
		status?: PrincipalStatus
		q?: string
		/** The whole mailbox, normalized here as in `getUserByEmail`. */
		email?: string
		before?: string
		limit: number
		/** Leave out workload principals: a job's or a webhook's key is not an API key. */
		withoutWorkloads?: boolean
		/** Leave out terminals (ADR-0067), which hold no key. */
		withoutTerminals?: boolean
	}): Promise<PrincipalRow[]> {
		const where: string[] = []
		const binds: (string | number)[] = []
		if (filter.type) {
			where.push('type = ?')
			binds.push(filter.type)
		}
		if (filter.withoutWorkloads === true) {
			where.push(NO_WORKLOAD)
		}
		if (filter.withoutTerminals === true) {
			where.push(NO_TERMINAL)
		}
		if (filter.status === 'disabled') {
			where.push('disabled_at IS NOT NULL')
		} else if (filter.status === 'invited') {
			where.push(`disabled_at IS NULL AND type = 'user' AND activated_at IS NULL`)
		} else if (filter.status === 'active') {
			where.push(`disabled_at IS NULL AND (type <> 'user' OR activated_at IS NOT NULL)`)
		}
		if (filter.q) {
			// LOWER() on BOTH sides, deliberately: SQLite's LIKE case-folds ASCII, Postgres's does
			// not, so a bare `label LIKE ?` would silently stop matching 'Alice' for 'alice' after
			// the port. (`ILIKE` is Postgres-only, so it is not an option.)
			where.push('(LOWER(label) LIKE LOWER(?) OR LOWER(email) LIKE LOWER(?))')
			binds.push(`%${filter.q}%`, `%${filter.q}%`)
		}
		if (filter.email !== undefined) {
			where.push('email = ?')
			binds.push(normalizeEmailIdentity(filter.email))
		}
		if (filter.before !== undefined) {
			where.push('id < ?')
			binds.push(filter.before)
		}
		binds.push(filter.limit)
		const sql = `SELECT * FROM principals${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
		const { results } = await this.db.prepare(sql).bind(...binds).all<PrincipalRow>()
		return results
	}

	/**
	 * The USER principals who can access `app` — every user holding at least one non-expired
	 * grant that applies to the app (the grant's `app` is NULL = cross-app, OR equals `app`).
	 * `DISTINCT` collapses the per-grant duplicates a principal with several grants produces.
	 * Services are excluded — this is the people directory (assignable users / actor labels),
	 * not machine principals. Disabled users ARE returned (the caller decides whether to hide
	 * them) so their labels still resolve. Ordered by label for a stable picker.
	 */
	async getPrincipalsForApp(app: string, options: { includeCrossApp: boolean }): Promise<PrincipalRow[]> {
		const appFilter = options.includeCrossApp ? '(g.app IS NULL OR g.app = ?)' : 'g.app = ?'
		const { results } = await this.db
			.prepare(`SELECT DISTINCT p.* FROM principals p
				JOIN grants g ON g.principal_id = p.id
				WHERE p.type = 'user'
					AND ${appFilter}
					AND (g.expires_at IS NULL OR g.expires_at > ?)
				ORDER BY p.label`)
			.bind(app, unixNow())
			.all<PrincipalRow>()
		return results
	}

	/** Mark a person's first sign-in when no other write does it (ADR-0102): an e-mail login has no credential to store. */
	activateUser(id: string, audit?: AuditEventInput): Promise<boolean> {
		return this.guardedUpdate({
			sql: `UPDATE principals SET activated_at = ? WHERE id = ? AND type = 'user' AND activated_at IS NULL AND disabled_at IS NULL RETURNING id`,
			binds: [unixNow(), id],
		}, audit)
	}

	/**
	 * Let a person sign in by mail (ADR-0102), while they are enabled and `mailbox` is still theirs: the permission is given to
	 * whoever reads the address the administrator saw. Returns whether this call gave it; `audit` is written only then.
	 */
	enableEmailSignIn(id: string, mailbox: string, audit?: AuditEventInput): Promise<boolean> {
		return this.guardedUpdate({
			sql: `UPDATE principals SET email_sign_in_at = ? WHERE id = ? AND email = ? AND type = 'user' AND disabled_at IS NULL AND email_sign_in_at IS NULL
				RETURNING id`,
			binds: [unixNow(), id, mailbox],
		}, audit)
	}

	/** How many enabled people hold the permission, in all and among external ones, and how many external ones do not. */
	async countEmailSignIn(): Promise<{ permitted: number; permittedExternals: number; externalsWithout: number }> {
		const row = await this.db
			.prepare(`SELECT COUNT(CASE WHEN email_sign_in_at IS NOT NULL THEN 1 END) AS permitted,
					COUNT(CASE WHEN email_sign_in_at IS NOT NULL AND affiliation = 'external' THEN 1 END) AS permitted_externals,
					COUNT(CASE WHEN ${EXTERNAL_WITHOUT_EMAIL_SIGN_IN} THEN 1 END) AS externals_without
				FROM principals WHERE type = 'user' AND disabled_at IS NULL`)
			.first<{ permitted: number; permitted_externals: number; externals_without: number }>()
		return {
			permitted: Number(row?.permitted ?? 0),
			permittedExternals: Number(row?.permitted_externals ?? 0),
			externalsWithout: Number(row?.externals_without ?? 0),
		}
	}

	/**
	 * Give the permission to every external person without it, while there are exactly `expected` of them: the number is what
	 * the administrator confirmed, and one statement counts and writes. Returns how many got it, 0 when the number changed.
	 * On Postgres their rows are locked first: the statement that counts then starts after a change of one of them that was
	 * under way, instead of counting the person and leaving them out of the write.
	 */
	async enableEmailSignInForExternals(expected: number, audit?: AuditEventInput): Promise<number> {
		const lock = this.writer.dialect === 'postgres'
			? [this.db.prepare(`SELECT id FROM principals WHERE ${EXTERNAL_WITHOUT_EMAIL_SIGN_IN} ORDER BY id FOR NO KEY UPDATE`)]
			: []
		const change = this.writer.changed([{
			sql: `UPDATE principals SET email_sign_in_at = ? WHERE ${EXTERNAL_WITHOUT_EMAIL_SIGN_IN}
				AND (SELECT COUNT(*) FROM principals WHERE ${EXTERNAL_WITHOUT_EMAIL_SIGN_IN}) = ? RETURNING id`,
			binds: [unixNow(), expected],
		}], audit)
		const results = await this.db.batch([...lock, ...change.statements])
		return change.rows(results, lock.length).length
	}

	/** Disable a principal. Returns whether this call disabled it; `audit` is written only then. */
	disablePrincipal(id: string, audit?: AuditEventInput): Promise<boolean> {
		return this.lockedUpdate(id, this.disablePrincipalChanges(id), audit)
	}

	/**
	 * The disabling of a principal after its record at every application it is a person of, as the last changes an audited
	 * group composes. The group follows `lockStatements`: the record then exists exactly when the disabling does.
	 */
	disablePrincipalChanges(id: string): SqlChange[] {
		const now = unixNow()
		return [
			accessChange({ person: id, when: { sql: 'p.disabled_at IS NULL', binds: [] } }, now),
			{
				sql: 'UPDATE principals SET disabled_at = ?, sign_in_revision = sign_in_revision + 1 WHERE id = ? AND disabled_at IS NULL RETURNING id',
				binds: [now, id],
			},
		]
	}

	/** Enable a principal. Returns whether this call enabled it; `audit` is written only then. */
	enablePrincipal(id: string, audit?: AuditEventInput): Promise<boolean> {
		return this.lockedUpdate(id, this.enablePrincipalChanges(id), audit)
	}

	/** The enabling of a principal after its record, composed as `disablePrincipalChanges` is. */
	enablePrincipalChanges(id: string): SqlChange[] {
		return [
			accessChange({ person: id, when: { sql: 'p.disabled_at IS NOT NULL', binds: [] } }),
			{ sql: 'UPDATE principals SET disabled_at = NULL WHERE id = ? AND disabled_at IS NOT NULL RETURNING id', binds: [id] },
		]
	}

	/** Spend every pending password action of a principal: a deprovisioned person completes no reset or enrollment. */
	consumePasswordActionsChange(id: string): SqlChange {
		return {
			sql: 'UPDATE password_action_tokens SET consumed_at = ? WHERE principal_id = ? AND consumed_at IS NULL RETURNING id',
			binds: [unixNow(), id],
		}
	}

	/** The first statements of a transaction that writes several of a principal's rows (`principalLockStatements`). */
	lockStatements(id: string): SqlStatement[] {
		return principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [id] })
	}

	/** The first statement of a transaction that ends all of a principal's sign-ins (`endWaitingSignIns`): it stands for the lock. */
	endWaitingSignInsStatement(id: string): SqlStatement {
		return endWaitingSignIns(this.db, id)
	}

	/**
	 * The INSERT of a user the organization's identity provider provisions (ADR-0091), internal and not yet activated,
	 * with its mailbox reservation: its first OIDC login claims it as it claims an invited one. `disabled` provisions it
	 * inactive.
	 */
	provisionUserStatements(id: string, email: string, disabled: boolean): SqlStatement[] {
		const mailbox = normalizeEmailIdentity(email)
		const now = unixNow()
		return [
			this.db
				.prepare(`INSERT INTO principals (id, type, external_id, email, label, disabled_at, created_at, affiliation)
					VALUES (?, 'user', NULL, ?, ?, ?, ?, 'internal') RETURNING *`)
				.bind(id, mailbox, email, disabled ? now : null, now),
			this.claimMailboxStatement(mailbox, id),
		]
	}

	/**
	 * Move a user to another mailbox (`email` in any spelling), as a change, and its reservation: the statement after the
	 * change, so the reservation moves only with a mailbox the unique index admitted. Another mailbox loses the permission
	 * to sign in by mail, which was given to whoever reads the old one (ADR-0102), and ends the sign-ins that wait for a
	 * code (`endWaitingSignIns`), as the move ends the sessions.
	 */
	changeMailbox(id: string, email: string): { change: SqlChange; claim: SqlStatement } {
		const mailbox = normalizeEmailIdentity(email)
		return {
			change: {
				sql: `UPDATE principals SET email = ?, label = ?, email_sign_in_at = CASE WHEN email IS DISTINCT FROM ? THEN NULL ELSE email_sign_in_at END,
						sign_in_revision = sign_in_revision + CASE WHEN email IS DISTINCT FROM ? THEN 1 ELSE 0 END
					WHERE id = ? AND (email IS DISTINCT FROM ? OR label IS DISTINCT FROM ?) RETURNING id`,
				binds: [mailbox, email, mailbox, mailbox, id, mailbox, email],
			},
			claim: this.claimMailboxStatement(mailbox, id),
		}
	}

	/**
	 * Make an external principal internal (ADR-0051), an installation administrator's operation, and in the same
	 * transaction revoke every session it holds, spend every password action still pending, end every open sign-in by mail
	 * and take the permission to sign in by mail: they were given to an external person, and promotion can widen what they
	 * reach (a bootstrap mailbox becomes an installation admin).
	 * Returns whether this call promoted it; `audit` is written only then. There is no demotion.
	 *
	 * On Postgres the principal row is locked first (`principalLockStatements`), as a password action's completion does,
	 * because the changes are one statement whose parts lock rows in no order of their own. The revocations test
	 * the affiliation themselves, so on SQLite, where they run in order, they come before the promotion.
	 */
	async promoteToInternal(id: string, audit?: AuditEventInput): Promise<boolean> {
		const now = unixNow()
		const external = `EXISTS (SELECT 1 FROM principals WHERE id = ? AND affiliation = 'external')`
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [id] })
		const promotion = this.writer.changed([
			{
				sql: `UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL AND ${external} RETURNING id`,
				binds: [now, id, id],
			},
			{
				sql: `UPDATE password_action_tokens SET consumed_at = ? WHERE principal_id = ? AND consumed_at IS NULL AND ${external} RETURNING id`,
				binds: [now, id, id],
			},
			endAttemptsChange({ sql: `principal_id = ? AND ${external}`, binds: [id, id] }),
			{
				sql: `UPDATE principals SET affiliation = 'internal', email_sign_in_at = NULL, sign_in_revision = sign_in_revision + 1
					WHERE id = ? AND affiliation = 'external' RETURNING id`,
				binds: [id],
			},
		], audit)
		const results = await this.db.batch([...lock, ...promotion.statements])
		return promotion.rows(results, lock.length).length > 0
	}

	/**
	 * Permanently erase a user disabled at or before `disabledBefore`, an installation administrator's operation. Returns
	 * whether this call erased it; `audit` is written only then. Everything else happens in the same transaction and only
	 * while the principal is still such a user, so a principal enabled or changed in between keeps every row:
	 *
	 * - grants it gave others stay without their issuer (`granted_by` becomes NULL);
	 * - keys it issued for others are revoked, then lose their issuer (`issued_by` becomes NULL); a workload's key only
	 *   loses its issuer, since its authority never depended on one;
	 * - membership invitations sent to its mailbox are deleted, so none can create a new account for it;
	 * - the request client (`client_ip`, `user_agent`) of its own audit and sign-in rows is cleared and its audit rows'
	 *   label becomes its id; the rows stay, and the schema's `ON DELETE SET NULL` unlinks them;
	 * - pending grant requests about it are deleted (the table has no foreign key), because none can be approved any more;
	 * - the delete cascades to its own sessions, credentials, grants, passwords, passkeys, second factors, OAuth grants
	 *   and device authorizations, identity links, and the membership invitations it sent;
	 * - each application it was a person of keeps its id and the time in `app_access_changes` for 30 days (ADR-0111), so an
	 *   application that asks learns that it is gone.
	 *
	 * On Postgres the principal row is locked first (`principalLockStatements`), so the guard holds for every statement.
	 */
	async erasePrincipal(id: string, disabledBefore: number, audit?: AuditEventInput): Promise<boolean> {
		const now = unixNow()
		const erasable = `EXISTS (SELECT 1 FROM principals WHERE id = ? AND type = 'user' AND disabled_at IS NOT NULL AND disabled_at <= ?)`
		const guard = [id, disabledBefore]
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [id] })
		const detach = [
			// Its grants and sign-ins go with it, so the record has to name its applications before.
			queryStatement(this.db, accessChange({ person: id, when: { sql: erasable, binds: guard } }, now)),
			this.db.prepare(`UPDATE grants SET granted_by = NULL WHERE granted_by = ? AND ${erasable}`).bind(id, ...guard),
			// A key it issued for someone else is revoked, not orphaned: a key with no issuer resolves as self-issued, with no
			// issuer cap, so nulling the issuer alone would bring back to life a key its disabled issuer had stopped. A workload's
			// key is the exception: its authority never depended on its issuer (disabling the issuer did not stop it), so it
			// keeps working and only loses the issuer.
			this.db
				.prepare(`UPDATE credentials SET revoked_at = ? WHERE issued_by = ? AND revoked_at IS NULL
					AND (principal_id IS NULL OR principal_id <> ?) AND workload_seq IS NULL AND ${erasable}`)
				.bind(now, id, id, ...guard),
			this.db.prepare(`UPDATE credentials SET issued_by = NULL WHERE issued_by = ? AND ${erasable}`).bind(id, ...guard),
			// An application's own rows were written with the token's label, the person's mailbox: the id replaces it.
			this.db
				.prepare(`UPDATE audit_events SET client_ip = NULL, user_agent = NULL, principal_label = ? WHERE principal_id = ? AND ${erasable}`)
				.bind(id, id, ...guard),
			this.db.prepare(`UPDATE auth_log SET client_ip = NULL, user_agent = NULL WHERE principal_id = ? AND ${erasable}`).bind(id, ...guard),
			this.db.prepare(`DELETE FROM grant_requests WHERE principal_id = ? AND status = 'pending' AND ${erasable}`).bind(id, ...guard),
			// Invitations sent TO its mailbox (both columns hold the normalized mailbox). While the principal existed an open
			// one offered `sign_in`, which a disabled person cannot do; once it is gone the same link would offer `create`, a
			// new account with the invited role. Accepted and expired ones would keep the mailbox. The audit log keeps history.
			this.db
				.prepare(`DELETE FROM membership_invitations WHERE email = (SELECT email FROM principals WHERE id = ?) AND ${erasable}`)
				.bind(id, ...guard),
		]
		const erasure = this.writer.changed([
			{
				sql: `DELETE FROM principals WHERE id = ? AND type = 'user' AND disabled_at IS NOT NULL AND disabled_at <= ? RETURNING id`,
				binds: [id, disabledBefore],
			},
		], audit)
		const results = await this.db.batch([...lock, ...detach, ...erasure.statements])
		return erasure.rows(results, lock.length + detach.length).length > 0
	}

	private async guardedUpdate(update: SqlChange, audit: AuditEventInput | undefined): Promise<boolean> {
		return (await this.writer.run([update], audit)).length > 0
	}

	/** Run `changes` of one principal after its lock; whether the last of them changed it. */
	private async lockedUpdate(id: string, changes: readonly SqlChange[], audit: AuditEventInput | undefined): Promise<boolean> {
		const lock = this.lockStatements(id)
		const update = this.writer.changed(changes, audit)
		return update.rows(await this.db.batch([...lock, ...update.statements]), lock.length).length > 0
	}

	/** Hard-delete a principal (cancels an unclaimed invite; cascades grants). */
	async deletePrincipal(id: string): Promise<boolean> {
		return this.lockedUpdate(id, [
			accessChange({ person: id, when: { sql: 'p.id = ?', binds: [id] } }),
			{ sql: 'DELETE FROM principals WHERE id = ? RETURNING id', binds: [id] },
		], undefined)
	}
}
