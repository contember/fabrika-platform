// The ClamAV scanner of the scan pass: how clamscan's answer becomes verdicts, and that every way a run can go wrong
// — no binary, a timeout, a flood of output, an object that cannot be read — gives no clean verdict. Stand-in
// binaries cover the failures; a REAL clamscan runs the rest when FABRIKA_TEST_CLAMSCAN_BIN names one (on PATH as
// `clamscan`, or a wrapper running the `clamav/clamav` image with the batch directory mounted at its own path).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clamscanArguments, clamscanScanner, clamscanVerdicts } from '../files/clamscan'
import type { ScanBatchResult, ScanObject } from '../files/scan'
import { CLEAN_PDF, EICAR, encryptedZip } from './fixtures/scan-samples'

const CLAMSCAN_VAR = 'FABRIKA_TEST_CLAMSCAN_BIN'
const clamscan = process.env[CLAMSCAN_VAR] ?? ''

if (clamscan === '') {
	console.warn(
		`clamscan.test.ts skipped its real-ClamAV half: set ${CLAMSCAN_VAR} to a clamscan binary, or to a wrapper that runs`
			+ ' `docker run --rm --network none -v "$dir:$dir" --entrypoint clamscan clamav/clamav:1.4 "$@"` with $dir the directory of its last argument',
	)
}

function object(id: string, bytes: Uint8Array<ArrayBuffer> | string): ScanObject {
	return { id, open: () => Promise.resolve(new Response(bytes).body ?? new ReadableStream()) }
}

const id = (): string => Bun.randomUUIDv7()

function verdicts(result: ScanBatchResult): ReadonlyMap<string, unknown> {
	if (!result.ok) {
		throw new Error(`the batch failed: ${result.failure}`)
	}
	return result.verdicts
}

