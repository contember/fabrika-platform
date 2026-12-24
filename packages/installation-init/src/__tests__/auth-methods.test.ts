import { describe, expect, test } from 'bun:test'
import { readRequiredClaims } from '../auth-methods'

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
