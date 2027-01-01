import { REVOCATION_FEED_WINDOW_SECONDS } from '@fabrika/auth-core'
import { ID_SET, idSet, type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'

import { type AuditEventInput, AuditWriter, type AuthLogInput, authLogStatement, guardedInsert, type SqlChange, type SqlGuard } from './audit'
import { standingAttempt } from './email-sign-in'
import { endWaitingSignIns, principalLockStatements } from './principals'
import { boundKey, queryStatement, type SqlQuery, unixNow } from './sql'

/** The logout row of a session: its principal comes from the session itself. */
export type LogoutLogInput = Pick<AuthLogInput, 'requestId' | 'app' | 'reason' | 'client'>

/**
 * How a session's holder proved who they were. `local_dev` is the `LOCAL_DEV_LOGIN` bypass — it has a
 * value of its own so `sessionUsable` can ask whether the method is still enabled with no special case.
 * `terminal_assertion` is an application's word about who stands at an enrolled terminal (ADR-0067). The column's CHECK
 * names no list, so a new method needs a value here and an answer in `sessionUsable`, and no migration.
 */
export type AuthenticationMethod = 'oidc' | 'password' | 'email' | 'local_dev' | 'terminal_assertion'

/** A browser session row (the `sessions` table). Only the cookie's hash is stored, never plaintext. */
export interface SessionRow {
	id: string
	token_hash: string
	principal_id: string
	idp_sub: string | null
	email: string | null
	authentication_method: AuthenticationMethod
	created_at: number
	expires_at: number
	revoked_at: number | null
	/** NULL = an IAM session. Non-NULL = an app-bound child session (ADR-0022) that mints only for it. */
	app: string | null
	/** The IAM session this was derived from; revoking that one revokes this. NULL on an IAM session. */
	parent_session_id: string | null
	/** The terminal this login was asserted on (ADR-0067); set exactly when the method is `terminal_assertion`. */
	terminal_id: string | null
	/** The application that asserted the person on `terminal_id`; set exactly when `terminal_id` is. */
	asserted_by: string | null
	/** The terminal's generation the login was asserted in; the session is valid only while it is still the terminal's. */
	terminal_generation: number | null
	/** When an application last asked for a token of the session, written at most once a day; NULL in its first day. */
	last_used_at: number | null
	/** The browser's family and system, and the country its request came from where the platform knows it. */
	client_label: string | null
	client_country: string | null
	/** 1 for a sign-in on somebody else's computer. */
	ephemeral: number
}

/** A session as a lookup returns it: with the times of its login, the parent's for a child session. */
export interface SignedInSessionRow extends SessionRow {
	signed_in_at: number
	/** The login's last recorded visit, its sign-in before the first one. */
	visited_at: number
}

export interface ListedSessionRow extends SignedInSessionRow {
	parent_expires_at: number | null
	parent_revoked_at: number | null
}

/** The sign-ins to one application, naming nobody. */
export interface AppSignInTotals {
	app: string
	lastSignedInAt: number
	people30d: number
	people90d: number
}

const DAY_SECONDS = 24 * 60 * 60

/** The terminal a `terminal_assertion` session was asserted on, and the application that asserted it. */
export interface SessionTerminal {
	terminalId: string
	assertedBy: string
}

/** A session row's terminal, or null for a session on none. The row CHECK sets both columns or neither. */
export function sessionTerminal(row: Pick<SessionRow, 'terminal_id' | 'asserted_by'>): SessionTerminal | null {
	return row.terminal_id === null || row.asserted_by === null ? null : { terminalId: row.terminal_id, assertedBy: row.asserted_by }
}

/** The login a new one takes the place of, by its cookie's hash, with the `logout` row its end writes. */
export interface ReplacedLogin {
	readonly tokenHash: string
	readonly log: LogoutLogInput
}

/** A session to create. */
export interface NewSession {
	tokenHash: string
	principalId: string
	idpSub?: string | null
	email?: string | null
	authenticationMethod?: AuthenticationMethod
	expiresAt: number
	/** Bind this session to ONE app (ADR-0022). Omitted = an IAM session, usable for any app. */
	app?: string | null
	/** The IAM session this is derived from. Revoking that one revokes this. */
	parentSessionId?: string | null
	/** A `terminal_assertion` session's terminal and asserting application; both or neither. */
	terminal?: SessionTerminal | null
	/** The terminal's generation the login was asserted in, which a child copies; required with `terminal`. */
	terminalGeneration?: number | null
	/** A sign-in on somebody else's computer (ADR-0102), which a child copies: it never moves its end. */
	ephemeral?: boolean
	/** The browser and the country a login came from, for the person's own list of sign-ins; an app session has none. */
	clientLabel?: string | null
	clientCountry?: string | null
}

/** Methods with no upstream subject: the row CHECK pairs every other method with an `idp_sub`. */
const SUBJECTLESS_METHODS: readonly AuthenticationMethod[] = ['password', 'email', 'terminal_assertion']

/**
 * The validity clause over `t`, the terminal of the session or of its parent: a session on no terminal passes, and one
 * on a terminal passes while that terminal is enrolled and still in the generation the login was asserted in.
 */
const TERMINAL_ENROLLED = `AND (COALESCE(s.terminal_id, p.terminal_id) IS NULL
	OR (t.principal_id IS NOT NULL AND t.revoked_at IS NULL AND t.generation = COALESCE(s.terminal_generation, p.terminal_generation)))`

/** When the login of `s` signed in and was last visited: its parent's times for a child session (`p`), its own for a login. */
const LOGIN_TIMES = `COALESCE(p.created_at, s.created_at) AS signed_in_at,
	COALESCE(p.last_used_at, p.created_at, s.last_used_at, s.created_at) AS visited_at`

/** The read behind `SessionRepository.getActiveSessionByHash`: the session while it is valid at `now`. */
export function activeSessionQuery(tokenHash: string, now: number): SqlQuery {
	return activeSessionWhere('s.token_hash = ?', [tokenHash], now)
}

/** The read behind `SessionRepository.getActiveSessionById`, for the session `id` yields. */
export function activeSessionByIdQuery(id: SqlQuery, now: number): SqlQuery {
	return activeSessionWhere(`s.id = (${id.sql})`, id.binds, now)
}

function activeSessionWhere(named: string, binds: readonly unknown[], now: number): SqlQuery {
	return {
		sql: `SELECT s.*, ${LOGIN_TIMES} FROM sessions s
			LEFT JOIN sessions p ON p.id = s.parent_session_id
			LEFT JOIN terminals t ON t.principal_id = COALESCE(s.terminal_id, p.terminal_id)
			WHERE ${named} AND s.revoked_at IS NULL AND s.expires_at > ?
				AND (s.parent_session_id IS NULL OR (p.revoked_at IS NULL AND p.expires_at > ?))
				${TERMINAL_ENROLLED}`,
		binds: [...binds, now, now],
	}
}

/** The end of the session with this cookie, unless it has ended; with `guard`, only when the guard finds its row. */
function revocation(tokenHash: string, now: number, guard?: SqlGuard): SqlChange {
	return {
		sql: `UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL${guard === undefined ? '' : ` AND EXISTS (${guard.sql})`}
			RETURNING id, principal_id, terminal_id, asserted_by`,
		binds: [now, tokenHash, ...guard?.binds ?? []],
	}
}

export class SessionRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	/**
	 * Create a session. Only the hash of the opaque cookie value is stored; returns the new id. A login passes its
	 * `auth_log` row, written in the same batch: a session nobody logged is never opened. A child session is a sign-in to
	 * its app, which the batch records as the principal's last one there (`app_sign_ins`). `replaced` ends in it too, so
	 * the browser has the one or the other whatever fails.
	 */
	async createSession(input: NewSession, log?: AuthLogInput, replaced?: ReplacedLogin): Promise<string> {
		const id = uuidv7()
		await this.db.batch([
			...(replaced === undefined ? [] : this.loggedLogout(replaced.tokenHash, replaced.log)),
			...this.createSessionStatements(id, input, log),
		])
		return id
	}

	/**
	 * `createSession` for the login a sign-in mail's attempt opens, while nothing has ended the attempt since it was spent:
	 * the person signed out everywhere, or lost the method, meanwhile. Null then, and nothing is written.
	 */
	async createMailSession(attemptId: string, input: NewSession, log: AuthLogInput, replaced?: ReplacedLogin): Promise<string | null> {
		return await this.createSessionWhile(standingAttempt(attemptId), input, log, replaced)
	}

	/**
	 * `createSession` for a login that waited for its second factor, while the principal's sign-ins are still at the
	 * revision its first factor saw (`endWaitingSignIns`) and, for a mail sign-in, its attempt stands. Null otherwise, and
	 * nothing is written.
	 */
	async createWaitingSession(
		waited: { readonly signInRevision: number; readonly attemptId: string | null },
		input: NewSession,
		log: AuthLogInput,
		replaced?: ReplacedLogin,
	): Promise<string | null> {
		const unchanged: SqlGuard = {
			sql: 'SELECT 1 FROM principals WHERE id = ? AND disabled_at IS NULL AND sign_in_revision = ?',
			binds: [input.principalId, waited.signInRevision],
		}
		if (waited.attemptId === null) return await this.createSessionWhile(unchanged, input, log, replaced)
		const standing = standingAttempt(waited.attemptId)
		const guard: SqlGuard = { sql: `${unchanged.sql} AND EXISTS (${standing.sql})`, binds: [...unchanged.binds, ...standing.binds] }
		return await this.createSessionWhile(guard, input, log, replaced)
	}

	/**
	 * `createSession` while `guard` finds its row; null otherwise, and nothing is written. On Postgres this and whatever ends
	 * a person's sign-ins start at the principal's row, so an end that comes first refuses this, and one that comes after
	 * finds the session; SQLite and D1 run one writer at a time.
	 */
	private async createSessionWhile(guard: SqlGuard, input: NewSession, log: AuthLogInput, replaced?: ReplacedLogin): Promise<string | null> {
		const id = uuidv7()
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [input.principalId] })
		const results = await this.db.batch([
			...lock,
			...this.createSessionStatements(id, input, log, guard),
			...(replaced === undefined ? [] : this.loggedLogout(replaced.tokenHash, replaced.log, guard)),
		])
		return (results[lock.length]?.results.length ?? 0) > 0 ? id : null
	}

	/**
	 * The statements that create session `id` with its `auth_log` row, for a use case that composes them into its own
	 * batch. With `guard`, they write only when the guard finds its row: after a change earlier in that batch that must
	 * have happened first.
	 */
	createSessionStatements(id: string, input: NewSession, log?: AuthLogInput, guard?: SqlGuard): SqlStatement[] {
		const authenticationMethod = input.authenticationMethod ?? 'oidc'
		if (!SUBJECTLESS_METHODS.includes(authenticationMethod) && input.idpSub == null) {
			throw new Error(`A ${authenticationMethod} session requires an IdP subject`)
		}
		const terminal = input.terminal ?? null
		const terminalGeneration = input.terminalGeneration ?? null
		if ((authenticationMethod === 'terminal_assertion') !== (terminal !== null) || (terminal !== null) !== (terminalGeneration !== null)) {
			throw new Error('A terminal and its generation are named by exactly the terminal_assertion sessions')
		}
		const now = unixNow()
		const session = guardedInsert(
			`sessions (id, token_hash, principal_id, idp_sub, email, authentication_method, expires_at, created_at, app, parent_session_id,
				terminal_id, asserted_by, terminal_generation, ephemeral, client_label, client_country)`,
			'?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?',
			[
				id,
				input.tokenHash,
				input.principalId,
				input.idpSub ?? null,
				input.email ?? null,
				authenticationMethod,
				input.expiresAt,
				now,
				input.app ?? null,
				input.parentSessionId ?? null,
				terminal?.terminalId ?? null,
				terminal?.assertedBy ?? null,
				terminalGeneration,
				input.ephemeral === true ? 1 : 0,
				input.clientLabel ?? null,
				input.clientCountry ?? null,
			],
			guard,
		)
		const signIn = input.app == null ? [] : [
			this.db
				.prepare(`INSERT INTO app_sign_ins (app, principal_id, signed_in_at) VALUES (?, ?, ?)
					ON CONFLICT (app, principal_id) DO UPDATE SET signed_in_at = excluded.signed_in_at`)
				.bind(input.app, input.principalId, now),
		]
		if (guard !== undefined && signIn.length > 0) {
			throw new Error('A guarded session is a login, not a sign-in to an app')
		}
		return [
			this.db.prepare(`${session.sql} RETURNING id`).bind(...session.binds),
			...signIn,
			...(log === undefined ? [] : [authLogStatement(this.db, log, guard)]),
		]
	}

	/**
	 * Look up a session by the cookie's hash, but ONLY while still valid (not revoked, not expired).
	 * An invalid/absent session returns null — the caller re-authenticates. Single-statement so the
	 * validity check and the read can't race a concurrent revoke.
	 *
	 * A CHILD session is valid only while its parent is: the join is what makes "log out of IAM" reach
	 * app sessions on hosts IAM cannot set a cookie for. `ON DELETE CASCADE` does not cover this —
	 * revocation writes `revoked_at`, it does not delete the row.
	 *
	 * A session on a terminal is valid only while that terminal is enrolled, and so is a child whose parent is on one: a
	 * revoked terminal ends them at once, with no sweep (ADR-0067).
	 */
	async getActiveSessionByHash(tokenHash: string): Promise<SignedInSessionRow | null> {
		return queryStatement(this.db, activeSessionQuery(tokenHash, unixNow())).first<SignedInSessionRow>()
	}

	/**
	 * The same validity rule as `getActiveSessionByHash`, addressed by id — how a handoff code reaches
	 * the login it was issued against, which it holds by id rather than by a hash it must not store.
	 */
	async getActiveSessionById(id: string): Promise<SignedInSessionRow | null> {
		return queryStatement(this.db, activeSessionByIdQuery(boundKey(id), unixNow())).first<SignedInSessionRow>()
	}

	/**
	 * Whether the IAM login `parentSessionId` holds a live session bound to `app` — whether this login already chose that
	 * application. The parent's own validity is the caller's: it reads the login it asks about first.
	 */
	async hasActiveChild(parentSessionId: string, app: string): Promise<boolean> {
		const row = await this.db
			.prepare('SELECT id FROM sessions WHERE parent_session_id = ? AND app = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1')
			.bind(parentSessionId, app, unixNow())
			.first<{ id: string }>()
		return row !== null
	}

	/**
	 * Record a visit on the sessions `ids`, an app session and the login it came from, and move the end of a mail sign-in's
	 * to `expiresAt` (ADR-0102); any other session keeps its end, and so does a sign-in on somebody else's computer. Each
	 * row decides for itself in the statement that writes: its last visit (its creation, before the first one) is not after
	 * `usedBefore`, or it moves and its end is not after `endsBefore`. So visits at once write once, and a row that ended
	 * stays ended. Returns how many rows it wrote.
	 */
	async recordVisit(
		input: { ids: readonly string[]; expiresAt: number; usedBefore: number; endsBefore: number; now: number },
	): Promise<number> {
		const moves = "authentication_method = 'email' AND ephemeral = 0"
		const result = await this.db
			.prepare(`UPDATE sessions SET last_used_at = ?, expires_at = CASE WHEN ${moves} THEN ? ELSE expires_at END
				WHERE id IN (${input.ids.map(() => '?').join(', ')}) AND revoked_at IS NULL AND expires_at > ?
					AND (COALESCE(last_used_at, created_at) <= ? OR (${moves} AND expires_at <= ?))`)
			.bind(input.now, input.expiresAt, ...input.ids, input.now, input.usedBefore, input.endsBefore)
			.run()
		return result.meta.changes
	}

	/**
	 * A person's sign-ins that have not ended, `currentId` first and then by the last visit: the logins at IAM, not the app
	 * sessions under them. The caller asks the installation's own rules of each (`sessionUsable`, `sessionAllowed`).
	 */
	async listLiveSignIns(
		principalId: string,
		currentId: string,
		page: { readonly limit: number; readonly offset: number },
	): Promise<SignedInSessionRow[]> {
		const { results } = await this.db
			.prepare(`SELECT s.*, s.created_at AS signed_in_at, COALESCE(s.last_used_at, s.created_at) AS visited_at
				FROM sessions s LEFT JOIN terminals t ON t.principal_id = s.terminal_id
				WHERE s.principal_id = ? AND s.app IS NULL AND s.revoked_at IS NULL AND s.expires_at > ?
					AND (s.terminal_id IS NULL OR (t.principal_id IS NOT NULL AND t.revoked_at IS NULL AND t.generation = s.terminal_generation))
				ORDER BY CASE WHEN s.id = ? THEN 0 ELSE 1 END, visited_at DESC, s.id DESC LIMIT ? OFFSET ?`)
			.bind(principalId, unixNow(), currentId, page.limit, page.offset)
			.all<SignedInSessionRow>()
		return results
	}

	/** Whether `id` is a sign-in of the person at all, ended or not; an app session is none. */
	async isOwnSignIn(id: string, principalId: string): Promise<boolean> {
		const row = await this.db
			.prepare('SELECT id FROM sessions WHERE id = ? AND principal_id = ? AND app IS NULL')
			.bind(id, principalId)
			.first<{ id: string }>()
		return row !== null
	}

	/**
	 * Revoke every live session of a person but the sign-in `keptId` and the app sessions under it, together with `ending`.
	 * Returns how many this call revoked; `audit` is written only when it revoked any. A sign-in that waits for its code is
	 * another one, so it ends too.
	 */
	async revokeOtherSessions(principalId: string, keptId: string, audit: AuditEventInput, ending: readonly SqlChange[]): Promise<number> {
		const revoke: SqlChange = {
			sql: `UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL AND id <> ?
				AND (parent_session_id IS NULL OR parent_session_id <> ?) RETURNING id`,
			binds: [unixNow(), principalId, keptId, keptId],
		}
		return await this.endSessions(principalId, [...ending, revoke], audit)
	}

	/**
	 * Revoke a session by the cookie's hash (logout). Idempotent — already-revoked → false. A logout passes its
	 * `auth_log` row, written in the same transaction and only for the session this call ended, with that session's
	 * principal: one statement on Postgres, `changes()` right after the revocation on SQLite (see `AuditWriter`).
	 */
	async revokeSessionByHash(tokenHash: string, log?: LogoutLogInput): Promise<boolean> {
		if (log === undefined) {
			return (await this.writer.run([revocation(tokenHash, unixNow())], undefined)).length > 0
		}
		const [revoked] = await this.db.batch(this.loggedLogout(tokenHash, log))
		return (revoked?.results.length ?? 0) > 0
	}

	/** The statements of a logout with its row, for one batch. The first answers with the session they ended, if any. */
	private loggedLogout(tokenHash: string, log: LogoutLogInput, guard?: SqlGuard): SqlStatement[] {
		const now = unixNow()
		const revoke = revocation(tokenHash, now, guard)
		const values = [log.requestId, log.app, log.reason ?? null, now, log.client?.ip ?? null, log.client?.userAgent ?? null]
		const columns =
			'(request_id, app, kind, principal_id, credential_id, decision, reason, privileged, created_at, client_ip, user_agent, terminal_id, asserted_by)'
		if (this.writer.dialect === 'postgres') {
			return [
				this.db
					.prepare(`WITH changed AS (${revoke.sql}), logged AS (
						INSERT INTO auth_log ${columns} SELECT ?, ?, 'logout', principal_id, NULL, 'allow', ?, 0, ?, ?, ?, terminal_id, asserted_by FROM changed
					) SELECT id FROM changed`)
					.bind(...revoke.binds, ...values),
			]
		}
		return [
			this.db.prepare(revoke.sql).bind(...revoke.binds),
			this.db
				.prepare(`INSERT INTO auth_log ${columns}
					SELECT ?, ?, 'logout', principal_id, NULL, 'allow', ?, 0, ?, ?, ?, terminal_id, asserted_by FROM sessions
					WHERE token_hash = ? AND changes() > 0`)
				.bind(...values, tokenHash),
		]
	}

	/**
	 * A session row by id, VALID OR NOT — the admin read, unlike `getActiveSessionById`. An operator
	 * revoking a session must be able to address one this instance would already refuse, and be told
	 * "already revoked" rather than "no such session".
	 */
	async getSessionById(id: string): Promise<SessionRow | null> {
		return this.db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first<SessionRow>()
	}

	/**
	 * One page of a principal's sessions, newest first, valid or not. `before` is a keyset cursor over
	 * the UUIDv7 id, which is monotonic with creation — the same paging every other admin list uses.
	 */
	async listSessionsForPrincipal(
		principalId: string,
		options: { before?: string; limit: number; signInsOnly?: boolean },
	): Promise<ListedSessionRow[]> {
		const where = options.before === undefined ? '' : ' AND s.id < ?'
		const bindings = options.before === undefined ? [principalId, options.limit] : [principalId, options.before, options.limit]
		const { results } = await this.db
			.prepare(`SELECT s.*, ${LOGIN_TIMES}, p.expires_at AS parent_expires_at, p.revoked_at AS parent_revoked_at FROM sessions s
				LEFT JOIN sessions p ON p.id = s.parent_session_id
				WHERE s.principal_id = ?${where}${options.signInsOnly ? ' AND s.parent_session_id IS NULL' : ''} ORDER BY s.id DESC LIMIT ?`)
			.bind(...bindings)
			.all<ListedSessionRow>()
		return results
	}

	async listChildren(parentIds: string[]): Promise<ListedSessionRow[]> {
		if (parentIds.length === 0) return []
		const { results } = await this.db.prepare(`SELECT s.*, ${LOGIN_TIMES}, p.expires_at AS parent_expires_at, p.revoked_at AS parent_revoked_at
			FROM sessions s JOIN sessions p ON p.id = s.parent_session_id
			WHERE s.parent_session_id IN (${ID_SET}) ORDER BY s.id DESC`).bind(idSet(parentIds)).all<ListedSessionRow>()
		return results
	}

	async lastAppSignIns(principalId: string): Promise<{ app: string; signed_in_at: number }[]> {
		const { results } = await this.db.prepare('SELECT app, signed_in_at FROM app_sign_ins WHERE principal_id = ?')
			.bind(principalId).all<{ app: string; signed_in_at: number }>()
		return results
	}

	/**
	 * Per application with a recorded sign-in: the last one, and how many people's last one is at most 30 and 90 days old
	 * at `now`. Every application, because D1 binds at most 100 values and the caller may name a thousand; a row is one
	 * person at one application, so the scan is the size of the people list, not of the history. A row outlives its
	 * person's disabling and goes with an erasure.
	 */
	async appSignInTotals(now: number): Promise<AppSignInTotals[]> {
		const { results } = await this.db
			.prepare(`SELECT app, MAX(signed_in_at) AS last_signed_in_at,
					COUNT(CASE WHEN signed_in_at >= ? THEN 1 END) AS people_30d,
					COUNT(CASE WHEN signed_in_at >= ? THEN 1 END) AS people_90d
				FROM app_sign_ins GROUP BY app`)
			.bind(now - 30 * DAY_SECONDS, now - 90 * DAY_SECONDS)
			.all<{ app: string; last_signed_in_at: number; people_30d: number | string; people_90d: number | string }>()
		// Postgres answers COUNT as int8, which Bun decodes as a string.
		return results.map((row) => ({
			app: row.app,
			lastSignedInAt: row.last_signed_in_at,
			people30d: Number(row.people_30d),
			people90d: Number(row.people_90d),
		}))
	}

	/**
	 * Revoke ONE session by id. Idempotent — already-revoked → false.
	 *
	 * **Revoking an IAM session revokes every app session derived from it**, with no sweep: a child
	 * carries `parent_session_id`, and `getActiveSessionByHash`/`ById` join to the parent on every
	 * lookup, so the child stops resolving the moment the parent's `revoked_at` is set (ADR-0022).
	 */
	async revokeSessionById(id: string, audit?: AuditEventInput): Promise<boolean> {
		const revoke: SqlChange = { sql: 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', binds: [unixNow(), id] }
		return (await this.writer.run([revoke], audit)).length > 0
	}

	/** The revocation of one session by id, for a use case that composes it into its own batch with the session's log row. */
	revokeStatement(id: string): SqlStatement {
		return this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(unixNow(), id)
	}

	/** How many unrevoked sessions a principal holds — the count an operator's "revoke all" records. */
	async countUnrevokedSessions(principalId: string): Promise<number> {
		const { results } = await this.db
			.prepare('SELECT id FROM sessions WHERE principal_id = ? AND revoked_at IS NULL')
			.bind(principalId)
			.all<{ id: string }>()
		return results.length
	}

	/**
	 * Revoke every live session a principal holds, together with `ending`: what else would sign them in again. Returns how
	 * many sessions this call revoked; `audit` is written only when it changed anything.
	 */
	async revokeSessionsForPrincipal(principalId: string, audit?: AuditEventInput, ending: readonly SqlChange[] = []): Promise<number> {
		return await this.endSessions(principalId, [...ending, this.revokeSessionsForPrincipalChange(principalId)], audit)
	}

	/**
	 * Run `changes` after the end of the principal's waiting sign-ins, which locks the principal row on Postgres: a login
	 * that is being opened is either seen here or refused (`createSessionWhile`). The rows of the last change count.
	 */
	private async endSessions(principalId: string, changes: readonly SqlChange[], audit: AuditEventInput | undefined): Promise<number> {
		const ended = this.writer.changed(changes, audit)
		return ended.rows(await this.db.batch([endWaitingSignIns(this.db, principalId), ...ended.statements]), 1).length
	}

	/**
	 * The revocation of every live session of a principal, as a change an audited deprovisioning groups with others. The
	 * same transaction ends its waiting sign-ins: with the disabling, or with `endWaitingSignIns` as its first statement.
	 */
	revokeSessionsForPrincipalChange(principalId: string): SqlChange {
		return { sql: 'UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL RETURNING id', binds: [unixNow(), principalId] }
	}

	/**
	 * Prune expired or revoked sessions (cron). Returns the number removed. A revoked session stays for a token lifetime:
	 * the proxy's revocation feed reads its `revoked_at`, and its OAuth grants go with it (ADR-0022).
	 */
	async pruneSessions(now: number): Promise<number> {
		const result = await this.db
			.prepare('DELETE FROM sessions WHERE (expires_at < ? OR revoked_at IS NOT NULL) AND (revoked_at IS NULL OR revoked_at < ?)')
			.bind(now, now - REVOCATION_FEED_WINDOW_SECONDS)
			.run()
		return result.meta.changes ?? 0
	}
}