describe("clamscan's answer", () => {
	const a = id()
	const b = id()
	const paths = new Map([[a, `/tmp/x/${a}`], [b, `/tmp/x/${b}`]])

	test('only an exact OK line is clean; a FOUND line names its signature; anything else is no verdict', () => {
		expect(verdicts(clamscanVerdicts(paths, 1, `/tmp/x/${a}: OK\n/tmp/x/${b}: Eicar-Test-Signature FOUND\n`, ''))).toEqual(
			new Map([[a, { kind: 'clean' }], [b, { kind: 'infected', signature: 'Eicar-Test-Signature' }]]),
		)
		expect(verdicts(clamscanVerdicts(paths, 0, `/tmp/x/${a}: Empty file\n/tmp/x/${b}: OK (but not quite)\n`, ''))).toEqual(
			new Map([[a, { kind: 'unscanned' }], [b, { kind: 'unscanned' }]]),
		)
	})

	test('a truncated answer leaves a file without a verdict, and a second line for one file makes it unscanned', () => {
		expect(verdicts(clamscanVerdicts(paths, 0, `/tmp/x/${a}: OK\n`, ''))).toEqual(new Map([[a, { kind: 'clean' }]]))
		expect(verdicts(clamscanVerdicts(paths, 1, `/tmp/x/${a}: OK\n/tmp/x/${a}: Eicar-Test-Signature FOUND\n`, '')).get(a)).toEqual({
			kind: 'unscanned',
		})
	})

	test('any other exit fails the whole batch, even with OK lines, by a fixed code', () => {
		const ok = `/tmp/x/${a}: OK\n`
		expect(clamscanVerdicts(paths, 2, `${ok}ERROR: Virus database is older than 3 days!\n`, '')).toEqual({ ok: false, failure: 'signatures_stale' })
		expect(clamscanVerdicts(paths, 2, '', 'LibClamAV Error: cl_load(): No such file or directory: /var/lib/clamav')).toEqual({
			ok: false,
			failure: 'signatures_missing',
		})
		expect(clamscanVerdicts(paths, 137, ok, '')).toEqual({ ok: false, failure: 'scanner_killed' })
		expect(clamscanVerdicts(paths, 139, ok, '')).toEqual({ ok: false, failure: 'scanner_failed' })
	})

	// What clamscan 1.4.7 printed for a cut or changed .cvd, random bytes, a bad text file and an unreadable file.
	test.each([
		["ERROR: Can't verify database integrity\n", "LibClamAV Error: Can't load /var/lib/clamav/bytecode.cvd: Can't verify database integrity\n"],
		['ERROR: Broken or not a CVD file\n', 'LibClamAV Error: cl_cvdgetage: cvdgetfileage() failed for /var/lib/clamav/main.cvd\n'],
		['ERROR: Malformed database\n', 'LibClamAV Error: Problem parsing database at line 1\n'],
		["ERROR: Can't open file or directory\n", "LibClamAV Error: cvdgetfileage: Can't open file /var/lib/clamav/bytecode.cvd\n"],
	])('signatures that do not load are no fault of the files: %j', (stdout, stderr) => {
		expect(clamscanVerdicts(paths, 2, stdout, stderr)).toEqual({ ok: false, failure: 'signatures_unusable' })
	})

	test('an error that names a file of the batch is not the signatures', () => {
		expect(clamscanVerdicts(paths, 2, `WARNING: /tmp/x/${a}: Can't access file\n`, '')).toEqual({ ok: false, failure: 'scanner_failed' })
	})

	// What clamscan 1.4.7 printed on a full disk or without a temporary directory; every file held a signature.
	test.each([
		['a missing directory', 0, 'OK', "LibClamAV Error: Can't create temporary directory for scan: /tmp/20261225_191127-scantemp.37074379c4.\n"],
		[
			'a PDF stream on a full disk',
			0,
			'OK',
			'LibClamAV Error: cli_writen: write error: No space left on device\nLibClamAV Error: pdf_decodestream_internal: failed to write decoded stream content to output file\n',
		],
		['an SVG on a full disk', 0, 'OK', 'LibClamAV Error: cli_writen: write error: No space left on device\n'],
		['a script without inodes', 0, 'OK', 'LibClamAV Error: JS-Norm: cannot open output file for writing: /tmp/x/javascript\n'],
		['an Office document on a full disk', 2, "Can't write to file ERROR", 'LibClamAV Error: cli_unzip: failed to write 8192 inflated bytes\n'],
	])('failed temporary files leave no verdict and blame no file: %s', (_, exitCode, answer, stderr) => {
		expect(clamscanVerdicts(paths, exitCode, `/tmp/x/${a}: ${answer}\n/tmp/x/${b}: OK\n`, stderr)).toEqual({
			ok: false,
			failure: 'temporary_files_failed',
		})
	})

	test("a parser's complaint about a damaged file does not fail the batch", () => {
		const stderr = 'LibClamAV Error: cli_pdf: after writing 512 bytes, got error "incorrect data check" inflating PDF stream in 4 0 obj\n'
		expect(verdicts(clamscanVerdicts(paths, 0, `/tmp/x/${a}: OK\n`, stderr))).toEqual(new Map([[a, { kind: 'clean' }]]))
	})

	test('every limit alerts instead of passing a file it could not read in full, and stale signatures fail the run', () => {
		const args = clamscanArguments('/var/lib/clamav', 1024)
		expect(args).toEqual(expect.arrayContaining([
			'--alert-encrypted=yes',
			'--alert-exceeds-max=yes',
			'--fail-if-cvd-older-than=3',
			'--max-filesize=1024',
			'--max-scansize=4096',
			'--max-recursion=10',
			'--database=/var/lib/clamav',
		]))
		expect(args.some((arg) => arg.startsWith('--max-scantime='))).toBe(true)
	})
})

