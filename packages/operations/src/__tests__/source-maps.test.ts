import type { StackFrame } from '@fabrika/operations-contract'
import { describe, expect, spyOn, test } from 'bun:test'
import type { ObjectReader } from '../source-maps.js'
import {
	MAX_RESOLVED_FRAMES_PER_EVENT,
	MAX_SOURCE_MAP_TEXT_PER_EVENT,
	MAX_SOURCE_MAPS_PER_EVENT,
	resolveFrames,
	SOURCE_MAP_LOAD_CONCURRENCY,
} from '../source-maps.js'

const MAP = JSON.stringify({
	version: 3,
	sources: ['src/app.ts'],
	names: [],
	mappings: 'AAAA',
	sourcesContent: ['throw new Error()'],
})

interface CountingReader extends ObjectReader {
	readonly loads: string[]
	readonly parses: () => number
	readonly maxInFlight: () => number
}

function countingReader(mapFor: (logicalPath: string) => string = () => MAP): CountingReader {
	const loads: string[] = []
	let parses = 0
	let inFlight = 0
	let maxInFlight = 0
	return {
		loads,
		parses: () => parses,
		maxInFlight: () => maxInFlight,
		async get() {
			return null
		},
		async getSourceMap(_sourceId, _releaseName, logicalPath) {
			loads.push(logicalPath)
			inFlight++
			maxInFlight = Math.max(maxInFlight, inFlight)
			await Bun.sleep(1)
			inFlight--
			const text = mapFor(logicalPath)
			return {
				async text() {
					parses++
					return text
				},
			}
		},
	}
}

function frame(file: string, inApp?: boolean): StackFrame {
	return { absPath: `https://app.test/assets/${file}`, line: 1, column: 1, ...(inApp === undefined ? {} : { inApp }) }
}

describe('source-map resolution limits', () => {
	test('loads and parses one map once however many frames name it', async () => {
		const reader = countingReader()
		const frames = Array.from({ length: 50 }, () => frame('index.js'))
		const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
		expect(resolved.every((display) => display.resolved)).toBeTrue()
		expect(reader.loads).toEqual(['assets/index.js'])
		expect(reader.parses()).toBe(1)
	})

	test('resolves at most the frame cap, from the top of the stack', async () => {
		const reader = countingReader()
		const count = MAX_RESOLVED_FRAMES_PER_EVENT + 50
		const frames = Array.from({ length: count }, () => frame('index.js'))
		const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
		expect(resolved).toHaveLength(count)
		expect(resolved.slice(0, 50).some((display) => display.resolved)).toBeFalse()
		expect(resolved.slice(50).every((display) => display.resolved)).toBeTrue()
	})

	test('spends the frame cap on in-app frames first', async () => {
		const reader = countingReader()
		const count = MAX_RESOLVED_FRAMES_PER_EVENT + 50
		const frames = Array.from({ length: count }, (_, index) => frame('index.js', index < 10))
		const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
		expect(resolved.slice(0, 10).every((display) => display.resolved)).toBeTrue()
		expect(resolved.filter((display) => display.resolved)).toHaveLength(MAX_RESOLVED_FRAMES_PER_EVENT)
		expect(resolved.slice(10, 50).some((display) => display.resolved)).toBeFalse()
	})

	test('never fetches more distinct maps than the cap and bounds concurrent loads', async () => {
		const reader = countingReader()
		const frames = Array.from({ length: MAX_SOURCE_MAPS_PER_EVENT + 4 }, (_, index) => frame(`chunk-${index}.js`))
		const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
		expect(reader.loads).toHaveLength(MAX_SOURCE_MAPS_PER_EVENT)
		expect(reader.loads).not.toContain('assets/chunk-0.js')
		expect(resolved.slice(0, 4).some((display) => display.resolved)).toBeFalse()
		expect(resolved.slice(4).every((display) => display.resolved)).toBeTrue()
		expect(reader.maxInFlight()).toBeLessThanOrEqual(SOURCE_MAP_LOAD_CONCURRENCY)
	})

	test('does not parse maps past the per-event text budget', async () => {
		const padding = ' '.repeat(Math.floor(MAX_SOURCE_MAP_TEXT_PER_EVENT * 0.4))
		const largeMap = `${MAP.slice(0, -1)}${padding}}`
		const reader = countingReader(() => largeMap)
		const parse = spyOn(JSON, 'parse')
		try {
			const frames = ['a.js', 'b.js', 'c.js'].map((file) => frame(file))
			const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
			expect(reader.loads).toHaveLength(3)
			expect(parse.mock.calls.filter(([text]) => text === largeMap)).toHaveLength(2)
			expect(resolved.filter((display) => display.resolved)).toHaveLength(2)
		} finally {
			parse.mockRestore()
		}
	})

	test("leaves only a failing map's frames unresolved", async () => {
		const reader: ObjectReader = {
			async get() {
				return null
			},
			async getSourceMap(_sourceId, _releaseName, logicalPath) {
				if (logicalPath === 'assets/broken.js') throw new Error('storage unavailable')
				return {
					async text() {
						return MAP
					},
				}
			},
		}
		const frames = [frame('broken.js'), frame('index.js'), frame('broken.js')]
		const resolved = await resolveFrames(frames, 'source-a', 'v1', reader)
		expect(resolved.map((display) => display.resolved)).toEqual([false, true, false])
		expect(resolved[1]?.source?.lines).toEqual(['throw new Error()'])
	})
})

