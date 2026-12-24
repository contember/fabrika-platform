// The cron schedules of `fabrika app dev`: the scheduler alone on a clock the test moves, then `fixtures/dev-cron/`
// served on an in-memory SQLite database and on Postgres (FABRIKA_TEST_POSTGRES_URL, skipped without it), and the
// command as a process that is stopped while a job runs. No test waits for a real minute.

import { implementationAt } from '@fabrika/app/bun'
import type { JobRunResult } from '@fabrika/app/implement'
import type { DevCronJob, KickedRuns } from '@fabrika/app/testing'
import { testDatabase } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { type AppDevCron, type AppDevServer, parseAppDevArgs, startAppDev } from '../app-dev'
import { type AppDevClock, type Cron, startCron, systemClock } from '../app-dev-cron'

setDefaultTimeout(60_000)

const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''
const FIXTURE = join(import.meta.dir, 'fixtures', 'dev-cron')
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

if (url === '') {
	console.warn('app-dev-cron.test.ts: set FABRIKA_TEST_POSTGRES_URL to run its Postgres half')
}

/** A clock that stands until the test moves it. */
class HandClock implements AppDevClock {
	#now: number
	#waiting: { readonly until: number; readonly resolve: () => void }[] = []

	constructor(at: string) {
		this.#now = Date.parse(at)
	}

	now(): number {
		return this.#now
	}

	wait(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) return resolve()
			this.#waiting.push({ until: this.#now + ms, resolve })
			signal.addEventListener('abort', () => resolve(), { once: true })
		})
	}

	/** Sets the clock back, as a correction does; what waits still waits as long. */
	back(ms: number): void {
		this.#now -= ms
		this.#waiting = this.#waiting.map((entry) => ({ ...entry, until: entry.until - ms }))
	}

	/** Moves the time in one step, as a machine that slept does, and lets what waited for it go on. */
	async advance(ms: number): Promise<void> {
		this.#now += ms
		const due = this.#waiting.filter((wait) => wait.until <= this.#now)
		this.#waiting = this.#waiting.filter((wait) => wait.until > this.#now)
		for (const wait of due) wait.resolve()
		await settled()
	}

	async minutes(count: number): Promise<void> {
		for (let minute = 0; minute < count; minute += 1) await this.advance(MINUTE)
	}
}

/** Everything that was only waiting for a promise has run. */
const settled = () => Bun.sleep(0)

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
	for (let waited = 0; waited < 20_000; waited += 20) {
		if (await holds()) return
		await Bun.sleep(20)
	}
	throw new Error(`waited 20 s: ${what}`)
}

/** Stops `what`, moving the clock past the five seconds a running job gets and the moment a cancelled one does. */
async function stopped(what: { stop(): Promise<void> }, clock: HandClock): Promise<void> {
	const stop = what.stop()
	await clock.advance(5 * SECOND)
	await clock.advance(SECOND)
	await stop
}

const Runs = z.object({ result: z.object({ jobs: z.array(z.string()) }) })

/** The jobs that recorded a run, as a page of the application reads them. */
async function runsOf(server: AppDevServer): Promise<string[]> {
	const reader = encodeURIComponent(JSON.stringify({ role: 'reader', value: null }))
	const response = await fetch(`${server.url}api/runs.list`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Cookie: `fabrika-dev-as=${reader}` },
		body: '{}',
		signal: AbortSignal.timeout(5_000),
	})
	if (response.status !== 200) throw new Error(`runs.list answered ${response.status}: ${await response.text()}`)
	return Runs.parse(await response.json()).result.jobs
}

const OK: JobRunResult = { status: 'succeeded', attempts: 1 }

/** A job whose runs the test ends by hand, or at once with `result`. */
class HandJob implements DevCronJob {
	readonly everyMinute: boolean
	readonly signals: AbortSignal[] = []
	readonly #ends: ((result: JobRunResult) => void)[] = []

	constructor(readonly name: string, readonly isDueAt: (at: Date) => boolean = () => true, public result: JobRunResult | null = OK) {
		this.everyMinute = isDueAt(new Date(0)) && isDueAt(new Date(MINUTE))
	}

	get started(): number {
		return this.signals.length
	}

