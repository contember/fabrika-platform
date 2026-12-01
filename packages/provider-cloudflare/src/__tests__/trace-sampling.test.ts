import { describe, expect, test } from 'bun:test'
import { parseTraceSampling, workerTraces } from '../runner-protocol'

describe('trace sampling', () => {
	test('reads a decimal from 0 to 1, and nothing from an unset or empty variable', () => {
		expect(parseTraceSampling(undefined)).toBeUndefined()
		expect(parseTraceSampling('')).toBeUndefined()
		expect(parseTraceSampling('  ')).toBeUndefined()
		expect(parseTraceSampling('0')).toBe(0)
		expect(parseTraceSampling(' 0.05 ')).toBe(0.05)
		expect(parseTraceSampling('1')).toBe(1)
		expect(parseTraceSampling('1.0')).toBe(1)
		expect(parseTraceSampling('0.000001')).toBe(0.000001)
	})

	test('refuses anything else, so a typo fails the deploy instead of tracing at a rate nobody chose', () => {
		for (const raw of ['1.5', '-0.1', '.5', '5%', 'on', '1e-3', 'NaN', 'Infinity', '0.0000001']) {
			expect(() => parseTraceSampling(raw)).toThrow('FABRIKA_CLOUDFLARE_TRACE_SAMPLING must be a decimal from 0 to 1')
		}
	})

	test("every rate it reads keeps its value through the runner's string copy", () => {
		for (const raw of ['0', '0.000001', '0.05', '0.333333', '1']) {
			const rate = parseTraceSampling(raw)
			expect(parseTraceSampling(String(rate))).toBe(rate)
		}
	})

	test('a rate of 0 turns traces off', () => {
		expect(workerTraces(0)).toEqual({ enabled: false, head_sampling_rate: 0 })
		expect(workerTraces(0.2)).toEqual({ enabled: true, head_sampling_rate: 0.2 })
	})
})
