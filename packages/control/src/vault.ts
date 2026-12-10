// The encrypted secret VAULT (M4) — at-rest envelope encryption for per-app, per-env, and
// control-owned platform secret values, backed by the `vault` table.
//
// THREAT MODEL: D1 at rest (or a leaked DB dump) must not reveal any secret value. The control-plane
// Worker decrypts in memory only at deploy time, passes the plaintext to the selected provider, and
// never logs it. The vault does NOT defend against a fully compromised Worker runtime (which holds the
// master key) — that is out of scope, the same trust boundary as Workers Secrets themselves.
//
// CRYPTO (WebCrypto, AES-256-GCM, envelope):
//   * MASTER KEY (KEK): 32 raw bytes, loaded from the Worker secret `FABRIKA_CONTROL_VAULT_KEY` (base64). It
//     NEVER leaves the Worker and is NEVER written to D1. Provisioned out-of-band (see FABRIKA_CONTROL_VAULT_KEY
//     note below). One KEK protects the whole vault.
//   * DATA KEY (DEK): a fresh random 256-bit key per stored value. The DEK encrypts the value
//     (AES-256-GCM, random 96-bit IV). The DEK is then WRAPPED by the KEK (AES-256-GCM, its own random
//     96-bit IV). D1 stores {ciphertext, value_iv, wrapped_dek, dek_iv} — never a plaintext DEK or
//     value.
//   * AUTHENTICATION: GCM is authenticated, so any tamper with the ciphertext, IV, or wrapped DEK — or
//     decrypting with the wrong key — fails with an OperationError on decrypt (never silent garbage).
//   * ROTATION: `rotate(ref, value)` re-encrypts a single value (new DEK + IVs). `reencryptAll(newKek)`
//     rotates the MASTER key by unwrapping each DEK with the old KEK and re-wrapping with the new one —
//     the value ciphertext is untouched. It opens each value in memory to tell which key seals it; no value leaves it.
//
// FABRIKA_CONTROL_VAULT_KEY provisioning (real CF): generate 32 random bytes, base64 them, and set the Worker
// secret once per environment:
//   `head -c 32 /dev/urandom | base64 | wrangler secret put FABRIKA_CONTROL_VAULT_KEY`
// Locally it goes in `.dev.vars`. Rotating it is `src/bun/rotate-vault-key.ts`, on Postgres with Control stopped, on D1 over the HTTP API
// (docs/reference/key-rotation.md). Losing it makes every vault value unrecoverable (by design).

import { type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'

export type SecretScope = 'app' | 'app-env' | 'platform'

/** A `vault:` ref names no row: the value was deleted, or never existed. */
export class VaultSecretNotFoundError extends Error {
	constructor() {
		super('unresolvable vault ref: no such secret')
		this.name = 'VaultSecretNotFoundError'
	}
}

export interface VaultSecretPurpose {
	scope: SecretScope
	label: string
}

const ALG = 'AES-GCM'
/** GCM standard nonce length: 96 bits. A fresh random IV per encryption (value + DEK wrap). */
const IV_BYTES = 12
/** AES-256: a 32-byte key (master KEK and per-value DEK alike). */
const KEY_BYTES = 32

/** A vault row as stored in D1 (snake_case, matching migrations/0001_init.sql). */
export interface VaultRow {
	id: string
	scope: SecretScope
	label: string | null
	ciphertext: string
	value_iv: string
	wrapped_dek: string
	dek_iv: string
	created_at: number
	rotated_at: number | null
}

/** The database surface the vault needs — a `SqlDatabase` (so a real `D1Database`) satisfies it. */
export type VaultD1 = Pick<SqlDatabase, 'prepare' | 'batch'>

/** Rows the vault's key cannot open: tampered, or sealed under another master key. Ids only, never material. */
export class VaultUnreadableRowsError extends Error {
	constructor(readonly ids: readonly string[]) {
		super(`${ids.length} vault row(s) open with neither master key: ${ids.join(', ')}`)
		this.name = 'VaultUnreadableRowsError'
	}
}

/** Which master key opens each vault row, by opening its value. */
export interface VaultKeyCensus {
	readonly rows: number
	readonly openWithCurrent: number
	readonly openWithNew: number
	/** Ids of the rows neither key opens. */
	readonly unreadable: readonly string[]
}

// ── byte/base64 helpers (no Buffer; Worker + Bun both have atob/btoa) ──────────
//
// WebCrypto's `BufferSource` wants an ArrayBuffer-backed view; `TextEncoder().encode` and friends are
// typed `Uint8Array<ArrayBufferLike>` under the workers-types lib. Every helper here returns
// `Uint8Array<ArrayBuffer>` (copied into a fresh ArrayBuffer) so crypto calls type-check without a cast
// — same convention as src/github/triggers/push-event.ts.

/** Copy any byte view into a fresh ArrayBuffer-backed `Uint8Array` (satisfies WebCrypto's BufferSource). */
function bytes(view: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
	const src = view instanceof ArrayBuffer ? new Uint8Array(view) : view
	const buffer = new ArrayBuffer(src.byteLength)
	const out = new Uint8Array(buffer)
	out.set(src)
	return out
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
	return bytes(new TextEncoder().encode(text))
}

function toBase64(view: Uint8Array | ArrayBuffer): string {
	const arr = view instanceof ArrayBuffer ? new Uint8Array(view) : view
	let binary = ''
	for (const b of arr) {
		binary += String.fromCharCode(b)
	}
	return btoa(binary)
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(b64)
	const out = new Uint8Array(new ArrayBuffer(binary.length))
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i)
	}
	return out
}

