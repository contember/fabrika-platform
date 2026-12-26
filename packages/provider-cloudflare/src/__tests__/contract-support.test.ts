import { applicationRelease, type ContractArtifact, releaseFrom, type SchemaShape } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	assertCloudflareContract,
	capsJobSegments,
	CLOUDFLARE_MAX_HANDLER_MS,
	needsMinuteTick,
	pinsGeneratedEntry,
	recordsMigrationBookmark,
	runsInObject,
	servesAlarms,
	servesDataOperations,
	servesLive,
	servesOps,
	servesRawSql,
	servesServices,
} from '../contract-support'
import { LIVE_SINCE } from '../live-gate'
import { SERVICES_SINCE } from '../service-gate'
import { PUBLISHED_PRERELEASES } from './published-prereleases'

describe('releaseFrom', () => {
	const cases: ReadonlyArray<readonly [string, string, boolean]> = [
		['0.9.0', '0.9.0-dev.5', true],
		['0.9.0-dev.5', '0.9.0-dev.5', true],
		['0.9.0-dev.10', '0.9.0-dev.5', true],
		['0.9.0-dev.4', '0.9.0-dev.5', false],
		['0.9.0-dev', '0.9.0-dev.5', false],
		['0.9.0-dev.5.1', '0.9.0-dev.5', true],
		['0.9.0-local.gabc1234', '0.9.0-dev.5', true],
		['0.9.0-cloudflare.9', '0.9.0-dev.5', false],
		['0.9.0-1', '0.9.0-dev.5', false],
		['0.9.1-alpha.0', '0.9.0-dev.5', true],
		['0.9.0+build.7', '0.9.0', true],
		['1.0.0-rc.1', '1.0.0', false],
		['0.8.9', '0.9.0-dev.5', false],
		['0.9', '0.9.0-dev.5', false],
		['v0.9.0', '0.9.0-dev.5', false],
		['', '0.9.0-dev.5', false],
	]
	for (const [release, since, expected] of cases) {
		test(`${JSON.stringify(release)} is ${expected ? 'from' : 'before'} ${since}`, () => {
			expect(releaseFrom(release, since)).toBe(expected)
		})
	}

	test('a floor that is not a version is a programming error', () => {
		expect(() => releaseFrom('0.9.0', '0.9')).toThrow('is not a semver version')
	})
})

describe('the release gates', () => {
	const cases: ReadonlyArray<readonly [string, boolean]> = [
		['0.8.0', false],
		['0.8.12', false],
		['0.9.0', true],
		['0.9.0-dev.5', true],
		['1.0.0', true],
	]
	for (const [release, expected] of cases) {
		test(`${release}: every gate is ${expected}`, () => {
			expect(runsInObject(release)).toBe(expected)
			expect(pinsGeneratedEntry(release)).toBe(expected)
			expect(servesOps(release)).toBe(expected)
			expect(capsJobSegments(release)).toBe(expected)
			expect(servesAlarms(release)).toBe(expected)
			expect(servesDataOperations(release)).toBe(expected)
			expect(servesRawSql(release)).toBe(expected)
		})
	}

	// SemVer orders a cloudflare or alpha prerelease below every dev prerelease of the version; the minor gates count it as 0.9.
	for (const release of ['0.9.0-cloudflare.1', '0.9.0-alpha.1']) {
		test(`${release}: runsInObject, pinsGeneratedEntry and servesOps are all true`, () => {
			expect(runsInObject(release)).toBe(true)
			expect(pinsGeneratedEntry(release)).toBe(true)
			expect(servesOps(release)).toBe(true)
		})
	}

	// Their object runs jobs only from the minute tick, has no alarm and answers `state` and `migrate` 501.
	for (const release of PUBLISHED_PRERELEASES) {
		test(`published ${release} runs in the object with the ops channel, and without alarms, the segment cap, the data operations or raw SQL`, () => {
			expect(runsInObject(release)).toBe(true)
			expect(pinsGeneratedEntry(release)).toBe(true)
			expect(servesOps(release)).toBe(true)
			expect(capsJobSegments(release)).toBe(false)
			expect(servesAlarms(release)).toBe(false)
			expect(servesDataOperations(release)).toBe(false)
			expect(servesRawSql(release)).toBe(false)
		})
	}
	// Cut from main at dev.8: its object has the alarm, the segment cap and the data operations, whatever its name sorts as.
	test('published 0.9.0-cloudflare.3 gets the alarm, the segment cap and the data operations, and still no raw SQL', () => {
		const release = applicationRelease({ checker: '0.9.0', framework: '0.9.0-cloudflare.3' })
		expect(capsJobSegments(release)).toBe(true)
		expect(servesAlarms(release)).toBe(true)
		expect(servesDataOperations(release)).toBe(true)
		expect(servesRawSql(release)).toBe(false)
		expect(recordsMigrationBookmark(release)).toBe(false)
		expect(servesServices(release)).toBe(false)
	})

	// Only the published release is mapped: a later channel release waits for backlog 240.
	test('another cloudflare release keeps the older behaviour', () => {
		expect([capsJobSegments, servesAlarms, servesDataOperations].map((gate) => gate('0.9.0-cloudflare.4'))).toEqual([false, false, false])
	})
})

