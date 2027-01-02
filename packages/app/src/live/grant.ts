// What a page may hear about (ADR-0105): a grant the application signs for one answer of one query, and the topics in
// it as the hub sees them. Both are HMACs under the environment's `FABRIKA_LIVE_KEYS`, so the hub needs no database to
// check a grant, and neither the hub nor the page learns the name of a table or an id. A grant is signed under the
// contract it was decided by as well: under another one the same person may read less.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod/v4'
import { unpackTopics } from './protocol'

/** One answer's reach: whose it was, what it read, when it started reading, and until when it may be told of changes. */
export interface LiveGrant {
	readonly principal: string
	readonly external: boolean
	/** Epoch milliseconds: before the query's first read, so a change committed since is one the answer may lack. */
	readonly startedAt: number
	/** Epoch milliseconds: the end of the first permission the answer relied on. */
	readonly until: number
	readonly topics: readonly string[]
}

/** What lets a page into one room (ADR-0112): who, where, since when they were being decided, and until when they may stay. */
export interface RoomGrant {
	readonly principal: string
	readonly external: boolean
	/** Epoch milliseconds: before the check of the person's access began. */
	readonly startedAt: number
	/** Epoch milliseconds: the end of the grant, or of the first permission it relies on. */
	readonly until: number
	/** The room's id. */
	readonly room: string
	/** The room of the contract; `null` for who is online. */
	readonly name: string | null
}

const roomGrantSchema = z.object({
	principal: z.string(),
	external: z.boolean(),
	startedAt: z.number(),
	until: z.number(),
	room: z.string(),
	name: z.string().nullable(),
	/** The digest of the contract it was decided by, as `LiveKeys.sign` has it. */
	contract: z.string(),
})

/** 32 random bytes, base64url without padding. */
const KEY = /^[A-Za-z0-9_-]{43}$/
const TOPIC_BYTES = 8
const NONCE_BYTES = 12
const TAG_BYTES = 16

const payloadSchema = z.object({ p: z.string(), x: z.boolean(), s: z.number(), u: z.number(), t: z.string() })

/**
 * The keys of `FABRIKA_LIVE_KEYS`, joined by `,`: the current one first, then each retired one that grants still in use
 * were signed with. `null` with a problem for a value that is not such a list. `contract` is the digest of the deployed one
 * (`FABRIKA_CONTRACT_DIGEST`), which the application and its hub are both told.
 */
export function readLiveKeys(value: string | undefined, contract: string | undefined, problems: string[]): LiveKeys | null {
	const keys = value === undefined || value.trim() === '' ? [] : value.trim().split(',')
	if (keys.length === 0) return null
	if (!keys.every((key) => KEY.test(key)) || new Set(keys).size !== keys.length) {
		problems.push('FABRIKA_LIVE_KEYS is not a list of 32-byte base64url keys, each key once')
		return null
	}
	return new LiveKeys(keys.map((key) => Buffer.from(key, 'base64url')), contract?.trim() ?? '')
}

export class LiveKeys {
	readonly #keys: readonly Buffer[]
	readonly #contract: string

	constructor(keys: readonly Buffer[], contract: string) {
		this.#keys = keys
		this.#contract = contract
	}

