import type { AppEnvKind } from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { DEPLOYED_RUN_SQL } from './runs'

/** How many of the newest runs that deployed an environment are compared for the one that deployed last. */
const RELEASE_CANDIDATES = 10

/** One environment as the fleet list reads it, with the few run and backup columns it shows. */
export interface FleetEnvironmentRow {
	app_id: string
	env: string
	kind: AppEnvKind
	domain: string | null
	public_origin: string | null
	protected: number
	authoring: number
	owner_id: string | null
	namespace_id: string | null
	provider: string
	created_at: number
	suspended_at: number | null
	/** NULL too when an older Control published since, which leaves the column behind. */
	published_framework: string | null
	/**
	 * The published snapshot's `storage`; NULL for the provider's default. Read without the framework's condition: an older
	 * Control publishes nothing onto an environment on Postgres and changes no environment's storage (0069), so the column
	 * stays right through its publications.
	 */
	published_storage: string | null
	published_id: string | null
	published_commit_sha: string | null
	published_actor: string | null
	published_finished_at: number | null
	released_id: string | null
	released_commit_sha: string | null
	released_actor: string | null
	released_finished_at: number | null
	/** The daily schedule as stored; NULL while the environment keeps the default. */
	backup_daily: number | null
	backup_finished_at: number | null
}

export interface FleetSandboxesRow {
	app_id: string
	env: string
	creating: number
	ready: number
	removing: number
	parked: number
	oldest_activity_at: number
}

export interface FleetWorkspacesRow {
	app_id: string
	env: string
	open: number
	oldest_created_at: number
}

/**
 * Reads across every environment of the installation: one statement each, whatever their number, and no parameter, so
 * D1's limit of 100 never applies. A read here names its columns: a row of `app_envs` or `runs` may hold a snapshot of
 * over a megabyte.
 */
export class FleetRepository {
	constructor(private readonly d1: SqlDatabase) {}

	/**
	 * Every environment, by application, then environment. `released_*` is the run that deployed it last, in the order of
	 * `listRunningVersionHistory`: an older queued run may deploy after a newer one. Runs outlive their environment, so
	 * those from before it was created are a deleted one's of the same name; one of the same second is its own, since the
	 * deleted one's ended before the environment could be created again. The runs and the newest backup are each found
	 * walking one environment's part of an index from its end. The run that deployed last is looked for among the
	 * `RELEASE_CANDIDATES` newest that deployed, never in the whole history: reading `deployed_at` passes over the snapshot
	 * stored before it.
	 */
	async listEnvironments(): Promise<FleetEnvironmentRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT e.app_id, e.env, e.kind, e.domain, e.public_origin, e.protected, e.authoring, a.owner_id, e.namespace_id, e.provider,
					e.created_at, e.suspended_at,
					CASE WHEN e.published_framework_run_id = e.published_run_id THEN e.published_framework END AS published_framework,
					e.published_storage,
					published.id AS published_id, published.commit_sha AS published_commit_sha, published.actor AS published_actor,
					published.finished_at AS published_finished_at,
					released.id AS released_id, released.commit_sha AS released_commit_sha, released.actor AS released_actor,
					released.finished_at AS released_finished_at,
					s.daily AS backup_daily,
					(SELECT b.finished_at FROM app_env_backups b
						WHERE b.app_id = e.app_id AND b.env = e.env AND b.state = 'succeeded' AND b.rewound = 0
						ORDER BY b.id DESC LIMIT 1) AS backup_finished_at
				FROM app_envs e
				JOIN apps a ON a.id = e.app_id
				LEFT JOIN runs published ON published.id = e.published_run_id
				LEFT JOIN runs released ON released.id = (SELECT d.id FROM (
						SELECT r.id, COALESCE(NULLIF(r.deployed_at, 0), r.finished_at) AS live_at FROM runs r
						WHERE r.app_id = e.app_id AND r.env = e.env AND r.created_at >= e.created_at AND ${DEPLOYED_RUN_SQL}
						ORDER BY r.id DESC LIMIT ${RELEASE_CANDIDATES}) d
					ORDER BY d.live_at DESC, d.id DESC LIMIT 1)
				LEFT JOIN app_env_backup_schedules s ON s.app_id = e.app_id AND s.env = e.env
				ORDER BY e.app_id, e.env`)
			.all<FleetEnvironmentRow>()
		return results
	}

	/** The sandboxes of each environment that has any. */
	async countSandboxes(): Promise<FleetSandboxesRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT app_id, env,
					CAST(SUM(CASE WHEN state = 'creating' THEN 1 ELSE 0 END) AS INTEGER) AS creating,
					CAST(SUM(CASE WHEN state = 'ready' THEN 1 ELSE 0 END) AS INTEGER) AS ready,
					CAST(SUM(CASE WHEN state = 'removing' THEN 1 ELSE 0 END) AS INTEGER) AS removing,
					CAST(SUM(CASE WHEN state = 'ready' AND parked_at IS NOT NULL THEN 1 ELSE 0 END) AS INTEGER) AS parked,
					MIN(activity_at) AS oldest_activity_at
				FROM dev_sandboxes GROUP BY app_id, env`)
			.all<FleetSandboxesRow>()
		return results
	}

	/** The workspaces not abandoned of each environment that has any. */
	async countWorkspaces(): Promise<FleetWorkspacesRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT app_id, env, CAST(COUNT(*) AS INTEGER) AS open, MIN(created_at) AS oldest_created_at
				FROM workspaces WHERE abandoned_at IS NULL GROUP BY app_id, env`)
			.all<FleetWorkspacesRow>()
		return results
	}

	/** The namespaces that keep a sandbox host's key though no `dev` environment is a member of them. */
	async listOrphanedSandboxHosts(): Promise<string[]> {
		const { results } = await this.d1
			.prepare(`SELECT n.id FROM deployment_namespaces n
				WHERE n.sandbox_key_ref IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM app_envs e WHERE e.namespace_id = n.id AND e.kind = 'dev')
				ORDER BY n.id`)
			.all<{ id: string }>()
		return results.map((row) => row.id)
	}
}
