import type { SqlDatabase } from '@fabrika/platform'
import { type AuditEventInput, AuditWriter } from './audit'

/** A row of `github_accounts` (migration 0052), with `github_user_id` read back as a number on both engines. */
export interface GitHubAccountRow {
	principal_id: string
	github_user_id: number
	login: string
	linked_at: number
}

/** The row as the engine answers it: `github_user_id` is a BIGINT on Postgres, which the driver may answer as text. */
interface StoredGitHubAccountRow {
	principal_id: string
	github_user_id: number | string
	login: string
	linked_at: number
}

/** Why a link wrote nothing: the GitHub account is another principal's, or the principal is no enabled person. */
export type GitHubAccountLinkRefusal = 'linked_elsewhere' | 'not_a_person'

/** How often an unlink reads the link again after a relink in between changed what its record would name. */
const UNLINK_ATTEMPTS = 3

function parseRow(row: StoredGitHubAccountRow): GitHubAccountRow {
	const githubUserId = Number(row.github_user_id)
	if (!Number.isSafeInteger(githubUserId)) throw new Error('github_accounts.github_user_id is not a safe integer')
	return { principal_id: row.principal_id, github_user_id: githubUserId, login: row.login, linked_at: row.linked_at }
}

/** A person's linked GitHub account (ADR-0083): one per principal, and one principal per GitHub account. */
export class GitHubAccountRepository {
	constructor(
		protected readonly db: SqlDatabase,
		private readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	async get(principalId: string): Promise<GitHubAccountRow | null> {
		const row = await this.db.prepare('SELECT * FROM github_accounts WHERE principal_id = ?').bind(principalId).first<StoredGitHubAccountRow>()
		return row === null ? null : parseRow(row)
	}

	async byGitHubUserIds(githubUserIds: readonly number[]): Promise<GitHubAccountRow[]> {
		if (githubUserIds.length === 0) return []
		const { results } = await this.db
			.prepare(`SELECT * FROM github_accounts WHERE github_user_id IN (${githubUserIds.map(() => '?').join(', ')}) ORDER BY github_user_id`)
			.bind(...githubUserIds)
			.all<StoredGitHubAccountRow>()
		return results.map(parseRow)
	}

	/**
	 * Link the GitHub account to the principal, replacing the principal's own previous link, with its record. Written only
	 * while the principal is an enabled person and no other principal holds the account; the unique index on
	 * `github_user_id` refuses a concurrent link of the same account to another principal, which answers `linked_elsewhere`.
	 */
	async link(
		principalId: string,
		githubUserId: number,
		login: string,
		now: number,
		audit: AuditEventInput,
	): Promise<GitHubAccountRow | GitHubAccountLinkRefusal> {
		let rows: StoredGitHubAccountRow[]
		try {
			rows = await this.writer.run<StoredGitHubAccountRow>([{
				sql: `INSERT INTO github_accounts (principal_id, github_user_id, login, linked_at)
				SELECT ?, ?, ?, ?
				WHERE EXISTS (SELECT 1 FROM principals WHERE id = ? AND type = 'user' AND disabled_at IS NULL)
					AND NOT EXISTS (SELECT 1 FROM github_accounts WHERE github_user_id = ? AND principal_id <> ?)
				ON CONFLICT (principal_id) DO UPDATE SET github_user_id = excluded.github_user_id, login = excluded.login, linked_at = excluded.linked_at
				RETURNING *`,
				binds: [principalId, githubUserId, login, now, principalId, githubUserId, principalId],
			}], audit)
		} catch (error) {
			// Another principal's concurrent link passed the same NOT EXISTS and committed first; the unique index refused this one.
			if (await this.holderOtherThan(githubUserId, principalId)) return 'linked_elsewhere'
			throw error
		}
		const linked = rows[0]
		if (linked !== undefined) return parseRow(linked)
		// Nothing was written; say why, from a read after the fact (the answer only words the refusal).
		return await this.holderOtherThan(githubUserId, principalId) ? 'linked_elsewhere' : 'not_a_person'
	}

	private async holderOtherThan(githubUserId: number, principalId: string): Promise<boolean> {
		const holder = await this.db
			.prepare('SELECT principal_id FROM github_accounts WHERE github_user_id = ? AND principal_id <> ?')
			.bind(githubUserId, principalId)
			.first<{ principal_id: string }>()
		return holder !== null
	}

	/**
	 * Remove the principal's link with the record `audit` builds from it; false when the principal has none. The record
	 * names the account removed, so the removal matches the link it read.
	 */
	async unlink(principalId: string, audit: (account: GitHubAccountRow) => AuditEventInput): Promise<boolean> {
		for (let attempt = 1;; attempt += 1) {
			const held = await this.get(principalId)
			if (held === null) return false
			const removed = await this.writer.run([{
				sql: 'DELETE FROM github_accounts WHERE principal_id = ? AND github_user_id = ? AND login = ? RETURNING principal_id',
				binds: [principalId, held.github_user_id, held.login],
			}], audit(held))
			if (removed.length > 0) return true
			if (attempt === UNLINK_ATTEMPTS) throw new Error('the GitHub account link kept changing during its removal')
		}
	}
}
