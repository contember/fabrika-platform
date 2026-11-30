import type { SqlDatabase } from '@fabrika/platform'

/** One Web Push (VAPID) key pair of an application environment; the private key lives in the vault (`value_ref`). */
export interface PushKeyRow {
	app_id: string
	env: string
	key_id: string
	value_ref: string
	/** The uncompressed P-256 point, unpadded base64url: what the page subscribes with. */
	public_key: string
	created_at: number
	/** When the key stopped being current, unix seconds; `null` for the current key. */
	retired_at: number | null
}

export class PushKeyRepository {
	constructor(private readonly d1: SqlDatabase) {}

	/** Every key of the environment, the newest first. */
	async list(appId: string, env: string): Promise<PushKeyRow[]> {
		const { results } = await this.d1
			.prepare('SELECT * FROM app_env_push_keys WHERE app_id = ? AND env = ? ORDER BY created_at DESC, key_id')
			.bind(appId, env)
			.all<PushKeyRow>()
		return results
	}

	async insert(row: PushKeyRow): Promise<void> {
		await this.d1
			.prepare(
				`INSERT INTO app_env_push_keys (app_id, env, key_id, value_ref, public_key, created_at, retired_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(row.app_id, row.env, row.key_id, row.value_ref, row.public_key, row.created_at, row.retired_at)
			.run()
	}

	async delete(appId: string, env: string, keyId: string): Promise<void> {
		await this.d1.prepare('DELETE FROM app_env_push_keys WHERE app_id = ? AND env = ? AND key_id = ?').bind(appId, env, keyId).run()
	}
}
