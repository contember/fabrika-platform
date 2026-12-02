import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { readAccessDocument, storeAccessDocument } from './runs'

/** The access check posted on one pull request head for one environment and baseline. */
export interface PullRequestAccessCheckRow {
	id: string
	app_id: string
	env: string
	head_sha: string
	baseline_digest: string
	/** Null for a commit the deploy would refuse: it has no snapshot. */
	candidate_digest: string | null
	outcome: 'none' | 'no-widening' | 'widening' | 'refused'
	pull_number: number
	/** GitHub's check run id; null while the job that claimed the row has not posted it. */
	check_run_id: string | null
	created_at: number
	/** The posted result (`PullRequestAccessResultDto` as JSON), or its `sha256:` reference; NULL before 0054. */
	result_json: string | null
	/** When GitHub accepted the post of this result; NULL before it was posted, and on a row posted before 0058. */
	shown_from: number | null
	/** When Control replaced it on the head's check run with another post; NULL while the check run shows it. */
	shown_until: number | null
}

/** How far apart Control's clock and GitHub's may be: a review this close to a post counts for neither side of it. */
export const SHOWN_MARGIN_S = 60

/** Longer than one job's reads and posts take. */
const STALE_CLAIM_SECONDS = 15 * 60

export type PullRequestAccessClaim = Omit<PullRequestAccessCheckRow, 'check_run_id' | 'created_at' | 'result_json' | 'shown_from' | 'shown_until'> & {
	/** The result as JSON text; stored as its object's reference where the rows sit in D1. */
	readonly result: string
}

export class PullRequestAccessCheckRepository {
	constructor(
		private readonly d1: SqlDatabase,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
		private readonly documents: BlobStore | null = null,
	) {}

