import type { EnvironmentMcpMode } from '@fabrika/control-contract'
import { type DeployLocks, type SqlDatabase, SqlDeployLocks, type SqlStatement } from '@fabrika/platform'
import type { ProviderSourceBinding } from '@fabrika/provider-contract'
import { type LeaseFence, namespaceLeaseKey, runLeaseKey } from '../lease'
import { WORKSPACE_REF_PREFIX } from '../ref-match'
import {
	appCoordinateLockStatements,
	appRowLockStatement,
	coordinateLockStatements,
	defaultProtected,
	runCoordinateLockStatements,
} from './coordinate-lock'
import {
	AppEnvChangedError,
	AppEnvDomainConflictError,
	type AppEnvDomainRow,
	type AppEnvExpectation,
	type AppEnvInput,
	AppEnvLeaseHeldError,
	type AppEnvRow,
	AppEnvTriggerRefConflictError,
	type AppInput,
	type AppRow,
	type AppSecretRow,
	type AppVarRow,
	type ClaimReleaseFence,
	type DeploymentNamespaceInput,
	type DeploymentNamespaceRow,
	type DeploymentNamespaceState,
	type HeldLeaseFence,
	NamespaceResourceClaimConflictError,
	type NamespaceResourceClaimOwner,
	type NamespaceResourceClaimRow,
	SourceBindingError,
} from './registry-types'
import { firstRow } from './returning'

/**
 * The mark an in-flight or unconfirmed `namespaces.update` leaves on a row: the target it was moving to.
 * The update writes it together with state `failed` and a `namespaceUpdateUnconfirmed` error.
 */
export function isUnconfirmedNamespaceUpdate(row: Pick<DeploymentNamespaceRow, 'update_target_json'>): boolean {
	return row.update_target_json !== null
}

/** Portable registry persistence; a composition root may replace this complete capability. */
/**
 * A new environment starts from what a deleted one of the same coordinates left: its `protected` flag (else the
 * default, `prod` protected) and its counters (ADR-0050).
 */
const APP_ENV_INSERT_SQL = `INSERT INTO app_envs (
		app_id, env, domain, public_origin, cross_origins_json, trigger_ref, namespace_id, provider,
		provider_target_json, provider_artifact_json, authoring, kind, protected, generation, protection_revision, approval_categories,
		approval_policy, approval_settings
	)
	SELECT ?, ?, ?, ?, COALESCE(?, '[]'), ?, ?, ?, ?, ?, COALESCE(?, 0), ?,
		COALESCE(kept.protected, ?), COALESCE(kept.generation, 0), COALESCE(kept.protection_revision, 0), kept.approval_categories,
		kept.approval_policy, kept.approval_settings
	FROM (SELECT 1 AS one) AS fresh
	LEFT JOIN app_env_protection AS kept ON kept.app_id = ? AND kept.env = ?
	WHERE true`

const appEnvInsertValues = (input: AppEnvInput): (string | number | null)[] => [
	input.appId,
	input.env,
	input.domain ?? null,
	input.publicOrigin ?? null,
	crossOriginsJson(input.crossOrigins),
	input.triggerRef ?? null,
	input.namespaceId,
	input.provider,
	input.providerTargetJson,
	input.providerArtifactJson,
	authoringFlag(input.authoring),
	input.kind ?? 'standard',
	defaultProtected(input.env),
	input.appId,
	input.env,
]

/**
 * Keep a deleted environment's `protected` flag and counters, `generation` advanced past every value a run could have
 * read: a run that classified against it then loses its compare-and-swap against a recreated one.
 */
const appEnvTombstoneSql = `INSERT INTO app_env_protection (app_id, env, protected, generation, protection_revision, approval_categories,
		approval_policy, approval_settings)
	SELECT app_id, env, protected, generation + 1, protection_revision, approval_categories, approval_policy, approval_settings FROM app_envs`

/**
 * The revocation at IAM of every key the records of the deleted environments name, up to the recorded one: a connector
 * key at its owner, queued as a dropped import's, and an own workload's at `<app>@<env>`. The records go with the
 * environment by cascade. Each statement takes its time, then the filter on `c`.
 */
const queueKeyRevocations = [
	`INSERT INTO app_env_workload_key_revocations (app_id, env, owner, through, created_at)
	SELECT c.app_id, c.env, c.name, c.credential_id, ? FROM app_env_workload_credentials c WHERE c.kind = 'app' AND`,
	`INSERT INTO app_env_deleted_workload_key_revocations (app_id, env, kind, name, through, created_at)
	SELECT c.app_id, c.env, c.kind, c.name, c.credential_id, ? FROM app_env_workload_credentials c WHERE c.kind <> 'app' AND`,
]

/** How long a deletion's own claim on an environment's lease would last; the deletion releases it in the same batch. */
const DELETION_LEASE_MS = 90_000

const APP_ENV_TOMBSTONE_CONFLICT = `ON CONFLICT (app_id, env) DO UPDATE SET
	protected = excluded.protected, generation = excluded.generation, protection_revision = excluded.protection_revision,
	approval_categories = excluded.approval_categories, approval_policy = excluded.approval_policy,
	approval_settings = excluded.approval_settings`

/** A SQL fragment and the values it binds. */
interface SqlPart {
	readonly sql: string
	readonly values: readonly (string | number)[]
}

/** The application an approved request deletes, as the person saw it, and the lease its execution holds. */
export interface ApprovedApp {
	readonly createdAt: number
	readonly repoUrl: string
	readonly lease: HeldLeaseFence
}

/** Hands leases a deletion took over back to who held them, so what is fenced on them after the deletion still writes. */
const leaseReturnStatements = (d1: SqlDatabase, leases: readonly HeldLeaseFence[], deletion: string): SqlStatement[] =>
	leases.map((lease) => d1.prepare('UPDATE deploy_locks SET holder = ? WHERE lock_key = ? AND holder = ?').bind(lease.holder, lease.key, deletion))

/** Matches exactly the given lease rows; no lease matches none, never every row. */
const leasePairs = (leases: readonly HeldLeaseFence[]): SqlPart => ({
	sql: leases.length === 0 ? '1 = 0' : leases.map(() => '(lock_key = ? AND holder = ?)').join(' OR '),
	values: leases.flatMap((lease) => [lease.key, lease.holder]),
})

const fenceLeases = (
	fence: Pick<ClaimReleaseFence, 'runLeases' | 'namespaceLeases'>,
): HeldLeaseFence[] => [...fence.runLeases, ...fence.namespaceLeases]

/** Locks every lease row of the fence (the portable row lock), so no takeover lands inside the write's transaction. */
const leaseRowLockStatement = (d1: SqlDatabase, fence: Omit<ClaimReleaseFence, 'claims'>): SqlStatement => {
	const pairs = leasePairs(fenceLeases(fence))
	return d1.prepare(`UPDATE deploy_locks SET holder = holder WHERE (${pairs.sql}) AND expires_at > ?`).bind(...pairs.values, fence.nowMs)
}

/** True while every lease of the fence is still the caller's and unexpired. */
const fenceHeld = (fence: ClaimReleaseFence): SqlPart => {
	const leases = fenceLeases(fence)
	const pairs = leasePairs(leases)
	return {
		sql: `(SELECT COUNT(*) FROM deploy_locks WHERE (${pairs.sql}) AND expires_at > ?) = ?`,
		values: [...pairs.values, fence.nowMs, leases.length],
	}
}

/** Exactly the claims the fence releases, as a predicate on `namespace_resource_claims`. */
const fenceClaims = (fence: ClaimReleaseFence): SqlPart => ({
	sql: fence.claims.length === 0 ? '1 = 0' : fence.claims
		.map((set) => `(namespace_id = ? AND owner_app_id = ? AND owner_env = ? AND resource_key IN (${set.resourceKeys.map(() => '?').join(', ')}))`)
		.join(' OR '),
	values: fence.claims.flatMap((set) => [set.namespaceId, set.ownerAppId, set.ownerEnv, ...set.resourceKeys]),
})

const claimRows = (
	results: readonly { readonly results: readonly (AppRow | AppEnvRow | NamespaceResourceClaimRow)[] }[],
): NamespaceResourceClaimRow[] =>
	results.map((result) => {
		const [claim] = result.results
		if (claim === undefined || !('resource_key' in claim) || result.results.length !== 1) {
			throw new Error('expected one row from a namespace resource claim acquisition')
		}
		return claim
	})

