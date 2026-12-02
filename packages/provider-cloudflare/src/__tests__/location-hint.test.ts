import { describe, expect, test } from 'bun:test'
import { LOCATION_HINTS, parseLocationHint } from '../runner-protocol'

describe('location hint', () => {
	test("reads each of R2's location hints, and nothing from an unset or empty variable", () => {
		expect(parseLocationHint(undefined)).toBeUndefined()
		expect(parseLocationHint('')).toBeUndefined()
		expect(parseLocationHint('  ')).toBeUndefined()
		for (const hint of LOCATION_HINTS) expect(parseLocationHint(` ${hint} `)).toBe(hint)
	})

	test('reads a hint in capitals as Cloudflare writes regions, and hands it on in lowercase', () => {
		expect(parseLocationHint('EEUR')).toBe('eeur')
		expect(parseLocationHint('Wnam')).toBe('wnam')
	})

	test('refuses anything else, so a typo fails the deploy instead of placing a bucket nowhere in particular', () => {
		for (const raw of ['eu', 'weur,eeur', 'auto', 'europe-west', 'sam']) {
			expect(() => parseLocationHint(raw)).toThrow('FABRIKA_CLOUDFLARE_LOCATION_HINT must be one of wnam, enam, weur, eeur, apac, oc')
		}
	})
})