	/** The rows of one head and environment, the newest first: the one for the current baseline, and older ones. */
	async listForHead(appId: string, env: string, headSha: string): Promise<PullRequestAccessCheckRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM pull_request_access_checks WHERE app_id = ? AND env = ? AND head_sha = ? ORDER BY created_at DESC, id DESC')
			.bind(appId, env, headSha)
			.all<PullRequestAccessCheckRow>()
		return results
	}

	/** Whether a row stands for its baseline: posted, or claimed by a job that may still post it. */
	holds(row: PullRequestAccessCheckRow): boolean {
		return row.check_run_id !== null || row.created_at >= this.now() - STALE_CLAIM_SECONDS
	}

	/**
	 * Claim the check of one head against one baseline before posting it; false when another job holds or posted it. The
	 * unique key is the dedupe: two deliveries of one head race here, never on GitHub.
	 */
	async claim(row: PullRequestAccessClaim): Promise<boolean> {
		// A claim its job never posted (the process died between the two) is taken over once it is this old.
		await this.d1
			.prepare(
				`DELETE FROM pull_request_access_checks
				WHERE app_id = ? AND env = ? AND head_sha = ? AND baseline_digest = ? AND check_run_id IS NULL AND created_at < ?`,
			)
			.bind(row.app_id, row.env, row.head_sha, row.baseline_digest, this.now() - STALE_CLAIM_SECONDS)
			.run()
		const result = await storeAccessDocument(this.documents, row.result)
		const inserted = await this.d1
			.prepare(
				`INSERT INTO pull_request_access_checks
					(id, app_id, env, head_sha, baseline_digest, candidate_digest, outcome, pull_number, check_run_id, created_at, result_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
				ON CONFLICT (app_id, env, head_sha, baseline_digest) DO NOTHING
				RETURNING id`,
			)
			.bind(row.id, row.app_id, row.env, row.head_sha, row.baseline_digest, row.candidate_digest, row.outcome, row.pull_number, this.now(), result)
			.first<{ id: string }>()
		return inserted !== null
	}

	/** The check run posted for a claim, which GitHub shows from now; not `shown` when no review may count for it. */
	async recordCheckRun(id: string, checkRunId: string, shown: boolean): Promise<void> {
		await this.d1
			.prepare('UPDATE pull_request_access_checks SET check_run_id = ?, shown_from = ? WHERE id = ?')
			.bind(checkRunId, shown ? this.now() : null, id)
			.run()
	}

	/**
	 * Mark every shown result of one head and environment, of these applications, as no longer shown, before a post replaces the head's check run: a
	 * review submitted from now on saw the new post, or whatever GitHub showed while it was going out.
	 */
	async replaceShown(appIds: readonly string[], env: string, headSha: string): Promise<void> {
		if (appIds.length === 0) return
		await this.d1
			.prepare(`UPDATE pull_request_access_checks SET shown_until = ?
				WHERE app_id IN (${appIds.map(() => '?').join(', ')}) AND env = ? AND head_sha = ? AND shown_from IS NOT NULL AND shown_until IS NULL`)
			.bind(this.now(), ...appIds, env, headSha)
			.run()
	}

	/**
	 * The posted row the head's check run showed at `at`, unix seconds: shown from before it and not replaced by then, each
	 * by `SHOWN_MARGIN_S`, since `at` is GitHub's clock and the record Control's.
	 */
	async shownAt(appId: string, env: string, headSha: string, at: number): Promise<PullRequestAccessCheckRow | null> {
		return this.d1
			.prepare(`SELECT * FROM pull_request_access_checks WHERE app_id = ? AND env = ? AND head_sha = ? AND check_run_id IS NOT NULL
				AND shown_from IS NOT NULL AND shown_from < ? AND (shown_until IS NULL OR shown_until > ?)
				ORDER BY shown_from DESC, id DESC LIMIT 1`)
			.bind(appId, env, headSha, at - SHOWN_MARGIN_S, at + SHOWN_MARGIN_S)
			.first<PullRequestAccessCheckRow>()
	}

	/** The newest check posted on one head for one environment, whatever baseline it read: the one GitHub shows. */
	async latestPosted(appId: string, env: string, headSha: string): Promise<PullRequestAccessCheckRow | null> {
		return this.d1
			.prepare(`SELECT * FROM pull_request_access_checks WHERE app_id = ? AND env = ? AND head_sha = ? AND check_run_id IS NOT NULL
				ORDER BY created_at DESC, id DESC LIMIT 1`)
			.bind(appId, env, headSha)
			.first<PullRequestAccessCheckRow>()
	}

	/** The text of a row's result, from its object when the row names one. */
	async result(row: PullRequestAccessCheckRow): Promise<string | null> {
		return row.result_json === null ? null : readAccessDocument(this.documents, row.result_json)
	}

	/**
	 * A re-run's check run and what it computed again: the reader or the applied migrations may have moved since. The row's
	 * time becomes the re-run's, which the console page shows as when the check was computed, and GitHub shows it from now.
	 */
	async recordRerun(
		id: string,
		checkRunId: string,
		rerun: Pick<PullRequestAccessCheckRow, 'candidate_digest' | 'outcome' | 'result_json'>,
		shown: boolean,
	): Promise<void> {
		await this.d1
			.prepare(`UPDATE pull_request_access_checks SET check_run_id = ?, candidate_digest = ?, outcome = ?, result_json = ?, created_at = ?,
				shown_from = ?, shown_until = NULL WHERE id = ?`)
			.bind(checkRunId, rerun.candidate_digest, rerun.outcome, rerun.result_json, this.now(), shown ? this.now() : null, id)
			.run()
	}

	/** Store a re-run's result before its post (`recordRerun` takes the stored form), so the record after the post is one write. */
	storeResult(result: string): Promise<string> {
		return storeAccessDocument(this.documents, result)
	}

	/** Give up a claim whose check could not be posted, so a retry of the job claims it again. */
	async release(id: string): Promise<void> {
		await this.d1.prepare('DELETE FROM pull_request_access_checks WHERE id = ? AND check_run_id IS NULL').bind(id).run()
	}
}
