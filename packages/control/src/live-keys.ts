// The keys of an application environment's live connections (ADR-0105). A deploy of a contract that declares
// `realtime: true`, to a provider that runs a hub, reconciles them from the APPROVED snapshot and hands them to the
// provider as `FABRIKA_LIVE_KEYS`: the current key first, then each retired key until every grant it signed has ended.
// Each key is sealed in the vault; none is ever logged or returned over the API.
// Rotation is not built yet: the column is there for it, and nothing retires a key today.

import { appEnvironmentId, type ContractArtifact } from '@fabrika/auth-core'
import type { LiveKeyRepository, LiveKeyRow } from './db'
import type { Vault, VaultSecretPurpose } from './vault'

/** How long a retired key stays handed. No grant outlives the person's session, which IAM ends after 30 days at most. */
export const LIVE_KEY_RETENTION_SECONDS = 30 * 86_400
/** 8 random bytes, base64url: an 11-character key id. */
const KEY_ID_BYTES = 8
/** 32 random bytes, base64url: the HMAC-SHA256 key `@fabrika/app` reads. */
const SECRET_BYTES = 32

export interface LiveKeysPort {
	/**
	 * The value of `FABRIKA_LIVE_KEYS` for `artifact`: the current key, generated the first time, then each retired key
	 * still handed; `null` for a contract without live connections, whose keys are kept for when it has them again.
	 */
	reconcile(appId: string, env: string, artifact: ContractArtifact | null): Promise<string | null>
}

/** The `{ scope, label }` a live key is sealed under: the only record of which environment owns its vault row. */
export function liveKeyPurpose(appId: string, env: string, keyId: string): VaultSecretPurpose {
	return { scope: 'platform', label: `platform:live-key:${appEnvironmentId(appId, env)}:${keyId}` }
}

/** Whether the approved contract has live connections, and so needs the keys. */
export function declaresRealtime(artifact: ContractArtifact | null): boolean {
	return artifact?.realtime === true
}

function randomText(bytes: number): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')
}

export class VaultLiveKeys implements LiveKeysPort {
	constructor(
		private readonly records: Pick<LiveKeyRepository, 'list' | 'insert' | 'delete'>,
		private readonly vault: () => Promise<Vault>,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	async reconcile(appId: string, env: string, artifact: ContractArtifact | null): Promise<string | null> {
		if (!declaresRealtime(artifact)) return null
		const vault = await this.vault()
		const now = this.now()
		const current: LiveKeyRow[] = []
		const retired: LiveKeyRow[] = []
		for (const row of await this.records.list(appId, env)) {
			if (row.retired_at === null) current.push(row)
			else if (row.retired_at + LIVE_KEY_RETENTION_SECONDS > now) retired.push(row)
			else {
				await this.records.delete(appId, env, row.key_id)
				await vault.delete(row.value_ref)
			}
		}
		if (current.length === 0) current.push(await this.#create(vault, appId, env, now))
		const keys: string[] = []
		for (const row of [...current, ...retired]) {
			keys.push(await vault.getSecretForPurpose(row.value_ref, liveKeyPurpose(appId, env, row.key_id)))
		}
		return keys.join(',')
	}

	async #create(vault: Vault, appId: string, env: string, now: number): Promise<LiveKeyRow> {
		const keyId = randomText(KEY_ID_BYTES)
		const purpose = liveKeyPurpose(appId, env, keyId)
		const ref = await vault.putSecret(purpose.scope, purpose.label, randomText(SECRET_BYTES))
		const row: LiveKeyRow = { app_id: appId, env, key_id: keyId, value_ref: ref, created_at: now, retired_at: null }
		try {
			await this.records.insert(row)
		} catch (error) {
			await vault.delete(ref)
			throw error
		}
		return row
	}
}