describe('recordsMigrationBookmark (ADR-0069 §3)', () => {
	const cases: ReadonlyArray<readonly [string, boolean]> = [
		['0.9.0-dev.49', true],
		['0.9.0-dev.50', true],
		['0.9.0', true],
		['1.0.0', true],
		['0.9.0-dev.48', false],
		['0.9.0-dev.5', false],
		['0.9.0-cloudflare.2', false],
		['0.8.12', false],
		...PUBLISHED_PRERELEASES.map((release): readonly [string, boolean] => [release, false]),
	]
	for (const [release, expected] of cases) {
		test(`${release} ${expected ? 'records' : 'records no'} migration bookmark`, () => {
			expect(recordsMigrationBookmark(release)).toBe(expected)
		})
	}

	test("it reads the application's pin: a dev.48 pin under a newer checker, and an access without a pin, record none", () => {
		expect(recordsMigrationBookmark(applicationRelease({ checker: '0.9.0', framework: '0.9.0-dev.48' }))).toBe(false)
		expect(recordsMigrationBookmark(applicationRelease({ checker: '0.9.0' }))).toBe(false)
		expect(recordsMigrationBookmark(applicationRelease({ checker: '0.9.0-dev.48', framework: '0.9.0-dev.49' }))).toBe(true)
	})
})

describe("the gates read the application's pin (applicationRelease), never the newer reader", () => {
	const fromGates = (release: string) => [capsJobSegments, servesAlarms, servesDataOperations, servesRawSql].map((gate) => gate(release))
	const minorGates = (release: string) => [runsInObject, pinsGeneratedEntry, servesOps].map((gate) => gate(release))

	for (const framework of PUBLISHED_PRERELEASES) {
		test(`a ${framework} pin read by a 0.9.0 reader passes no releaseFrom gate`, () => {
			const release = applicationRelease({ checker: '0.9.0', framework })
			expect(fromGates(release)).toEqual([false, false, false, false])
			expect(minorGates(release)).toEqual([true, true, true])
		})
	}

	test('a 0.9.0-dev.5 pin passes every gate', () => {
		const release = applicationRelease({ checker: '0.9.0', framework: '0.9.0-dev.5' })
		expect([...fromGates(release), ...minorGates(release)]).toEqual([true, true, true, true, true, true, true])
	})

	test("an access without a pin is the oldest release of its reader's minor: the minor gates hold, the others fail closed", () => {
		expect(applicationRelease({ checker: '0.9.0' })).toBe('0.9.0-0')
		expect(fromGates('0.9.0-0')).toEqual([false, false, false, false])
		expect(minorGates('0.9.0-0')).toEqual([true, true, true])
		expect(applicationRelease({ checker: '0.8.4' })).toBe('0.8.0-0')
		expect(minorGates('0.8.0-0')).toEqual([false, false, false])
	})
})