function mapReader(map: unknown): ObjectReader {
	return {
		async get() {
			return null
		},
		async getSourceMap() {
			return {
				async text() {
					return JSON.stringify(map)
				},
			}
		},
	}
}

const SOURCE = { version: 3, sources: ['src/app.ts'], names: ['renderUserCard'], sourcesContent: ['export function renderUserCard() {}'] }

function columnFrame(column: number): StackFrame {
	return { absPath: 'https://app.test/assets/index.js', line: 1, column }
}

describe('source-map resolution semantics', () => {
	test('a column between two mappings resolves to the mapping before it', async () => {
		const reader = mapReader({ ...SOURCE, mappings: 'AAAA,SAASA' })
		const resolved = await resolveFrames([columnFrame(5), columnFrame(10), columnFrame(21)], 'source-a', 'v1', reader)
		expect(resolved.map(({ file, line, column, function: name }) => ({ file, line, column, name }))).toEqual([
			{ file: 'src/app.ts', line: 1, column: 1, name: null },
			{ file: 'src/app.ts', line: 1, column: 10, name: 'renderUserCard' },
			{ file: 'src/app.ts', line: 1, column: 10, name: 'renderUserCard' },
		])
	})

	test('a column before the first mapping of its line stays unresolved', async () => {
		const resolved = await resolveFrames([columnFrame(1)], 'source-a', 'v1', mapReader({ ...SOURCE, mappings: 'KAAA' }))
		expect(resolved[0]).toMatchObject({ resolved: false, column: 1 })
	})

	test('a sectioned map leaves its frames unresolved', async () => {
		const sectioned = { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { ...SOURCE, mappings: 'AAAA' } }] }
		const resolved = await resolveFrames([columnFrame(1)], 'source-a', 'v1', mapReader(sectioned))
		expect(resolved[0]?.resolved).toBeFalse()
	})

	test('empty lines resolve the lines around them', async () => {
		const frames = [{ ...columnFrame(1), line: 1 }, { ...columnFrame(1), line: 3 }]
		const resolved = await resolveFrames(frames, 'source-a', 'v1', mapReader({ ...SOURCE, mappings: 'AAAA;;AACA;' }))
		expect(resolved.map(({ resolved: done, line }) => ({ done, line }))).toEqual([{ done: true, line: 1 }, { done: true, line: 2 }])
	})

	const malformed: Record<string, unknown> = {
		'an unsupported version': { ...SOURCE, version: 2, mappings: 'AAAA' },
		'a character outside base64': { ...SOURCE, mappings: 'A!AA' },
		'a truncated VLQ value': { ...SOURCE, mappings: 'AAAg' },
		'a segment of two fields': { ...SOURCE, mappings: 'AA' },
		'a segment of three fields': { ...SOURCE, mappings: 'AAA' },
		'a source index past the sources': { ...SOURCE, mappings: 'AEAA' },
		'a name index past the names': { ...SOURCE, mappings: 'AAAAC' },
		'a negative original line': { ...SOURCE, mappings: 'AAFA' },
		'an empty segment between commas': { ...SOURCE, mappings: 'AAAA,,CAAA' },
		'an empty segment before a comma': { ...SOURCE, mappings: ',AAAA' },
		'an empty segment after a comma': { ...SOURCE, mappings: 'AAAA,' },
	}
	for (const [name, map] of Object.entries(malformed)) {
		test(`a map with ${name} leaves its frames unresolved`, async () => {
			const resolved = await resolveFrames([columnFrame(1)], 'source-a', 'v1', mapReader(map))
			expect(resolved[0]?.resolved).toBeFalse()
		})
	}
})