describe('a clamscan run that does not complete gives no verdict', () => {
	let bin: string

	/** A stand-in clamscan: the shell script `body`. */
	async function standIn(name: string, body: string): Promise<string> {
		const path = join(bin, name)
		await Bun.write(path, `#!/bin/sh\n${body}\n`)
		await chmod(path, 0o755)
		return path
	}

	async function leftovers(directory: string): Promise<string[]> {
		return (await readdir(directory)).filter((entry) => entry.startsWith('fabrika-scan-'))
	}

	beforeAll(async () => {
		bin = await mkdtemp(join(tmpdir(), 'fabrika-clamscan-test-'))
	})

	afterAll(async () => {
		await rm(bin, { recursive: true, force: true })
	})

	test('no binary', async () => {
		const scanner = clamscanScanner({ binary: join(bin, 'absent'), directory: bin })
		expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'scanner_missing' })
	})

	test('a run past its deadline is killed, and its batch directory is removed', async () => {
		const scanner = clamscanScanner({ binary: await standIn('slow', 'sleep 30'), directory: bin, timeoutMs: 200 })
		const started = Date.now()
		expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'timeout' })
		expect(Date.now() - started).toBeLessThan(5_000)
		expect(await leftovers(bin)).toEqual([])
	})

	test('a scanner that something else killed is told from one that failed', async () => {
		const scanner = clamscanScanner({ binary: await standIn('killed', 'kill -9 $$'), directory: bin })
		expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'scanner_killed' })
	})

	test('an aborted attempt stops the run', async () => {
		const scanner = clamscanScanner({ binary: await standIn('slow-abort', 'sleep 30'), directory: bin })
		const abort = new AbortController()
		setTimeout(() => abort.abort(), 100)
		expect(await scanner.scan([object(id(), CLEAN_PDF)], abort.signal)).toEqual({ ok: false, failure: 'timeout' })
	})

	test('one deadline covers the reads: an object that never opens, or a stream that stalls, ends the run in time', async () => {
		const binary = await standIn('never-run', 'echo should not run >&2; exit 3')
		const scanner = clamscanScanner({ binary, directory: bin, timeoutMs: 200 })
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('%PDF-'))
			},
		})
		let cancelled = false
		const watched = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('%PDF-'))
			},
			cancel() {
				cancelled = true
			},
		})
		for (const open of [() => new Promise<ReadableStream<Uint8Array>>(() => {}), () => Promise.resolve(stalled), () => Promise.resolve(watched)]) {
			const started = Date.now()
			expect(await scanner.scan([{ id: id(), open }], new AbortController().signal)).toEqual({ ok: false, failure: 'timeout' })
			expect(Date.now() - started).toBeLessThan(2_000)
		}
		expect(cancelled).toBe(true)
		expect(await leftovers(bin)).toEqual([])
	})

	test('an attempt aborted before the scan starts spawns no scanner', async () => {
		const marker = join(bin, 'spawned')
		const scanner = clamscanScanner({ binary: await standIn('marks', `touch ${marker}`), directory: bin })
		const abort = new AbortController()
		abort.abort()
		expect(await scanner.scan([object(id(), CLEAN_PDF)], abort.signal)).toEqual({ ok: false, failure: 'timeout' })
		expect(await Bun.file(marker).exists()).toBe(false)
	})

	test('clamscan works in the batch directory, and its OK counts for nothing once it could not make its temporary files', async () => {
		// What clamscan 1.4.7 does: without a directory it can write to, it reads nothing, says so on stderr, answers OK and exits 0.
		const body = (temporary: string): string =>
			`temporary=${temporary}
for argument; do case "$argument" in --tempdir=*) [ -n "$temporary" ] || temporary="\${argument#--tempdir=}";; esac; done
for path; do case "$path" in /*)
	if mkdir "$temporary/scantemp" 2>/dev/null; then echo "$path: Eicar-Test-Signature FOUND"; found=1; rmdir "$temporary/scantemp"
	else echo "LibClamAV Error: Can't create temporary directory for scan: $temporary/scantemp." >&2; echo "$path: OK"; fi;;
esac; done
exit \${found:-0}`
		const file = id()
		const working = clamscanScanner({ binary: await standIn('works', body('')), directory: bin })
		expect(verdicts(await working.scan([object(file, EICAR)], new AbortController().signal)))
			.toEqual(new Map([[file, { kind: 'infected', signature: 'Eicar-Test-Signature' }]]))
		const failing = clamscanScanner({ binary: await standIn('no-temporary', body(join(bin, 'absent'))), directory: bin })
		expect(await failing.scan([object(id(), EICAR)], new AbortController().signal)).toEqual({ ok: false, failure: 'temporary_files_failed' })
		expect(await leftovers(bin)).toEqual([])
	})

	test.skipIf(!existsSync('/dev/full'))('a disk that does not take a whole object fails the batch, and no cut file reaches clamscan', async () => {
		const marker = join(bin, 'scanned')
		const scanner = clamscanScanner({
			binary: await standIn('agrees-always', `touch ${marker}; for path; do case "$path" in /*) echo "$path: OK";; esac; done`),
			directory: bin,
		})
		const file = id()
		const result = await scanner.scan([{
			id: file,
			open: async () => {
				const batch = await leftovers(bin)
				await symlink('/dev/full', join(bin, batch[0] ?? '', file))
				return new Response(EICAR).body ?? new ReadableStream()
			},
		}], new AbortController().signal)
		expect(result).toEqual({ ok: false, failure: 'temporary_files_failed' })
		expect(await Bun.file(marker).exists()).toBe(false)
		expect(await leftovers(bin)).toEqual([])
	})

	test('a run that floods its output is stopped', async () => {
		const scanner = clamscanScanner({ binary: await standIn('noisy', 'yes OK | head -c 4000000'), directory: bin })
		expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'output_overflow' })
	})

	test('a file whose object cannot be read, or breaks off, is not handed to clamscan and gets no verdict', async () => {
		// Answers OK for every path it was given: what it never saw cannot come back clean.
		const scanner = clamscanScanner({
			binary: await standIn('agrees', 'for path; do case "$path" in /*) echo "$path: OK";; esac; done'),
			directory: bin,
		})
		const good = id()
		const missing = id()
		const truncated = id()
		const broken = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new TextEncoder().encode('%PDF-'))
				controller.error(new Error('the connection dropped'))
			},
		})
		const result = await scanner.scan([
			object(good, CLEAN_PDF),
			{ id: missing, open: () => Promise.reject(new Error('the object is missing')) },
			{ id: truncated, open: () => Promise.resolve(broken) },
		], new AbortController().signal)
		expect(verdicts(result)).toEqual(new Map([[good, { kind: 'clean' }]]))
		expect(await leftovers(bin)).toEqual([])
	})
})