/**
 * Import the base64 master key (`FABRIKA_CONTROL_VAULT_KEY`) as a non-extractable AES-GCM CryptoKey used ONLY to
 * wrap/unwrap data keys. Validates the length so a misconfigured key fails loudly (not as a silent
 * weak key). The raw bytes are never logged.
 */
export async function importMasterKey(base64Key: string): Promise<CryptoKey> {
	const raw = fromBase64(base64Key)
	if (raw.length !== KEY_BYTES) {
		throw new Error(`FABRIKA_CONTROL_VAULT_KEY must be ${KEY_BYTES} bytes (got ${raw.length}) — generate with: head -c 32 /dev/urandom | base64`)
	}
	return crypto.subtle.importKey('raw', raw, { name: ALG }, false, ['encrypt', 'decrypt'])
}

/** A freshly generated, extractable per-value data key (so it can be wrapped by the KEK). */
async function generateDataKey(): Promise<CryptoKey> {
	return crypto.subtle.generateKey({ name: ALG, length: 256 }, true, ['encrypt', 'decrypt'])
}

function randomIv(): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_BYTES)))
}

/** The envelope ciphertext pieces produced for one value. All base64, all safe to store in D1. */
interface Envelope {
	ciphertext: string
	valueIv: string
	wrappedDek: string
	dekIv: string
}

/** Ciphertext prepared for an atomic transaction with another control-plane state change. */
export interface PreparedVaultSecret {
	id: string
	ref: string
	scope: SecretScope
	label: string
	ciphertext: string
	valueIv: string
	wrappedDek: string
	dekIv: string
}

/**
 * Envelope-encrypt a plaintext value under the master key: generate a DEK, AES-GCM the value with it,
 * then AES-GCM-wrap the DEK's raw bytes with the KEK. Returns only ciphertext + IVs (no plaintext).
 */
async function seal(masterKey: CryptoKey, plaintext: string): Promise<Envelope> {
	const dek = await generateDataKey()
	const valueIv = randomIv()
	const ciphertext = await crypto.subtle.encrypt({ name: ALG, iv: valueIv }, dek, utf8(plaintext))

	// Wrap the DEK's raw bytes with the master key. (We use encrypt over exported raw rather than
	// `wrapKey` so the wire format is plain GCM ciphertext, symmetric with the value path.)
	const dekRaw = await crypto.subtle.exportKey('raw', dek)
	const dekIv = randomIv()
	const wrappedDek = await crypto.subtle.encrypt({ name: ALG, iv: dekIv }, masterKey, bytes(dekRaw))

	return {
		ciphertext: toBase64(ciphertext),
		valueIv: toBase64(valueIv),
		wrappedDek: toBase64(wrappedDek),
		dekIv: toBase64(dekIv),
	}
}

/**
 * Reverse `seal`: unwrap the DEK with the master key, then decrypt the value with the DEK. Any tamper
 * (ciphertext, IV, wrapped DEK) or a wrong master key throws on the relevant GCM auth check.
 */
