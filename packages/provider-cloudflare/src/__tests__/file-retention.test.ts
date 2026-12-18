import { describe, expect, test } from 'bun:test'
import { isFileRetentionDays, parseFileRetention } from '../runner-protocol'

describe('file retention', () => {
	test('reads whole days from 30 to 365, and the 60-day default from an unset or empty variable', () => {
		expect(parseFileRetention(undefined)).toBe(60)
		expect(parseFileRetention('')).toBe(60)
		expect(parseFileRetention('  ')).toBe(60)
		expect(parseFileRetention('30')).toBe(30)
		expect(parseFileRetention(' 45 ')).toBe(45)
		expect(parseFileRetention('365')).toBe(365)
	})

	test('refuses fewer days than an in-place rewind reaches back, more than a year, and anything but whole days', () => {
		for (const raw of ['29', '0', '-45', '366', '45.5', '45d', '1e2', 'sixty', '99999']) {
			expect(() => parseFileRetention(raw)).toThrow(
				'FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS must be a whole number of days from 30 to 365: an in-place rewind reaches 30 days back',
			)
		}
	})

	test("every retention it reads keeps its value through the runner's string copy, and the job admits only those", () => {
		for (const raw of ['30', '60', '365']) expect(parseFileRetention(String(parseFileRetention(raw)))).toBe(Number(raw))
		expect([30, 60, 365].every(isFileRetentionDays)).toBe(true)
		expect([29, 366, 45.5, Number.NaN].some(isFileRetentionDays)).toBe(false)
	})
})
