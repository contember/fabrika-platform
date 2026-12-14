import type { WorkloadKind } from '@fabrika/auth-core'
import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { LeaseFence } from '../lease'

/**
 * One workload key of an application environment; the key itself lives in the vault (`value_ref`). Kind `public` is a
 * public procedure's, `name` its endpoint id; kind `app` is the connector key at the owner application `name`.
 */
export interface WorkloadCredentialRow {
	app_id: string
	env: string
	kind: WorkloadKind
	name: string
	value_ref: string
	/** IAM's id of the active key: what the next issuance keeps. */
	credential_id: string
	expires_at: number
	/** 1 while the running version may not hold this key: no succeeded provider deploy and no secret write has handed it yet. */
	pending: number
	/** The newest run that handed the key while it was pending; its `deployed_at` is what confirms the key. */
	handed_by: string | null
	/** While pending after a rotation: when the key the running version still holds expires. */
	held_expires_at: number | null
	/** When Control last warned the application's Operations that the held key is about to expire; null for a new key. */
	expiry_warned_at: number | null
}

/** A workload key the running version holds that expires soon, with when it expires. */
export interface ExpiringWorkloadKey {
	app_id: string
	env: string
	kind: WorkloadKind
	name: string
	credential_id: string
	expires_at: number
}

/**
 * Keys to revoke up to the credential `through`: the workload's of `kind` named `name` at `<owner>@<env>`. A dropped
 * import's connector keys are at its owner, named by the consumer `app_id`; a deleted environment's own are at `app_id`.
 */
export interface WorkloadKeyRevocation {
	app_id: string
	env: string
	owner: string
	kind: WorkloadKind
	name: string
	through: string
}

/** An environment with a workload key the maintenance pass has to renew or hand to its running version. */
export interface DueWorkloadKeyEnvironment {
	app_id: string
	env: string
}

export class WorkloadCredentialRepository {
	constructor(private readonly d1: SqlDatabase) {}