describe.skipIf(clamscan === '')('a real clamscan', () => {
	test('EICAR is infected, a clean PDF is clean, an encrypted archive and an oversize file are never clean', async () => {
		const scanner = clamscanScanner({ binary: clamscan, maxFileBytes: 1024 })
		const [eicar, pdf, zip, big] = [id(), id(), id(), id()]
		const result = await scanner.scan([
			object(eicar, EICAR),
			object(pdf, CLEAN_PDF),
			object(zip, encryptedZip()),
			object(big, `${CLEAN_PDF}${' '.repeat(4096)}`),
		], new AbortController().signal)
		const found = verdicts(result)
		expect(found.get(eicar)).toEqual({ kind: 'infected', signature: expect.stringContaining('Eicar') })
		expect(found.get(pdf)).toEqual({ kind: 'clean' })
		expect(found.get(zip)).toEqual({ kind: 'infected', signature: expect.stringContaining('Encrypted') })
		expect(found.get(big)).toEqual({ kind: 'infected', signature: expect.stringContaining('Limits.Exceeded') })
	}, 120_000)

	test("a damaged signature file is the signatures' failure", async () => {
		const database = await mkdtemp(join(tmpdir(), 'fabrika-clamscan-signatures-'))
		try {
			await Bun.write(join(database, 'main.cvd'), 'not a signature file'.repeat(100))
			const scanner = clamscanScanner({ binary: clamscan, database })
			expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'signatures_unusable' })
		} finally {
			await rm(database, { recursive: true, force: true })
		}
	}, 60_000)

	test('a run that cannot load its signatures in time is a timed-out batch', async () => {
		const scanner = clamscanScanner({ binary: clamscan, timeoutMs: 1 })
		expect(await scanner.scan([object(id(), CLEAN_PDF)], new AbortController().signal)).toEqual({ ok: false, failure: 'timeout' })
	}, 60_000)
})
