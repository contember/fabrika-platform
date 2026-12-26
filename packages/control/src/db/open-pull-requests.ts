import type { SqlDatabase } from '@fabrika/platform'

/** One open pull request of a connection's repository, as its last `pull_request` delivery left it. */
export interface OpenPullRequestRow {
	connection_id: string
	/** `normalizeRepoUrl` of the base repository, in the letter case of the delivery; compared without it, as GitHub does. */
	repo_url: string
	pull_number: number
	installation_id: number
	head_sha: string
	/** The branch it merges into, without `refs/heads/`. */
	base_ref: string
	updated_at: number
}

export class OpenPullRequestRepository {
	constructor(
		private readonly db: SqlDatabase,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	/** A delivery that opened the pull request or moved its head or base. It replaces the row an earlier letter case of the URL left. */
	async record(row: Omit<OpenPullRequestRow, 'updated_at'>): Promise<void> {
		await this.db.batch([
			this.db
				.prepare('DELETE FROM open_pull_requests WHERE connection_id = ? AND LOWER(repo_url) = LOWER(?) AND repo_url <> ? AND pull_number = ?')
				.bind(row.connection_id, row.repo_url, row.repo_url, row.pull_number),
			this.db
				.prepare(
					`INSERT INTO open_pull_requests (connection_id, repo_url, pull_number, installation_id, head_sha, base_ref, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT (connection_id, repo_url, pull_number) DO UPDATE SET
						installation_id = excluded.installation_id, head_sha = excluded.head_sha, base_ref = excluded.base_ref, updated_at = excluded.updated_at`,
				)
				.bind(row.connection_id, row.repo_url, row.pull_number, row.installation_id, row.head_sha, row.base_ref, this.now()),
		])
	}

	async close(connectionId: string, repoUrl: string, pullNumber: number): Promise<void> {
		await this.db
			.prepare('DELETE FROM open_pull_requests WHERE connection_id = ? AND LOWER(repo_url) = LOWER(?) AND pull_number = ?')
			.bind(connectionId, repoUrl, pullNumber)
			.run()
	}

	/** The repository's open pull requests, the most recently moved first. */
	async newest(connectionId: string, repoUrl: string, limit: number): Promise<OpenPullRequestRow[]> {
		const { results } = await this.db
			.prepare(
				'SELECT * FROM open_pull_requests WHERE connection_id = ? AND LOWER(repo_url) = LOWER(?) ORDER BY updated_at DESC, pull_number DESC LIMIT ?',
			)
			.bind(connectionId, repoUrl, limit)
			.all<OpenPullRequestRow>()
		return results
	}
}