	async list(appId: string, env: string): Promise<WorkloadCredentialRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_env_workload_credentials WHERE app_id = ? AND env = ? ORDER BY kind, name')
			.bind(appId, env)
			.all<WorkloadCredentialRow>()
		return results
	}

	/**
	 * Records the workload's current key in place of the key `replaces` (`null`: no key was recorded), fenced on the
	 * environment's `<app>:<env>` lease like every run write. `false` when the record names another key by now (another
	 * writer recorded its own key meanwhile), or when `fence`'s holder no longer holds the lease: this key is not recorded.
	 * The fence keeps a writer that lost the lease from recording a key it issued against a record that has since been
	 * dropped and created again, which IAM's issuance order cannot see.
	 */
	async put(row: WorkloadCredentialRow, replaces: string | null, fence: LeaseFence): Promise<boolean> {
		const lease = this.lease(row.app_id, row.env, fence)
		const write = replaces === null
			? this.d1
				.prepare(`INSERT INTO app_env_workload_credentials
					(app_id, env, kind, name, value_ref, credential_id, expires_at, pending, handed_by, held_expires_at, expiry_warned_at)
					SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${lease.exists}
					ON CONFLICT (app_id, env, kind, name) DO NOTHING RETURNING credential_id`)
				.bind(
					row.app_id,
					row.env,
					row.kind,
					row.name,
					row.value_ref,
					row.credential_id,
					row.expires_at,
					row.pending,
					row.handed_by,
					row.held_expires_at,
					row.expiry_warned_at,
					...lease.binds,
				)
			: this.d1
				.prepare(`UPDATE app_env_workload_credentials SET
					value_ref = ?, credential_id = ?, expires_at = ?, pending = ?, handed_by = ?, held_expires_at = ?, expiry_warned_at = ?
					WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND credential_id = ? AND ${lease.exists} RETURNING credential_id`)
				.bind(
					row.value_ref,
					row.credential_id,
					row.expires_at,
					row.pending,
					row.handed_by,
					row.held_expires_at,
					row.expiry_warned_at,
					row.app_id,
					row.env,
					row.kind,
					row.name,
					replaces,
					...lease.binds,
				)
		const results = await this.d1.batch([lease.lock, write])
		return (results[1]?.results.length ?? 0) > 0
	}

	/**
	 * Forget the record `row`, fenced on the environment's lease like `put`; `false` when the lease was lost. A connector
	 * record (kind `app`) queues the revocation of its pair's keys at the owner, up to the recorded one, in the same batch:
	 * once the record is gone no deploy can hand that key again, and the queue survives a failed revocation.
	 */
	async drop(row: Pick<WorkloadCredentialRow, 'app_id' | 'env' | 'kind' | 'name' | 'credential_id'>, fence: LeaseFence, at: number): Promise<boolean> {
		const lease = this.lease(row.app_id, row.env, fence)
		const results = await this.d1.batch([
			lease.lock,
			this.d1
				.prepare(`DELETE FROM app_env_workload_credentials
					WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND credential_id = ? AND ${lease.exists} RETURNING name`)
				.bind(row.app_id, row.env, row.kind, row.name, row.credential_id, ...lease.binds),
			...(row.kind === 'app'
				? [
					this.d1
						.prepare(`INSERT INTO app_env_workload_key_revocations (app_id, env, owner, through, created_at)
							SELECT ?, ?, ?, ?, ? WHERE ${lease.exists}
							AND NOT EXISTS (SELECT 1 FROM app_env_workload_credentials WHERE app_id = ? AND env = ? AND kind = 'app' AND name = ?)
							ON CONFLICT DO NOTHING`)
						.bind(row.app_id, row.env, row.name, row.credential_id, at, ...lease.binds, row.app_id, row.env, row.name),
				]
				: []),
			// The lease row tells a lost lease from a record that was gone already.
			this.d1.prepare('SELECT 1 AS held FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(...lease.binds),
		])
		return (results.at(-1)?.results.length ?? 0) > 0
	}

	/** Every revocation still waiting for IAM: the installation's, or one environment's. */
	async listRevocations(of?: { readonly appId: string; readonly env: string }): Promise<WorkloadKeyRevocation[]> {
		const where = of === undefined ? '' : ' WHERE app_id = ? AND env = ?'
		const binds = of === undefined ? [] : [of.appId, of.env]
		const { results } = await this.d1
			.prepare(`SELECT app_id, env, owner, kind, name, through FROM (
					SELECT app_id, env, owner, 'app' AS kind, app_id AS name, through, created_at FROM app_env_workload_key_revocations${where}
					UNION ALL
					SELECT app_id, env, app_id AS owner, kind, name, through, created_at FROM app_env_deleted_workload_key_revocations${where}
				) queued ORDER BY created_at, app_id, env, owner, kind, name`)
			.bind(...binds, ...binds)
			.all<WorkloadKeyRevocation>()
		return results
	}

	/** IAM confirmed the revocation: it is done. */
	async deleteRevocation(revocation: WorkloadKeyRevocation): Promise<void> {
		const statement = revocation.kind === 'app'
			? this.d1
				.prepare('DELETE FROM app_env_workload_key_revocations WHERE app_id = ? AND env = ? AND owner = ? AND through = ?')
				.bind(revocation.app_id, revocation.env, revocation.owner, revocation.through)
			: this.d1
				.prepare('DELETE FROM app_env_deleted_workload_key_revocations WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND through = ?')
				.bind(revocation.app_id, revocation.env, revocation.kind, revocation.name, revocation.through)
		await statement.run()
	}

	/** Whether any record names the vault row `ref`: one no record names is a copy a crashed issuance left behind. */
	async referencesVaultRow(ref: string): Promise<boolean> {
		return (await this.d1.prepare('SELECT 1 AS found FROM app_env_workload_credentials WHERE value_ref = ? LIMIT 1').bind(ref).first()) !== null
	}

	/** The lease row locked through the write (an EXISTS alone races a takeover on Postgres), and the check the write carries. */
	private lease(appId: string, env: string, fence: LeaseFence): { lock: SqlStatement; exists: string; binds: (string | number)[] } {
		const binds = [`${appId}:${env}`, fence.holder, fence.nowMs]
		return {
			lock: this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(...binds),
			exists: 'EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)',
			binds,
		}
	}

	/**
	 * Every environment, `dev` ones aside, with a key that expires at or before `before` or that its running version may
	 * not hold yet.
	 */
	async listDue(before: number): Promise<DueWorkloadKeyEnvironment[]> {
		const { results } = await this.d1
			.prepare(`SELECT DISTINCT c.app_id, c.env FROM app_env_workload_credentials c
				JOIN app_envs e ON e.app_id = c.app_id AND e.env = c.env
				WHERE e.kind <> 'dev' AND (c.pending = 1 OR c.expires_at <= ?)
				ORDER BY c.app_id, c.env`)
			.bind(before)
			.all<DueWorkloadKeyEnvironment>()
		return results
	}

	/**
	 * Every key, in an environment that is not `dev`, whose held copy expires at or before `before` and that was not
	 * warned about after `warnedAfter`. The held copy is the recorded key, or while it is pending and no run whose provider
	 * deploy succeeded handed it, the key it replaced.
	 */
	async listExpiring(before: number, warnedAfter: number): Promise<ExpiringWorkloadKey[]> {
		const { results } = await this.d1
			.prepare(`SELECT k.app_id, k.env, k.kind, k.name, k.credential_id, k.expires_at FROM (
					SELECT c.app_id, c.env, c.kind, c.name, c.credential_id, c.expiry_warned_at,
						CASE WHEN c.pending = 1 AND c.held_expires_at IS NOT NULL AND r.deployed_at IS NULL
							THEN c.held_expires_at ELSE c.expires_at END AS expires_at
					FROM app_env_workload_credentials c
					JOIN app_envs e ON e.app_id = c.app_id AND e.env = c.env
					LEFT JOIN runs r ON r.id = c.handed_by
					WHERE e.kind <> 'dev'
				) k
				WHERE k.expires_at <= ? AND (k.expiry_warned_at IS NULL OR k.expiry_warned_at <= ?)
				ORDER BY k.app_id, k.env, k.kind, k.name`)
			.bind(before, warnedAfter)
			.all<ExpiringWorkloadKey>()
		return results
	}

	/** Records that Control warned about the key `credentialId`; a row that names another key is left as it is. */
	async markExpiryWarned(appId: string, env: string, kind: WorkloadKind, name: string, credentialId: string, at: number): Promise<void> {
		await this.d1
			.prepare(`UPDATE app_env_workload_credentials SET expiry_warned_at = ?
				WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND credential_id = ?`)
			.bind(at, appId, env, kind, name, credentialId)
			.run()
	}

	/**
	 * Records that `run` handed the pending key `credentialId`; a row that names another key, or that a run whose provider
	 * deploy succeeded handed already, is left as it is.
	 */
	async markHandedBy(appId: string, env: string, kind: WorkloadCredentialRow['kind'], name: string, credentialId: string, run: string): Promise<void> {
		await this.d1
			.prepare(`UPDATE app_env_workload_credentials SET handed_by = ?
				WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND credential_id = ? AND pending = 1
					AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = app_env_workload_credentials.handed_by AND r.deployed_at IS NOT NULL)`)
			.bind(run, appId, env, kind, name, credentialId)
			.run()
	}

	/**
	 * Records that the running version holds every pending key handed by a run whose provider deploy succeeded, on any
	 * provider, even when a later step failed that run: the next issuance then counts the key as the one held. Answers
	 * how many keys it confirmed.
	 */
	async confirmHanded(): Promise<number> {
		const result = await this.d1
			.prepare(`UPDATE app_env_workload_credentials SET pending = 0, handed_by = NULL, held_expires_at = NULL
				WHERE pending = 1 AND handed_by IN (SELECT id FROM runs WHERE deployed_at IS NOT NULL)`)
			.run()
		return result.meta.changes
	}

	/** Records that the running version holds `credentialId`; a row that names another key is left as it is. */
	async confirm(appId: string, env: string, kind: WorkloadCredentialRow['kind'], name: string, credentialId: string): Promise<void> {
		await this.d1
			.prepare(`UPDATE app_env_workload_credentials SET pending = 0, handed_by = NULL, held_expires_at = NULL
				WHERE app_id = ? AND env = ? AND kind = ? AND name = ? AND credential_id = ?`)
			.bind(appId, env, kind, name, credentialId)
			.run()
	}
}
