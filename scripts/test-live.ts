// `bun scripts/test-live.ts <file>…`: runs live suites, the ones that skip without a real backend, where CI supplies that
// backend. `bun test` passes when everything was skipped, and ignores a file that does not exist beside one that does. Here
// a skipped test or a named file without tests fails, so a renamed variable or suite cannot turn the check green.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

const attribute = (tag: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1]

/** Why a run's JUnit report is no proof that every test of `files` ran, or undefined when it is one. */
function notRun(report: string, files: readonly string[]): string | undefined {
	const totals = /<testsuites\b[^>]*>/.exec(report)?.[0]
	const skipped = attribute(totals ?? '', 'skipped')
	if (totals === undefined || skipped === undefined) return 'the report names no totals'
	if (skipped !== '0') return `${skipped} of ${attribute(totals, 'tests')} tests were skipped`
	const suites = report.match(/<testsuite\b[^>]*>/g) ?? []
	const ran = new Set(suites.filter((suite) => Number(attribute(suite, 'tests')) > 0).map((suite) => resolve(ROOT, attribute(suite, 'file') ?? '')))
	const silent = files.find((file) => !ran.has(resolve(ROOT, file)))
	return silent === undefined ? undefined : `no test of ${silent} ran`
}

if (import.meta.main) {
	const files = Bun.argv.slice(2)
	// Without a file, `bun test` would run the whole repository.
	if (files.length === 0) throw new Error('test-live needs the files to run')
	const directory = await mkdtemp(join(tmpdir(), 'fabrika-test-live-'))
	try {
		const report = join(directory, 'report.xml')
		const command = [process.execPath, 'test', ...files, '--reporter=junit', `--reporter-outfile=${report}`]
		const exitCode = await Bun.spawn(command, { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }).exited
		const problem = exitCode === 0 ? notRun(await Bun.file(report).text(), files) : undefined
		if (problem !== undefined) console.error(`test-live failed: ${problem}; a live suite runs whole here`)
		process.exitCode = problem === undefined ? exitCode : 1
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}