async function open(masterKey: CryptoKey, env: Envelope): Promise<string> {
	const dekRaw = await crypto.subtle.decrypt({ name: ALG, iv: fromBase64(env.dekIv) }, masterKey, fromBase64(env.wrappedDek))
	const dek = await crypto.subtle.importKey('raw', bytes(dekRaw), { name: ALG }, false, ['decrypt'])
	const plaintext = await crypto.subtle.decrypt({ name: ALG, iv: fromBase64(env.valueIv) }, dek, fromBase64(env.ciphertext))
	return new TextDecoder().decode(plaintext)
}

/** Whether `masterKey` opens the row's value. The plaintext is discarded, never returned or logged. */
async function opensWith(masterKey: CryptoKey, row: VaultRow): Promise<boolean> {
	try {
		await open(masterKey, { ciphertext: row.ciphertext, valueIv: row.value_iv, wrappedDek: row.wrapped_dek, dekIv: row.dek_iv })
		return true
	} catch {
		return false
	}
}

/** Unwrap a DEK, then re-wrap it under a NEW master key (used by reencryptAll). No value plaintext seen. */
async function rewrapDek(
	oldKey: CryptoKey,
	newKey: CryptoKey,
	env: Pick<Envelope, 'wrappedDek' | 'dekIv'>,
): Promise<{ wrappedDek: string; dekIv: string }> {
	const dekRaw = await crypto.subtle.decrypt({ name: ALG, iv: fromBase64(env.dekIv) }, oldKey, fromBase64(env.wrappedDek))
	const dekIv = randomIv()
	const wrappedDek = await crypto.subtle.encrypt({ name: ALG, iv: dekIv }, newKey, bytes(dekRaw))
	return { wrappedDek: toBase64(wrappedDek), dekIv: toBase64(dekIv) }
}

/** Build the `vault:<id>` ref from a row id (the only place the prefix is minted). */
export function vaultRef(id: string): string {
	return `vault:${id}`
}

/** Parse a `vault:<id>` ref to its id; null when the ref is not a vault ref. */
export function parseVaultRef(ref: string): string | null {
	const prefix = 'vault:'
	return ref.startsWith(prefix) ? ref.slice(prefix.length) : null
}

/**
 * The encrypted secret vault: the backend `vault:<id>` refs resolve against. Holds a master key in
 * memory for the request's lifetime and the D1 handle. Plaintext values are accepted on `putSecret`/
 * `rotate` and returned ONLY by `getSecret`; they are never logged and never persisted in the clear.
 */