	/** `names` as a grant signed now carries them. */
	topics(names: Iterable<string>): string[] {
		return fingerprints(this.#current(), names)
	}

	/** `names` as any grant still in use may carry them: what a change is published under. */
	published(names: Iterable<string>): string[] {
		const all = [...names]
		return this.#keys.flatMap((key) => fingerprints(key, all))
	}

	sign(grant: LiveGrant): string {
		const body = Buffer.from(JSON.stringify({
			p: grant.principal,
			x: grant.external,
			s: grant.startedAt,
			u: grant.until,
			t: grant.topics.join(''),
		})).toString('base64url')
		return `${body}.${signature(this.#current(), this.#contract, body).toString('base64url')}`
	}

	/**
	 * The grant, or `null` for anything this environment did not sign under this contract: a deploy may take away what the
	 * answer was decided by, and says of no person that it did. Who may use it, and until when, is the hub's.
	 */
	read(text: string): LiveGrant | null {
		const [body, signed, ...rest] = text.split('.')
		if (body === undefined || signed === undefined || rest.length > 0) return null
		const presented = Buffer.from(signed, 'base64url')
		const genuine = this.#keys.some((key) => {
			const expected = signature(key, this.#contract, body)
			return presented.length === expected.length && timingSafeEqual(presented, expected)
		})
		if (!genuine) return null
		// Signed here, so a payload of another shape is another release's.
		const payload = payloadSchema.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString()))
		if (!payload.success) return null
		const { p: principal, x: external, s: startedAt, u: until, t: packed } = payload.data
		return { principal, external, startedAt, until, topics: unpackTopics(packed) }
	}

	/**
	 * `text` for the environment's other processes over a medium others can read and write: sealed under every key, because
	 * during a rotation the two sides of a deploy share one of them only.
	 */
	seal(text: string): string {
		return this.#keys.map((key) => encrypted(key, 'line', text)).join('.')
	}

	/** What another process of this environment sealed, or `null` for anything else. */
	unseal(sealed: string): string | null {
		return this.#decrypted('line', sealed.split('.'))
	}

	/** A grant of a room, which the page can neither read nor use for anything else. */
	admit(grant: RoomGrant): string {
		return encrypted(this.#current(), 'room', JSON.stringify({ ...grant, contract: this.#contract }))
	}

	/** The grant of a room in `text`, or `null` for anything this environment did not grant under this contract. */
	admitted(text: string): RoomGrant | null {
		const opened = this.#decrypted('room', [text])
		const grant = opened === null ? null : roomGrantSchema.safeParse(JSON.parse(opened))
		if (grant?.success !== true || grant.data.contract !== this.#contract) return null
		const { contract: _contract, ...admitted } = grant.data
		return admitted
	}

	/** `text` for a page to bring back. It looks different each time, so a page cannot tell whether two of them say the same. */
	hide(text: string): string {
		return encrypted(this.#current(), 'page', text)
	}

	/** What was hidden, or `null` for anything this environment did not hide. */
	reveal(hidden: string): string | null {
		return this.#decrypted('page', [hidden])
	}

	#decrypted(purpose: Purpose, parts: readonly string[]): string | null {
		for (const part of parts) {
			const bytes = Buffer.from(part, 'base64url')
			if (bytes.length < NONCE_BYTES + TAG_BYTES) continue
			for (const key of this.#keys) {
				const cipher = createDecipheriv('aes-256-gcm', sealKey(key, purpose), bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
				cipher.setAuthTag(bytes.subarray(-TAG_BYTES))
				try {
					return Buffer.concat([cipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)), cipher.final()]).toString()
				} catch {
					// Sealed under another key, or by nobody of ours.
				}
			}
		}
		return null
	}

	#current(): Buffer {
		const current = this.#keys[0]
		if (current === undefined) throw new Error('no live key')
		return current
	}
}

function fingerprints(key: Buffer, names: Iterable<string>): string[] {
	return [...names].map((name) => createHmac('sha256', key).update(`topic\0${name}`).digest().subarray(0, TOPIC_BYTES).toString('base64url'))
}

/** What a sealed text is for: what was sealed for one is nothing to another. */
type Purpose = 'line' | 'page' | 'room'

const sealKey = (key: Buffer, purpose: Purpose): Buffer => createHmac('sha256', key).update(purpose).digest()

function encrypted(key: Buffer, purpose: Purpose, text: string): string {
	const nonce = randomBytes(NONCE_BYTES)
	const cipher = createCipheriv('aes-256-gcm', sealKey(key, purpose), nonce)
	return Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

function signature(key: Buffer, contract: string, body: string): Buffer {
	return createHmac('sha256', key).update(`grant\0${contract}\0${body}`).digest()
}
