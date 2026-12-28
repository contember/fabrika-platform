import type { AppEnvKind } from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { type AppEnvRow, type AppRow } from './registry-types'
import { firstRow } from './returning'

/**
 * Per-(app, env) public-repo poll bookkeeping (migrations/0001_init.sql). One row per pollable
 * (app, env): the feed's last ETag (for the conditional GET), the head sha the poller last enqueued
 * for, the last poll time, and a short last-error string. Only public apps (no GitHub App install)
 * with a `trigger_ref` are polled — see `getPollEligibleEnvs`.
 */
export interface RepoPollStateRow {
	app_id: string
	env: string
	etag: string | null
	last_seen_sha: string | null
	last_polled_at: number | null
	last_error: string | null
}

// ── Repo polling (public repos: no GitHub App install → pulled, not pushed) and the installed repos' head check ───

export class RepoPollingRepository {
	constructor(protected readonly d1: SqlDatabase) {}

	/**
	 * The (app, env) pairs eligible for poll-based triggering: a PUBLIC app (no GitHub App install, so
	 * no webhook delivery) that has a subscribed ref. Private apps keep using the webhook; manual-only
	 * envs (null trigger_ref) are never polled. Joins apps + app_envs so the poller has both rows.
	 */
	async getPollEligibleEnvs(): Promise<Array<{ app: AppRow; appEnv: AppEnvRow }>> {
		return await this.triggerEnvs('a.github_installation_id IS NULL')
	}

	/**
	 * The (app, env) pairs whose deploy trigger is the GitHub App's push webhook: an app bound to a connection and its
	 * installation, with a subscribed ref. The head check compares their branch heads with their runs, so a lost
	 * delivery still deploys.
	 */
	async getInstalledTriggerEnvs(): Promise<Array<{ app: AppRow; appEnv: AppEnvRow }>> {
		return await this.triggerEnvs('a.github_installation_id IS NOT NULL AND a.github_connection_id IS NOT NULL')
	}

	/**
	 * What the runs of one environment say about a branch head: whether it has any run, one still pending or running,
	 * and one of exactly that commit, in any status, since the newest push or poll run (all runs when there is none).
	 * Since then, so a branch reset to a commit deployed earlier counts as new; any status, so a person's rollback and
	 * a failed head are not deployed again. Run ids are UUIDv7, ordered by creation.
	 */
	async headRunState(input: { appId: string; env: string; commitSha: string }): Promise<{ anyRun: boolean; inFlight: boolean; atCommit: boolean }> {
		const row = await this.d1
			.prepare(`SELECT
					CASE WHEN EXISTS (SELECT 1 FROM runs WHERE app_id = ? AND env = ?) THEN 1 ELSE 0 END AS any_run,
					CASE WHEN EXISTS (SELECT 1 FROM runs WHERE app_id = ? AND env = ? AND status IN ('pending', 'running')) THEN 1 ELSE 0 END AS in_flight,
					CASE WHEN EXISTS (
						SELECT 1 FROM runs WHERE app_id = ? AND env = ? AND LOWER(commit_sha) = ?
							AND id >= COALESCE((SELECT MAX(id) FROM runs WHERE app_id = ? AND env = ? AND trigger IN ('webhook', 'poll')), '')
					) THEN 1 ELSE 0 END AS at_commit`)
			.bind(input.appId, input.env, input.appId, input.env, input.appId, input.env, input.commitSha.toLowerCase(), input.appId, input.env)
			.first<{ any_run: number; in_flight: number; at_commit: number }>()
		return { anyRun: row?.any_run === 1, inFlight: row?.in_flight === 1, atCommit: row?.at_commit === 1 }
	}

