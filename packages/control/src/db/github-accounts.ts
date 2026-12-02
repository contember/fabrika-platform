import type { SqlDatabase } from '@fabrika/platform'

/** A connection's GitHub App client id and the vault ref of its client secret: what a person's account link takes. */
export interface GitHubUserAuthorizationRow {
	connection_id: string
	client_id: string
	secret_ref: string
	set_by: string
	set_at: number
}

/** One started account link, as `consumeState` hands it back once. */
export interface GitHubAccountLinkStateRow {
	state_hash: string
	principal_id: string
	connection_id: string
	code_verifier: string
	created_at: number
	expires_at: number
}

/** Only a connection that exists links accounts: the manifest exchange writes its row before the setup publishes it. */
const CONNECTED = 'connection_id IN (SELECT connection_id FROM github_source_connections_keyed)'

/** A person may hold this many started links at once; starting another drops the oldest. */
const MAX_OPEN_STATES = 5

export class GitHubAccountRepository {
	constructor(
		private readonly db: SqlDatabase,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	async getUserAuthorization(connectionId: string): Promise<GitHubUserAuthorizationRow | null> {
		return await this.db
			.prepare(`SELECT * FROM github_user_authorizations WHERE connection_id = ? AND ${CONNECTED}`)
			.bind(connectionId)
			.first<GitHubUserAuthorizationRow>()
	}

	/** The connections that can link an account, the earliest set first. */
	async listUserAuthorizations(): Promise<GitHubUserAuthorizationRow[]> {
		const { results } = await this.db
			.prepare(`SELECT * FROM github_user_authorizations WHERE ${CONNECTED} ORDER BY set_at, connection_id`)
			.all<GitHubUserAuthorizationRow>()
		return results
	}

	async putUserAuthorization(row: Omit<GitHubUserAuthorizationRow, 'set_at'>): Promise<void> {
		await this.db
			.prepare(
				`INSERT INTO github_user_authorizations (connection_id, client_id, secret_ref, set_by, set_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (connection_id) DO UPDATE SET
					client_id = excluded.client_id, secret_ref = excluded.secret_ref, set_by = excluded.set_by, set_at = excluded.set_at`,
			)
			.bind(row.connection_id, row.client_id, row.secret_ref, row.set_by, this.now())
			.run()
	}

	/** Record a started link; the person's expired states, and any beyond the newest few, go with it. */
	async createState(row: Omit<GitHubAccountLinkStateRow, 'created_at'>): Promise<void> {
		const now = this.now()
		await this.db.batch([
			this.db.prepare('DELETE FROM github_account_link_states WHERE principal_id = ? AND expires_at <= ?').bind(row.principal_id, now),
			this.db
				.prepare(
					`DELETE FROM github_account_link_states WHERE principal_id = ? AND state_hash NOT IN (
						SELECT state_hash FROM github_account_link_states WHERE principal_id = ? ORDER BY created_at DESC, state_hash DESC LIMIT ?
					)`,
				)
				.bind(row.principal_id, row.principal_id, MAX_OPEN_STATES - 1),
			this.db
				.prepare(
					`INSERT INTO github_account_link_states (state_hash, principal_id, connection_id, code_verifier, created_at, expires_at)
					VALUES (?, ?, ?, ?, ?, ?)`,
				)
				.bind(row.state_hash, row.principal_id, row.connection_id, row.code_verifier, now, row.expires_at),
		])
	}

	/** Remove every started link past its deadline, which nobody can finish any more; answers how many went. */
	async deleteExpiredStates(now: number): Promise<number> {
		return (await this.db.prepare('DELETE FROM github_account_link_states WHERE expires_at <= ?').bind(now).run()).meta.changes
	}

	/** Take a started link once: deleted before anything else reads it, whoever presents it; null when unknown or used. */
	async consumeState(stateHash: string): Promise<GitHubAccountLinkStateRow | null> {
		return await this.db
			.prepare('DELETE FROM github_account_link_states WHERE state_hash = ? RETURNING *')
			.bind(stateHash)
			.first<GitHubAccountLinkStateRow>()
	}
}
