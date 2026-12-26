import { describe, expect, test } from 'bun:test'
import { checkRequiredClaimsKept, readRequiredClaims, readRequiredClaimsRemoval } from '../auth-methods'

const read = (value: string | undefined) => readRequiredClaims({ FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: value })

describe('the claims an installer takes from the environment', () => {
	test('unset and empty name none', () => {
		expect(read(undefined)).toEqual({})
		expect(read('')).toEqual({})
	})

	test('spaces alone are refused, as IAM would refuse them, not read as unset', () => {
		expect(() => read('   ')).toThrow('FABRIKA_IAM_OIDC_REQUIRED_CLAIMS must be a JSON object')
	})

	test('the value goes on as one line without an apostrophe, naming the same claims', () => {
		expect(read('{"hd":"example.com"}')).toEqual({ requiredClaims: '{"hd":"example.com"}' })
		const { requiredClaims = '' } = read('{\n\t"department": ["O\'Brien", "R&D"]\n}\n')
		expect(requiredClaims).not.toMatch(/['\n]/)
		expect(JSON.parse(requiredClaims)).toEqual({ department: ["O'Brien", 'R&D'] })
	})
})

describe('an install over an earlier one that required claims', () => {
	const claims = '{"hd":"example.com"}'
	const client = { issuer: 'https://login.example.com', clientId: 'fabrika', clientSecret: 'the-oidc-secret' }

	test('goes on where it names claims, the same or others, and where none were required', () => {
		for (const requiredClaims of [claims, '{"hd":["example.com","example.org"]}']) {
			expect(() => checkRequiredClaimsKept(claims, { passwordEnabled: true, oidc: { ...client, requiredClaims } })).not.toThrow()
		}
		for (const held of [undefined, '']) expect(() => checkRequiredClaimsKept(held, { passwordEnabled: false, oidc: client })).not.toThrow()
	})

	test('is refused where it names none, or leaves OIDC out, until the operator says so', () => {
		for (const authentication of [{ passwordEnabled: false, oidc: client } as const, { passwordEnabled: true } as const]) {
			expect(() => checkRequiredClaimsKept(claims, authentication)).toThrow(
				'name them in FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, with oidc among --auth-methods, or give --remove-oidc-required-claims',
			)
			expect(() => checkRequiredClaimsKept(claims, authentication, true)).not.toThrow()
		}
	})

	test('the flag says it, and is refused beside claims to require', () => {
		expect(readRequiredClaimsRemoval([], {})).toEqual({})
		// `--yes` answers the question of a run, and does not say this.
		expect(readRequiredClaimsRemoval(['--yes'], {})).toEqual({})
		expect(readRequiredClaimsRemoval(['--remove-oidc-required-claims'], { FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: '' })).toEqual({
			removesRequiredClaims: true,
		})
		expect(() => readRequiredClaimsRemoval(['--remove-oidc-required-claims'], { FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: claims })).toThrow(
			'but FABRIKA_IAM_OIDC_REQUIRED_CLAIMS names claims to require',
		)
	})
})