	private async triggerEnvs(appCondition: string): Promise<Array<{ app: AppRow; appEnv: AppEnvRow }>> {
		const { results } = await this.d1
			.prepare(`SELECT
					a.id AS a_id, a.repo_url AS a_repo_url, a.default_branch AS a_default_branch, a.worker_dir AS a_worker_dir,
					a.build_cmd AS a_build_cmd, a.config_path AS a_config_path,
					a.github_connection_id AS a_github_connection_id, a.github_installation_id AS a_github_installation_id,
					a.owner_id AS a_owner_id, a.created_at AS a_created_at,
						e.app_id AS e_app_id, e.env AS e_env, e.domain AS e_domain, e.public_origin AS e_public_origin,
						e.cross_origins_json AS e_cross_origins_json, e.trigger_ref AS e_trigger_ref,
						e.authoring AS e_authoring, e.kind AS e_kind,
						e.published_run_id AS e_published_run_id, e.generation AS e_generation, e.protected AS e_protected,
						e.protection_revision AS e_protection_revision, e.approval_categories AS e_approval_categories, e.approval_policy AS e_approval_policy, e.approval_settings AS e_approval_settings, e.published_snapshot_json AS e_published_snapshot_json,
						e.published_framework AS e_published_framework, e.published_framework_run_id AS e_published_framework_run_id,
						e.namespace_id AS e_namespace_id,
						e.provider AS e_provider, e.provider_target_json AS e_provider_target_json,
						e.provider_artifact_json AS e_provider_artifact_json,
						e.iam_digest AS e_iam_digest, e.suspended_at AS e_suspended_at,
						e.suspended_from_mode AS e_suspended_from_mode, e.mcp AS e_mcp, e.created_at AS e_created_at
				FROM apps a
				JOIN app_envs e ON e.app_id = a.id
				WHERE ${appCondition} AND e.trigger_ref IS NOT NULL
				ORDER BY a.id, e.env`)
			.all<PollEligibleJoinRow>()
		return results.map((r) => ({
			app: {
				id: r.a_id,
				repo_url: r.a_repo_url,
				default_branch: r.a_default_branch,
				worker_dir: r.a_worker_dir,
				build_cmd: r.a_build_cmd,
				config_path: r.a_config_path,
				github_connection_id: r.a_github_connection_id,
				github_installation_id: r.a_github_installation_id,
				owner_id: r.a_owner_id,
				created_at: r.a_created_at,
			},
			appEnv: {
				app_id: r.e_app_id,
				env: r.e_env,
				domain: r.e_domain,
				public_origin: r.e_public_origin,
				cross_origins_json: r.e_cross_origins_json,
				trigger_ref: r.e_trigger_ref,
				authoring: r.e_authoring,
				kind: r.e_kind,
				published_run_id: r.e_published_run_id,
				generation: r.e_generation,
				protected: r.e_protected,
				protection_revision: r.e_protection_revision,
				approval_categories: r.e_approval_categories,
				approval_policy: r.e_approval_policy,
				approval_settings: r.e_approval_settings,
				published_snapshot_json: r.e_published_snapshot_json,
				published_framework: r.e_published_framework,
				published_framework_run_id: r.e_published_framework_run_id,
				namespace_id: r.e_namespace_id,
				provider: r.e_provider,
				provider_target_json: r.e_provider_target_json,
				provider_artifact_json: r.e_provider_artifact_json,
				iam_digest: r.e_iam_digest,
				suspended_at: r.e_suspended_at,
				suspended_from_mode: r.e_suspended_from_mode,
				mcp: r.e_mcp,
				created_at: r.e_created_at,
			},
		}))
	}

	async getRepoPollState(appId: string, env: string): Promise<RepoPollStateRow | null> {
		return this.d1.prepare('SELECT * FROM repo_poll_state WHERE app_id = ? AND env = ?').bind(appId, env).first<RepoPollStateRow>()
	}

	/** Upsert the poll state for an (app, env). ON CONFLICT (app_id, env) overwrites the mutable columns. */
	async upsertRepoPollState(input: {
		appId: string
		env: string
		etag?: string | null
		lastSeenSha?: string | null
		lastPolledAt: number
		lastError?: string | null
	}): Promise<RepoPollStateRow> {
		return firstRow<RepoPollStateRow>(
			this.d1
				.prepare(`INSERT INTO repo_poll_state (app_id, env, etag, last_seen_sha, last_polled_at, last_error)
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT (app_id, env) DO UPDATE SET
						etag = excluded.etag,
						last_seen_sha = excluded.last_seen_sha,
						last_polled_at = excluded.last_polled_at,
						last_error = excluded.last_error
					RETURNING *`)
				.bind(
					input.appId,
					input.env,
					input.etag ?? null,
					input.lastSeenSha ?? null,
					input.lastPolledAt,
					input.lastError ?? null,
				),
		)
	}
}

/** The flattened, prefixed shape of the apps⋈app_envs join in `triggerEnvs` (no `as` casts). */
interface PollEligibleJoinRow {
	a_id: string
	a_repo_url: string
	a_default_branch: string
	a_worker_dir: string | null
	a_build_cmd: string | null
	a_config_path: string | null
	a_github_connection_id: string | null
	a_github_installation_id: number | null
	a_owner_id: string | null
	a_created_at: number
	e_app_id: string
	e_env: string
	e_domain: string | null
	e_public_origin: string | null
	e_cross_origins_json: string
	e_trigger_ref: string | null
	e_authoring: number
	e_kind: AppEnvKind
	e_published_run_id: string | null
	e_generation: number
	e_protected: number
	e_protection_revision: number
	e_approval_categories: string | null
	e_approval_policy: string | null
	e_approval_settings: string | null
	e_published_snapshot_json: string | null
	e_published_framework: string | null
	e_published_framework_run_id: string | null
	e_namespace_id: string | null
	e_provider: string
	e_provider_target_json: string
	e_provider_artifact_json: string
	e_iam_digest: string | null
	e_suspended_at: number | null
	e_suspended_from_mode: 'open' | 'read-only' | null
	e_mcp: string
	e_created_at: number
}
