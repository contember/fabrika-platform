import { describe, expect, test } from 'bun:test'
import { MAX_OIDC_CLAIM_VALUES, oidcClaimRule, parseOidcRequiredClaims } from '../oidc-required-claims'

describe('parseOidcRequiredClaims', () => {
	test('reads one value and a list, and nothing from an unset or empty variable', () => {
		expect([...parseOidcRequiredClaims('{"hd":"example.com","tid":["one","two"]}')]).toEqual([['hd', ['example.com']], ['tid', ['one', 'two']]])
		expect(parseOidcRequiredClaims(undefined).size).toBe(0)
		expect(parseOidcRequiredClaims('').size).toBe(0)
	})

	test.each(['{hd: example.com}', '   ', '"example.com"', 'null', '[]', '[{"hd":"example.com"}]', '42'])(
		'refuses %p, which is no JSON object',
		(raw) => {
			expect(() => parseOidcRequiredClaims(raw)).toThrow('OIDC_REQUIRED_CLAIMS must be a JSON object')
		},
	)

	test('refuses an empty object, which would look like a check and be none', () => {
		expect(() => parseOidcRequiredClaims('{}')).toThrow('OIDC_REQUIRED_CLAIMS names no claim')
	})

	test.each(['sub', 'iss', 'aud', 'exp', 'email'])('refuses %p, which IAM checks on its own', (claim) => {
		expect(() => parseOidcRequiredClaims(JSON.stringify({ hd: 'example.com', [claim]: 'x' }))).toThrow(`OIDC_REQUIRED_CLAIMS may not name ${claim}`)
	})

	test('refuses a claim without a name', () => {
		expect(() => parseOidcRequiredClaims('{"":"x"}')).toThrow('without a name')
	})

	test('refuses every other shape of a value, under the name the operator set, without quoting the value', () => {
		const tooMany = Array.from({ length: MAX_OIDC_CLAIM_VALUES + 1 }, (_, index) => `d${index}`)
		for (const value of ['', 1, true, null, {}, [], [''], ['private.example', 1], [['private.example']], tooMany]) {
			let message = ''
			try {
				parseOidcRequiredClaims(JSON.stringify({ hd: value }), 'FABRIKA_IAM_OIDC_REQUIRED_CLAIMS')
			} catch (error) {
				message = String(error)
			}
			expect(message).toContain('FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: hd must be a non-empty string or a list of 1 to 20')
			expect(message).not.toContain('private.example')
		}
		expect(parseOidcRequiredClaims(JSON.stringify({ hd: tooMany.slice(1) })).get('hd')).toHaveLength(MAX_OIDC_CLAIM_VALUES)
	})
})

test('oidcClaimRule spells two values alike exactly when they require the same', () => {
	const rule = (raw: string) => oidcClaimRule(parseOidcRequiredClaims(raw))
	const one = rule('{"hd":["a.example","b.example"],"tid":"t"}')
	expect(rule('{"tid":["t"],"hd":["b.example","a.example","b.example"]}')).toBe(one)
	for (const other of ['{"hd":["a.example"],"tid":"t"}', '{"hd":["a.example","b.example"]}', '{"tid":["a.example","b.example"],"hd":"t"}']) {
		expect(rule(other)).not.toBe(one)
	}
})