export class Vault {
	/**
	 * `now` is injectable so `rotated_at` is deterministic in tests (same approach as `SqlDeployLocks`
	 * and the repository capabilities); it returns unix SECONDS, the unit the `vault` table's timestamps use.
	 */
	constructor(
		private readonly d1: VaultD1,
		private readonly masterKey: CryptoKey,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	/** Construct a Vault from the base64 master key (the `FABRIKA_CONTROL_VAULT_KEY` Worker secret). */
	static async create(d1: VaultD1, base64MasterKey: string, now?: () => number): Promise<Vault> {
		return new Vault(d1, await importMasterKey(base64MasterKey), now)
	}

	/**
	 * Encrypt + store a new secret value. Returns its `vault:<id>` ref (to write onto the
	 * owning state row). `label` is an audit handle only — never the value.
	 */
	async putSecret(scope: SecretScope, label: string, value: string): Promise<string> {
		const prepared = await this.prepareSecret(scope, label, value)
		await this.d1
			.prepare(`INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv) VALUES (?, ?, ?, ?, ?, ?, ?)`)
			.bind(prepared.id, prepared.scope, prepared.label, prepared.ciphertext, prepared.valueIv, prepared.wrappedDek, prepared.dekIv)
			.run()
		return prepared.ref
	}

	/** Encrypt without persisting so a repository can commit the row with its owning checkpoint. */
	async prepareSecret(scope: SecretScope, label: string, value: string): Promise<PreparedVaultSecret> {
		const id = uuidv7()
		const env = await seal(this.masterKey, value)
		return {
			id,
			ref: vaultRef(id),
			scope,
			label,
			ciphertext: env.ciphertext,
			valueIv: env.valueIv,
			wrappedDek: env.wrappedDek,
			dekIv: env.dekIv,
		}
	}

	/** Decrypt + return the plaintext value a `vault:<id>` ref points at. Throws if missing or on tamper. */
	async getSecret(ref: string): Promise<string> {
		const row = await this.loadRow(ref)
		return open(this.masterKey, { ciphertext: row.ciphertext, valueIv: row.value_iv, wrappedDek: row.wrapped_dek, dekIv: row.dek_iv })
	}

	/** Decrypt only when the immutable scope and audit label match the caller's purpose. */
	async getSecretForPurpose(ref: string, purpose: VaultSecretPurpose): Promise<string> {
		const row = await this.loadRow(ref)
		if (row.scope !== purpose.scope || row.label !== purpose.label) {
			throw new Error('vault secret purpose mismatch')
		}
		return open(this.masterKey, { ciphertext: row.ciphertext, valueIv: row.value_iv, wrappedDek: row.wrapped_dek, dekIv: row.dek_iv })
	}

	/**
	 * Which value the ref holds now, without opening it: the value's IV, fresh at every seal and rotation and kept by a
	 * master-key rotation. Null when the ref names no row, or one sealed under another purpose.
	 */
	async sealedVersion(ref: string, purpose: VaultSecretPurpose): Promise<string | null> {
		const row = await this.d1.prepare('SELECT scope, label, value_iv FROM vault WHERE id = ?').bind(this.idOrThrow(ref))
			.first<Pick<VaultRow, 'scope' | 'label' | 'value_iv'>>()
		return row === null || row.scope !== purpose.scope || row.label !== purpose.label ? null : row.value_iv
	}

	/**
	 * The rows sealed under `scope` whose label starts with `labelPrefix`, created at or before `createdBefore` (unix
	 * seconds): their refs and labels, never a value. SQLite's LIKE ignores case, so the prefix is compared again here.
	 */
	async listSealed(
		scope: SecretScope,
		labelPrefix: string,
		createdBefore: number,
	): Promise<{ readonly ref: string; readonly label: string }[]> {
		if (/[%_\\]/.test(labelPrefix)) throw new Error('a label prefix holds no LIKE wildcard')
		const { results } = await this.d1
			.prepare('SELECT id, label FROM vault WHERE scope = ? AND label LIKE ? AND created_at <= ? ORDER BY id')
			.bind(scope, `${labelPrefix}%`, createdBefore)
			.all<{ id: string; label: string }>()
		return results.filter((row) => row.label.startsWith(labelPrefix)).map((row) => ({ ref: vaultRef(row.id), label: row.label }))
	}

	/** Re-encrypt the value at `ref` with a fresh DEK + IVs. Stamps `rotated_at`. Throws if missing. */
	async rotate(ref: string, newValue: string): Promise<void> {
		const id = this.idOrThrow(ref)
		// Confirm the row exists first so a rotate of a missing ref is a clear error, not a silent no-op.
		await this.loadRow(ref)
		const env = await seal(this.masterKey, newValue)
		await this.d1
			.prepare(`UPDATE vault SET ciphertext = ?, value_iv = ?, wrapped_dek = ?, dek_iv = ?, rotated_at = ? WHERE id = ?`)
			.bind(env.ciphertext, env.valueIv, env.wrappedDek, env.dekIv, this.now(), id)
			.run()
	}

	/** Delete the vault row a ref points at. Returns true iff a row was removed. */
	async delete(ref: string): Promise<boolean> {
		const id = this.idOrThrow(ref)
		const result = await this.d1.prepare('DELETE FROM vault WHERE id = ?').bind(id).run()
		return (result.meta.changes ?? 0) > 0
	}

	/**
	 * MASTER-KEY rotation: re-wrap the DEK of every row this vault's key opens under `newBase64MasterKey`, leaving the
	 * value ciphertext untouched. The re-wraps go in ONE `batch` (a transaction on Postgres and on a D1 binding, so an
	 * interrupted run changes nothing), or in batches of `batchSize` where the database limits a batch; each re-wrap is
	 * guarded on the DEK it read, so neither a stopped run nor a concurrent write loses a value. A row the new key already
	 * opens is skipped, so a re-run finishes what a write under the old key or a stopped run left behind; a row neither
	 * key opens refuses the run before any write. Returns the number of rows it sent a re-wrap for. Opens each value in
	 * memory only to tell which key seals it; never returns or logs one.
	 */
	async reencryptAll(newBase64MasterKey: string, options: { readonly batchSize?: number } = {}): Promise<number> {
		const batchSize = options.batchSize
		if (batchSize !== undefined && (!Number.isInteger(batchSize) || batchSize < 1)) throw new Error('batchSize is a positive integer')
		const newKey = await importMasterKey(newBase64MasterKey)
		const { results } = await this.d1.prepare('SELECT * FROM vault').all<VaultRow>()
		const updates: SqlStatement[] = []
		const unreadable: string[] = []
		for (const row of results) {
			if (await opensWith(newKey, row)) continue
			if (!(await opensWith(this.masterKey, row))) {
				unreadable.push(row.id)
				continue
			}
			const rewrapped = await rewrapDek(this.masterKey, newKey, { wrappedDek: row.wrapped_dek, dekIv: row.dek_iv })
			// Guarded on the DEK it read: a concurrent `rotate` keeps its new value instead of getting a DEK that cannot open it.
			updates.push(rewrapStatement(this.d1, rewrapped.wrappedDek, rewrapped.dekIv, this.now(), row.id, row.wrapped_dek, row.dek_iv))
		}
		if (unreadable.length > 0) throw new VaultUnreadableRowsError(unreadable)
		const size = batchSize ?? updates.length
		for (let start = 0; start < updates.length; start += size) {
			await this.d1.batch(updates.slice(start, start + size))
		}
		return updates.length
	}

	private idOrThrow(ref: string): string {
		const id = parseVaultRef(ref)
		if (id === null) {
			throw new Error('not a vault ref')
		}
		return id
	}

	private async loadRow(ref: string): Promise<VaultRow> {
		const id = this.idOrThrow(ref)
		const row = await this.d1.prepare('SELECT * FROM vault WHERE id = ?').bind(id).first<VaultRow>()
		if (row === null) {
			// Name only that the ref is unknown — never echo decrypted material.
			throw new VaultSecretNotFoundError()
		}
		return row
	}
}

function rewrapStatement(
	d1: VaultD1,
	wrappedDek: string,
	dekIv: string,
	rotatedAt: number,
	id: string,
	readWrappedDek: string,
	readDekIv: string,
): SqlStatement {
	return d1
		.prepare('UPDATE vault SET wrapped_dek = ?, dek_iv = ?, rotated_at = ? WHERE id = ? AND wrapped_dek = ? AND dek_iv = ?')
		.bind(wrappedDek, dekIv, rotatedAt, id, readWrappedDek, readDekIv)
}

/**
 * One batch of `statements` re-wraps exactly as `reencryptAll` sends them, each naming the id `''`, which no row has
 * (ids are UUIDv7): it proves the database and its credential take the run's batch, every column it writes included,
 * and writes nothing.
 */
export async function probeRewrapBatch(d1: VaultD1, statements: number): Promise<void> {
	if (!Number.isInteger(statements) || statements < 1) throw new Error('a probe sends at least one statement')
	// Values the size of a real re-wrap's: a 32-byte DEK wrapped with its GCM tag, and a 96-bit IV, both base64.
	const wrappedDek = 'A'.repeat(64)
	const dekIv = 'A'.repeat(16)
	const now = Math.floor(Date.now() / 1000)
	await d1.batch(Array.from({ length: statements }, () => rewrapStatement(d1, wrappedDek, dekIv, now, '', wrappedDek, dekIv)))
}

/** Open every vault row with both master keys and count which one does. Reads only; keeps no plaintext. */
export async function vaultKeyCensus(d1: VaultD1, currentBase64MasterKey: string, newBase64MasterKey: string): Promise<VaultKeyCensus> {
	const current = await importMasterKey(currentBase64MasterKey)
	const next = await importMasterKey(newBase64MasterKey)
	const { results } = await d1.prepare('SELECT * FROM vault').all<VaultRow>()
	let openWithCurrent = 0
	let openWithNew = 0
	const unreadable: string[] = []
	for (const row of results) {
		const byCurrent = await opensWith(current, row)
		const byNew = await opensWith(next, row)
		if (byCurrent) openWithCurrent++
		if (byNew) openWithNew++
		if (!byCurrent && !byNew) unreadable.push(row.id)
	}
	return { rows: results.length, openWithCurrent, openWithNew, unreadable }
}
