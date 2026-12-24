// SHA-256 (FIPS 180-4), synchronous. WebCrypto's `digest` is asynchronous, and the digests of a contract are checked
// where nothing may wait: a zod refinement of the proxy manifest and the application's synchronous `boot`.

const ROUND_CONSTANTS = new Uint32Array([
	0x428a2f98,
	0x71374491,
	0xb5c0fbcf,
	0xe9b5dba5,
	0x3956c25b,
	0x59f111f1,
	0x923f82a4,
	0xab1c5ed5,
	0xd807aa98,
	0x12835b01,
	0x243185be,
	0x550c7dc3,
	0x72be5d74,
	0x80deb1fe,
	0x9bdc06a7,
	0xc19bf174,
	0xe49b69c1,
	0xefbe4786,
	0x0fc19dc6,
	0x240ca1cc,
	0x2de92c6f,
	0x4a7484aa,
	0x5cb0a9dc,
	0x76f988da,
	0x983e5152,
	0xa831c66d,
	0xb00327c8,
	0xbf597fc7,
	0xc6e00bf3,
	0xd5a79147,
	0x06ca6351,
	0x14292967,
	0x27b70a85,
	0x2e1b2138,
	0x4d2c6dfc,
	0x53380d13,
	0x650a7354,
	0x766a0abb,
	0x81c2c92e,
	0x92722c85,
	0xa2bfe8a1,
	0xa81a664b,
	0xc24b8b70,
	0xc76c51a3,
	0xd192e819,
	0xd6990624,
	0xf40e3585,
	0x106aa070,
	0x19a4c116,
	0x1e376c08,
	0x2748774c,
	0x34b0bcb5,
	0x391c0cb3,
	0x4ed8aa4a,
	0x5b9cca4f,
	0x682e6ff3,
	0x748f82ee,
	0x78a5636f,
	0x84c87814,
	0x8cc70208,
	0x90befffa,
	0xa4506ceb,
	0xbef9a3f7,
	0xc67178f2,
])

const INITIAL_HASH = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

function rotateRight(value: number, bits: number): number {
	return (value >>> bits) | (value << (32 - bits))
}

/** The SHA-256 of `text`'s UTF-8 bytes, as 64 lower-case hex digits. */
export function sha256Hex(text: string): string {
	return new Sha256().update(text).hex()
}

/**
 * SHA-256 over text fed in pieces, so a digest of a large serialization never needs the whole text in memory. Each
 * piece is whole text: a surrogate pair split across two pieces encodes as two replacement characters.
 */
export class Sha256 {
	readonly #hash = new Uint32Array(INITIAL_HASH)
	readonly #schedule = new Uint32Array(64)
	readonly #block = new Uint8Array(64)
	readonly #blockView = new DataView(this.#block.buffer)
	readonly #encoder = new TextEncoder()
	#filled = 0
	#length = 0

	update(text: string): this {
		const bytes = this.#encoder.encode(text)
		this.#length += bytes.length
		let offset = 0
		while (offset < bytes.length) {
			const taken = Math.min(64 - this.#filled, bytes.length - offset)
			this.#block.set(bytes.subarray(offset, offset + taken), this.#filled)
			this.#filled += taken
			offset += taken
			if (this.#filled === 64) {
				this.#compress()
				this.#filled = 0
			}
		}
		return this
	}

	/** The digest of everything fed so far; the hash takes no piece after it. */
	hex(): string {
		const bitLength = this.#length * 8
		// The message, a 0x80 byte, zero padding and the 64-bit bit length fill whole 64-byte blocks.
		this.#block[this.#filled] = 0x80
		this.#block.fill(0, this.#filled + 1)
		if (this.#filled + 1 > 56) {
			this.#compress()
			this.#block.fill(0)
		}
		this.#blockView.setUint32(56, Math.floor(bitLength / 0x1_0000_0000))
		this.#blockView.setUint32(60, bitLength >>> 0)
		this.#compress()
		return Array.from(this.#hash, (word) => word.toString(16).padStart(8, '0')).join('')
	}

	#compress(): void {
		const hash = this.#hash
		const schedule = this.#schedule
		for (let index = 0; index < 16; index++) {
			schedule[index] = this.#blockView.getUint32(index * 4)
		}
		for (let index = 16; index < 64; index++) {
			const early = schedule[index - 15] ?? 0
			const late = schedule[index - 2] ?? 0
			const sigma0 = rotateRight(early, 7) ^ rotateRight(early, 18) ^ (early >>> 3)
			const sigma1 = rotateRight(late, 17) ^ rotateRight(late, 19) ^ (late >>> 10)
			schedule[index] = (schedule[index - 16] ?? 0) + sigma0 + (schedule[index - 7] ?? 0) + sigma1
		}
		// By index, not by iterator: the iterator took most of a dump's time, which hashes every row.
		let a = hash[0] ?? 0
		let b = hash[1] ?? 0
		let c = hash[2] ?? 0
		let d = hash[3] ?? 0
		let e = hash[4] ?? 0
		let f = hash[5] ?? 0
		let g = hash[6] ?? 0
		let h = hash[7] ?? 0
		for (let index = 0; index < 64; index++) {
			const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
			const choice = (e & f) ^ (~e & g)
			const first = (h + sum1 + choice + (ROUND_CONSTANTS[index] ?? 0) + (schedule[index] ?? 0)) >>> 0
			const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
			const majority = (a & b) ^ (a & c) ^ (b & c)
			const second = (sum0 + majority) >>> 0
			h = g
			g = f
			f = e
			e = (d + first) >>> 0
			d = c
			c = b
			b = a
			a = (first + second) >>> 0
		}
		hash[0] = (hash[0] ?? 0) + a
		hash[1] = (hash[1] ?? 0) + b
		hash[2] = (hash[2] ?? 0) + c
		hash[3] = (hash[3] ?? 0) + d
		hash[4] = (hash[4] ?? 0) + e
		hash[5] = (hash[5] ?? 0) + f
		hash[6] = (hash[6] ?? 0) + g
		hash[7] = (hash[7] ?? 0) + h
	}
}
