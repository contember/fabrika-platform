// IAM's one value it must read back and so cannot hash: a TOTP secret. Sealed with Control's vault construction
// (`packages/control/src/vault.ts`): AES-256-GCM under a fresh data key per value, that data key wrapped by the
// installation's `FABRIKA_IAM_DATA_KEY`. Unlike the vault, both layers carry associated data naming the value's owner,
// so a writer of IAM's database who moves a sealed value into another row moves nothing that opens there.
//
// `FABRIKA_IAM_DATA_KEY` is a comma-separated list: the first key seals, every key opens. A sealed value names the key
// that wraps it (`keyId`, a fingerprint of the key), so a rotation lists the new key first and the old one after it
// until every value is re-wrapped (`DataKeyring.rewrap`), then drops the old one.

const ALG = 'AES-GCM'
/** GCM's standard nonce, fresh per encryption. */
const IV_BYTES = 12
/** AES-256: the installation's key and each data key. */
export const DATA_KEY_BYTES = 32
/** Hex characters of a key's fingerprint: 64 bits, which name a key among a handful and reveal nothing of it. */
const KEY_ID_LENGTH = 16
const GENERATE = 'generate one with: head -c 32 /dev/urandom | base64'

/**
 * The sealed pieces as stored: all base64, never a plaintext value or data key. `keyId` names the installation key that
 * wraps the data key; null on a value sealed before key ids were stored, which any configured key may open.
 */
export interface SealedValue {
	readonly ciphertext: string
	readonly valueIv: string
	readonly wrappedDek: string
	readonly dekIv: string
	readonly keyId: string | null
}

interface DataKey {
	readonly id: string
	readonly bytes: Uint8Array<ArrayBuffer>
}

/** A value opened, and whether the key that opened it is a previous one, so the caller re-wraps it. */
export interface OpenedValue {
	readonly value: Uint8Array<ArrayBuffer>
	readonly stale: boolean
}

/** The configured keys of `FABRIKA_IAM_DATA_KEY`: the first seals, every one opens. */
export class DataKeyring {
	private identified: Promise<readonly DataKey[]> | null = null

	constructor(private readonly raw: readonly Uint8Array<ArrayBuffer>[]) {
		if (raw.length === 0) throw new Error('a data keyring holds at least one key')
	}

	/** How many keys are configured; more than one while a rotation is in progress. */
	get size(): number {
		return this.raw.length
	}

	/** The id of the key that seals. */
	async activeId(): Promise<string> {
		return (await this.active()).id
	}

	/** Seal `value` for `owner` (the associated data of both layers) under the first key. */
	async seal(owner: string, value: Uint8Array<ArrayBuffer>): Promise<SealedValue> {
		const key = await this.active()
		const additionalData = utf8(owner)
		const dek = await crypto.subtle.generateKey({ name: ALG, length: 256 }, true, ['encrypt', 'decrypt'])
		const valueIv = randomIv()
		const ciphertext = await crypto.subtle.encrypt({ name: ALG, iv: valueIv, additionalData }, dek, value)
		const wrapped = await wrapDek(key, owner, copy(await crypto.subtle.exportKey('raw', dek)))
		return { ciphertext: toBase64(ciphertext), valueIv: toBase64(valueIv), ...wrapped }
	}

	/**
	 * Open a value sealed for `owner`. The key its `keyId` names is tried first, then every other configured key, so a
	 * value whose id names no configured key, or none at all, still opens under the key that wraps it. Another owner,
	 * a tampered piece or no configured key that opens it throws.
	 */
	async open(owner: string, sealed: SealedValue): Promise<OpenedValue> {
		const { key, dek } = await this.unwrap(owner, sealed)
		const additionalData = utf8(owner)
		const dekKey = await crypto.subtle.importKey('raw', dek, { name: ALG }, false, ['decrypt'])
		const value = await crypto.subtle.decrypt({ name: ALG, iv: fromBase64(sealed.valueIv), additionalData }, dekKey, fromBase64(sealed.ciphertext))
		return { value: copy(value), stale: await this.isStale(sealed, key) }
	}

	/**
	 * The same value wrapped by the first key, or null when it already is. Only the data key is unwrapped and wrapped
	 * again: the ciphertext and its IV stay, so the secret itself never leaves memory unencrypted. Throws as `open`.
	 */
	async rewrap(owner: string, sealed: SealedValue): Promise<SealedValue | null> {
		const { key, dek } = await this.unwrap(owner, sealed)
		if (!await this.isStale(sealed, key)) return null
		return { ciphertext: sealed.ciphertext, valueIv: sealed.valueIv, ...await wrapDek(await this.active(), owner, dek) }
	}