describe('servesLive (ADR-0105)', () => {
	const cases: ReadonlyArray<readonly [string, boolean]> = [
		[LIVE_SINCE, true],
		['0.9.0', true],
		['0.9.0-dev.114', false],
		['0.9.0-dev.113', false],
		[SERVICES_SINCE, false],
		['0.9.0-0', false],
		...PUBLISHED_PRERELEASES.map((release): readonly [string, boolean] => [release, false]),
	]
	for (const [release, expected] of cases) {
		test(`${release} ${expected ? 'has' : 'has no'} hub of live connections`, () => {
			expect(servesLive(release)).toBe(expected)
		})
	}
})

describe('servesServices (ADR-0097)', () => {
	const cases: ReadonlyArray<readonly [string, boolean]> = [
		[SERVICES_SINCE, true],
		['0.9.0', true],
		['0.9.0-dev.90', false],
		['0.9.0-dev.49', false],
		['0.9.0-0', false],
		...PUBLISHED_PRERELEASES.map((release): readonly [string, boolean] => [release, false]),
	]
	for (const [release, expected] of cases) {
		test(`${release} ${expected ? 'serves' : 'serves no'} private service`, () => {
			expect(servesServices(release)).toBe(expected)
		})
	}

	test('a contract that declares a service is refused below the gate, and one without passes there', () => {
		const solver = { image: `docker.io/library/python@sha256:${'a'.repeat(64)}`, port: 8080, vcpu: null, memoryMib: null, maxInstances: 1, egress: [] }
		const serving: ContractArtifact = { ...notesArtifact, services: { solver } }
		const gates = { capsSegments: true, servesSql: true }
		expect(() => assertCloudflareContract(serving, { ...gates, servesServices: false })).toThrow(
			`cloudflare: the contract declares the private service \`solver\`, which an application on Cloudflare runs from framework ${SERVICES_SINCE} on, deployed through Control; upgrade its framework`,
		)
		expect(() => assertCloudflareContract(serving, { ...gates, servesServices: true })).not.toThrow()
		expect(() => assertCloudflareContract(notesArtifact, { ...gates, servesServices: false })).not.toThrow()
	})
})

describe('a relay on Cloudflare (ADR-0100)', () => {
	const gates = { capsSegments: true, servesSql: true, servesServices: true }
	const shape: SchemaShape = { type: 'object', fields: {} }
	const relaying = (stepMs: number, relayMs: number): ContractArtifact => ({
		...notesArtifact,
		mounts: {
			...notesArtifact.mounts,
			upstream: {
				kind: 'relay',
				prefix: '/upstream',
				methods: ['GET'],
				timeoutMs: relayMs,
				steps: { authorize: { input: shape, output: shape, timeoutMs: stepMs } },
			},
		},
	})

	test("a step runs in the object's transaction, so one longer than a handler may run is refused", () => {
		expect(() => assertCloudflareContract(relaying(CLOUDFLARE_MAX_HANDLER_MS + 1, 60_000), gates)).toThrow(
			`cloudflare: relay \`upstream\` step \`authorize\` runs up to ${
				CLOUDFLARE_MAX_HANDLER_MS + 1
			} ms, and a handler on Cloudflare runs at most ${CLOUDFLARE_MAX_HANDLER_MS} ms: it holds its Durable Object's transaction`,
		)
		expect(() => assertCloudflareContract(relaying(CLOUDFLARE_MAX_HANDLER_MS, 60_000), gates)).not.toThrow()
	})

	test("the relay's own handler runs in the Worker, outside any transaction, so its time is not capped", () => {
		expect(() => assertCloudflareContract(relaying(10_000, 300_000), gates)).not.toThrow()
	})
})

describe('needsMinuteTick', () => {
	const collectionsOnly: ContractArtifact = { ...notesArtifact, jobs: {}, fileKinds: {} }

	test('legacy file collections alone get no tick: the object schedules no sweep of theirs', () => {
		expect(Object.keys(collectionsOnly.files).length).toBeGreaterThan(0)
		expect(needsMinuteTick(collectionsOnly)).toBe(false)
	})

	test('a job or a file kind gets the tick', () => {
		expect(Object.keys(notesArtifact.jobs).length).toBeGreaterThan(0)
		expect(needsMinuteTick({ ...collectionsOnly, jobs: notesArtifact.jobs })).toBe(true)
		expect(needsMinuteTick({ ...collectionsOnly, fileKinds: { photo: { types: ['image/png'], maxBytes: 1024 } } })).toBe(true)
	})
})
