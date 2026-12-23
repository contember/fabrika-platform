import { describe, expect, test } from 'bun:test'
import { editableTriggerRef, fmtAgo, fmtDate, fmtDuration, fmtStamp, fmtWhen, shortRef, shortSha } from '../lib/format'

// Pure formatting helpers used across the dashboard. No DOM, just the deterministic transforms.

describe('shortSha', () => {
	test('takes the first 7 chars', () => {
		expect(shortSha('0123456789abcdef')).toBe('0123456')
	})
	test('renders an em dash for null/empty', () => {
		expect(shortSha(null)).toBe('none')
		expect(shortSha('')).toBe('none')
		expect(shortSha(undefined)).toBe('none')
	})
})

describe('shortRef', () => {
	test('drops the refs/heads/ prefix', () => {
		expect(shortRef('refs/heads/main')).toBe('main')
		expect(shortRef('refs/heads/deploy/prod')).toBe('deploy/prod')
	})
	test('drops the refs/tags/ prefix', () => {
		expect(shortRef('refs/tags/v1.2.3')).toBe('v1.2.3')
	})
	test('leaves a bare ref untouched', () => {
		expect(shortRef('main')).toBe('main')
		expect(shortRef('deadbeef')).toBe('deadbeef')
	})
})

describe('editableTriggerRef', () => {
	test('shortens ordinary branches but keeps full tag references', () => {
		expect(editableTriggerRef('refs/heads/main')).toBe('main')
		expect(editableTriggerRef('refs/heads/deploy/prod')).toBe('deploy/prod')
		expect(editableTriggerRef('refs/tags/v*')).toBe('refs/tags/v*')
	})
	test('keeps branches whose names would otherwise be interpreted as full refs', () => {
		expect(editableTriggerRef('refs/heads/refs/tags/release')).toBe('refs/heads/refs/tags/release')
		expect(editableTriggerRef('refs/heads/refs/heads/main')).toBe('refs/heads/refs/heads/main')
		expect(editableTriggerRef('refs/heads/refs/custom/release')).toBe('refs/heads/refs/custom/release')
	})
	test('preserves an empty or already shortened input', () => {
		expect(editableTriggerRef('')).toBe('')
		expect(editableTriggerRef('deploy/prod')).toBe('deploy/prod')
	})
})

describe('fmtDuration', () => {
	test('seconds only under a minute', () => {
		expect(fmtDuration(100, 142)).toBe('42s')
	})
	test('minutes and seconds past a minute', () => {
		expect(fmtDuration(100, 172)).toBe('1m 12s')
	})
	test('clamps a negative span to zero', () => {
		expect(fmtDuration(200, 100)).toBe('0s')
	})
	test('em dash when either bound is missing', () => {
		expect(fmtDuration(null, 100)).toBe('none')
		expect(fmtDuration(100, null)).toBe('none')
		expect(fmtDuration(undefined, undefined)).toBe('none')
	})
})

describe('fmtAgo', () => {
	const nowMs = Date.UTC(2026, 6, 30, 12)
	const nowSeconds = nowMs / 1000
	test('counts minutes, hours and days back from now', () => {
		expect(fmtAgo(nowSeconds - 12 * 60, nowMs)).toBe('12m ago')
		expect(fmtAgo(nowSeconds - 5 * 60 * 60, nowMs)).toBe('5h ago')
		expect(fmtAgo(nowSeconds - 3 * 86_400, nowMs)).toBe('3d ago')
	})
	test('past a week it is a date, with the year only when it is not the current one', () => {
		expect(fmtAgo(nowSeconds - 60 * 86_400, nowMs)).not.toContain('2026')
		expect(fmtAgo(nowSeconds - 400 * 86_400, nowMs)).toContain('2025')
	})
	test('never shows zero minutes between the just-now window and one minute', () => {
		expect(fmtAgo(nowSeconds - 50, nowMs)).toBe('1m ago')
	})
	test('accepts a millisecond stamp scaled to fractional seconds', () => {
		expect(fmtAgo((nowMs - 12 * 60_000) / 1000, nowMs)).toBe('12m ago')
	})
	test('em dash when absent', () => {
		expect(fmtAgo(null, nowMs)).toBe('none')
	})
})

describe('fmtDate', () => {
	const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date(1_790_000_000_000))
		.find((part) => part.type === 'timeZoneName')?.value
	test('shows the time to the minute, without the time zone', () => {
		expect(zone).toBeDefined()
		expect(fmtDate(1_790_000_000, 'none', 1_790_000_000_000)).not.toContain(`${zone}`)
		expect(fmtDate(1_790_000_000, 'none', 1_790_000_000_000)).toContain(
			new Date(1_790_000_000_000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
		)
	})
	test('names the year only when it is not this one', () => {
		const year = `${new Date(1_790_000_000_000).getFullYear()}`
		expect(fmtDate(1_790_000_000, 'none', 1_790_000_000_000)).not.toContain(year)
		expect(fmtDate(1_790_000_000, 'none', 1_790_000_000_000 + 400 * 86_400_000)).toContain(year)
	})
	test('the full stamp names the time zone it shows the time in', () => {
		expect(fmtStamp(1_790_000_000)).toContain(`${zone}`)
	})
})

describe('fmtWhen', () => {
	const nowMs = Date.UTC(2026, 6, 30, 12)
	const now = nowMs / 1000
	test('says how far away a time within a week is, either way', () => {
		expect(fmtWhen(now - 10, nowMs)).toBe('just now')
		expect(fmtWhen(now - 3 * 3600, nowMs)).toBe('3 hours ago')
		expect(fmtWhen(now + 2 * 86_400, nowMs)).toBe('in 2 days')
		// An elapsed time, not a calendar day: 47 hours ago may have been two days back.
		expect(fmtWhen(now - 86_400, nowMs)).toBe('1 day ago')
		expect(fmtWhen(now - 47 * 3600, nowMs)).toBe('1 day ago')
	})
	test('speaks English whatever the default locale, as the words around it do', () => {
		// The words come from a formatter pinned to `en`, so a Czech browser does not get "před 3 hodinami" beside "just now".
		expect(fmtWhen(now - 3 * 3600, nowMs)).toBe(new Intl.RelativeTimeFormat('en').format(-3, 'hour'))
		expect(fmtWhen(now - 3 * 3600, nowMs)).not.toBe(new Intl.RelativeTimeFormat('cs').format(-3, 'hour'))
	})
	test('falls back to the short date past a week', () => {
		expect(fmtWhen(now + 9 * 86_400, nowMs)).toBe(fmtDate(now + 9 * 86_400, 'none', nowMs))
	})
})
