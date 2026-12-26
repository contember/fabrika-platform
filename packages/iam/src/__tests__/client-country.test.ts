import { expect, test } from 'bun:test'
import { readClientCountry } from '../client-address'

const from = (cf: unknown, headers: Record<string, string> = {}): Request =>
	Object.defineProperty(new Request('https://iam.example.test/auth/login', { headers }), 'cf', { value: cf })

test("the country is the edge's word about the request, never a header's", () => {
	expect(readClientCountry(from({ country: 'CZ', city: 'Prague' }))).toBe('CZ')
	expect(readClientCountry(new Request('https://iam.example.test/auth/login', { headers: { 'CF-IPCountry': 'CZ' } }))).toBeNull()
	// Tor, unknown, absent, and what no edge writes.
	for (const cf of [{ country: 'T1' }, { country: 'XX' }, { country: null }, { country: 'cz' }, { country: '<b>' }, { country: 1 }, {}, null, 'CZ']) {
		expect({ cf, country: readClientCountry(from(cf)) }).toEqual({ cf, country: null })
	}
})
