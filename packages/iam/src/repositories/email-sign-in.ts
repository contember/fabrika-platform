import { type SqlDatabase } from '@fabrika/platform'
import type { SqlChange, SqlDialect, SqlGuard } from './audit'
import { unixNow } from './sql'

/** What spent an attempt: the link's page, or the code typed into the browser that asked. */
export type EmailSignInProof = 'link' | 'code'

/** One request for a sign-in mail (`email_sign_in_attempts`, ADR-0102). It holds hashes; the token, the code and an unknown address are nowhere in it. */
export interface EmailSignInAttemptRow {
	id: string
	/** SHA-256 of the normalized address, for an address nobody has too. */
	email_hash: string
	/** The person the attempt may sign in; NULL until the request's background work found one, and for good when it did not. */
	principal_id: string | null
	/** An invitation to accept once the attempt signed the person in. */
	invitation_id: string | null
	token_hash: string
	browser_hash: string
	app: string | null
	return_url: string | null
	locale: string | null
	client_label: string | null
	/** 1 for a sign-in on somebody else's computer. */
	ephemeral: number
	/** Codes tried against the attempt, the accepted one included. */
	code_attempts: number
	created_at: number
	/**
	 * Moved back to `created_at` when a newer request of the same browser, or a revocation, ends the attempt, whether or not
	 * its time has passed. Every use asks for an `expires_at` after `created_at`, so one that read its clock earlier, or on
	 * a server whose clock runs behind, is refused too. A revocation ends a spent attempt as well, because the login it
	 * opens may still be on its way (`standingAttempt`).
	 */
	expires_at: number
	consumed_at: number | null
	consumed_by: EmailSignInProof | null
}

/** An attempt to open. `id` is the caller's, because the code is derived from it. */
export interface NewEmailSignInAttempt {
	id: string
	emailHash: string
	tokenHash: string
	browserHash: string
	app: string | null
	returnUrl: string | null
	locale: string | null
	clientLabel: string | null
	ephemeral: boolean
	invitationId?: string | null
	expiresAt: number
}

/**
 * An attempt that may still be used at the bound time. An ended one is told by `expires_at` equal to `created_at`, not by
 * the clock alone: a server whose clock runs behind the one that wrote the row would find it still ahead.
 */
const OPEN = 'consumed_at IS NULL AND expires_at > created_at AND expires_at > ?'

/** How long after it is spent an attempt may still open its login: a second factor's form lasts five minutes, by any server's clock. */
const UNDER_WAY_SECONDS = 15 * 60

/**
 * The end of the attempts of `whose`, a condition on `email_sign_in_attempts`: the open ones, and the spent ones whose
 * login may be on its way. With `guard`, only when the guard finds its row.
 */
export function endAttemptsChange(whose: SqlChange, guard?: SqlGuard): SqlChange {
	return {
		sql: `UPDATE email_sign_in_attempts SET expires_at = created_at
			WHERE ${whose.sql} AND expires_at > created_at AND (consumed_at IS NULL OR consumed_at > ?)${
			guard === undefined ? '' : ` AND EXISTS (${guard.sql})`
		} RETURNING id`,
		binds: [...whose.binds, unixNow() - UNDER_WAY_SECONDS, ...guard?.binds ?? []],
	}
}

/**
 * The end of every attempt of a person. `emailHash` is their address', so a request that has not named its person yet ends
 * too, and its mail is never sent; null for a person without one.
 */
export function endPersonAttemptsChange(principalId: string, emailHash: string | null, guard?: SqlGuard): SqlChange {
	return endAttemptsChange({ sql: '(principal_id = ? OR (principal_id IS NULL AND email_hash = ?))', binds: [principalId, emailHash] }, guard)
}

/** Finds a row while nothing has ended the attempt `id`, spent or not, for the statements that open its login. */
export function standingAttempt(id: string): SqlGuard {
	return { sql: 'SELECT 1 FROM email_sign_in_attempts WHERE id = ? AND expires_at > created_at', binds: [id] }
}

/** The same answer for a row already read. The statement that spends it asks again. */
export function isOpenAttempt(attempt: EmailSignInAttemptRow, now: number): boolean {
	return attempt.consumed_at === null && attempt.expires_at > attempt.created_at && attempt.expires_at > now
}

/** The attempts to sign in by mail. Every change that decides a sign-in is one guarded statement, so a burst decides once. */
export class EmailSignInRepository {
	constructor(protected readonly db: SqlDatabase, protected readonly dialect: SqlDialect = 'sqlite') {}

	/** Whether the attempt `id`, spent or not, may still open its login: nothing has ended it (`standingAttempt`). */
	async stands(id: string): Promise<boolean> {
		const { sql, binds } = standingAttempt(id)
		return await this.db.prepare(sql).bind(...binds).first() !== null
	}