	private async isStale(sealed: SealedValue, key: DataKey): Promise<boolean> {
		return key.id !== await this.activeId() || sealed.keyId !== key.id
	}

	private async unwrap(owner: string, sealed: SealedValue): Promise<{ key: DataKey; dek: Uint8Array<ArrayBuffer> }> {
		const keys = await this.keys()
		const named = keys.filter((key) => key.id === sealed.keyId)
		const additionalData = utf8(owner)
		for (const key of [...named, ...keys.filter((key) => key.id !== sealed.keyId)]) {
			const kek = await crypto.subtle.importKey('raw', key.bytes, { name: ALG }, false, ['decrypt'])
			try {
				const dek = await crypto.subtle.decrypt({ name: ALG, iv: fromBase64(sealed.dekIv), additionalData }, kek, fromBase64(sealed.wrappedDek))
				return { key, dek: copy(dek) }
			} catch {
				// GCM authenticates: a key that does not wrap this value fails here, and the next one is tried.
			}
		}
		throw new Error('no configured FABRIKA_IAM_DATA_KEY opens this value')
	}

	private async active(): Promise<DataKey> {
		const [first] = await this.keys()
		if (first === undefined) throw new Error('a data keyring holds at least one key')
		return first
	}

	private keys(): Promise<readonly DataKey[]> {
		this.identified ??= Promise.all(this.raw.map(async (bytes) => ({ id: await dataKeyId(bytes), bytes })))
		return this.identified
	}
}

/** A key's id: a fingerprint under a fixed label, so it names the key without revealing it. */
export async function dataKeyId(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const label = utf8('fabrika-iam-data-key:')
	const input = new Uint8Array(new ArrayBuffer(label.length + bytes.length))
	input.set(label)
	input.set(bytes, label.length)
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
	return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, KEY_ID_LENGTH)
}

/**
 * Parse `FABRIKA_IAM_DATA_KEY` once at boot: base64 of 32 random bytes, or a comma-separated list of such keys, the one
 * that seals first. Unset or empty is null: nothing can be sealed, so TOTP enrolment is unavailable. Anything else that
 * is not a list of distinct 32-byte keys fails the boot; a short key would be a weak key nobody notices.
 */
export function parseDataKeys(raw: string | undefined): DataKeyring | null {
	if (raw === undefined || raw.trim() === '') return null
	const keys = raw.split(',').map((entry, index) => parseOneKey(entry.trim(), index))
	const distinct = new Set(keys.map((key) => toBase64(key)))
	if (distinct.size !== keys.length) throw new Error('FABRIKA_IAM_DATA_KEY lists the same key twice')
	return new DataKeyring(keys)
}

function parseOneKey(entry: string, index: number): Uint8Array<ArrayBuffer> {
	const which = index === 0 ? 'FABRIKA_IAM_DATA_KEY' : `FABRIKA_IAM_DATA_KEY entry ${index + 1}`
	if (entry === '') throw new Error(`${which} is empty — list keys as new,old with no empty entry`)
	let decoded: Uint8Array<ArrayBuffer>
	try {
		decoded = fromBase64(entry)
	} catch {
		throw new Error(`${which} is not base64 — ${GENERATE}`)
	}
	if (decoded.length !== DATA_KEY_BYTES) throw new Error(`${which} must be ${DATA_KEY_BYTES} bytes — ${GENERATE}`)
	return decoded
}

async function wrapDek(key: DataKey, owner: string, dek: Uint8Array<ArrayBuffer>): Promise<Pick<SealedValue, 'wrappedDek' | 'dekIv' | 'keyId'>> {
	const kek = await crypto.subtle.importKey('raw', key.bytes, { name: ALG }, false, ['encrypt'])
	const dekIv = randomIv()
	const wrappedDek = await crypto.subtle.encrypt({ name: ALG, iv: dekIv, additionalData: utf8(owner) }, kek, dek)
	return { wrappedDek: toBase64(wrappedDek), dekIv: toBase64(dekIv), keyId: key.id }
}

function randomIv(): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_BYTES)))
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
	return copy(new TextEncoder().encode(text))
}

/** A copy backed by a fresh `ArrayBuffer`, which WebCrypto's `BufferSource` requires. */
function copy(view: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
	const source = view instanceof ArrayBuffer ? new Uint8Array(view) : view
	const out = new Uint8Array(new ArrayBuffer(source.byteLength))
	out.set(source)
	return out
}

function toBase64(view: Uint8Array | ArrayBuffer): string {
	let binary = ''
	for (const byte of view instanceof ArrayBuffer ? new Uint8Array(view) : view) binary += String.fromCharCode(byte)
	return btoa(binary)
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value)
	const out = new Uint8Array(new ArrayBuffer(binary.length))
	for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index)
	return out
}
