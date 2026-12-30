import { describe, expect, test } from 'bun:test'
import { parseOidcPresentation } from '../oidc-presentation'

describe('how the sign-in page offers the identity provider', () => {
	test('unset and empty keep the page as it is, with OIDC on or off', () => {
		for (const unset of [undefined, '']) {
			for (const enabled of [true, false]) {
				expect(parseOidcPresentation({ first: unset, displayName: unset }, enabled)).toEqual({ first: false, displayName: null })
			}
		}
	})

	test('reads both settings', () => {
		expect(parseOidcPresentation({ first: 'true', displayName: ' Microsoft ' }, true)).toEqual({ first: true, displayName: 'Microsoft' })
		expect(parseOidcPresentation({ first: 'false', displayName: 'Příklad s.r.o.' }, false)).toEqual({ first: false, displayName: 'Příklad s.r.o.' })
	})

	test('refuses the provider first without OIDC, and a value it cannot read, by the name the source spells', () => {
		expect(() => parseOidcPresentation({ first: 'true', displayName: undefined }, false, 'FABRIKA_IAM_')).toThrow(
			'FABRIKA_IAM_OIDC_FIRST needs OIDC enabled',
		)
		expect(() => parseOidcPresentation({ first: 'yes', displayName: undefined }, true)).toThrow("OIDC_FIRST must be 'true' or 'false'")
		for (const displayName of ['<b>', "O'Brien", 'two\nlines', '-dash', 'x'.repeat(41)]) {
			expect(() => parseOidcPresentation({ first: undefined, displayName }, true)).toThrow('OIDC_DISPLAY_NAME must be')
		}
	})
})
