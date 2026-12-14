import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { LeaseFence } from '../lease'

/** The membership transport key of an application environment; the key itself lives in the vault (`value_ref`). */
export interface MembershipKeyRow {
	app_id: string
	env: string
	value_ref: string
	/** IAM's id of the active key: what the next issuance keeps. */
	key_id: string
	expires_at: number
}

export class MembershipKeyRepository {
	constructor(private readonly d1: SqlDatabase) {}

	async get(appId: string, env: string): Promise<MembershipKeyRow | null> {
		return this.d1.prepare('SELECT * FROM app_env_membership_keys WHERE app_id = ? AND env = ?').bind(appId, env).first<MembershipKeyRow>()
	}

	/**
	 * Record `row` as the environment's key in place of the recorded key `replaces` (null: none is recorded), fenced on the
	 * environment's lease; `false` when another writer recorded a key meanwhile or the lease was lost.
	 */
	async put(row: MembershipKeyRow, replaces: string | null, fence: LeaseFence): Promise<boolean> {
		const lease = this.lease(row.app_id, row.env, fence)
		const write = replaces === null
			? this.d1
				.prepare(`INSERT INTO app_env_membership_keys (app_id, env, value_ref, key_id, expires_at) SELECT ?, ?, ?, ?, ? WHERE ${lease.exists}
					ON CONFLICT (app_id, env) DO NOTHING RETURNING key_id`)
				.bind(row.app_id, row.env, row.value_ref, row.key_id, row.expires_at, ...lease.binds)
			: this.d1
				.prepare(`UPDATE app_env_membership_keys SET value_ref = ?, key_id = ?, expires_at = ?
					WHERE app_id = ? AND env = ? AND key_id = ? AND ${lease.exists} RETURNING key_id`)
				.bind(row.value_ref, row.key_id, row.expires_at, row.app_id, row.env, replaces, ...lease.binds)
		const results = await this.d1.batch([lease.lock, write])
		return (results[1]?.results.length ?? 0) > 0
	}

	/** Forget the recorded key `row` names, fenced like `put`; `false` when the record changed or the lease was lost. */
	async drop(row: Pick<MembershipKeyRow, 'app_id' | 'env' | 'key_id'>, fence: LeaseFence): Promise<boolean> {
		const lease = this.lease(row.app_id, row.env, fence)
		const results = await this.d1.batch([
			lease.lock,
			this.d1
				.prepare(`DELETE FROM app_env_membership_keys WHERE app_id = ? AND env = ? AND key_id = ? AND ${lease.exists} RETURNING key_id`)
				.bind(row.app_id, row.env, row.key_id, ...lease.binds),
		])
		return (results[1]?.results.length ?? 0) > 0
	}

	/** Whether the record names the vault row `ref`: one it does not is a copy a failed delete or a crashed issuance left. */
	async referencesVaultRow(ref: string): Promise<boolean> {
		return (await this.d1.prepare('SELECT 1 AS found FROM app_env_membership_keys WHERE value_ref = ? LIMIT 1').bind(ref).first()) !== null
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
}