export class ControlRegistryRepository {
	/**
	 * `now` is injectable so caller-stamped timestamps are deterministic in tests (same approach as
	 * `SqlDeployLocks`); production passes the real clock. It returns unix SECONDS — the unit every
	 * `*_at` column in this schema uses.
	 */
	constructor(protected readonly d1: SqlDatabase, protected readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

	// ── Apps ────────────────────────────────────────────────────────────────────

	async listApps(): Promise<AppRow[]> {
		const { results } = await this.d1.prepare('SELECT * FROM apps ORDER BY id').all<AppRow>()
		return results
	}

	async getApp(id: string): Promise<AppRow | null> {
		return this.d1.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first<AppRow>()
	}

	/** Repository, connection and installation lookup for a connection-scoped webhook; the letter case of the URL is ignored, as GitHub does. */
	async getAppsByRepoUrlAndSourceConnection(
		repoUrl: string,
		connectionId: string,
		installationId: number,
	): Promise<AppRow[]> {
		await this.validateConnectionSourceBinding(repoUrl, connectionId, installationId)
		const { results } = await this.d1.prepare(`SELECT a.* FROM apps a
			INNER JOIN github_source_connections_keyed c
				ON c.connection_id = a.github_connection_id
				AND c.installation_id = a.github_installation_id
			WHERE LOWER(a.repo_url) = LOWER(?) AND a.github_connection_id = ? AND a.github_installation_id = ?
			ORDER BY a.id`)
			.bind(repoUrl, connectionId, installationId)
			.all<AppRow>()
		return results
	}

	/**
	 * The credential selector a deploy of this app hands its provider; null for a public source. Partial,
	 * stale and cross-owner bindings fail closed (ADR-0029).
	 */
	async getSourceBinding(appId: string): Promise<ProviderSourceBinding | null> {
		const row = await this.d1.prepare(`SELECT a.repo_url, a.github_connection_id, a.github_installation_id, c.app_owner
			FROM apps a
			LEFT JOIN github_source_connections_keyed c
				ON c.connection_id = a.github_connection_id
				AND c.installation_id = a.github_installation_id
			WHERE a.id = ?`).bind(appId).first<SourceBindingRow>()
		if (row === null) return null
		const connectionId = row.github_connection_id
		const installationId = row.github_installation_id
		if (connectionId === null && installationId === null) return null
		if (connectionId === null || installationId === null || row.app_owner === null) {
			throw new SourceBindingError('incomplete GitHub source binding')
		}
		const repositoryOwner = githubRepositoryOwner(row.repo_url)
		if (repositoryOwner === null || repositoryOwner.toLowerCase() !== row.app_owner.toLowerCase()) {
			throw new SourceBindingError('GitHub source binding does not own the repository')
		}
		return { connectionId, installationId }
	}

	/** Validate a proposed connection binding before the app row exists. */
	async validateConnectionSourceBinding(
		repoUrl: string,
		githubConnectionId: string | null,
		githubInstallationId: number | null,
	): Promise<ProviderSourceBinding | null> {
		if (githubConnectionId === null && githubInstallationId === null) return null
		if (githubConnectionId === null || githubInstallationId === null) throw new SourceBindingError('incomplete GitHub source binding')
		const row = await this.d1.prepare(`SELECT app_owner
			FROM github_source_connections_keyed WHERE connection_id = ? AND installation_id = ?`)
			.bind(githubConnectionId, githubInstallationId)
			.first<{ app_owner: string }>()
		if (row === null) throw new SourceBindingError('unknown GitHub source binding')
		const repositoryOwner = githubRepositoryOwner(repoUrl)
		if (repositoryOwner === null || repositoryOwner.toLowerCase() !== row.app_owner.toLowerCase()) {
			throw new SourceBindingError('GitHub source binding does not own the repository')
		}
		return { connectionId: githubConnectionId, installationId: githubInstallationId }
	}

	/** A stored connection binding must still name a connection that owns the repository. */
	private async assertStoredSourceConnection(appId: string): Promise<void> {
		const app = await this.getApp(appId)
		if (app === null || app.github_connection_id === null) return
		await this.validateConnectionSourceBinding(app.repo_url, app.github_connection_id, app.github_installation_id)
	}

	async createApp(input: AppInput): Promise<AppRow> {
		return firstRow<AppRow>(this.appInsertStatement(input))
	}

	private appInsertStatement(input: AppInput): SqlStatement {
		return this.d1
			.prepare(`INSERT INTO apps (
				id, repo_url, default_branch, worker_dir, build_cmd, config_path,
				github_connection_id, github_installation_id, owner_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
			.bind(
				input.id,
				input.repoUrl,
				input.defaultBranch ?? 'main',
				input.workerDir ?? null,
				input.buildCmd ?? null,
				input.configPath ?? null,
				input.githubConnectionId ?? null,
				input.githubInstallationId ?? null,
				input.ownerId ?? null,
			)
	}

	/**
	 * With `protectedAt`, the update applies only while every protected environment of the app is one it names, at the
	 * generation it names (a protection or a mode change advances it), judged in the same statement; `[]` while none is
	 * protected. With `ownedBy`, only while that is the owner, null for nobody. Null when the app is missing or when one of
	 * them no longer holds.
	 */
	async updateApp(id: string, patch: {
		repoUrl?: string
		defaultBranch?: string
		workerDir?: string | null
		buildCmd?: string | null
		configPath?: string | null
		githubConnectionId?: string | null
		githubInstallationId?: number | null
		ownerId?: string | null
	}, options: {
		readonly protectedAt?: readonly { readonly env: string; readonly generation: number }[]
		readonly ownedBy?: string | null
	} = {}): Promise<AppRow | null> {
		const judged = options.protectedAt ?? null
		const known = judged === null || judged.length === 0
			? ''
			: ` AND NOT (${judged.map(() => '(app_envs.env = ? AND app_envs.generation = ?)').join(' OR ')})`
		const unprotected = judged === null
			? ''
			: ` AND NOT EXISTS (SELECT 1 FROM app_envs WHERE app_envs.app_id = apps.id AND app_envs.protected = 1${known})`
		// An owner is never the empty string, so it stands for nobody.
		const owned = options.ownedBy === undefined ? '' : ` AND COALESCE(owner_id, '') = ?`
		return this.d1
			.prepare(`UPDATE apps SET
				repo_url = COALESCE(?, repo_url),
				default_branch = COALESCE(?, default_branch),
				worker_dir = COALESCE(?, worker_dir),
				build_cmd = COALESCE(?, build_cmd),
				config_path = COALESCE(?, config_path),
				github_connection_id = CASE WHEN ? = 1 THEN ? ELSE github_connection_id END,
				github_installation_id = CASE WHEN ? = 1 THEN ? ELSE github_installation_id END,
				owner_id = CASE WHEN ? = 1 THEN ? ELSE owner_id END
				WHERE id = ?${unprotected}${owned} RETURNING *`)
			.bind(
				patch.repoUrl ?? null,
				patch.defaultBranch ?? null,
				patch.workerDir ?? null,
				patch.buildCmd ?? null,
				patch.configPath ?? null,
				patch.githubConnectionId === undefined ? 0 : 1,
				patch.githubConnectionId ?? null,
				patch.githubInstallationId === undefined ? 0 : 1,
				patch.githubInstallationId ?? null,
				patch.ownerId === undefined ? 0 : 1,
				patch.ownerId ?? null,
				id,
				...(judged ?? []).flatMap((appEnv) => [appEnv.env, appEnv.generation]),
				...(options.ownedBy === undefined ? [] : [options.ownedBy ?? '']),
			)
			.first<AppRow>()
	}

	/** Atomically replace or clear both GitHub source coordinates, including explicit NULL values. */
	async replaceAppGitHubSourceBinding(
		id: string,
		binding: { readonly connectionId: string | null; readonly installationId: number | null },
	): Promise<AppRow | null> {
		if (binding.connectionId !== null && binding.connectionId.trim() === '') throw new Error('invalid GitHub source connection id')
		if (binding.installationId !== null && (!Number.isSafeInteger(binding.installationId) || binding.installationId <= 0)) {
			throw new Error('invalid GitHub installation id')
		}
		return this.updateApp(id, {
			githubConnectionId: binding.connectionId,
			githubInstallationId: binding.installationId,
		})
	}

	/**
	 * Delete an app and its environments, each leaving its protection row (`appEnvTombstoneSql`). With `expected`, the
	 * delete applies only while the app has exactly those environments at those generations; otherwise it throws
	 * `AppEnvChangedError`. False when the app does not exist.
	 */
	async deleteApp(
		id: string,
		expected?: readonly { readonly env: string; readonly generation: number }[],
		approved?: ApprovedApp,
	): Promise<boolean> {
		if ((await this.deleteAppBatch(id, expected, undefined, approved)).deleted) return true
		if ((await this.getApp(id)) === null) return false
		if (await this.anyLeaseHeld(id)) throw new AppEnvLeaseHeldError(id, '*')
		if (expected !== undefined) throw new AppEnvChangedError(id, '*')
		return false
	}

	/**
	 * `deleteApp` releasing the fence's claims in the same transaction, under the caller's run leases of every environment
	 * (handed to the deletion): only at `expected`, with no sandbox, exclusive namespace or claim beyond the fence's.
	 * An `approved` request's hands them back in the same transaction, since it records its outcome under its lease.
	 */
	async deleteAppReleasingClaims(
		id: string,
		expected: readonly { readonly env: string; readonly generation: number }[],
		release: ClaimReleaseFence,
		approved?: ApprovedApp,
	): Promise<NamespaceResourceClaimRow[] | null> {
		const result = await this.deleteAppBatch(id, expected, release, approved)
		return result.deleted ? result.released : null
	}

	/**
	 * Take back a registration whose provider preparation failed, under the run lease of its environment the caller holds
	 * and keeps: an approved request records its outcome under the same lease, which a deletion would consume. Nothing of
	 * the environment ran, so no key waits for a revocation. False when a lease was lost, or the application got another
	 * environment or a write to this one since `registered`, and then nothing is deleted.
	 */
	async undoRegistration(id: string, registered: { readonly env: string; readonly generation: number }, fence: ClaimReleaseFence): Promise<boolean> {
		const { env, generation } = registered
		const lease = fenceHeld(fence)
		const held = {
			sql: `${lease.sql} AND NOT EXISTS (SELECT 1 FROM app_envs WHERE app_id = ? AND NOT (env = ? AND generation = ?))`,
			values: [...lease.values, id, env, generation],
		}
		const results = await this.d1.batch<{ id: string }>([
			leaseRowLockStatement(this.d1, fence),
			...appCoordinateLockStatements(this.d1, id),
			this.d1
				.prepare(`DELETE FROM namespace_resource_claims WHERE owner_app_id = ? AND owner_env = ? AND ${held.sql}`)
				.bind(id, env, ...held.values),
			this.d1.prepare(`${appEnvTombstoneSql} WHERE app_id = ? AND ${held.sql} ${APP_ENV_TOMBSTONE_CONFLICT}`).bind(id, ...held.values),
			this.d1.prepare(`DELETE FROM apps WHERE id = ? AND ${held.sql} RETURNING id`).bind(id, ...held.values),
		])
		return (results.at(-1)?.results.length ?? 0) > 0
	}

	private async deleteAppBatch(
		id: string,
		expected: readonly { readonly env: string; readonly generation: number }[] | undefined,
		release: ClaimReleaseFence | undefined,
		approved?: ApprovedApp,
	): Promise<{ deleted: boolean; released: NamespaceResourceClaimRow[] }> {
		const same: SqlPart = approved === undefined ? { sql: '', values: [] } : {
			sql: ` AND EXISTS (SELECT 1 FROM apps WHERE id = ? AND created_at = ? AND repo_url = ?)
				AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)`,
			values: [id, approved.createdAt, approved.repoUrl, approved.lease.key, approved.lease.holder, Date.now()],
		}
		const unchanged: SqlPart = expected === undefined
			? same
			: {
				sql: ` AND (SELECT COUNT(*) FROM app_envs WHERE app_id = ?) = ?
					AND NOT EXISTS (SELECT 1 FROM app_envs WHERE app_id = ? AND NOT (${
					expected.length === 0 ? '1 = 0' : expected.map(() => '(env = ? AND generation = ?)').join(' OR ')
				}))${same.sql}`,
				values: [id, expected.length, id, ...expected.flatMap((row) => [row.env, row.generation]), ...same.values],
			}
		// Each environment's lease, claimed and released in this batch: no run or renewal is issuing a key it would miss.
		const holder = `deletion:${crypto.randomUUID()}`
		const nowMs = Date.now()
		const held = `(SELECT COUNT(*) FROM deploy_locks WHERE holder = ?) = (SELECT COUNT(*) FROM app_envs WHERE app_id = ?)`
		const lock = appCoordinateLockStatements(this.d1, id)
		let leading: SqlStatement[]
		let releasing: SqlStatement[] = []
		if (release === undefined) {
			leading = [
				...(approved === undefined ? [] : [leaseRowLockStatement(this.d1, { runLeases: [approved.lease], namespaceLeases: [], nowMs })]),
				this.d1
					.prepare(`INSERT INTO deploy_locks (lock_key, holder, expires_at) SELECT app_id || ':' || env, ?, ? FROM app_envs WHERE app_id = ?
						ON CONFLICT (lock_key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
						WHERE deploy_locks.expires_at <= ?`)
					.bind(holder, nowMs + DELETION_LEASE_MS, id, nowMs),
				...lock,
			]
		} else {
			// The caller's run leases pass to the deletion only under the fence, after the coordinate locks, so every
			// statement below sees the state the conditions were read in, and a refused handover leaves all of them no-ops.
			const runs = leasePairs(release.runLeases)
			const fenced = fenceHeld(release)
			const claims = fenceClaims(release)
			leading = [
				leaseRowLockStatement(this.d1, approved === undefined ? release : { ...release, runLeases: [...release.runLeases, approved.lease] }),
				...lock,
				this.d1
					.prepare(`UPDATE deploy_locks SET holder = ? WHERE (${runs.sql}) AND ${fenced.sql}${unchanged.sql}
						AND NOT EXISTS (SELECT 1 FROM dev_sandboxes WHERE app_id = ?)
						AND NOT EXISTS (SELECT 1 FROM dev_sandboxes JOIN workspaces ON workspaces.id = dev_sandboxes.workspace_id WHERE workspaces.app_id = ?)
						AND NOT EXISTS (SELECT 1 FROM deployment_namespaces WHERE exclusive_app_id = ?)
						AND NOT EXISTS (SELECT 1 FROM namespace_resource_claims WHERE owner_app_id = ? AND NOT (${claims.sql}))`)
					.bind(holder, ...runs.values, ...fenced.values, ...unchanged.values, id, id, id, id, ...claims.values),
			]
			releasing = [
				this.d1
					.prepare(`DELETE FROM namespace_resource_claims WHERE (${claims.sql}) AND ${held} RETURNING *`)
					.bind(...claims.values, holder, id),
			]
		}
		const results = await this.d1.batch<NamespaceResourceClaimRow>([
			...leading,
			...releasing,
			this.d1.prepare(`${appEnvTombstoneSql} WHERE app_id = ? AND ${held} ${APP_ENV_TOMBSTONE_CONFLICT}`).bind(id, holder, id),
			...queueKeyRevocations.map((sql) =>
				this.d1
					.prepare(`${sql} c.app_id = ? AND ${held} AND EXISTS (SELECT 1 FROM apps WHERE id = ?${unchanged.sql}) ON CONFLICT DO NOTHING`)
					.bind(this.now(), id, holder, id, id, ...unchanged.values)
			),
			this.d1.prepare(`DELETE FROM apps WHERE id = ? AND ${held}${unchanged.sql} RETURNING id`).bind(id, holder, id, ...unchanged.values),
			...(approved !== undefined && release !== undefined
				? leaseReturnStatements(this.d1, release.runLeases, holder)
				: [this.d1.prepare('DELETE FROM deploy_locks WHERE holder = ?').bind(holder)]),
		])
		const deleted = (results[leading.length + releasing.length + 1 + queueKeyRevocations.length]?.results.length ?? 0) > 0
		return { deleted, released: releasing.length === 0 ? [] : (results[leading.length]?.results ?? []) }
	}

	// ── Deployment namespaces ─────────────────────────────────────────────────

	async listDeploymentNamespaces(): Promise<DeploymentNamespaceRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM deployment_namespaces ORDER BY env, id')
			.all<DeploymentNamespaceRow>()
		return results
	}

	async getDeploymentNamespace(id: string): Promise<DeploymentNamespaceRow | null> {
		return this.d1.prepare('SELECT * FROM deployment_namespaces WHERE id = ?').bind(id).first<DeploymentNamespaceRow>()
	}

	async createDeploymentNamespace(input: DeploymentNamespaceInput): Promise<DeploymentNamespaceRow> {
		return firstRow<DeploymentNamespaceRow>(this.deploymentNamespaceInsertStatement(input))
	}

	/** Create a namespace and reserve all provider-owned keys in one transaction. */
	async createDeploymentNamespaceWithResourceClaims(
		input: DeploymentNamespaceInput,
		resourceKeys: readonly string[],
		/** The lease over who holds a provider resource; with it a namespace is recorded only while it is held, and this throws otherwise. */
		held?: { readonly key: string; readonly fence: LeaseFence },
	): Promise<DeploymentNamespaceRow> {
		const results = await this.d1.batch<DeploymentNamespaceRow | NamespaceResourceClaimRow>([
			...(held === undefined ? [] : [this.leaseLockStatement(held.key, held.fence)]),
			this.deploymentNamespaceInsertStatement(input, held),
			...this.namespaceResourceClaimStatements({
				namespaceId: input.id,
				ownerAppId: null,
				ownerEnv: null,
				resourceKeys,
			}, held),
		])
		const inserted = results[held === undefined ? 0 : 1]?.results ?? []
		const namespace = inserted[0]
		if (held !== undefined && namespace === undefined) throw new Error('the lease over the resource was lost, so no namespace was recorded')
		if (namespace === undefined || !('state' in namespace) || inserted.length !== 1) {
			throw new Error('expected one row from a deployment namespace insert')
		}
		return namespace
	}

	private deploymentNamespaceInsertStatement(
		input: DeploymentNamespaceInput,
		held?: { readonly key: string; readonly fence: LeaseFence },
	): SqlStatement {
		return this.d1
			.prepare(`INSERT INTO deployment_namespaces (
					id, env, provider, exclusive_app_id, provider_target_json, state, last_error
				)
				SELECT ?, ?, ?, ?, ?, ?, ?
				${held === undefined ? '' : 'WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)'}
				RETURNING *`)
			.bind(
				input.id,
				input.env,
				input.provider,
				input.exclusiveAppId,
				input.providerTargetJson,
				input.state ?? 'pending',
				input.lastError ?? null,
				...(held === undefined ? [] : [held.key, held.fence.holder, held.fence.nowMs]),
			)
	}

	/**
	 * The lease store whose `deploy_locks` rows this repository's fenced namespace writes check, for a
	 * request that takes a `namespace:<id>` lease itself.
	 */
	namespaceLocks(): DeployLocks {
		return new SqlDeployLocks(this.d1)
	}

	/** Lock the holder's lease row for the batch it leads: an EXISTS alone races takeover on Postgres. */
	private leaseLockStatement(key: string, fence: LeaseFence): SqlStatement {
		return this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?')
			.bind(key, fence.holder, fence.nowMs)
	}

	/**
	 * One namespace write by the holder of its `namespace:<id>` lease; `created_at` pins the row's identity. The
	 * `resourceKeys` the target names are acquired for the namespace in the same transaction, under the same fence: a
	 * key another owner holds aborts the whole write with `NamespaceResourceClaimConflictError`.
	 */
	async writeDeploymentNamespace(input: {
		id: string
		createdAt: number
		fence: LeaseFence
		/** A second lease the write holds only under: the one over who holds a provider resource. */
		alsoHeld?: { readonly key: string; readonly fence: LeaseFence }
		providerTargetJson: string
		state: DeploymentNamespaceState
		lastError: string | null
		/** Only the job that claims a `pending` row may move it; any other write leaves a requeue in place. */
		claim: boolean
		resourceKeys: readonly string[]
	}): Promise<boolean> {
		const key = namespaceLeaseKey(input.id)
		// Without a second lease the namespace's own is checked twice.
		const also = input.alsoHeld ?? { key, fence: input.fence }
		const owner: NamespaceResourceClaimOwner = { namespaceId: input.id, ownerAppId: null, ownerEnv: null, resourceKeys: input.resourceKeys }
		const statements = [
			this.leaseLockStatement(key, input.fence),
			...(input.alsoHeld === undefined ? [] : [this.leaseLockStatement(also.key, also.fence)]),
			this.d1.prepare(`UPDATE deployment_namespaces
				SET provider_target_json = ?, state = CASE WHEN state = 'pending' AND ? = 0 THEN 'pending' ELSE ? END, last_error = ?
				WHERE id = ? AND created_at = ?
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				RETURNING id`)
				.bind(
					input.providerTargetJson,
					input.claim ? 1 : 0,
					input.state,
					input.lastError,
					input.id,
					input.createdAt,
					key,
					input.fence.holder,
					input.fence.nowMs,
					also.key,
					also.fence.holder,
					also.fence.nowMs,
				),
			...this.namespaceResourceClaimStatements(owner, {
				key,
				fence: input.fence,
				row: { createdAt: input.createdAt, providerTargetJson: input.providerTargetJson },
			}),
		]
		const results = await this.withNamespaceResourceClaimConflict(owner, () => this.d1.batch<{ id: string } | NamespaceResourceClaimRow>(statements))
		return (results[input.alsoHeld === undefined ? 1 : 2]?.results.length ?? 0) > 0
	}

	/**
	 * Move one namespace from exactly the `state` and `last_error` its lease holder read, in one fenced
	 * write. NULL = the row moved meanwhile, or the lease is gone; the caller must not assume it landed.
	 * `COALESCE` compares a NULL `last_error` the same way on SQLite and Postgres. A move to `ready` clears
	 * the mark, and lands `pending` instead when a repair was requested meanwhile: the caller queues it.
	 * `resourceKeys` are acquired with the move, as `writeDeploymentNamespace` acquires them.
	 */
	async transitionDeploymentNamespace(input: {
		id: string
		createdAt: number
		fence: LeaseFence
		from: { state: DeploymentNamespaceState; lastError: string | null }
		to: { state: DeploymentNamespaceState; providerTargetJson: string; lastError: string | null; updateTargetJson: string | null }
		resourceKeys: readonly string[]
	}): Promise<DeploymentNamespaceRow | null> {
		const clearing = input.to.state === 'ready' ? 1 : 0
		const owner: NamespaceResourceClaimOwner = { namespaceId: input.id, ownerAppId: null, ownerEnv: null, resourceKeys: input.resourceKeys }
		const statements = [
			this.leaseLockStatement(namespaceLeaseKey(input.id), input.fence),
			this.d1.prepare(`UPDATE deployment_namespaces
				SET state = CASE WHEN ? = 1 AND repair_requested = 1 THEN 'pending' ELSE ? END,
					provider_target_json = ?, last_error = ?, update_target_json = ?,
					repair_requested = CASE WHEN ? = 1 THEN 0 ELSE repair_requested END
				WHERE id = ? AND created_at = ? AND state = ? AND COALESCE(last_error, '') = ?
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				RETURNING *`)
				.bind(
					clearing,
					input.to.state,
					input.to.providerTargetJson,
					input.to.lastError,
					input.to.updateTargetJson,
					clearing,
					input.id,
					input.createdAt,
					input.from.state,
					input.from.lastError ?? '',
					namespaceLeaseKey(input.id),
					input.fence.holder,
					input.fence.nowMs,
				),
			...this.namespaceResourceClaimStatements(owner, {
				key: namespaceLeaseKey(input.id),
				fence: input.fence,
				row: { createdAt: input.createdAt, providerTargetJson: input.to.providerTargetJson },
			}),
		]
		const results = await this.withNamespaceResourceClaimConflict(
			owner,
			() => this.d1.batch<DeploymentNamespaceRow | NamespaceResourceClaimRow>(statements),
		)
		const moved = results[1]?.results[0]
		if (moved === undefined) return null
		if (!('state' in moved)) throw new Error('expected a deployment namespace row from a namespace transition')
		return moved
	}

	/**
	 * Queue a namespace for another provider mutation. It never writes `provider_target_json`, so a request
	 * that arrives while a job is in flight cannot roll back a checkpoint the worker has just written; the
	 * job keeps the `pending` state (only a claim moves it) and the queued job runs after it. A row an
	 * update marked keeps its state — re-applying its stored target would fight the live change it does
	 * not describe yet — and records the request instead, which the update's clearing write replays. The
	 * caller tells the two apart with `isUnconfirmedNamespaceUpdate`. NULL = already pending.
	 */
	async requeueDeploymentNamespace(id: string): Promise<DeploymentNamespaceRow | null> {
		return this.d1
			.prepare(`UPDATE deployment_namespaces
				SET state = CASE WHEN update_target_json IS NULL THEN 'pending' ELSE state END,
					last_error = CASE WHEN update_target_json IS NULL THEN NULL ELSE last_error END,
					repair_requested = CASE WHEN update_target_json IS NULL THEN repair_requested ELSE 1 END
				WHERE id = ? AND state IN ('ready', 'failed', 'provisioning') RETURNING *`)
			.bind(id)
			.first<DeploymentNamespaceRow>()
	}

	/**
	 * Remove one namespace and release its reservations in ONE transaction, freeing the id for reuse
	 * (backlog 73). Claims go first because both foreign keys are `ON DELETE RESTRICT`, and BOTH
	 * statements carry the SAME guard, so a removal refused between the caller's check and this write
	 * cannot strip the claims of a namespace it then leaves in place. NULL = refused; the caller re-reads
	 * the row to say why. It deletes no provider resource — that stays with the operator (ADR-0034). A row
	 * an update marked is kept: the only way out of that state is the update's retry.
	 */
	async deleteDeploymentNamespaceWithResourceClaims(id: string): Promise<DeploymentNamespaceRow | null> {
		const removable = `state <> 'provisioning' AND update_target_json IS NULL AND NOT EXISTS (SELECT 1 FROM app_envs WHERE namespace_id = ?)`
		const results = await this.d1.batch<DeploymentNamespaceRow | NamespaceResourceClaimRow>([
			this.d1
				.prepare(`DELETE FROM namespace_resource_claims
					WHERE namespace_id = ?
						AND EXISTS (SELECT 1 FROM deployment_namespaces WHERE id = ? AND ${removable})`)
				.bind(id, id, id),
			this.d1
				.prepare(`DELETE FROM deployment_namespaces WHERE id = ? AND ${removable} RETURNING *`)
				.bind(id, id),
		])
		const removed = results[1]?.results[0]
		if (removed === undefined) {
			return null
		}
		if (!('state' in removed)) {
			throw new Error('expected a deployment namespace row from a namespace delete')
		}
		return removed
	}

	async listNamespaceResourceClaims(namespaceId: string): Promise<NamespaceResourceClaimRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM namespace_resource_claims WHERE namespace_id = ? ORDER BY resource_key')
			.bind(namespaceId)
			.all<NamespaceResourceClaimRow>()
		return results
	}

	/**
	 * Every claim one app — or one of its environments — still owns, in any namespace. Both owner
	 * foreign keys are `ON DELETE RESTRICT`, so this is what a registry delete must read before it tries.
	 */
	async listNamespaceResourceClaimsForApp(appId: string, env?: string): Promise<NamespaceResourceClaimRow[]> {
		const statement = env === undefined
			? this.d1
				.prepare(`SELECT * FROM namespace_resource_claims
					WHERE owner_app_id = ?
					ORDER BY namespace_id, resource_key`)
				.bind(appId)
			: this.d1
				.prepare(`SELECT * FROM namespace_resource_claims
					WHERE owner_app_id = ? AND owner_env = ?
					ORDER BY namespace_id, resource_key`)
				.bind(appId, env)
		const { results } = await statement.all<NamespaceResourceClaimRow>()
		return results
	}

	async createNamespaceResourceClaim(input: {
		namespaceId: string
		resourceKey: string
		ownerAppId: string | null
		ownerEnv: string | null
	}): Promise<NamespaceResourceClaimRow> {
		const [claim] = await this.acquireNamespaceResourceClaims({
			namespaceId: input.namespaceId,
			ownerAppId: input.ownerAppId,
			ownerEnv: input.ownerEnv,
			resourceKeys: [input.resourceKey],
		})
		if (claim === undefined) {
			throw new Error('expected an acquired namespace resource claim')
		}
		return claim
	}

	/**
	 * Atomically acquires every requested key for one owner. Existing keys owned by the same owner
	 * are idempotent; the schema trigger aborts the whole batch when any key has another owner.
	 */
	async acquireNamespaceResourceClaims(input: NamespaceResourceClaimOwner): Promise<NamespaceResourceClaimRow[]> {
		const statements = this.namespaceResourceClaimStatements(input)
		if (statements.length === 0) {
			return []
		}
		const results = await this.withNamespaceResourceClaimConflict(input, () => this.d1.batch<NamespaceResourceClaimRow>(statements))
		const claims: NamespaceResourceClaimRow[] = []
		for (const result of results) {
			const [claim] = result.results
			if (claim === undefined || result.results.length !== 1) {
				throw new Error('expected one row from a namespace resource claim acquisition')
			}
			claims.push(claim)
		}
		return claims
	}

	/** Release only one app environment's claims during failed provider registration preparation. */
	async deleteNamespaceResourceClaimsForOwner(namespaceId: string, ownerAppId: string, ownerEnv: string): Promise<void> {
		await this.d1
			.prepare(`DELETE FROM namespace_resource_claims
				WHERE namespace_id = ? AND owner_app_id = ? AND owner_env = ?`)
			.bind(namespaceId, ownerAppId, ownerEnv)
			.run()
	}

	/**
	 * Release exactly the fence's claims in one transaction, while every lease of the fence is still the caller's; the rows
	 * released, none when a lease was not.
	 */
	async releaseNamespaceResourceClaimsFenced(fence: ClaimReleaseFence): Promise<NamespaceResourceClaimRow[]> {
		const fenced = fenceHeld(fence)
		const claims = fenceClaims(fence)
		const results = await this.d1.batch<NamespaceResourceClaimRow>([
			leaseRowLockStatement(this.d1, fence),
			this.d1
				.prepare(`DELETE FROM namespace_resource_claims WHERE (${claims.sql}) AND ${fenced.sql} RETURNING *`)
				.bind(...claims.values, ...fenced.values),
		])
		return results[1]?.results ?? []
	}

	// ── App environments ──────────────────────────────────────────────────────

	async listAppEnvs(appId: string): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_envs WHERE app_id = ? ORDER BY env')
			.bind(appId)
			.all<AppEnvRow>()
		return results
	}

	async getAppEnv(appId: string, env: string): Promise<AppEnvRow | null> {
		return this.d1.prepare('SELECT * FROM app_envs WHERE app_id = ? AND env = ?').bind(appId, env).first<AppEnvRow>()
	}

	/** The names of every environment of the installation; a whole row may hold a snapshot of over a megabyte. */
	async listAppEnvNames(): Promise<Pick<AppEnvRow, 'app_id' | 'env'>[]> {
		const { results } = await this.d1
			.prepare('SELECT app_id, env FROM app_envs ORDER BY app_id, env')
			.all<Pick<AppEnvRow, 'app_id' | 'env'>>()
		return results
	}

	/**
	 * What judges a change that reaches every environment of the installation: the protection of each, and of each absent
	 * one of an existing application that would start protected from the row a deleted one left (ADR-0083 §1).
	 */
	async listJudgingEnvironments(): Promise<
		Pick<AppEnvRow, 'app_id' | 'env' | 'protected' | 'approval_categories' | 'approval_policy' | 'approval_settings'>[]
	> {
		const { results } = await this.d1
			.prepare(`SELECT app_id, env, protected, approval_categories, approval_policy, approval_settings FROM app_envs
				UNION ALL
				SELECT kept.app_id, kept.env, kept.protected, kept.approval_categories, kept.approval_policy, kept.approval_settings
				FROM app_env_protection AS kept
				WHERE kept.protected = 1
					AND EXISTS (SELECT 1 FROM apps WHERE apps.id = kept.app_id)
					AND NOT EXISTS (SELECT 1 FROM app_envs WHERE app_envs.app_id = kept.app_id AND app_envs.env = kept.env)
				ORDER BY app_id, env`)
			.all<Pick<AppEnvRow, 'app_id' | 'env' | 'protected' | 'approval_categories' | 'approval_policy' | 'approval_settings'>>()
		return results
	}

	/** Every app environment owned by one statically composed provider. */
	async listAppEnvsByProvider(provider: string): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_envs
				WHERE provider = ?
				ORDER BY app_id, env`)
			.bind(provider)
			.all<AppEnvRow>()
		return results
	}

	/** Every app environment named `env` that has published a snapshot: the applications a connector edge can join. */
	async listPublishedAppEnvsNamed(env: string): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_envs
				WHERE env = ? AND published_snapshot_json IS NOT NULL
				ORDER BY app_id`)
			.bind(env)
			.all<AppEnvRow>()
		return results
	}

	async listAppEnvsByNamespace(namespaceId: string): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_envs
				WHERE namespace_id = ?
				ORDER BY app_id, env`)
			.bind(namespaceId)
			.all<AppEnvRow>()
		return results
	}

	/**
	 * Environments whose gates IAM has not taken at their current protection revision (ADR-0083 §4, §8): never mirrored,
	 * or mirrored at another revision. At most `limit`, by coordinates.
	 */
	async listAppEnvsUnmirroredInIam(limit: number): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT app_envs.* FROM app_envs
				LEFT JOIN iam_gate_mirrors ON iam_gate_mirrors.app_id = app_envs.app_id AND iam_gate_mirrors.env = app_envs.env
				WHERE iam_gate_mirrors.revision IS NULL OR iam_gate_mirrors.revision <> app_envs.protection_revision
				ORDER BY app_envs.app_id, app_envs.env
				LIMIT ?`)
			.bind(limit)
			.all<AppEnvRow>()
		return results
	}

	/** Record that IAM took the environment's gates as of its protection `revision`. */
	async markMirroredInIam(appId: string, env: string, revision: number): Promise<void> {
		await this.d1
			.prepare(`INSERT INTO iam_gate_mirrors (app_id, env, revision) VALUES (?, ?, ?)
				ON CONFLICT (app_id, env) DO UPDATE SET revision = excluded.revision`)
			.bind(appId, env, revision)
			.run()
	}

	/** The exposure the maintenance pass last alerted the environment's Operations of, or null while it alerted none. */
	async getExposureAlert(appId: string, env: string): Promise<string | null> {
		const row = await this.d1
			.prepare('SELECT exposure FROM app_env_exposure_alerts WHERE app_id = ? AND env = ?')
			.bind(appId, env)
			.first<{ exposure: string }>()
		return row?.exposure ?? null
	}

	/** Record that the environment's Operations took the alert of `exposure` at `at` (unix seconds). */
	async recordExposureAlert(appId: string, env: string, exposure: string, at: number): Promise<void> {
		await this.d1
			.prepare(`INSERT INTO app_env_exposure_alerts (app_id, env, exposure, alerted_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (app_id, env) DO UPDATE SET exposure = excluded.exposure, alerted_at = excluded.alerted_at`)
			.bind(appId, env, exposure, at)
			.run()
	}

	async clearExposureAlert(appId: string, env: string): Promise<void> {
		await this.d1.prepare('DELETE FROM app_env_exposure_alerts WHERE app_id = ? AND env = ?').bind(appId, env).run()
	}

	/**
	 * What a new environment of these coordinates starts from, as `APP_ENV_INSERT_SQL` takes it: the protection a deleted
	 * one left, else the defaults (ADR-0050).
	 */
	async getStartingProtection(
		appId: string,
		env: string,
	): Promise<Pick<AppEnvRow, 'protected' | 'protection_revision' | 'approval_categories' | 'approval_policy' | 'approval_settings'>> {
		const kept = await this.d1
			.prepare(`SELECT protected, protection_revision, approval_categories, approval_policy, approval_settings FROM app_env_protection
				WHERE app_id = ? AND env = ?`)
			.bind(appId, env)
			.first<Pick<AppEnvRow, 'protected' | 'protection_revision' | 'approval_categories' | 'approval_policy' | 'approval_settings'>>()
		return kept
			?? { protected: defaultProtected(env), protection_revision: 0, approval_categories: null, approval_policy: null, approval_settings: null }
	}

	/** The environments of `appId` whose kept protection (a deleted one's, or a coordinate lock's) starts them protected. */
	async listKeptProtectedEnvs(appId: string): Promise<string[]> {
		const { results } = await this.d1
			.prepare('SELECT env FROM app_env_protection WHERE app_id = ? AND protected = 1 ORDER BY env')
			.bind(appId)
			.all<{ env: string }>()
		return results.map((row) => row.env)
	}

	/** Every environment an operator marked as an MCP authoring target. */
	/** The `protected` flag a deleted environment of these coordinates left (ADR-0050), or null when none was deleted. */
	async getKeptProtection(appId: string, env: string): Promise<number | null> {
		const row = await this.d1.prepare('SELECT protected FROM app_env_protection WHERE app_id = ? AND env = ?').bind(appId, env).first<
			{ protected: number }
		>()
		return row?.protected ?? null
	}

	async listAuthoringAppEnvs(): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_envs WHERE authoring = 1 ORDER BY app_id, env')
			.all<AppEnvRow>()
		return results
	}

	/**
	 * Find the (app, env) a push ref triggers by EXACT trigger_ref. Kept for exact lookups; the webhook
	 * uses `listTriggerEnvs` + `refMatches` instead so a glob trigger_ref (`refs/tags/v*`) also matches.
	 */
	async getAppEnvByTriggerRef(appId: string, triggerRef: string): Promise<AppEnvRow | null> {
		return this.d1
			.prepare('SELECT * FROM app_envs WHERE app_id = ? AND trigger_ref = ?')
			.bind(appId, triggerRef)
			.first<AppEnvRow>()
	}

	/** The domain of every environment other than `except` that has one, lowercase, with its kind. */
	async listOtherAppEnvDomains(except: { readonly appId: string; readonly env: string }): Promise<AppEnvDomainRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT kind, lower(domain) AS domain FROM app_envs
				WHERE domain IS NOT NULL AND domain <> '' AND NOT (app_id = ? AND env = ?)`)
			.bind(except.appId, except.env)
			.all<AppEnvDomainRow>()
		return results
	}

	/**
	 * Every env of an app that has a trigger_ref (exact or glob). The webhook fetches these and matches
	 * the pushed ref against each via `refMatches` (glob-aware) — the set per app is tiny, so matching in
	 * TS keeps the glob logic pure + testable rather than encoding it in SQL.
	 */
	async listTriggerEnvs(appId: string): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_envs WHERE app_id = ? AND trigger_ref IS NOT NULL ORDER BY env')
			.bind(appId)
			.all<AppEnvRow>()
		return results
	}

	/** Every env whose trigger_ref lacks the `refs/` prefix: rows `0009_canonical_trigger_refs.sql` had to leave bare. */
	async listBareTriggerEnvs(): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare("SELECT * FROM app_envs WHERE trigger_ref IS NOT NULL AND substr(trigger_ref, 1, 5) <> 'refs/' ORDER BY app_id, env")
			.all<AppEnvRow>()
		return results
	}

	/** Every env whose trigger_ref is under the workspace branches: rows stored before `canonicalTriggerRef` refused them. */
	async listWorkspaceTriggerEnvs(): Promise<AppEnvRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_envs WHERE trigger_ref IS NOT NULL AND substr(trigger_ref, 1, ?) = ? ORDER BY app_id, env')
			.bind(WORKSPACE_REF_PREFIX.length, WORKSPACE_REF_PREFIX)
			.all<AppEnvRow>()
		return results
	}

	/**
	 * Upsert an (app, env) target. ON CONFLICT (app_id, env) overwrites the mutable columns and advances `generation`.
	 * With `expected`, the write applies only if the environment is still what the caller read (`AppEnvChangedError`).
	 */
	async upsertAppEnv(input: AppEnvInput, expected?: AppEnvExpectation): Promise<AppEnvRow> {
		return (await this.writeAppEnv(input, [], expected)).appEnv
	}

	/**
	 * Atomically upsert an environment and acquire its current resource keys. Keys omitted by a
	 * later call remain claimed; releasing a provider resource requires a separate explicit policy.
	 */
	async upsertAppEnvWithNamespaceResourceClaims(
		input: AppEnvInput,
		resourceKeys: readonly string[],
		expected?: AppEnvExpectation,
	): Promise<{ appEnv: AppEnvRow; resourceClaims: NamespaceResourceClaimRow[] }> {
		if (input.namespaceId === null) {
			throw new Error('namespace resource claims require an environment namespace')
		}
		return this.writeAppEnv(input, resourceKeys, expected)
	}

	/**
	 * One environment write and its namespace claims, in one transaction under the coordinate lock. With `expected`, a
	 * write that finds the environment changed fails the whole transaction (`expectedAppEnvWrite`), so no claim of it
	 * commits either.
	 */
	private async writeAppEnv(
		input: AppEnvInput,
		resourceKeys: readonly string[],
		expected: AppEnvExpectation | undefined,
	): Promise<{ appEnv: AppEnvRow; resourceClaims: NamespaceResourceClaimRow[] }> {
		await this.assertStoredSourceConnection(input.appId)
		const lock = [appRowLockStatement(this.d1, input.appId), ...coordinateLockStatements(this.d1, input.appId, input.env)]
		const write = expected === undefined ? { statements: [this.appEnvUpsertStatement(input)], envAt: 0 } : this.expectedAppEnvWrite(input, expected)
		const owner: NamespaceResourceClaimOwner | null = input.namespaceId === null || resourceKeys.length === 0
			? null
			: { namespaceId: input.namespaceId, ownerAppId: input.appId, ownerEnv: input.env, resourceKeys }
		const statements = [...lock, ...write.statements, ...(owner === null ? [] : this.namespaceResourceClaimStatements(owner))]
		const run = () => this.withUniqueConflict(input, () => this.d1.batch<AppEnvRow | NamespaceResourceClaimRow>(statements))
		const claimed = owner === null ? run : () => this.withNamespaceResourceClaimConflict(owner, run)
		const results = expected === undefined ? await claimed() : await this.expectedWrite(input, expected, claimed)
		const envResult = results[lock.length + write.envAt]
		const appEnv = envResult?.results[0]
		if (appEnv === undefined || !('provider' in appEnv) || envResult?.results.length !== 1) {
			throw new Error('expected one row from an app environment write')
		}
		return { appEnv, resourceClaims: claimRows(results.slice(lock.length + write.statements.length)) }
	}

	/**
	 * A failed write is a trigger-ref conflict when another environment of the app holds the ref (`idx_app_envs_trigger`),
	 * and a domain conflict when another environment of the installation holds the domain (`idx_app_envs_domain`).
	 */
	private async withUniqueConflict<T>(input: AppEnvInput, write: () => Promise<T>): Promise<T> {
		try {
			return await write()
		} catch (cause) {
			const triggerRef = input.triggerRef ?? null
			const holder = triggerRef === null ? null : await this.getAppEnvByTriggerRef(input.appId, triggerRef)
			if (triggerRef !== null && holder !== null && holder.env !== input.env) {
				throw new AppEnvTriggerRefConflictError(input.appId, input.env, triggerRef, holder.env)
			}
			const domain = input.domain ?? ''
			if (domain !== '' && input.kind !== 'dev' && await this.holdsIndexedDomain(domain, input)) {
				throw new AppEnvDomainConflictError(input.appId, input.env, domain)
			}
			throw cause
		}
	}

	/** Whether an environment other than `except` holds `domain` under `idx_app_envs_domain`'s own condition. */
	private async holdsIndexedDomain(domain: string, except: { readonly appId: string; readonly env: string }): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT 1 AS held FROM app_envs
				WHERE lower(domain) = ? AND domain <> '' AND kind <> 'dev' AND NOT (app_id = ? AND env = ?)`)
			.bind(domain.toLowerCase(), except.appId, except.env)
			.first<{ held: number }>()
		return row !== null
	}

	/** A failed conditional write is a conflict when the environment is no longer what the caller read. */
	private async expectedWrite<T>(input: AppEnvInput, expected: AppEnvExpectation, write: () => Promise<T>): Promise<T> {
		try {
			return await write()
		} catch (cause) {
			const current = await this.getAppEnv(input.appId, input.env)
			const unchanged = 'absent' in expected ? current === null : current?.generation === expected.generation
			if (!unchanged) throw new AppEnvChangedError(input.appId, input.env)
			throw cause
		}
	}

	/** Create an app, its first namespaced environment, and all claims in one transaction. */
	async createAppWithEnvironmentAndNamespaceResourceClaims(
		appInput: AppInput,
		environmentInput: AppEnvInput,
		resourceKeys: readonly string[],
	): Promise<{ app: AppRow; appEnv: AppEnvRow; resourceClaims: NamespaceResourceClaimRow[] }> {
		if (environmentInput.namespaceId === null) {
			throw new Error('namespace resource claims require an environment namespace')
		}
		if (appInput.id !== environmentInput.appId) {
			throw new Error('app and environment coordinates do not match')
		}
		if ((appInput.githubConnectionId ?? null) !== null) {
			await this.validateConnectionSourceBinding(
				appInput.repoUrl,
				appInput.githubConnectionId ?? null,
				appInput.githubInstallationId ?? null,
			)
		}
		const owner: NamespaceResourceClaimOwner = {
			namespaceId: environmentInput.namespaceId,
			ownerAppId: environmentInput.appId,
			ownerEnv: environmentInput.env,
			resourceKeys,
		}
		const lock = coordinateLockStatements(this.d1, environmentInput.appId, environmentInput.env)
		const results = await this.withNamespaceResourceClaimConflict(
			owner,
			() =>
				this.withUniqueConflict(environmentInput, () =>
					this.d1.batch<AppRow | AppEnvRow | NamespaceResourceClaimRow>([
						this.appInsertStatement(appInput),
						...lock,
						this.appEnvUpsertStatement(environmentInput),
						...this.namespaceResourceClaimStatements(owner),
					])),
		)
		const envAt = 1 + lock.length
		const app = results[0]?.results[0]
		const appEnv = results[envAt]?.results[0]
		if (app === undefined || !('id' in app) || results[0]?.results.length !== 1) {
			throw new Error('expected one row from an app insert')
		}
		if (appEnv === undefined || !('provider' in appEnv) || results[envAt]?.results.length !== 1) {
			throw new Error('expected one row from an app environment upsert')
		}
		return { app, appEnv, resourceClaims: claimRows(results.slice(envAt + 1)) }
	}

	private appEnvUpsertStatement(input: AppEnvInput): SqlStatement {
		return this.d1
			.prepare(`${APP_ENV_INSERT_SQL}
				ON CONFLICT (app_id, env) DO UPDATE SET
					domain = excluded.domain,
					public_origin = excluded.public_origin,
					trigger_ref = excluded.trigger_ref,
					namespace_id = excluded.namespace_id,
					provider = excluded.provider,
					provider_target_json = excluded.provider_target_json,
					provider_artifact_json = excluded.provider_artifact_json,
					authoring = COALESCE(?, app_envs.authoring),
					cross_origins_json = COALESCE(?, app_envs.cross_origins_json),
					generation = app_envs.generation + 1
				RETURNING *`)
			.bind(...appEnvInsertValues(input), authoringFlag(input.authoring), crossOriginsJson(input.crossOrigins))
	}

	/**
	 * A write conditional on what the caller read, under the coordinate lock. A new environment is a plain insert, which
	 * fails on the key when one exists. An existing one is checked first: when it is not at the generation the caller read,
	 * the check inserts a duplicate of the locked protection row, and the unique key fails the transaction.
	 */
	private expectedAppEnvWrite(input: AppEnvInput, expected: AppEnvExpectation): { readonly statements: SqlStatement[]; readonly envAt: number } {
		if ('absent' in expected) {
			return { statements: [this.d1.prepare(`${APP_ENV_INSERT_SQL} RETURNING *`).bind(...appEnvInsertValues(input))], envAt: 0 }
		}
		const check = this.d1
			.prepare(`INSERT INTO app_env_protection (app_id, env, protected, generation, protection_revision)
				SELECT app_id, env, protected, generation, protection_revision FROM app_env_protection
				WHERE app_id = ? AND env = ? AND NOT EXISTS (SELECT 1 FROM app_envs WHERE app_id = ? AND env = ? AND generation = ?)`)
			.bind(input.appId, input.env, input.appId, input.env, expected.generation)
		const update = this.d1
			.prepare(`UPDATE app_envs SET
					domain = ?, public_origin = ?, trigger_ref = ?, namespace_id = ?, provider = ?,
					provider_target_json = ?, provider_artifact_json = ?, authoring = COALESCE(?, authoring),
					cross_origins_json = COALESCE(?, cross_origins_json), generation = generation + 1
				WHERE app_id = ? AND env = ? AND generation = ?
				RETURNING *`)
			.bind(
				input.domain ?? null,
				input.publicOrigin ?? null,
				input.triggerRef ?? null,
				input.namespaceId,
				input.provider,
				input.providerTargetJson,
				input.providerArtifactJson,
				authoringFlag(input.authoring),
				crossOriginsJson(input.crossOrigins),
				input.appId,
				input.env,
				expected.generation,
			)
		return { statements: [check, update], envAt: 1 }
	}

	/**
	 * With `fenced`, each claim lands only while the lease is held and, for a row that is changed, the `row` of that identity
	 * stores the target the claims belong to: placed after the row's write, a write the fence or its guard refused acquires nothing.
	 */
	private namespaceResourceClaimStatements(
		input: NamespaceResourceClaimOwner,
		fenced?: { readonly key: string; readonly fence: LeaseFence; readonly row?: { readonly createdAt: number; readonly providerTargetJson: string } },
	): SqlStatement[] {
		if ((input.ownerAppId === null) !== (input.ownerEnv === null)) {
			throw new Error('namespace resource claim owner app and environment must both be set or both be null')
		}
		const row = fenced?.row
		const source = fenced === undefined
			? 'VALUES (?, ?, ?, ?)'
			: `SELECT ?, ?, ?, ?
				WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					${row === undefined ? '' : 'AND EXISTS (SELECT 1 FROM deployment_namespaces WHERE id = ? AND created_at = ? AND provider_target_json = ?)'}`
		const guard = fenced === undefined ? [] : [
			fenced.key,
			fenced.fence.holder,
			fenced.fence.nowMs,
			...(row === undefined ? [] : [input.namespaceId, row.createdAt, row.providerTargetJson]),
		]
		return [...new Set(input.resourceKeys)].sort().map((resourceKey) =>
			this.d1
				.prepare(`INSERT INTO namespace_resource_claims (
					namespace_id, resource_key, owner_app_id, owner_env
				)
				${source}
				ON CONFLICT (namespace_id, resource_key) DO UPDATE SET
					owner_app_id = excluded.owner_app_id,
					owner_env = excluded.owner_env
				RETURNING *`)
				.bind(input.namespaceId, resourceKey, input.ownerAppId, input.ownerEnv, ...guard)
		)
	}

	private async withNamespaceResourceClaimConflict<T>(
		input: NamespaceResourceClaimOwner,
		operation: () => Promise<T>,
	): Promise<T> {
		try {
			return await operation()
		} catch (cause) {
			const claims = await this.listNamespaceResourceClaims(input.namespaceId)
			const requested = new Set(input.resourceKeys)
			const conflict = claims.find((claim) =>
				requested.has(claim.resource_key)
				&& (claim.owner_app_id !== input.ownerAppId || claim.owner_env !== input.ownerEnv)
			)
			if (conflict !== undefined) {
				throw new NamespaceResourceClaimConflictError(input.namespaceId, conflict.resource_key)
			}
			throw cause
		}
	}

	/**
	 * Change an environment's `protected` flag (ADR-0050) and, unless `policy` or `settings` is undefined, its approval
	 * policy or settings (ADR-0083, the stored difference from the defaults, null for the defaults); the caller has authorized a human with
	 * `access.approve`. The change advances `generation`, so a run that classified under the old setting loses its
	 * publication, and the setting is kept for these coordinates beyond the environment's deletion. It is fenced on the
	 * environment's deployment lease and refused while a run is `running`: that run's job applies what the old setting
	 * allowed. Null when the environment is missing, the lease is lost, a run is running, or protecting an environment
	 * that became an authoring target.
	 */
	async setAppEnvProtected(
		appId: string,
		env: string,
		value: boolean,
		policy: { readonly policy: string | null; readonly categories: string | null } | undefined,
		settings: { readonly settings: string | null } | undefined,
		fence: LeaseFence,
	): Promise<AppEnvRow | null> {
		const key = runLeaseKey(appId, env)
		const leading = [
			this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(
				key,
				fence.holder,
				fence.nowMs,
			),
			...coordinateLockStatements(this.d1, appId, env),
		]
		const results = await this.d1.batch<AppEnvRow>([
			...leading,
			this.d1.prepare(`UPDATE app_envs SET protected = ?, protection_revision = protection_revision + 1, generation = generation + 1,
					approval_categories = CASE WHEN ? = 1 THEN ? ELSE approval_categories END,
					approval_policy = CASE WHEN ? = 1 THEN ? ELSE approval_policy END,
					approval_settings = CASE WHEN ? = 1 THEN ? ELSE approval_settings END
				WHERE app_id = ? AND env = ?
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.app_id = app_envs.app_id AND runs.env = app_envs.env AND runs.status = 'running')
					AND (? = 0 OR authoring = 0)
				RETURNING *`).bind(
				value ? 1 : 0,
				policy === undefined ? 0 : 1,
				policy?.categories ?? null,
				policy === undefined ? 0 : 1,
				policy?.policy ?? null,
				settings === undefined ? 0 : 1,
				settings?.settings ?? null,
				appId,
				env,
				key,
				fence.holder,
				fence.nowMs,
				value ? 1 : 0,
			),
		])
		return results[leading.length]?.results[0] ?? null
	}

	/**
	 * Replace the artifact of the environment a deploy run deploys, from inside that run (ADR-0043): only while the run
	 * holds its lease and runs uncancelled, and only while the stored artifact is still the one it read. Not at a
	 * generation: the run's own publication advances that. Null when one of those no longer holds.
	 */
	async replaceAppEnvArtifactForRun(runId: string, expectedArtifactJson: string, artifactJson: string, fence: LeaseFence): Promise<AppEnvRow | null> {
		const leading = [
			this.d1.prepare(`UPDATE deploy_locks SET holder = holder
				WHERE lock_key = (SELECT app_id || ':' || env FROM runs WHERE id = ?)
					AND holder = ? AND expires_at > ?`).bind(runId, fence.holder, fence.nowMs),
			...runCoordinateLockStatements(this.d1, runId),
		]
		const results = await this.d1.batch<AppEnvRow>([
			...leading,
			this.d1.prepare(`UPDATE app_envs SET provider_artifact_json = ?, generation = generation + 1
				WHERE provider_artifact_json = ?
					AND EXISTS (SELECT 1 FROM runs
						WHERE runs.id = ? AND runs.app_id = app_envs.app_id AND runs.env = app_envs.env
							AND runs.status = 'running' AND runs.cancel_requested_at IS NULL)
					AND EXISTS (SELECT 1 FROM deploy_locks
						WHERE lock_key = app_envs.app_id || ':' || app_envs.env AND holder = ? AND expires_at > ?)
				RETURNING *`).bind(artifactJson, expectedArtifactJson, runId, fence.holder, fence.nowMs),
		])
		return results[leading.length]?.results[0] ?? null
	}

	/**
	 * Delete an environment, leaving its protection row (`appEnvTombstoneSql`). With `expected`, the delete applies only
	 * at the generation the caller read, whose protection it checked; otherwise it throws `AppEnvChangedError`.
	 */
	async deleteAppEnv(appId: string, env: string, expected?: number): Promise<boolean> {
		if ((await this.deleteAppEnvBatch(appId, env, expected, undefined)).deleted) return true
		if ((await this.getAppEnv(appId, env)) === null) return false
		if (await this.anyLeaseHeld(appId, env)) throw new AppEnvLeaseHeldError(appId, env)
		if (expected !== undefined) throw new AppEnvChangedError(appId, env)
		return false
	}

	/**
	 * `deleteAppEnv` releasing the fence's claims in the same transaction, under the caller's run lease (handed to the
	 * deletion, and back with `keepLeases`): only at `expected`, with no sandbox or claim beyond the fence's. Null when it
	 * did not apply.
	 */
	async deleteAppEnvReleasingClaims(
		appId: string,
		env: string,
		expected: number,
		release: ClaimReleaseFence,
		keepLeases = false,
	): Promise<NamespaceResourceClaimRow[] | null> {
		const result = await this.deleteAppEnvBatch(appId, env, expected, release, keepLeases)
		return result.deleted ? result.released : null
	}

	private async deleteAppEnvBatch(
		appId: string,
		env: string,
		expected: number | undefined,
		release: ClaimReleaseFence | undefined,
		keepLeases = false,
	): Promise<{ deleted: boolean; released: NamespaceResourceClaimRow[] }> {
		const at = expected === undefined ? { sql: '', values: [] } : { sql: ' AND generation = ?', values: [expected] }
		// The environment's lease, claimed and released in this batch: no run or renewal is issuing a key it would miss.
		const key = runLeaseKey(appId, env)
		const holder = `deletion:${crypto.randomUUID()}`
		const nowMs = Date.now()
		const held = 'EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ?)'
		const lock = coordinateLockStatements(this.d1, appId, env)
		let leading: SqlStatement[]
		let releasing: SqlStatement[] = []
		if (release === undefined) {
			leading = [
				this.d1
					.prepare(`INSERT INTO deploy_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)
						ON CONFLICT (lock_key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
						WHERE deploy_locks.expires_at <= ?`)
					.bind(key, holder, nowMs + DELETION_LEASE_MS, nowMs),
				...lock,
			]
		} else {
			// As in `deleteAppBatch`: the handover, after the coordinate lock, is the one condition every later statement reads.
			const runs = leasePairs(release.runLeases.filter((lease) => lease.key === key))
			const fenced = fenceHeld(release)
			const claims = fenceClaims(release)
			leading = [
				leaseRowLockStatement(this.d1, release),
				...lock,
				this.d1
					.prepare(`UPDATE deploy_locks SET holder = ? WHERE (${runs.sql}) AND ${fenced.sql}
						AND EXISTS (SELECT 1 FROM app_envs WHERE app_id = ? AND env = ?${at.sql})
						AND NOT EXISTS (SELECT 1 FROM dev_sandboxes WHERE app_id = ? AND env = ?)
						AND NOT EXISTS (SELECT 1 FROM dev_sandboxes JOIN workspaces ON workspaces.id = dev_sandboxes.workspace_id
							WHERE workspaces.app_id = ? AND workspaces.env = ?)
						AND NOT EXISTS (SELECT 1 FROM namespace_resource_claims WHERE owner_app_id = ? AND owner_env = ? AND NOT (${claims.sql}))`)
					.bind(holder, ...runs.values, ...fenced.values, appId, env, ...at.values, appId, env, appId, env, appId, env, ...claims.values),
			]
			releasing = [
				this.d1
					.prepare(`DELETE FROM namespace_resource_claims WHERE (${claims.sql}) AND ${held} RETURNING *`)
					.bind(...claims.values, key, holder),
			]
		}
		const results = await this.d1.batch<NamespaceResourceClaimRow>([
			...leading,
			...releasing,
			this.d1
				.prepare(`${appEnvTombstoneSql} WHERE app_id = ? AND env = ?${at.sql} AND ${held} ${APP_ENV_TOMBSTONE_CONFLICT}`)
				.bind(appId, env, ...at.values, key, holder),
			...queueKeyRevocations.map((sql) =>
				this.d1
					.prepare(`${sql} c.app_id = ? AND c.env = ? AND ${held}
						AND EXISTS (SELECT 1 FROM app_envs WHERE app_id = ? AND env = ?${at.sql}) ON CONFLICT DO NOTHING`)
					.bind(this.now(), appId, env, key, holder, appId, env, ...at.values)
			),
			this.d1
				.prepare(`DELETE FROM app_envs WHERE app_id = ? AND env = ?${at.sql} AND ${held} RETURNING app_id`)
				.bind(appId, env, ...at.values, key, holder),
			...(keepLeases && release !== undefined
				? leaseReturnStatements(this.d1, release.runLeases, holder)
				: [this.d1.prepare('DELETE FROM deploy_locks WHERE lock_key = ? AND holder = ?').bind(key, holder)]),
		])
		const deleted = (results[leading.length + releasing.length + 1 + queueKeyRevocations.length]?.results.length ?? 0) > 0
		return { deleted, released: releasing.length === 0 ? [] : (results[leading.length]?.results ?? []) }
	}

	/** Whether a live lease holds the environment, or with `env` omitted any environment of the app. */
	private async anyLeaseHeld(appId: string, env?: string): Promise<boolean> {
		const keys = env === undefined ? (await this.listAppEnvs(appId)).map((row) => runLeaseKey(row.app_id, row.env)) : [runLeaseKey(appId, env)]
		for (const key of keys) {
			const row = await this.d1.prepare('SELECT 1 AS held FROM deploy_locks WHERE lock_key = ? AND expires_at > ?').bind(key, Date.now()).first()
			if (row !== null) return true
		}
		return false
	}

	async hasSuccessfulRun(appId: string, env: string): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT id FROM runs
				WHERE app_id = ? AND env = ? AND status = 'succeeded'
				LIMIT 1`)
			.bind(appId, env)
			.first<{ id: string }>()
		return row !== null
	}

	/** A run that may still deploy: queued, running, or parked for an approval that would queue it again. */
	async hasInFlightRun(appId: string, env: string): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT id FROM runs
				WHERE app_id = ? AND env = ? AND status IN ('pending', 'running', 'awaiting_approval')
				LIMIT 1`)
			.bind(appId, env)
			.first<{ id: string }>()
		return row !== null
	}

	// ── App secrets (the pipeline.secrets resolution seam; values live in the M4 vault) ──

	/**
	 * The secret rows that apply when deploying `app` to `env`: the all-env layer (env IS NULL) plus
	 * the env-specific layer. The caller layers by iterating in order, so the ORDER BY must put the
	 * WIDER (all-env) row of a name BEFORE the narrower one — last write wins. `ORDER BY name` alone
	 * leaves that tie unordered, and the two dialects break it differently (SQLite falls back to rowid;
	 * Postgres is free to return either, and its default NULLS LAST would invert it), so the layer is
	 * ranked explicitly with a CASE rather than left to `env` sorting.
	 */
	async getAppSecretsForEnv(appId: string, env: string): Promise<AppSecretRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_secrets WHERE app_id = ? AND (env IS NULL OR env = ?)
				ORDER BY name, CASE WHEN env IS NULL THEN 0 ELSE 1 END`)
			.bind(appId, env)
			.all<AppSecretRow>()
		return results
	}

	async listAppSecrets(appId: string): Promise<AppSecretRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_secrets WHERE app_id = ? ORDER BY name, env')
			.bind(appId)
			.all<AppSecretRow>()
		return results
	}

	/** Upsert a secret reference at its (app, env-or-all) layer. The value_ref points into the M4 vault. */
	async upsertAppSecret(input: { appId: string; env: string | null; name: string; valueRef: string }): Promise<AppSecretRow> {
		// NULL env is a distinct layer from a concrete env (partial unique indexes), so the conflict
		// target differs. Two prepared variants keep the ON CONFLICT target correct for each layer.
		if (input.env === null) {
			return firstRow<AppSecretRow>(
				this.d1
					.prepare(`INSERT INTO app_secrets (app_id, env, name, value_ref) VALUES (?, NULL, ?, ?)
						ON CONFLICT (app_id, name) WHERE env IS NULL DO UPDATE SET value_ref = excluded.value_ref
						RETURNING *`)
					.bind(input.appId, input.name, input.valueRef),
			)
		}
		return firstRow<AppSecretRow>(
			this.d1
				.prepare(`INSERT INTO app_secrets (app_id, env, name, value_ref) VALUES (?, ?, ?, ?)
					ON CONFLICT (app_id, env, name) WHERE env IS NOT NULL DO UPDATE SET value_ref = excluded.value_ref
					RETURNING *`)
				.bind(input.appId, input.env, input.name, input.valueRef),
		)
	}

	async deleteAppSecret(appId: string, env: string | null, name: string): Promise<boolean> {
		const result = input(env)
			? await this.d1.prepare('DELETE FROM app_secrets WHERE app_id = ? AND env = ? AND name = ?').bind(appId, env, name).run()
			: await this.d1.prepare('DELETE FROM app_secrets WHERE app_id = ? AND env IS NULL AND name = ?').bind(appId, name).run()
		return (result.meta.changes ?? 0) > 0

		// Local helper: NULL env needs `IS NULL` (a bound NULL never `= NULL`).
		function input(value: string | null): value is string {
			return value !== null
		}
	}

	// ── Proxy secrets (ADR-0022 rule 5; the value lives in the vault) ─────────────

	async getAppEnvProxySecretRef(appId: string, env: string): Promise<string | null> {
		const row = await this.d1
			.prepare('SELECT value_ref FROM app_env_proxy_secrets WHERE app_id = ? AND env = ?')
			.bind(appId, env)
			.first<{ value_ref: string }>()
		return row?.value_ref ?? null
	}

	/** Records `valueRef` as the environment's proxy secret unless it has one; true when this call recorded it. */
	async claimAppEnvProxySecretRef(appId: string, env: string, valueRef: string): Promise<boolean> {
		const result = await this.d1
			.prepare('INSERT INTO app_env_proxy_secrets (app_id, env, value_ref) VALUES (?, ?, ?) ON CONFLICT (app_id, env) DO NOTHING')
			.bind(appId, env, valueRef)
			.run()
		return (result.meta.changes ?? 0) > 0
	}

	async getNamespaceSandboxKeyRef(namespaceId: string): Promise<string | null> {
		const row = await this.d1
			.prepare('SELECT sandbox_key_ref FROM deployment_namespaces WHERE id = ?')
			.bind(namespaceId)
			.first<{ sandbox_key_ref: string | null }>()
		return row?.sandbox_key_ref ?? null
	}

	/** Records `valueRef` as the namespace's sandbox host key unless it has one; true when this call recorded it. */
	async claimNamespaceSandboxKeyRef(namespaceId: string, valueRef: string): Promise<boolean> {
		const result = await this.d1
			.prepare('UPDATE deployment_namespaces SET sandbox_key_ref = ? WHERE id = ? AND sandbox_key_ref IS NULL')
			.bind(valueRef, namespaceId)
			.run()
		return (result.meta.changes ?? 0) > 0
	}

	/**
	 * Record the environment's suspension, or clear it with null, under its coordinate lock, only while its `suspended_at`
	 * is still `expectedAt`, so of two concurrent calls only one owns the record. It changes no `generation`: nothing a
	 * publication or a protection change compares depends on it. A caller that works under the environment's run lease
	 * hands its `fence`: a repeated suspension keeps its time, so the comparison alone would let a caller that lost the
	 * lease clear the record its successor stands on. Null when the environment does not exist, the comparison lost, or
	 * the lease is no longer the caller's.
	 */
	async setAppEnvSuspension(
		appId: string,
		env: string,
		suspension: { readonly at: number; readonly fromMode: 'open' | 'read-only' | null } | null,
		expectedAt: number | null,
		fence?: LeaseFence,
	): Promise<AppEnvRow | null> {
		const held = fence === undefined ? [] : [runLeaseKey(appId, env), fence.holder, fence.nowMs]
		const leading = [
			...(fence === undefined
				? []
				: [this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(...held)]),
			...coordinateLockStatements(this.d1, appId, env),
		]
		const results = await this.d1.batch<AppEnvRow>([
			...leading,
			this.d1.prepare(
				`UPDATE app_envs SET suspended_at = ?, suspended_from_mode = ? WHERE app_id = ? AND env = ? AND suspended_at IS NOT DISTINCT FROM ?
					${fence === undefined ? '' : 'AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)'}
				RETURNING *`,
			).bind(suspension?.at ?? null, suspension?.fromMode ?? null, appId, env, expectedAt, ...held),
		])
		return results[leading.length]?.results[0] ?? null
	}

	/**
	 * Set which clients the environment serves its MCP tools to (ADR-0109), under its coordinate lock. It changes no
	 * `generation`: nothing a publication or a protection change compares depends on it. Null when the environment is not
	 * the one `read` was any more: gone, another under its name, or set by somebody else meanwhile; or when the caller's
	 * `fence` no longer holds the environment's run lease.
	 */
	async setAppEnvMcp(
		read: Pick<AppEnvRow, 'app_id' | 'env' | 'generation' | 'mcp'>,
		mcp: EnvironmentMcpMode,
		fence?: LeaseFence,
	): Promise<AppEnvRow | null> {
		const held = fence === undefined ? [] : [runLeaseKey(read.app_id, read.env), fence.holder, fence.nowMs]
		const leading = [
			...(fence === undefined
				? []
				: [this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(...held)]),
			...coordinateLockStatements(this.d1, read.app_id, read.env),
		]
		const results = await this.d1.batch<AppEnvRow>([
			...leading,
			this.d1.prepare(
				`UPDATE app_envs SET mcp = ? WHERE app_id = ? AND env = ? AND generation = ? AND mcp = ?
					${fence === undefined ? '' : 'AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)'}
				RETURNING *`,
			).bind(mcp, read.app_id, read.env, read.generation, read.mcp, ...held),
		])
		return results[leading.length]?.results[0] ?? null
	}

	/** The contract digest IAM accepted for the environment's schema; written under the environment's coordinate lock. */
	async recordAppEnvIamDigest(appId: string, env: string, digest: string): Promise<boolean> {
		const lock = coordinateLockStatements(this.d1, appId, env)
		const results = await this.d1.batch<{ app_id: string }>([
			...lock,
			this.d1.prepare('UPDATE app_envs SET iam_digest = ? WHERE app_id = ? AND env = ? RETURNING app_id').bind(digest, appId, env),
		])
		return (results[lock.length]?.results.length ?? 0) > 0
	}

	// ── App vars (non-secret deploy-time config; PLAINTEXT, mirrors app_secrets' env layering) ──

	/**
	 * Vars visible to a deploy of `env`: the all-env layer (NULL) PLUS this env's, narrower wins (caller
	 * layers). Same explicit layer ranking as `getAppSecretsForEnv` — the all-env row must come first.
	 */
	async getAppVarsForEnv(appId: string, env: string): Promise<AppVarRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_vars WHERE app_id = ? AND (env IS NULL OR env = ?)
				ORDER BY name, CASE WHEN env IS NULL THEN 0 ELSE 1 END`)
			.bind(appId, env)
			.all<AppVarRow>()
		return results
	}

	async listAppVars(appId: string): Promise<AppVarRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_vars WHERE app_id = ? ORDER BY name, env')
			.bind(appId)
			.all<AppVarRow>()
		return results
	}

	/** Upsert a plaintext var at its (app, env-or-all) layer. */
	async upsertAppVar(input: { appId: string; env: string | null; name: string; value: string }): Promise<AppVarRow> {
		// NULL env is a distinct layer from a concrete env (partial unique indexes), so the conflict
		// target differs — two prepared variants keep the ON CONFLICT target correct for each layer.
		if (input.env === null) {
			return firstRow<AppVarRow>(
				this.d1
					.prepare(`INSERT INTO app_vars (app_id, env, name, value) VALUES (?, NULL, ?, ?)
						ON CONFLICT (app_id, name) WHERE env IS NULL DO UPDATE SET value = excluded.value
						RETURNING *`)
					.bind(input.appId, input.name, input.value),
			)
		}
		return firstRow<AppVarRow>(
			this.d1
				.prepare(`INSERT INTO app_vars (app_id, env, name, value) VALUES (?, ?, ?, ?)
					ON CONFLICT (app_id, env, name) WHERE env IS NOT NULL DO UPDATE SET value = excluded.value
					RETURNING *`)
				.bind(input.appId, input.env, input.name, input.value),
		)
	}

	async deleteAppVar(appId: string, env: string | null, name: string): Promise<boolean> {
		const result = present(env)
			? await this.d1.prepare('DELETE FROM app_vars WHERE app_id = ? AND env = ? AND name = ?').bind(appId, env, name).run()
			: await this.d1.prepare('DELETE FROM app_vars WHERE app_id = ? AND env IS NULL AND name = ?').bind(appId, name).run()
		return (result.meta.changes ?? 0) > 0

		// Local helper: NULL env needs `IS NULL` (a bound NULL never `= NULL`).
		function present(value: string | null): value is string {
			return value !== null
		}
	}
}

interface SourceBindingRow {
	repo_url: string
	github_connection_id: string | null
	github_installation_id: number | null
	app_owner: string | null
}

function githubRepositoryOwner(repoUrl: string): string | null {
	const match = /^github\.com\/([^/]+)\/[^/]+$/.exec(repoUrl)
	return match?.[1] ?? null
}

const authoringFlag = (authoring: boolean | undefined): number | null => authoring === undefined ? null : authoring ? 1 : 0

/** Omitted is NULL, which keeps the stored list (and starts a new environment with none). */
const crossOriginsJson = (origins: readonly string[] | undefined): string | null => origins === undefined ? null : JSON.stringify(origins)