	/**
	 * Open an attempt and end the browser's earlier ones, in one batch: the newest mail is the one that works. Another
	 * browser's attempts stay, so nobody ends a person's sign-in by typing their address. On Postgres the browser's requests
	 * wait for each other, because two at once would each end what they see and leave both working; SQLite and D1 run one
	 * writer at a time.
	 */
	async open(input: NewEmailSignInAttempt): Promise<void> {
		const now = unixNow()
		const lock = this.dialect === 'postgres'
			? [this.db.prepare('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))').bind(`email-sign-in:${input.browserHash}`)]
			: []
		await this.db.batch([
			...lock,
			this.db
				.prepare('UPDATE email_sign_in_attempts SET expires_at = created_at WHERE browser_hash = ? AND consumed_at IS NULL AND expires_at > created_at')
				.bind(input.browserHash),
			this.db
				.prepare(`INSERT INTO email_sign_in_attempts (id, email_hash, invitation_id, token_hash, browser_hash, app, return_url, locale,
						client_label, ephemeral, created_at, expires_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
				.bind(
					input.id,
					input.emailHash,
					input.invitationId ?? null,
					input.tokenHash,
					input.browserHash,
					input.app,
					input.returnUrl,
					input.locale,
					input.clientLabel,
					input.ephemeral ? 1 : 0,
					now,
					input.expiresAt,
				),
		])
	}

	/**
	 * Name the person an open attempt may sign in, and the `locale` their mail speaks, when they have one of their own.
	 * False when the attempt ended first, and then no mail may go out.
	 */
	async bindPrincipal(id: string, principalId: string, locale: string | null = null): Promise<boolean> {
		const result = await this.db
			.prepare(`UPDATE email_sign_in_attempts SET principal_id = ?, locale = COALESCE(?, locale)
				WHERE id = ? AND principal_id IS NULL AND ${OPEN}`)
			.bind(principalId, locale, id, unixNow())
			.run()
		return result.meta.changes > 0
	}

	/** The attempt a link names, OPEN OR NOT: an ended one still says where a new link goes. Reading it spends nothing. */
	async findByToken(tokenHash: string): Promise<EmailSignInAttemptRow | null> {
		return this.db.prepare('SELECT * FROM email_sign_in_attempts WHERE token_hash = ?').bind(tokenHash).first<EmailSignInAttemptRow>()
	}

	/**
	 * Count one code against the newest open attempt of a browser and return that attempt, or null when the browser has
	 * none. The caller admits the code by the returned `code_attempts`, so a burst of guesses cannot pass the limit: each
	 * one reads its own increment.
	 */
	async spendCodeAttempt(browserHash: string): Promise<EmailSignInAttemptRow | null> {
		const now = unixNow()
		return this.db
			.prepare(`UPDATE email_sign_in_attempts SET code_attempts = code_attempts + 1
				WHERE id = (
					SELECT id FROM email_sign_in_attempts WHERE browser_hash = ? AND ${OPEN}
					ORDER BY created_at DESC, id DESC LIMIT 1
				) AND ${OPEN}
				RETURNING *`)
			.bind(browserHash, now, now)
			.first<EmailSignInAttemptRow>()
	}

	/**
	 * Spend an attempt, atomically and at most once, whichever proof comes first. The UPDATE is the guard: the link and the
	 * code, or two clicks at once, race for one row and one of them gets true. An attempt that names nobody is never spent.
	 */
	async consume(id: string, proof: EmailSignInProof): Promise<boolean> {
		const now = unixNow()
		const row = await this.db
			.prepare(`UPDATE email_sign_in_attempts SET consumed_at = ?, consumed_by = ?
				WHERE id = ? AND principal_id IS NOT NULL AND ${OPEN}
				RETURNING id`)
			.bind(now, proof, id, now)
			.first<{ id: string }>()
		return row !== null
	}

	/**
	 * The end of every attempt of a person, as a change that whatever takes their sign-ins away groups with its own: a mail
	 * sent a minute before must not sign them back in, nor a link just used whose second factor is still asked for
	 * (`endPersonAttemptsChange`). The transaction starts with the principal's lock (`principalLockStatements`), as the one
	 * that opens a login does (`createMailSession`, and `createWaitingSession` after a code).
	 */
	endForPrincipalChange(principalId: string, emailHash: string | null): SqlChange {
		return endPersonAttemptsChange(principalId, emailHash)
	}

	/** Prune attempts that ended before `olderThan` (cron). Returns the number removed. */
	async prune(olderThan: number): Promise<number> {
		const result = await this.db.prepare('DELETE FROM email_sign_in_attempts WHERE expires_at < ?').bind(olderThan).run()
		return result.meta.changes
	}
}
