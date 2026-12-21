import { describe, expect, test } from 'bun:test'
import { carriesPlatformKey } from '../credentials'

const KEY = 'px_'
const basic = (credentials: string) => `Basic ${btoa(credentials)}`
const keyBasic = basic('ci:px_key')
const plainBasic = basic(`ci:${'b'.repeat(32)}`)
// A long bearer that holds the prefix by chance, as an OIDC JWT of about 1 000 base64url characters does now and then.
const jwtLike = `eyJhbGciOiJSUzI1NiJ9.${'a'.repeat(300)}px_${'b'.repeat(300)}.${'c'.repeat(340)}`

describe('carriesPlatformKey', () => {
	test('a single credential without a key is clean, whatever the case of its scheme and the space before it', () => {
		for (
			const header of [
				`Bearer ${'a'.repeat(64)}`,
				'Bearer eyJhbGciOi.jwt-part_~+/==',
				'bearer token',
				'BEARER token',
				'Token abc',
				plainBasic,
				plainBasic.replace('Basic', 'basic'),
				plainBasic.replace('Basic', 'BASIC'),
				plainBasic.replace('Basic ', 'Basic   '),
				plainBasic.replace('Basic ', 'Basic\t'),
				`  ${plainBasic}  `,
				basic('user:'),
				`Bearer ${jwtLike}`,
				`Token abcpx_def`,
				basic('user:abcpx_def'),
				basic('abcpx_user:secret'),
				basic('user:secret px_key'),
			]
		) {
			expect(carriesPlatformKey(header, KEY)).toBe(false)
		}
	})

	test('a key as the header or inside Basic credentials, under any case of the scheme or whitespace', () => {
		for (
			const header of [
				'Bearer px_key',
				`Bearer px_${jwtLike}`,
				'bearer  px_key',
				'Token px_key',
				'px_key abc',
				basic('user:px_key'),
				basic('px_key:x'),
				basic('px_key:'),
				basic('user:px_key:more'),
				keyBasic,
				basic('px_key:secret'),
				keyBasic.replace('Basic', 'basic'),
				keyBasic.replace('Basic', 'BASIC'),
				keyBasic.replace('Basic', 'bAsIc'),
				keyBasic.replace('Basic ', 'Basic   '),
				keyBasic.replace('Basic ', 'Basic\t'),
				keyBasic.replace('Basic ', 'Basic \t '),
				`\t${keyBasic} `,
			]
		) {
			expect(carriesPlatformKey(header, KEY)).toBe(true)
		}
	})

	test('several credentials in one value are never read as clean, wherever the key sits or whether there is one', () => {
		for (
			const header of [
				`${keyBasic}, Bearer x`,
				`Bearer x, ${keyBasic}`,
				`${plainBasic}, ${keyBasic}`,
				`${keyBasic}, ${plainBasic}`,
				`${plainBasic.replace('Basic', 'basic')},${keyBasic.replace('Basic', 'BASIC')}`,
				`${plainBasic} , ${keyBasic}`,
				`${plainBasic}, ${plainBasic}`,
				`Bearer x, Bearer y`,
				`Bearer x,`,
			]
		) {
			expect(carriesPlatformKey(header, KEY)).toBe(true)
		}
	})

	test('a value that is not one readable credential is never read as clean', () => {
		const payload = btoa('ci:px_key')
		for (
			const header of [
				'',
				'Basic',
				'Bearer',
				payload,
				`Basic ${payload} extra`,
				`Basic ${payload.slice(0, 4)} ${payload.slice(4)}`,
				`Basic ${payload.slice(0, 4)}!${payload.slice(4)}`,
				`Basic ${payload.slice(0, 4)}-${payload.slice(4)}`,
				`Basic ${payload.slice(0, 4)}==${payload.slice(4)}`,
				`Basic ${btoa('no-colon')}`,
				'Basic a',
				'Digest username="u", realm="r"',
				'B@sic abc',
				'Bearer tokén',
			]
		) {
			expect(carriesPlatformKey(header, KEY)).toBe(true)
		}
	})
})
