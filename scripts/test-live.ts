// `bun scripts/test-live.ts <file>…`: runs live suites, the ones that skip without a real backend, where CI supplies that
// backend. `bun test` passes when everything was skipped; here a skipped test, or a run without tests, fails, so a
// renamed variable or a missing binary cannot turn the check green.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

/** Why a run's JUnit report is no proof that every test ran, or undefined when it is one. */
export function notRun(report: string): string | undefined {
	const totals = /<testsuites\b[^>]*>/.exec(report)?.[0]
	const count = (name: string): number => Number(new RegExp(` ${name}="(\\d+)"`).exec(totals ?? '')?.[1] ?? Number.NaN)
	const [tests, skipped] = [count('tests'), count('skipped')]
	if (Number.isNaN(tests) || Number.isNaN(skipped)) return 'the report names no totals'
	if (tests === 0) return 'no test ran'
	return skipped === 0 ? undefined : `${skipped} of ${tests} tests were skipped`
}

if (import.meta.main) {
	const directory = await mkdtemp(join(tmpdir(), 'fabrika-test-live-'))
	try {
		const report = join(directory, 'report.xml')
		const command = [process.execPath, 'test', ...Bun.argv.slice(2), '--reporter=junit', `--reporter-outfile=${report}`]
		const exitCode = await Bun.spawn(command, { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }).exited
		const problem = exitCode === 0 ? notRun(await Bun.file(report).text()) : undefined
		if (problem !== undefined) console.error(`test-live failed: ${problem}; a live suite runs whole here`)
		process.exitCode = problem === undefined ? exitCode : 1
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}
