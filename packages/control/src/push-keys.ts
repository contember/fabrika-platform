// The Web Push (VAPID) keys of an application environment (ADR-0088 §9). A deploy of a contract that declares
// `notifications: true` reconciles them from the APPROVED snapshot and hands them to the provider as `FABRIKA_PUSH_KEYS`:
// the current key first, then each retired key the sender still signs older subscriptions with, for 30 days after its
// retirement (on that timer alone: the subscriptions live in the application's database, which Control does not read).
// The private key is sealed in the vault and never logged or returned over the API; the public key is no secret.
// Rotation is not built yet: the column is there for it, and nothing retires a key today.

import { appEnvironmentId, type ContractArtifact } from '@fabrika/auth-core'
import type { PushKeyRepository, PushKeyRow } from './db'
import type { Vault, VaultSecretPurpose } from './vault'

/** How long a retired key stays handed, so the sender keeps signing the subscriptions made with it. */
export const PUSH_KEY_RETENTION_SECONDS = 30 * 86_400
/** 8 random bytes, base64url: an 11-character key id. */
const KEY_ID_BYTES = 8

export interface PushKeysPort {
	/**
	 * The value of `FABRIKA_PUSH_KEYS` for `artifact`: the current key, generated the first time, then each retired key
	 * still handed; `null` for a contract without notifications, whose keys are kept for when it notifies again.
	 */
	reconcile(appId: string, env: string, artifact: ContractArtifact | null): Promise<string | null>
}

/** The `{ scope, label }` a push key is sealed under: the only record of which environment owns its vault row. */
export function pushKeyPurpose(appId: string, env: string, keyId: string): VaultSecretPurpose {
	return { scope: 'platform', label: `platform:push-key:${appEnvironmentId(appId, env)}:${keyId}` }
}

/** Whether the approved contract notifies, and so needs the keys. */
export function declaresNotifications(artifact: ContractArtifact | null): boolean {
	return artifact?.notifications === true
}

/** A new P-256 pair as `@fabrika/app` reads it: the uncompressed public point and the private scalar, unpadded base64url. */
export async function generatePushKeyPair(): Promise<{ readonly publicKey: string; readonly privateKey: string }> {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
	const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
	const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
	if (jwk.d === undefined) {
		throw new Error('the generated P-256 key exported no private scalar')
	}
	return { publicKey: Buffer.from(publicKey).toString('base64url'), privateKey: jwk.d }
}

function randomText(bytes: number): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')
}

/** Whether a key is still handed at `now`: the current one, or a retired one within its retention. */
function handed(row: PushKeyRow, now: number): boolean {
	return row.retired_at === null || row.retired_at + PUSH_KEY_RETENTION_SECONDS > now
}

export class VaultPushKeys implements PushKeysPort {
	constructor(
		private readonly records: Pick<PushKeyRepository, 'list' | 'insert' | 'delete'>,
		private readonly vault: () => Promise<Vault>,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
		private readonly generate: typeof generatePushKeyPair = generatePushKeyPair,
	) {}

	async reconcile(appId: string, env: string, artifact: ContractArtifact | null): Promise<string | null> {
		if (!declaresNotifications(artifact)) {
			return null
		}
		const vault = await this.vault()
		const now = this.now()
		let rows = await this.records.list(appId, env)
		for (const row of rows.filter((candidate) => !handed(candidate, now))) {
			await this.records.delete(appId, env, row.key_id)
			await vault.delete(row.value_ref)
		}
		rows = rows.filter((row) => handed(row, now))
		if (!rows.some((row) => row.retired_at === null)) {
			rows = [await this.#create(vault, appId, env, now), ...rows]
		}
		const ordered = [...rows.filter((row) => row.retired_at === null), ...rows.filter((row) => row.retired_at !== null)]
		const entries: string[] = []
		for (const row of ordered) {
			entries.push(`${row.public_key}:${await vault.getSecretForPurpose(row.value_ref, pushKeyPurpose(appId, env, row.key_id))}`)
		}
		return entries.join(',')
	}

	async #create(vault: Vault, appId: string, env: string, now: number): Promise<PushKeyRow> {
		const { publicKey, privateKey } = await this.generate()
		const keyId = randomText(KEY_ID_BYTES)
		const purpose = pushKeyPurpose(appId, env, keyId)
		const ref = await vault.putSecret(purpose.scope, purpose.label, privateKey)
		const row: PushKeyRow = { app_id: appId, env, key_id: keyId, value_ref: ref, public_key: publicKey, created_at: now, retired_at: null }
		try {
			await this.records.insert(row)
		} catch (error) {
			await vault.delete(ref)
			throw error
		}
		return row
	}
}