	run(signal: AbortSignal): Promise<JobRunResult> {
		this.signals.push(signal)
		return this.result === null ? new Promise((resolve) => this.#ends.push(resolve)) : Promise.resolve(this.result)
	}

	async end(result: JobRunResult = OK): Promise<void> {
		const end = this.#ends.shift()
		if (end === undefined) throw new Error(`no run of ${this.name} is going`)
		end(result)
		await settled()
	}
}

const NO_KICKS: KickedRuns = { running: () => false, ended: () => Promise.resolve(), stop: () => {} }

describe('the scheduler, on a clock the test moves', () => {
	let going: { readonly cron: Cron; readonly clock: HandClock } | null = null
	afterEach(async () => {
		if (going !== null) await stopped(going.cron, going.clock)
		going = null
	})

	function scheduled(at: string, jobs: readonly HandJob[], clock = new HandClock(at), kicked = NO_KICKS) {
		const lines: string[] = []
		const cron = startCron({ jobs, kicked, clock, print: (line) => lines.push(line) })
		going = { cron, clock }
		return { clock, lines, cron }
	}

	test('a job runs once in each minute it is due, from the minute after the start', async () => {
		const every = new HandJob('every')
		const morning = new HandJob('morning', (at) => at.getUTCHours() === 6 && at.getUTCMinutes() === 0)
		const { clock } = scheduled('2026-12-24T05:58:30Z', [every, morning])
		await clock.advance(29 * SECOND)
		expect([every.started, morning.started]).toEqual([0, 0])
		await clock.advance(SECOND)
		expect([every.started, morning.started]).toEqual([1, 0])
		await clock.advance(MINUTE)
		expect([every.started, morning.started]).toEqual([2, 1])
		await clock.minutes(5)
		expect([every.started, morning.started]).toEqual([7, 1])
	})

	test('eight hours in one step run each due job once, and a missed hour not at all', async () => {
		const every = new HandJob('every')
		const missed = new HandJob('missed', (at) => at.getUTCHours() === 6)
		const { clock } = scheduled('2026-12-24T01:00:00Z', [every, missed])
		await clock.advance(8 * HOUR)
		expect([every.started, missed.started]).toEqual([1, 0])
		await clock.advance(MINUTE)
		expect(every.started).toBe(2)
	})

	test('a timer that fires a moment early runs the minute once', async () => {
		class EarlyClock extends HandClock {
			override wait(ms: number, signal: AbortSignal): Promise<void> {
				return super.wait(ms > 1 ? ms - 1 : ms, signal)
			}
		}
		const every = new HandJob('every')
		const { clock } = scheduled('', [every], new EarlyClock('2026-12-24T10:00:00Z'))
		await clock.advance(MINUTE - 1)
		expect(every.started).toBe(0)
		await clock.advance(1)
		await clock.advance(MINUTE - 1)
		expect(every.started).toBe(1)
	})

	test('a clock corrected back runs no minute twice, and one set back by hours is followed', async () => {
		const every = new HandJob('every')
		const six = new HandJob('six', (at) => at.getUTCHours() === 6 && at.getUTCMinutes() === 0)
		const { clock } = scheduled('2026-12-24T05:59:00Z', [every, six])
		await clock.advance(MINUTE)
		clock.back(2 * MINUTE)
		await clock.minutes(2)
		expect([every.started, six.started]).toEqual([1, 1])
		await clock.advance(MINUTE)
		expect([every.started, six.started]).toEqual([2, 1])
		clock.back(3 * HOUR)
		await clock.minutes(2)
		expect(every.started).toBe(4)
	})

	test('a job still running skips its minutes, which is printed once for that run', async () => {
		const slow = new HandJob('slow', () => true, null)
		const { clock, lines } = scheduled('2026-12-24T10:00:00Z', [slow])
		await clock.minutes(4)
		expect(slow.started).toBe(1)
		expect(lines).toEqual(['cron slow skipped: its previous run is still going'])
		await slow.end()
		await clock.minutes(3)
		expect(slow.started).toBe(2)
		expect(lines).toEqual([
			'cron slow skipped: its previous run is still going',
			'cron slow ok 180.0 s',
			'cron slow skipped: its previous run is still going',
		])
	})

	test('two jobs run at once; a third starts when one ends in the same minute, and not after it', async () => {
		const [one, two, three] = [new HandJob('one', () => true, null), new HandJob('two', () => true, null), new HandJob('three')]
		const { clock, lines } = scheduled('2026-12-24T10:00:00Z', [one, two, three])
		await clock.advance(MINUTE)
		expect([one.started, two.started, three.started]).toEqual([1, 1, 0])
		await clock.advance(30 * SECOND)
		await one.end()
		expect(three.started).toBe(1)
		await clock.advance(30 * SECOND)
		expect([one.started, two.started, three.started]).toEqual([2, 1, 1])
		await clock.advance(MINUTE)
		expect(three.started).toBe(1)
		expect(lines).toContain('cron three skipped: 2 other jobs ran through its minute')
		await one.end()
		// The place is free in the job's new minute, not in the one it was dropped from.
		expect(three.started).toBe(2)
	})

	test('an every-minute job prints three successes in a row, then only a run that ends another way', async () => {
		const every = new HandJob('every')
		const hourly = new HandJob('hourly', (at) => at.getUTCMinutes() % 2 === 1)
		const { clock, lines } = scheduled('2026-12-24T10:00:00Z', [every, hourly])
		const printed = async (minutes: number, name: string): Promise<string[]> => {
			lines.length = 0
			await clock.minutes(minutes)
			return lines.filter((line) => line.startsWith(`cron ${name} `))
		}
		expect(await printed(6, 'every')).toEqual([
			'cron every ok 0.0 s',
			'cron every ok 0.0 s',
			'cron every ok 0.0 s (further successful runs are not printed)',
		])
		every.result = { status: 'failed', attempts: 1, code: 'handler_failed' }
		expect(await printed(2, 'every')).toEqual(['cron every failed 0.0 s: handler_failed', 'cron every failed 0.0 s: handler_failed'])
		every.result = OK
		expect(await printed(1, 'every')).toEqual(['cron every ok 0.0 s'])
		expect(await printed(3, 'every')).toEqual(['cron every ok 0.0 s', 'cron every ok 0.0 s (further successful runs are not printed)'])
		every.result = { status: 'skipped' }
		expect(await printed(2, 'every')).toEqual(['cron every skipped: another run holds its lease'])
		every.result = OK
		expect(await printed(1, 'every')).toEqual(['cron every ok 0.0 s'])
		expect(await printed(10, 'hourly')).toHaveLength(5)
	})

	test('a run that rejects is a failed run, without its message, and the next minute tries again', async () => {
		const jobs = [new HandJob('every')]
		const { clock, lines } = scheduled('2026-12-24T10:00:00Z', jobs)
		spyOn(jobs[0] ?? new HandJob('none'), 'run').mockRejectedValueOnce(new Error('postgres://u:secret@db'))
		await clock.minutes(2)
		expect(lines).toEqual(['cron every failed 0.0 s: driver_failed', 'cron every ok 0.0 s'])
	})

	test('a stop starts nothing more, waits five seconds for a run and then cancels it', async () => {
		const [slow, stuck, waiting] = [new HandJob('slow', () => true, null), new HandJob('stuck', () => true, null), new HandJob('waiting')]
		const { clock, lines, cron } = scheduled('2026-12-24T10:00:00Z', [slow, stuck, waiting])
		await clock.advance(MINUTE)
		let stopped = false
		const stop = cron.stop().then(() => (stopped = true))
		await clock.advance(4 * SECOND)
		await slow.end()
		expect([waiting.started, stuck.signals[0]?.aborted, stopped]).toEqual([0, false, false])
		await clock.advance(SECOND)
		expect([stuck.signals[0]?.aborted, stopped]).toEqual([true, false])
		await stuck.end({ status: 'failed', attempts: 1, code: 'stopped' })
		await stop
		expect(lines).toEqual(['cron: waiting up to 5 s for slow, stuck', 'cron slow ok 4.0 s', 'cron stuck cancelled 5.0 s'])
		await clock.minutes(3)
		expect([slow.started, stuck.started, waiting.started]).toEqual([1, 1, 0])
	})

	test('a stop waits for the kicked runs too, and cancels them with the others', async () => {
		for (const inTime of [true, false]) {
			const left = Promise.withResolvers<void>()
			let told = false
			const kicked: KickedRuns = { running: () => true, ended: () => left.promise, stop: () => (told = true) }
			const { clock, lines, cron } = scheduled('', [new HandJob('every')], new HandClock('2026-12-24T10:00:00Z'), kicked)
			let stopped = false
			const stop = cron.stop().then(() => (stopped = true))
			await clock.advance(4 * SECOND)
			expect([told, stopped]).toEqual([false, false])
			if (!inTime) await clock.advance(SECOND)
			left.resolve()
			await stop
			expect([inTime, told]).toEqual([inTime, !inTime])
			expect(lines).toEqual(['cron: waiting up to 5 s for a kicked run'])
		}
	})

	test('a stop does not wait for a run that heeds nothing', async () => {
		const deaf = new HandJob('deaf', () => true, null)
		const { clock, cron } = scheduled('2026-12-24T10:00:00Z', [deaf])
		await clock.advance(MINUTE)
		await stopped(cron, clock)
		expect(deaf.signals[0]?.aborted).toBe(true)
	})

	test("the system's clock waits, and stops waiting when it is told to", async () => {
		const before = performance.now()
		await systemClock.wait(20, new AbortController().signal)
		expect(performance.now() - before).toBeGreaterThanOrEqual(15)
		const stopped = new AbortController()
		const wait = systemClock.wait(HOUR, stopped.signal)
		stopped.abort()
		await wait
		await systemClock.wait(HOUR, stopped.signal)
	})
})

test('the arguments: --cron names jobs, --no-cron runs none, and the two exclude each other', () => {
	expect(parseAppDevArgs([]).cron).toBe('all')
	expect(parseAppDevArgs(['--no-cron']).cron).toBe('none')
	expect(parseAppDevArgs(['--cron=every', '--cron', 'morning']).cron).toEqual(['every', 'morning'])
	expect(() => parseAppDevArgs(['--cron='])).toThrow('--cron names a cron job')
	expect(() => parseAppDevArgs(['--no-cron', '--cron=every'])).toThrow('--no-cron runs no job on its schedule')
})

const roots: string[] = []
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** The fixture as an application on Cloudflare, whose data layer is SQLite. */
function onSqlite(): string {
	const root = mkdtempSync(join(tmpdir(), 'fabrika-app-dev-cron-'))
	roots.push(root)
	cpSync(FIXTURE, root, { recursive: true })
	symlinkSync(join(import.meta.dir, '..', '..', 'node_modules'), join(root, 'node_modules'))
	writeFileSync(
		join(root, 'fabrika.config.ts'),
		"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'ticker', resources: () => [] })\n",
	)
	return root
}

for (const dialect of ['sqlite', 'postgres'] as const) {
	describe.skipIf(dialect === 'postgres' && url === '')(`the served application on ${dialect}`, () => {
		let server: AppDevServer | null = null
		let time = new HandClock('2026-12-24T00:00:00Z')
		// Not at load: the other dialect's half restores the console when it is done.
		let printed: ReturnType<typeof spyOn<Console, 'error'>>
		beforeAll(() => {
			printed = spyOn(console, 'error').mockImplementation(() => {})
		})
		const output = (): string => printed.mock.calls.map((call) => call.join(' ')).join('\n')
		afterEach(async () => {
			if (server !== null) await stopped(server, time)
			server = null
			printed.mockClear()
		})
		afterAll(() => printed.mockRestore())

		async function serve(cron: AppDevCron | undefined, at: string): Promise<{ readonly clock: HandClock; ran(): Promise<string[]> }> {
			const root = dialect === 'sqlite' ? onSqlite() : FIXTURE
			const { default: app } = await implementationAt(join(root, 'src', 'app.ts'))()
			const clock = new HandClock(at)
			time = clock
			const started = await startAppDev(app, {
				root,
				port: 0,
				host: '127.0.0.1',
				env: { FABRIKA_TEST_POSTGRES_URL: dialect === 'postgres' ? url : '' },
				seed: null,
				...(cron === undefined ? {} : { cron }),
				clock,
			})
			server = started
			return { clock, ran: () => runsOf(started) }
		}

		test('an every-minute job runs when the minute comes, and the page reads what it wrote', async () => {
			const { clock, ran } = await serve(['every', 'morning'], '2026-12-24T05:58:30Z')
			expect(server?.cron).toEqual(['every', 'morning'])
			expect(await ran()).toEqual([])
			await clock.advance(MINUTE)
			await until('the first run', () => output().includes('cron every ok'))
			expect(await ran()).toEqual(['every'])
			await clock.advance(MINUTE)
			await until('the morning run', () => output().includes('cron morning ok'))
			await until('the second run', async () => (await ran()).length === 3)
			expect(await ran()).toEqual(['every', 'every', 'morning'])
		})

		test('a job that throws prints its stack; the server goes on, and so does the next minute', async () => {
			const { clock, ran } = await serve(['broken'], '2026-12-24T10:00:00Z')
			for (const attempt of [1, 2]) {
				await clock.advance(MINUTE)
				await until(`failed run ${attempt}`, () => output().split('cron broken failed 0.0 s: handler_failed').length === attempt + 1)
			}
			expect(output().split("fabrika app dev: job 'broken' attempt 1 threw")).toHaveLength(3)
			expect(output()).toContain('the broken job threw on purpose')
			expect(output()).toContain('dev-cron')
			expect(await ran()).toEqual([])
		})

		test('--no-cron runs nothing in ten minutes', async () => {
			const { clock, ran } = await serve('none', '2026-12-24T10:00:00Z')
			expect(server?.cron).toEqual([])
			await clock.minutes(10)
			expect(await ran()).toEqual([])
			expect(output()).not.toContain('cron ')
		})

		test('a run a scheduled job kicked, which that job waits for, is told to stop before the database closes', async () => {
			const { clock } = await serve(['kicker'], '2026-12-24T06:59:00Z')
			await clock.advance(MINUTE)
			await until('the kicked job', () => output().includes('the waiting job waits'))
			const stop = server?.stop()
			server = null
			await until('the wait', () => output().includes('cron: waiting up to 5 s for kicker'))
			expect(output()).not.toContain('told to stop')
			await clock.advance(5 * SECOND)
			await until('the signal', () => output().includes('the waiting job was told to stop'))
			await stop
			expect(output()).not.toContain('driver_failed')
		})

		test('a cancelled run ends as stopped, so the database closes behind it', async () => {
			const { clock } = await serve(['deaf'], '2026-12-24T10:00:00Z')
			await clock.advance(MINUTE)
			await until('the job', () => output().includes('the deaf job sleeps'))
			const stop = server?.stop()
			server = null
			await until('the wait', () => output().includes('cron: waiting up to 5 s for deaf'))
			await clock.advance(5 * SECOND)
			await until('the cancelled run', () => output().includes('cron deaf cancelled'))
			await stop
		})
	})
}

test.skipIf(url === '')('two jobs in a long query leave a connection for a page and for their cancellation', async () => {
	const log = spyOn(console, 'error').mockImplementation(() => {})
	const admin = new SQL({ url, adapter: 'postgres', max: 1 })
	/** The backends asleep in this server's jobs, by the table only its schema has. */
	const asleep = async (): Promise<number> => {
		const [row] = await admin.unsafe(
			"SELECT count(*)::int AS count FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%pg_sleep(600) is null as slept%' AND pid <> pg_backend_pid()",
		)
		return z.object({ count: z.number() }).parse(row).count
	}
	const clock = new HandClock('2026-12-24T10:00:00Z')
	const { default: app } = await implementationAt(join(FIXTURE, 'src', 'app.ts'))()
	const server = await startAppDev(app, {
		root: FIXTURE,
		port: 0,
		host: '127.0.0.1',
		env: { FABRIKA_TEST_POSTGRES_URL: url },
		seed: null,
		cron: ['every', 'sleeper', 'dozer'],
		clock,
	})
	try {
		const before = await asleep()
		// The first minute writes the row the query sleeps on.
		await clock.advance(MINUTE)
		await until('the row', async () => (await runsOf(server)).length === 1)
		await clock.advance(MINUTE)
		await until('both queries', async () => (await asleep()) === before + 2)
		expect((await runsOf(server)).length).toBeGreaterThan(0)
		const started = performance.now()
		await stopped(server, clock)
		expect(performance.now() - started).toBeLessThan(5_000)
		expect(await asleep()).toBe(before)
	} finally {
		await admin.close()
		log.mockRestore()
	}
})

test('an unknown job is refused before anything starts, with the jobs there are', async () => {
	const { default: app } = await implementationAt(join(FIXTURE, 'src', 'app.ts'))()
	const options = { root: FIXTURE, port: 0, host: '127.0.0.1', env: {}, seed: null, cron: ['every', 'evry'] }
	await expect(startAppDev(app, options)).rejects.toThrow(
		'app dev: --cron=evry is no cron job of the contract (jobs: every, morning, broken, deaf, sleeper, dozer, kicker, waits)',
	)
})

/**
 * The command itself as a process, on a clock whose first minute comes 200 ms after its schedules start; `atStop` is
 * code it runs when it is stopped.
 */
function command(root: string, args: readonly string[], { env = {}, atStop = '' }: { env?: Record<string, string>; atStop?: string } = {}) {
	const folder = mkdtempSync(join(tmpdir(), 'fabrika-app-dev-cron-'))
	roots.push(folder)
	const script = join(folder, 'run.ts')
	writeFileSync(
		script,
		`import { runAppDevCli } from ${JSON.stringify(join(import.meta.dir, '..', 'app-dev.ts'))}
import { systemClock } from ${JSON.stringify(join(import.meta.dir, '..', 'app-dev-cron.ts'))}
let ahead: number | undefined
process.once('SIGINT', () => { ${atStop} })
await runAppDevCli(${JSON.stringify(['--port=0', ...args])}, {
	now: () => Date.now() + (ahead ??= 60_000 - (Date.now() % 60_000) - 200),
	wait: systemClock.wait,
})
`,
	)
	const child = Bun.spawn([process.execPath, script], {
		cwd: root,
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'pipe',
		env: { PATH: process.env['PATH'] ?? '', ...env },
	})
	let stderr = ''
	const read = (async () => {
		for await (const chunk of child.stderr) stderr += new TextDecoder().decode(chunk)
	})()
	return {
		output: () => stderr,
		/** Sends SIGINT and answers how the process ended, and how long that took. */
		async interrupt(): Promise<{ readonly code: number; readonly took: number }> {
			const signalled = performance.now()
			child.kill('SIGINT')
			const code = await child.exited
			const took = performance.now() - signalled
			await read
			return { code, took }
		},
		[Symbol.dispose]: () => child.kill('SIGKILL'),
	}
}

test('SIGINT while a job runs ends the process within six seconds, though the job heeds no signal', async () => {
	using dev = command(onSqlite(), ['--cron=deaf'])
	await until('the job', () => dev.output().includes('the deaf job sleeps'))
	expect(dev.output()).toContain('fabrika app dev: cron jobs on their schedules (UTC): 1; --no-cron runs none')
	const { code, took } = await dev.interrupt()
	expect(dev.output()).toContain('cron: waiting up to 5 s for deaf')
	expect(dev.output()).toContain('cron deaf cancelled')
	expect(code).toBe(0)
	expect(took).toBeGreaterThan(4_500)
	expect(took).toBeLessThan(6_000)
})

test('a process with work of its own left at SIGINT is not cut short, with the schedules and without them', async () => {
	const root = onSqlite()
	const atStop = "setTimeout(() => console.error('the work ended'), 1_500)"
	for (const [arg, ready] of [['--cron=every', 'cron every ok'], ['--no-cron', 'stop with Ctrl-C']] as const) {
		using dev = command(root, [arg], { atStop })
		await until('the server', () => dev.output().includes(ready))
		const { code, took } = await dev.interrupt()
		expect([arg, code, dev.output().includes('the work ended')]).toEqual([arg, 0, true])
		expect(took).toBeLessThan(5_000)
	}
})

test.skipIf(url === '')('SIGINT ends the process in time though the drop of its schema waits, and the next start drops it', async () => {
	const admin = new SQL({ url, adapter: 'postgres', max: 1 })
	const schemas = async (): Promise<string[]> => {
		const rows = await admin.unsafe("SELECT schemaname AS name FROM pg_tables WHERE tablename = 'runs' AND starts_with(schemaname, 'app_test_')")
		return z.array(z.object({ name: z.string() })).parse([...rows]).map((row) => row.name)
	}
	try {
		const before = await schemas()
		using dev = command(FIXTURE, ['--cron=every'], { env: { FABRIKA_TEST_POSTGRES_URL: url } })
		await until('the job', () => dev.output().includes('cron every ok'))
		const [schema = ''] = (await schemas()).filter((name) => !before.includes(name))
		await admin.begin(async (tx) => {
			await tx.unsafe(`LOCK TABLE "${schema}".runs IN ACCESS SHARE MODE`)
			const { code, took } = await dev.interrupt()
			expect(code).toBe(0)
			expect(took).toBeGreaterThan(5_000)
			expect(took).toBeLessThan(6_000)
		})
		const next = await testDatabase({ migrations: join(FIXTURE, 'db', 'migrations'), label: 'app-dev-cron.test.ts' })
		await next?.close()
		expect(await schemas()).not.toContain(schema)
	} finally {
		await admin.close()
	}
})
