import { describe, expect, test } from 'bun:test'
import { tokenKeyAlg } from '../index'

/** A modulus of `bytes` bytes whose first byte is `first`, as a JWK writes it. */
function modulus(bytes: number, first: number): string {
	return Buffer.from([first, ...Array.from({ length: bytes - 1 }, () => 0xff)]).toString('base64url')
}

describe('tokenKeyAlg', () => {
	test('a P-256 key signs ES256 and an RSA key of at least 3072 bits RS256', () => {
		expect(tokenKeyAlg({ kty: 'EC', crv: 'P-256' })).toBe('ES256')
		expect(tokenKeyAlg({ kty: 'EC', crv: 'P-256', alg: 'ES256' })).toBe('ES256')
		for (const n of [modulus(384, 0x80), modulus(385, 0x01), modulus(512, 0xff)]) {
			expect(tokenKeyAlg({ kty: 'RSA', n, e: 'AQAB' })).toBe('RS256')
			expect(tokenKeyAlg({ kty: 'RSA', n, e: 'AQAB', alg: 'RS256' })).toBe('RS256')
		}
	})

	test('an RSA key under 3072 bits has none, however its modulus is written', () => {
		const padded = modulus(512, 0x00)
		for (
			const n of [
				modulus(384, 0x7f),
				modulus(383, 0xff),
				modulus(256, 0xff),
				padded,
				'',
				'A',
				`${modulus(384, 0x80)}=`,
				'+'.repeat(512),
				'!'.repeat(512),
			]
		) {
			expect(tokenKeyAlg({ kty: 'RSA', n, e: 'AQAB' })).toBeNull()
		}
		expect(tokenKeyAlg({ kty: 'RSA', e: 'AQAB' })).toBeNull()
	})

	test('an RSA key with an exponent other than 65537 has none', () => {
		for (const e of ['Aw', 'AAEAAQ', 'AQAB=', 'AQAD', '', undefined]) {
			expect(tokenKeyAlg({ kty: 'RSA', n: modulus(384, 0x80), ...(e === undefined ? {} : { e }) })).toBeNull()
		}
	})

	test('a declared algorithm other than the one of the key type leaves the key unused', () => {
		for (const alg of ['PS256', 'RS384', 'RS512', 'ES256', 'HS256', 'none', '']) {
			expect(tokenKeyAlg({ kty: 'RSA', n: modulus(384, 0x80), e: 'AQAB', alg })).toBeNull()
		}
		for (const alg of ['RS256', 'ES384', 'HS256', 'none', '']) expect(tokenKeyAlg({ kty: 'EC', crv: 'P-256', alg })).toBeNull()
	})

	test('another curve or key type has none', () => {
		for (
			const key of [{ kty: 'EC', crv: 'P-384' }, { kty: 'EC', crv: 'secp256k1' }, { kty: 'EC' }, { kty: 'OKP', crv: 'Ed25519' }, { kty: 'oct' }, {}]
		) {
			expect(tokenKeyAlg(key)).toBeNull()
		}
	})
})
