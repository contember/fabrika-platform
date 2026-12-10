import { compileContract } from '@fabrika/app/contract'
import { type ContractArtifact, contractDigest } from '@fabrika/auth-core'
import { appHeaderPolicy } from '@fabrika/proxy-core/headers'
import { contractProxyEntry, contractProxyTable } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
import { CHECK_DIGIT_WASM } from '../camera-demo/check-digit-wasm'
import { declared, undeclared } from '../camera-demo/contract'
import { decodeRow, ean13Modules, weightedSum } from '../camera-demo/ean13'

const CODE = '4006381333931'

/** One row of luminance across a printed code: `scale` pixels a module, a quiet zone and a shaded label around it. */
function rowOf(code: string, scale: number): number[] {
	const quiet = Array.from({ length: 11 * scale }, (_, index) => 200 + (index % 7))
	const bars = ean13Modules(code).flatMap((bar) => Array.from({ length: scale }, () => (bar ? 35 : 215)))
	return [...Array.from({ length: 30 }, () => 120), ...quiet, ...bars, ...quiet, ...Array.from({ length: 30 }, () => 120)]
}

function policyOf(artifact: ContractArtifact): Map<string, string> {
	const entry = contractProxyEntry({
		id: 'scanner@demo',
		hosts: ['scanner.localhost'],
		upstream: '127.0.0.1:1',
		scheme: 'http',
		table: contractProxyTable(artifact, contractDigest(artifact)),
	})
	return new Map(appHeaderPolicy(entry))
}

describe('the camera demo', () => {
	test('reads the code it draws, at any whole module width, and nothing from a blank row', () => {
		for (const scale of [2, 3, 4, 5]) expect(decodeRow(rowOf(CODE, scale))?.join('')).toBe(CODE)
		expect(decodeRow(Array.from({ length: 400 }, () => 200))).toBeNull()
	})

	test("the WebAssembly module computes the code's check digit", async () => {
		const { instance } = await WebAssembly.instantiate(CHECK_DIGIT_WASM)
		const check = instance.exports['check']
		if (typeof check !== 'function') throw new Error('the module exports check')
		const digits = [...CODE].map(Number)
		expect(check(weightedSum(digits))).toBe(digits[12])
	})

	test('the declared contract gets the camera and WebAssembly from the proxy, the undeclared one neither', () => {
		const on = policyOf(compileContract(declared, {}))
		expect(on.get('Permissions-Policy')).toContain('camera=(self)')
		expect(on.get('Content-Security-Policy')).toContain("script-src 'self' 'wasm-unsafe-eval'")
		const off = policyOf(compileContract(undeclared, {}))
		expect(off.get('Permissions-Policy')).toContain('camera=()')
		expect(off.get('Content-Security-Policy')).not.toContain('wasm-unsafe-eval')
	})
})
