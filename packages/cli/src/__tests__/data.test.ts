import { OPS_ROW_COUNT_CAP, type OpsContentView, opsImportDigest, type OpsView, readOpsDumpManifest, sha256Hex } from '@fabrika/auth-core'
import type { DataBackupDto, DataOperationDto, DataOriginalsDto, DataOriginalsErasureDto } from '@fabrika/control-contract'
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '..'
import { ApprovalPendingError } from '../control.js'
import { ENV_USAGE, runEnvCli } from '../data.js'

const CONTROL_ENV = { FABRIKA_CONTROL_URL: 'https://control.example', FABRIKA_CONTROL_KEY: 'px_test' } as const

const AT = '2026-10-24T12:00:00.000Z'
const VIEW: OpsView = {
	release: '0.9.0',
	maintenance: { mode: 'read-only', generation: 7, published: true },
	database: { sizeBytes: 4096, tables: [{ name: 'notes', rows: 12 }, { name: 'events', rows: OPS_ROW_COUNT_CAP }] },
	migrations: [{ bundle: 'fabrika', name: '0001_framework.sql', checksum: 'a'.repeat(64), appliedAt: AT }],
	scheduler: { alarm: null },
	jobs: [{ job: 'nightlyDigest', lastStatus: 'failed', lastStartedAt: AT, lastFinishedAt: AT, lastDurationMs: 120 }],
	files: [{ kind: 'avatar', status: 'live', count: 3 }],
	webhooks: [{ webhook: 'github', state: 'claimed', count: 1 }],
	bootFailure: { at: AT },
}
const CONTENT_VIEW: OpsContentView = { ...VIEW, bootFailure: { at: AT, message: 'boot failed\x1b[2J', stack: 'Error: boot failed\n    at boot' } }

const OPERATION: DataOperationDto = {
	id: '0192c4a0-0000-7000-8000-000000000001',
	appId: 'notes',
	env: 'prod',
	kind: 'maintenance',
	step: 'restrict',
	targetMode: 'read-only',
	generation: 8,
	state: 'running',
	errorCode: null,
	actor: 'principal-1',
	createdAt: 1_761_307_200,
	updatedAt: 1_761_307_200,
	finishedAt: null,
	recoversOperationId: null,
	resolution: null,
	runId: null,
	recordsBookmark: false,
	migrationFailure: null,
	revertRunId: null,
	candidateRecovered: false,
	rewound: false,
	rewindRefusal: null,
	filesRefusal: null,
	rollbackAndOpen: false,
	importDump: null,
	importRefusal: null,
	filesFrom: null,
	restoreBackup: null,
}
const STUCK_ID = '0192c4a0-0000-7000-8000-0000000000aa'
const OPERATION_LINE = `${OPERATION.id}\tmaintenance\trunning\trestrict\tread-only\t8\t-\t2025-10-24T12:00:00.000Z`

interface Captured {
	readonly url: string
	readonly authorization: string | null
	readonly redirect: RequestRedirect | undefined
	readonly body: unknown
}

const realFetch = globalThis.fetch

/** Bun's `fetch` carries `preconnect`, so a stub must too — and borrowing the real one beats a cast. */
const asFetch = (handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch =>
	Object.assign(handler, { preconnect: realFetch.preconnect })

/** A fake Control: answers every request with one envelope and status, and records what the client sent. */
const fakeControl = (envelope: unknown, status = 200): { calls: Captured[] } => {
	const calls: Captured[] = []
	globalThis.fetch = asFetch(async (input, init) => {
		const raw = init?.body
		calls.push({
			url: String(input),
			authorization: new Headers(init?.headers).get('authorization'),
			redirect: init?.redirect,
			body: typeof raw === 'string' ? JSON.parse(raw) : null,
		})
		return new Response(JSON.stringify(envelope), { status, headers: { 'content-type': 'application/json' } })
	})
	return { calls }
}

/** Run `run` and collect what it printed to stdout (`console.info`) and to stderr (`console.warn`). */
const captureOutput = async (run: () => Promise<void>): Promise<{ out: string; err: string }> => {
	const out: string[] = []
	const err: string[] = []
	const info = console.info
	const warn = console.warn
	console.info = (...args: unknown[]) => void out.push(args.map((arg) => String(arg)).join(' '))
	console.warn = (...args: unknown[]) => void err.push(args.map((arg) => String(arg)).join(' '))
	try {
		await run()
	} finally {
		console.info = info
		console.warn = warn
	}
	return { out: out.join('\n'), err: err.join('\n') }
}

afterEach(() => {
	globalThis.fetch = realFetch
})

describe('env routing and help', () => {
	test('`fabrika env --help` and a bare `fabrika env` print the usage, which names every command', async () => {
		const help = await captureOutput(() => runCli(['env', '--help']))
		const bare = await captureOutput(() => runEnvCli(undefined, [], CONTROL_ENV))
		expect(help.out).toBe(ENV_USAGE)
		expect(bare.out).toBe(ENV_USAGE)
		for (
			const form of [
				'env inspect <app> <env>',
				'env maintenance <app> <env>',
				'env operations <app> <env>',
				'env recover <app> <env>',
				'env backups <app> <env>',
				'env backups schedule <app> <env> [on|off]',
				'env restore <app> <env> --at=<time>',
				'env relocate-files <app> <env>',
				'env move-into-jurisdiction <app> <env>',
				'env erase-originals <app> <env>',
				'env import <app> <env> <file.sqlite>',
			]
		) {
			expect(ENV_USAGE).toContain(form)
		}
	})

	test('the top-level usage lists the env area', async () => {
		const { out } = await captureOutput(() => runCli(['--help']))
		expect(out).toContain(
			'fabrika env <inspect|maintenance|operations|recover|backups|restore|relocate-files|move-into-jurisdiction|erase-originals|import>',
		)
	})

	test('routes `fabrika env <command>` to the area, with the key from the process environment', async () => {
		const control = fakeControl({ result: VIEW })
		const previous = process.env['FABRIKA_CONTROL_KEY']
		process.env['FABRIKA_CONTROL_KEY'] = 'px_routed'
		try {
			await captureOutput(() => runCli(['env', 'inspect', 'notes', 'prod', '--url=https://elsewhere.example']))
		} finally {
			if (previous === undefined) delete process.env['FABRIKA_CONTROL_KEY']
			else process.env['FABRIKA_CONTROL_KEY'] = previous
		}
		expect(control.calls[0]).toMatchObject({ url: 'https://elsewhere.example/api/rpc', authorization: 'Bearer px_routed' })
	})

	test('refuses an unknown command, a wrong number of arguments, an unknown option and a misplaced --content', async () => {
		fakeControl({ result: VIEW })
		await expect(runEnvCli('backup', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Unknown env command: backup')
		await expect(runEnvCli('inspect', ['notes'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env inspect <app> <env>')
		await expect(runEnvCli('inspect', ['notes', 'prod', 'extra'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env inspect <app> <env>')
		await expect(runEnvCli('inspect', ['notes', 'prod', '--app=notes'], CONTROL_ENV)).rejects.toThrow('Unknown option: --app=notes')
		await expect(runEnvCli('operations', ['notes', 'prod', '--content'], CONTROL_ENV)).rejects.toThrow('--content applies to `env inspect` only')
		await expect(runEnvCli('operations', ['notes', 'prod', `--at=${AT}`], CONTROL_ENV)).rejects.toThrow('--at applies to `env restore` only')
	})
})

describe('env credentials', () => {
	test('requires the control key from the environment and an origin from --url or the environment', async () => {
		await expect(runEnvCli('inspect', ['notes', 'prod'], { FABRIKA_CONTROL_URL: 'https://control.example' }))
			.rejects.toThrow('FABRIKA_CONTROL_KEY is required')
		await expect(runEnvCli('inspect', ['notes', 'prod'], { FABRIKA_CONTROL_KEY: 'px_test' }))
			.rejects.toThrow('Pass --url=<origin> or set FABRIKA_CONTROL_URL')
	})

	test("sends the key as a bearer to Control's RPC path and follows no redirect", async () => {
		const control = fakeControl({ result: VIEW })
		await captureOutput(() => runEnvCli('inspect', ['notes', 'prod'], { ...CONTROL_ENV, FABRIKA_CONTROL_URL: 'https://control.example/' }))
		expect(control.calls).toHaveLength(1)
		expect(control.calls[0]).toMatchObject({ url: 'https://control.example/api/rpc', authorization: 'Bearer px_test', redirect: 'manual' })
	})
})

describe('env inspect', () => {
	test('calls data.view and prints one keyed row per fact of the view', async () => {
		const control = fakeControl({ result: VIEW })
		const { out, err } = await captureOutput(() => runEnvCli('inspect', ['notes', 'prod'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.view', input: { appId: 'notes', env: 'prod' } })
		expect(out).toBe([
			'release\t0.9.0',
			'mode\tread-only',
			'generation\t7',
			'published\tyes',
			'databaseBytes\t4096',
			'table\tnotes\t12',
			`table\tevents\t${OPS_ROW_COUNT_CAP}+`,
			`migration\tfabrika\t0001_framework.sql\t${AT}`,
			'alarm\t-',
			`job\tnightlyDigest\tfailed\t${AT}\t${AT}\t120`,
			'file\tavatar\tlive\t3',
			'webhook\tgithub\tclaimed\t1',
			`bootFailure\t${AT}`,
		].join('\n'))
		expect(err).toBe('')
	})

	test('an object that never published a transition shows its generation as -', async () => {
		fakeControl({ result: { ...VIEW, maintenance: { mode: 'open', generation: null, published: false }, bootFailure: null } })
		const { out } = await captureOutput(() => runEnvCli('inspect', ['notes', 'prod'], CONTROL_ENV))
		expect(out).toContain('mode\topen\ngeneration\t-\npublished\tno')
		expect(out).toContain('bootFailure\t-')
	})

	test('--json prints the view as JSON', async () => {
		fakeControl({ result: VIEW })
		const { out } = await captureOutput(() => runEnvCli('inspect', ['notes', 'prod', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual(VIEW)
	})

	test('--content calls data.content and prints the boot failure message, with terminal control characters cut out', async () => {
		const control = fakeControl({ result: CONTENT_VIEW })
		const { out } = await captureOutput(() => runEnvCli('inspect', ['notes', 'prod', '--content'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.content', input: { appId: 'notes', env: 'prod' } })
		expect(out.endsWith(`bootFailure\t${AT}\n\nboot failed[2J\nError: boot failed\n    at boot`)).toBe(true)

		fakeControl({ result: CONTENT_VIEW })
		const json = await captureOutput(() => runEnvCli('inspect', ['notes', 'prod', '--content', '--json'], CONTROL_ENV))
		expect(JSON.parse(json.out)).toEqual(CONTENT_VIEW)
	})

	test('refuses a view that does not parse, and a content field in the metadata view', async () => {
		fakeControl({ result: { ...VIEW, release: 'latest' } })
		await expect(runEnvCli('inspect', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Control returned an unreadable data view')
		fakeControl({ result: CONTENT_VIEW })
		await expect(runEnvCli('inspect', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Control returned an unreadable data view')
	})

	test('a refusal keeps its type, so "not found or not allowed" reads apart from an outage', async () => {
		fakeControl({ error: { type: 'not_found', message: 'app env not found' } }, 404)
		await expect(runEnvCli('inspect', ['notes', 'prod', '--content'], CONTROL_ENV)).rejects.toThrow('not_found: app env not found')
	})
})

describe('env maintenance', () => {
	test('starts a maintenance operation in the mode given and prints it, pointing at the operations list while it runs', async () => {
		for (const mode of ['open', 'read-only', 'closed'] as const) {
			const control = fakeControl({ result: { ...OPERATION, targetMode: mode } })
			const { out, err } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', mode], CONTROL_ENV))
			expect(control.calls[0]?.body).toEqual({ method: 'data.start', input: { appId: 'notes', env: 'prod', kind: 'maintenance', mode } })
			expect(out).toBe(OPERATION_LINE.replace('read-only', mode))
			expect(err).toBe('follow it: fabrika env operations notes prod')
		}
	})

	test('refuses a mode an operator cannot request before anything is sent', async () => {
		const control = fakeControl({ result: OPERATION })
		await expect(runEnvCli('maintenance', ['notes', 'prod', 'inspect'], CONTROL_ENV)).rejects.toThrow(
			'The mode is one of open, read-only, closed',
		)
		expect(control.calls).toEqual([])
	})

	test('a failed operation is an answer: it prints and names the recovery on stderr', async () => {
		fakeControl({ result: { ...OPERATION, state: 'failed', errorCode: 'object_unreachable', finishedAt: 1_761_307_260 } })
		const { out, err } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))
		expect(out).toBe(OPERATION_LINE.replace('running', 'failed').replace('\t-\t', '\tobject_unreachable\t'))
		expect(err).toBe(`open the environment past it: fabrika env recover notes prod ${OPERATION.id} open`)
	})

	test('a files request refused for good is named on stderr by its status and storage code; a malformed one is refused', async () => {
		const failed = { ...OPERATION, kind: 'relocate', state: 'failed', errorCode: 'files_refused', filesRefusal: { status: 403, code: 'AccessDenied' } }
		fakeControl({ result: failed })
		const { err } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))
		expect(err.split('\n')[0]).toBe('the storage refused a files request for good: HTTP 403 AccessDenied')
		for (const filesRefusal of [{ status: 503, code: null }, { status: 403, code: 'Access\x1b[2JDenied' }]) {
			fakeControl({ result: { ...failed, filesRefusal } })
			await expect(runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV)).rejects.toThrow(
				'Control returned an unreadable data operation',
			)
		}
	})

	test("an import the clone refused is named on stderr by the clone's refusal code and table; a malformed one is refused", async () => {
		const failed = {
			...OPERATION,
			kind: 'import',
			state: 'failed',
			errorCode: 'import_failed',
			importRefusal: { code: 'part_mismatch', table: 'notes' },
		}
		fakeControl({ result: failed })
		const { err } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))
		expect(err.split('\n')[0]).toBe('the import was refused: part_mismatch (table notes)')
		fakeControl({ result: { ...failed, importRefusal: { code: 'schema_mismatch', table: null } } })
		expect((await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))).err.split('\n')[0]).toBe(
			'the import was refused: schema_mismatch',
		)
		for (const importRefusal of [{ code: 'Schema Mismatch', table: null }, { code: 'part_mismatch', table: 'no\x1b[2Jtes' }]) {
			fakeControl({ result: { ...failed, importRefusal } })
			await expect(runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV)).rejects.toThrow(
				'Control returned an unreadable data operation',
			)
		}
	})

	test("names on stderr the stored files an import's copy found missing in the source bucket, and nothing when none was", async () => {
		const copied = {
			...OPERATION,
			kind: 'import',
			state: 'succeeded',
			filesFrom: { env: 'stage', digest: 'c'.repeat(64), count: 5, copied: 3, missing: 2 },
		}
		fakeControl({ result: copied })
		const { err } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))
		expect(err).toBe("2 of 5 stored files were missing from stage's files bucket and were not copied")
		fakeControl({ result: { items: [copied], nextCursor: null } })
		expect((await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))).err).toBe(
			`${OPERATION.id}: 2 of 5 stored files were missing from stage's files bucket and were not copied`,
		)
		fakeControl({ result: { ...copied, filesFrom: { ...copied.filesFrom, copied: 5, missing: 0 } } })
		expect((await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV))).err).toBe('')
	})

	test('--json prints the operation as JSON', async () => {
		fakeControl({ result: OPERATION })
		const { out } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'closed', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual(OPERATION)
	})

	test('a 501 says the release does not offer it and that retrying will not help', async () => {
		fakeControl({ error: { type: 'internal', message: 'data operations are not available in this release' } }, 501)
		await expect(runEnvCli('maintenance', ['notes', 'prod', 'read-only'], CONTROL_ENV)).rejects.toThrow(
			'`env maintenance` is not available in this release of the control plane; retrying will not change that',
		)
	})

	test('refuses an operation that does not parse, and one of another environment', async () => {
		const refused: unknown[] = [
			{ ...OPERATION, state: 'paused' },
			{ ...OPERATION, kind: 'Relocate\x1b[2J' },
			{ ...OPERATION, step: '' },
			{ ...OPERATION, id: `${OPERATION.id}\x1b]52;c;cGF5bG9hZA==\x07` },
			{ ...OPERATION, errorCode: 'Object Unreachable' },
			{ ...OPERATION, recoversOperationId: 'stuck-1' },
			{ ...OPERATION, appId: 'other' },
			{ ...OPERATION, env: 'staging' },
		]
		for (const result of refused) {
			fakeControl({ result })
			const { out } = await captureOutput(async () => {
				await expect(runEnvCli('maintenance', ['notes', 'prod', 'closed'], CONTROL_ENV)).rejects.toThrow(
					'Control returned an unreadable data operation',
				)
			})
			expect(out).toBe('')
		}
	})

	test('prints the known fields only: a field Control adds is dropped from --json', async () => {
		fakeControl({ result: { ...OPERATION, note: 'added by a newer Control' } })
		const { out } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'closed', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual(OPERATION)
	})
})

describe('env operations', () => {
	test("lists the environment's operations, newest first, one row each", async () => {
		const older = { ...OPERATION, id: '0192c4a0-0000-7000-8000-000000000000', state: 'succeeded', step: 'open' }
		const control = fakeControl({ result: { items: [OPERATION, older], nextCursor: null } })
		const { out, err } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.operations.list', input: { appId: 'notes', env: 'prod' } })
		expect(out).toBe([OPERATION_LINE, `${older.id}\tmaintenance\tsucceeded\topen\tread-only\t8\t-\t2025-10-24T12:00:00.000Z`].join('\n'))
		expect(err).toBe('')
	})

	test('names on stderr why the clone refused each failed import, and nothing for a refusal a running one got past', async () => {
		const failed = {
			...OPERATION,
			kind: 'import',
			state: 'failed',
			errorCode: 'import_failed',
			importRefusal: { code: 'schema_mismatch', table: null },
		}
		const running = { ...OPERATION, id: '0192c4a0-0000-7000-8000-000000000000', importRefusal: { code: 'part_mismatch', table: 'notes' } }
		fakeControl({ result: { items: [failed, running], nextCursor: null } })
		const { err } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(err).toBe(`${OPERATION.id}: the import was refused: schema_mismatch`)
	})

	test('an empty list prints no row and says so on stderr; --json still prints the result', async () => {
		fakeControl({ result: { items: [], nextCursor: null } })
		expect(await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))).toEqual({
			out: '',
			err: 'notes prod has no data operations',
		})
		fakeControl({ result: { items: [], nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual({ items: [], nextCursor: null })
	})

	test('an operation of a kind and step a newer Control added lists as Control names them', async () => {
		const newer = { ...OPERATION, kind: 'compact', step: 'squeeze' }
		fakeControl({ result: { items: [newer, OPERATION], nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(out.split('\n')).toEqual([`${OPERATION.id}\tcompact\trunning\tsqueeze\tread-only\t8\t-\t2025-10-24T12:00:00.000Z`, OPERATION_LINE])
	})

	test('refuses a page holding an operation of another environment', async () => {
		fakeControl({ result: { items: [OPERATION, { ...OPERATION, env: 'staging' }], nextCursor: null } })
		await expect(runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Control returned an unreadable list of data operations')
	})

	test('says on stderr when older operations exist beyond the page', async () => {
		fakeControl({ result: { items: [OPERATION], nextCursor: OPERATION.id } })
		const { err } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(err).toBe('showing the newest 1 operations; older ones exist')
	})
})

describe('env recover', () => {
	test('recovers a stuck operation with the resolution given and prints the recovery', async () => {
		for (const resolution of ['resume', 'open', 'rollback'] as const) {
			const recovery = { ...OPERATION, kind: 'recovery', step: 'reconcile', targetMode: 'closed', recoversOperationId: STUCK_ID, resolution }
			const control = fakeControl({ result: recovery })
			const { out } = await captureOutput(() => runEnvCli('recover', ['notes', 'prod', STUCK_ID, resolution], CONTROL_ENV))
			expect(control.calls[0]?.body).toEqual({
				method: 'data.recover',
				input: { appId: 'notes', env: 'prod', operationId: STUCK_ID, resolution },
			})
			expect(out).toBe(`${OPERATION.id}\trecovery\trunning\treconcile\tclosed\t8\t-\t2025-10-24T12:00:00.000Z`)
		}
	})

	test('refuses a resolution other than resume, open or rollback before anything is sent', async () => {
		const control = fakeControl({ result: OPERATION })
		await expect(runEnvCli('recover', ['notes', 'prod', STUCK_ID, 'close'], CONTROL_ENV)).rejects.toThrow('The resolution is resume, open or rollback')
		expect(control.calls).toEqual([])
	})

	test('a 501 says the release does not offer it and that retrying will not help', async () => {
		fakeControl({ error: { type: 'internal', message: 'data operations are not available in this release' } }, 501)
		await expect(runEnvCli('recover', ['notes', 'prod', STUCK_ID, 'open'], CONTROL_ENV)).rejects.toThrow(
			'`env recover` is not available in this release of the control plane; retrying will not change that',
		)
	})
})

describe('env output safety', () => {
	test('refuses an origin that would expose the key, before anything is sent', async () => {
		const control = fakeControl({ result: VIEW })
		for (
			const origin of [
				'http://control.example',
				'https://operator:secret@control.example',
				'https://control.example/api',
				'https://control.example/?a=1',
			]
		) {
			await expect(runEnvCli('inspect', ['notes', 'prod', `--url=${origin}`], CONTROL_ENV)).rejects.toThrow('--url or FABRIKA_CONTROL_URL')
		}
		expect(control.calls).toEqual([])
	})

	test('a Control that echoes the key puts it on no output and into no error: human, --json, refusal', async () => {
		const echoed = { result: { ...CONTENT_VIEW, bootFailure: { at: AT, message: 'token px_test leaked', stack: null } } }
		const cases: [string, number, string[]][] = [
			[JSON.stringify(echoed), 200, ['--content']],
			// Behind a JSON escape, which a plain search of the body would miss.
			[JSON.stringify(echoed).replace('px_test', '\\u0070x_test'), 200, ['--content', '--json']],
			[JSON.stringify({ error: { type: 'not_found', message: 'no env for Bearer px_test' } }), 404, []],
		]
		for (const [body, status, flags] of cases) {
			globalThis.fetch = asFetch(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }))
			let message = ''
			const output = await captureOutput(async () => {
				message = await runEnvCli('inspect', ['notes', 'prod', ...flags], CONTROL_ENV).then(() => '', (error: unknown) => String(error))
			})
			expect(output).toEqual({ out: '', err: '' })
			expect(message).toBe("Error: transport: Control's answer carried [FABRIKA_CONTROL_KEY]; it was dropped")
		}
	})

	test('a diagnostic that would quote the key has it cut out', async () => {
		fakeControl({ result: VIEW })
		await expect(runEnvCli('inspect', ['notes', 'prod', '--px_test'], CONTROL_ENV)).rejects.toThrow('Unknown option: --[FABRIKA_CONTROL_KEY]')
	})

	test('diagnostics carry no control character', async () => {
		fakeControl({ error: { type: 'not_found', message: 'app env \x1b]52;c;cGF5bG9hZA==\x07not found' } }, 404)
		const refusal = await runEnvCli('inspect', ['notes', 'prod'], CONTROL_ENV).then(() => '', (error: unknown) => String(error))
		expect(refusal).toBe('Error: not_found: app env ]52;c;cGF5bG9hZA==not found')
		const usage = await runEnvCli('inspect', ['notes', 'prod', '--x\x1b[2J'], CONTROL_ENV).then(() => '', (error: unknown) => String(error))
		expect(usage).toBe('Error: Unknown option: --x[2J')
	})
})

const BACKUP: DataBackupDto = {
	id: '0192c4a0-0000-7000-8000-0000000000b1',
	appId: 'notes',
	env: 'prod',
	operationId: '0192c4a0-0000-7000-8000-0000000000b0',
	object: 'application',
	dumpId: '0192c4a0-0000-7000-8000-0000000000b2',
	preMigration: false,
	state: 'succeeded',
	errorCode: null,
	createdAt: 1_761_307_200,
	finishedAt: 1_761_307_260,
	bookmark: '0000000a-0000000b',
	sizeBytes: 52_428_800,
	parts: 7,
	tables: 12,
	rewound: false,
	tableRows: [{ name: 'notes', rows: 3 }],
	rehearsal: 'passed',
	rehearsalCode: null,
	rehearsalBasis: null,
	rehearsalPassedAt: 1_761_307_260,
	rehearsalStale: false,
	expired: false,
}
const BACKUP_LINE = `${BACKUP.id}\tapplication\tsucceeded\t2025-10-24T12:00:00.000Z\t52428800\t7\t12\tpassed\t-\t-\t-\t-\t2025-10-24T12:01:00.000Z\t-`

describe('env backups', () => {
	test("lists the environment's backups, newest first, one row each with its rehearsal and expiry", async () => {
		const failed: DataBackupDto = {
			...BACKUP,
			id: '0192c4a0-0000-7000-8000-0000000000a1',
			preMigration: true,
			state: 'failed',
			errorCode: 'rehearsal_failed',
			sizeBytes: null,
			parts: null,
			tables: null,
			rehearsal: 'failed',
			rehearsalCode: 'hash_mismatch',
			rehearsalPassedAt: null,
			expired: true,
		}
		const skipped: DataBackupDto = {
			...BACKUP,
			id: '0192c4a0-0000-7000-8000-0000000000d1',
			rehearsal: 'pending',
			rehearsalBasis: BACKUP.id,
			rehearsalPassedAt: 1_758_715_200,
			rehearsalStale: true,
		}
		const rewound: DataBackupDto = { ...BACKUP, id: '0192c4a0-0000-7000-8000-0000000000c1', object: 'application-x', rewound: true }
		const control = fakeControl({ result: { items: [skipped, rewound, BACKUP, failed], nextCursor: null } })
		const { out, err } = await captureOutput(() => runEnvCli('backups', ['notes', 'prod'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.backups.list', input: { appId: 'notes', env: 'prod' } })
		expect(out).toBe([
			`${skipped.id}\tapplication\tsucceeded\t2025-10-24T12:00:00.000Z\t52428800\t7\t12\tskipped\t-\t-\t-\t-\t2025-09-24T12:00:00.000Z\tstale`,
			`${rewound.id}\tapplication-x\tsucceeded\t2025-10-24T12:00:00.000Z\t52428800\t7\t12\tpassed\t-\t-\t-\trewound\t2025-10-24T12:01:00.000Z\t-`,
			BACKUP_LINE,
			`${failed.id}\tapplication\tfailed\t2025-10-24T12:00:00.000Z\t-\t-\t-\tfailed\thash_mismatch\trehearsal_failed\texpired\tpre-migration\t-\t-`,
		].join('\n'))
		expect(err).toBe('')
		expect(ENV_USAGE).toContain('<error code> <expired>\n<origin> <rehearsal passed at> <stale>.')
	})

	test("a Control before the restore's export lists backups without their table counts", async () => {
		const { rewound: _rewound, tableRows: _tableRows, ...older } = BACKUP
		fakeControl({ result: { items: [older], nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('backups', ['notes', 'prod', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual({ items: [{ ...BACKUP, rewound: false, tableRows: null }], nextCursor: null })
	})

	test('an empty list says so on stderr; older backups beyond the page are disclosed; --json prints the parsed page', async () => {
		fakeControl({ result: { items: [], nextCursor: null } })
		expect(await captureOutput(() => runEnvCli('backups', ['notes', 'prod'], CONTROL_ENV))).toEqual({ out: '', err: 'notes prod has no backups' })
		fakeControl({ result: { items: [BACKUP], nextCursor: BACKUP.id } })
		expect((await captureOutput(() => runEnvCli('backups', ['notes', 'prod'], CONTROL_ENV))).err).toBe('showing the newest 1 backups; older ones exist')
		fakeControl({ result: { items: [{ ...BACKUP, note: 'added by a newer Control' }], nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('backups', ['notes', 'prod', '--json'], CONTROL_ENV))
		expect(JSON.parse(out)).toEqual({ items: [BACKUP], nextCursor: null })
	})

	test('refuses a page that does not parse, or that holds a backup of another environment', async () => {
		for (
			const item of [
				{ ...BACKUP, rehearsal: 'abandoned' },
				{ ...BACKUP, rehearsalPassedAt: -1 },
				{ ...BACKUP, rehearsalBasis: 'not-a-uuid' },
				{ ...BACKUP, errorCode: 'Error: tenant 7' },
				{ ...BACKUP, object: 'Application\x1b[2J' },
				{ ...BACKUP, sizeBytes: -1 },
				{ ...BACKUP, env: 'staging' },
				{ ...BACKUP, tableRows: [{ name: 'notes', rows: -1 }] },
			]
		) {
			fakeControl({ result: { items: [item], nextCursor: null } })
			await expect(runEnvCli('backups', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Control returned an unreadable list of backups')
		}
	})

	test('a refusal prints its code', async () => {
		fakeControl({ error: { type: 'not_found', message: 'app env not found' } }, 404)
		await expect(runEnvCli('backups', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('not_found: app env not found')
	})
})

describe('env backups schedule', () => {
	const SCHEDULE = { appId: 'notes', env: 'prod', daily: true, updatedAt: null }

	test('reads the schedule without a switch', async () => {
		const control = fakeControl({ result: SCHEDULE })
		const { out, err } = await captureOutput(() => runEnvCli('backups', ['schedule', 'notes', 'prod'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.backups.schedule', input: { appId: 'notes', env: 'prod' } })
		expect(out).toBe('daily\ton\nupdatedAt\t-')
		expect(err).toBe('')
	})

	test('on and off set it, and off says a migration still keeps its own restore point', async () => {
		const control = fakeControl({ result: { ...SCHEDULE, daily: false, updatedAt: 1_761_307_200 } })
		const off = await captureOutput(() => runEnvCli('backups', ['schedule', 'notes', 'prod', 'off'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.backups.setSchedule', input: { appId: 'notes', env: 'prod', daily: false } })
		expect(off).toEqual({ out: 'daily\toff\nupdatedAt\t2025-10-24T12:00:00.000Z', err: 'a migration still keeps its own restore point' })

		const on = fakeControl({ result: { ...SCHEDULE, updatedAt: 1_761_307_200 } })
		const json = await captureOutput(() => runEnvCli('backups', ['schedule', 'notes', 'prod', 'on', '--json'], CONTROL_ENV))
		expect(on.calls[0]?.body).toEqual({ method: 'data.backups.setSchedule', input: { appId: 'notes', env: 'prod', daily: true } })
		expect(JSON.parse(json.out)).toEqual({ ...SCHEDULE, updatedAt: 1_761_307_200 })
	})

	test('refuses a switch other than on or off before anything is sent, and an answer of another environment', async () => {
		const control = fakeControl({ result: SCHEDULE })
		await expect(runEnvCli('backups', ['schedule', 'notes', 'prod', 'yes'], CONTROL_ENV)).rejects.toThrow('The schedule is on or off, not "yes"')
		await expect(runEnvCli('backups', ['schedule', 'notes', 'prod', 'on', 'extra'], CONTROL_ENV)).rejects.toThrow(
			'Usage: fabrika env backups schedule <app> <env> [on|off]',
		)
		expect(control.calls).toEqual([])
		fakeControl({ result: { ...SCHEDULE, env: 'staging' } })
		await expect(runEnvCli('backups', ['schedule', 'notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Control returned an unreadable backup schedule')
	})

	test('a caller without data.manage gets the refusal as its code', async () => {
		fakeControl({ error: { type: 'not_found', message: 'app env not found' } }, 404)
		await expect(runEnvCli('backups', ['schedule', 'notes', 'prod', 'off'], CONTROL_ENV)).rejects.toThrow('not_found: app env not found')
	})
})

describe('env restore', () => {
	const RESTORE: DataOperationDto = { ...OPERATION, kind: 'restore', step: 'list', targetMode: 'open' }

	test('starts a side restore at the time given and prints it, pointing at the operations list while it runs', async () => {
		for (const flags of [[`--at=${AT}`], ['--at', AT]]) {
			const control = fakeControl({ result: RESTORE })
			const { out, err } = await captureOutput(() => runEnvCli('restore', ['notes', 'prod', ...flags], CONTROL_ENV))
			expect(control.calls[0]?.body).toEqual({ method: 'data.start', input: { appId: 'notes', env: 'prod', kind: 'restore', at: AT } })
			expect(out).toBe(`${OPERATION.id}\trestore\trunning\tlist\topen\t8\t-\t2025-10-24T12:00:00.000Z`)
			expect(err).toBe('follow it: fabrika env operations notes prod')
		}
	})

	test('every step of a restore reads back through operations', async () => {
		const steps = ['list', 'restrict', 'backup', 'verify', 'import', 'promote', 'point', 'serve', 'rewind', 'check', 'revert', 'open'] as const
		fakeControl({ result: { items: steps.map((step) => ({ ...RESTORE, step })), nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(out.split('\n').map((line) => line.split('\t')[3])).toEqual([...steps])
	})

	test('refuses a missing or unreadable time before anything is sent', async () => {
		const control = fakeControl({ result: RESTORE })
		await expect(runEnvCli('restore', ['notes', 'prod'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env restore <app> <env> --at=<time>')
		await expect(runEnvCli('restore', ['notes', 'prod', '--at'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env restore <app> <env> --at=<time>')
		for (const at of ['yesterday', '2026-10-24', '2026-10-24T12:00:00']) {
			await expect(runEnvCli('restore', ['notes', 'prod', `--at=${at}`], CONTROL_ENV)).rejects.toThrow(
				`The time is ISO 8601 with an offset, such as ${AT}, not "${at}"`,
			)
		}
		expect(control.calls).toEqual([])
	})

	test("Control's refusal of a time not in the past, or of a full object list, prints as its code", async () => {
		fakeControl({ error: { type: 'bad_request', message: 'the restore time must lie in the past' } }, 400)
		await expect(runEnvCli('restore', ['notes', 'prod', `--at=${AT}`], CONTROL_ENV)).rejects.toThrow(
			'bad_request: the restore time must lie in the past',
		)
		fakeControl({ error: { type: 'conflict', message: "the environment's object list is full (16 names): no clone can be listed" } }, 409)
		await expect(runEnvCli('restore', ['notes', 'prod', `--at=${AT}`], CONTROL_ENV)).rejects.toThrow('conflict: ')
	})

	test('--backup serves a recorded backup again: it sends the backup, and the operation names it', async () => {
		const backup = '0192c4a0-0000-7000-8000-00000000b4c0'
		for (const flags of [[`--backup=${backup}`], ['--backup', backup]]) {
			const control = fakeControl({ result: { ...RESTORE, restoreBackup: backup } })
			const { out, err } = await captureOutput(() => runEnvCli('restore', ['notes', 'prod', ...flags], CONTROL_ENV))
			expect(control.calls[0]?.body).toEqual({ method: 'data.start', input: { appId: 'notes', env: 'prod', kind: 'restore', backup } })
			expect(out).toBe(`${OPERATION.id}\trestore\trunning\tlist\topen\t8\t-\t2025-10-24T12:00:00.000Z`)
			expect(err).toBe(`follow it: fabrika env operations notes prod\nrequested backup ${backup}`)
		}
		fakeControl({ result: { ...RESTORE, state: 'succeeded', step: 'serve', restoreBackup: backup } })
		const served = await captureOutput(() => runEnvCli('restore', ['notes', 'prod', `--backup=${backup}`], CONTROL_ENV))
		expect(served.err).toBe(`it serves backup ${backup} again`)
		fakeControl({ result: { ...RESTORE, restoreBackup: backup } })
		const json = await captureOutput(() => runEnvCli('restore', ['notes', 'prod', `--backup=${backup}`, '--json'], CONTROL_ENV))
		expect(JSON.parse(json.out)).toMatchObject({ kind: 'restore', restoreBackup: backup })
	})

	test('--backup is refused with --at, without an id, with an id that is none, and on another command, before anything is sent', async () => {
		const control = fakeControl({ result: RESTORE })
		const backup = '0192c4a0-0000-7000-8000-00000000b4c0'
		await expect(runEnvCli('restore', ['notes', 'prod', `--at=${AT}`, `--backup=${backup}`], CONTROL_ENV)).rejects.toThrow(
			'--at and --backup exclude each other',
		)
		await expect(runEnvCli('restore', ['notes', 'prod', '--backup'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env restore')
		const invalid = runEnvCli('restore', ['notes', 'prod', '--backup=latest-secret'], CONTROL_ENV)
		await expect(invalid).rejects.toThrow('--backup takes a backup id, a UUID as `fabrika env backups` lists it')
		await expect(runEnvCli('restore', ['notes', 'prod', '--backup=latest-secret'], CONTROL_ENV)).rejects.not.toThrow('latest-secret')
		await expect(runEnvCli('relocate-files', ['notes', 'prod', `--backup=${backup}`], CONTROL_ENV)).rejects.toThrow(
			'--backup applies to `env restore` only',
		)
		expect(control.calls).toEqual([])
	})

	test("an older Control's refusal of --backup says the release does not offer it; another refusal prints as its code", async () => {
		const backup = '0192c4a0-0000-7000-8000-00000000b4c0'
		// What an older Control's strict start schema answers: the restore lacks \`at\` and holds a key it does not know.
		fakeControl({
			error: {
				type: 'validation',
				message: 'at: Required',
				issues: [
					{ path: 'at', code: 'invalid_type', message: 'Required' },
					{ path: '', code: 'unrecognized_keys', message: "Unrecognized key(s) in object: 'backup'" },
				],
			},
		}, 400)
		await expect(runEnvCli('restore', ['notes', 'prod', `--backup=${backup}`], CONTROL_ENV)).rejects.toThrow(
			'this release of the control plane does not offer --backup',
		)
		fakeControl({ error: { type: 'conflict', message: 'that backup is past its 30-day retention: it is never restored' } }, 409)
		await expect(runEnvCli('restore', ['notes', 'prod', `--backup=${backup}`], CONTROL_ENV)).rejects.toThrow(
			'conflict: that backup is past its 30-day retention',
		)
	})

	test('a failed restore is an answer: it prints with its code and names the recovery on stderr', async () => {
		fakeControl({ result: { ...RESTORE, step: 'open', state: 'failed', errorCode: 'import_failed', finishedAt: 1_761_307_260 } })
		const { out, err } = await captureOutput(() => runEnvCli('restore', ['notes', 'prod', `--at=${AT}`], CONTROL_ENV))
		expect(out).toBe(`${OPERATION.id}\trestore\tfailed\topen\topen\t8\timport_failed\t2025-10-24T12:00:00.000Z`)
		expect(err).toBe(`open the environment past it: fabrika env recover notes prod ${OPERATION.id} open`)
	})
})

describe('env relocate-files', () => {
	const RELOCATE: DataOperationDto = { ...OPERATION, kind: 'relocate', step: 'create', targetMode: 'open' }

	test('starts the move of the files bucket and prints it, pointing at the operations list while it runs', async () => {
		const control = fakeControl({ result: RELOCATE })
		const { out, err } = await captureOutput(() => runEnvCli('relocate-files', ['notes', 'prod'], CONTROL_ENV))
		expect(control.calls[0]?.body).toEqual({ method: 'data.start', input: { appId: 'notes', env: 'prod', kind: 'relocate' } })
		expect(out).toBe(`${OPERATION.id}\trelocate\trunning\tcreate\topen\t8\t-\t2025-10-24T12:00:00.000Z`)
		expect(err).toBe('follow it: fabrika env operations notes prod')
	})

	test('every step of a relocation reads back through operations', async () => {
		const steps = ['create', 'scan', 'restrict', 'copy', 'verify', 'point', 'confirm', 'seal', 'open'] as const
		fakeControl({ result: { items: steps.map((step) => ({ ...RELOCATE, step })), nextCursor: null } })
		const { out } = await captureOutput(() => runEnvCli('operations', ['notes', 'prod'], CONTROL_ENV))
		expect(out.split('\n').map((line) => line.split('\t')[3])).toEqual([...steps])
	})

	test('names the environment and nothing else', async () => {
		const control = fakeControl({ result: RELOCATE })
		await expect(runEnvCli('relocate-files', ['notes'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env relocate-files <app> <env>')
		await expect(runEnvCli('relocate-files', ['notes', 'prod', `--at=${AT}`], CONTROL_ENV)).rejects.toThrow('--at applies to `env restore` only')
		expect(control.calls).toEqual([])
	})
})

describe('env erase-originals', () => {
	const DIGEST = 'd'.repeat(64)
	const ERASURE: DataOriginalsErasureDto = {
		id: '0192c4a0-0000-7000-8000-0000000000e1',
		moveId: OPERATION.id,
		digest: DIGEST,
		state: 'running',
		step: 'objects',
		errorCode: null,
		waitingCode: null,
		filesDeleted: 0,
		actor: 'user:p1',
		createdAt: 1_761_307_200,
		updatedAt: 1_761_307_200,
		finishedAt: null,
	}
	const PLANNED: DataOriginalsDto = {
		appId: 'notes',
		env: 'prod',
		plan: {
			digest: DIGEST,
			moveId: OPERATION.id,
			jurisdiction: 'eu',
			objects: [
				{ name: 'application', copied: true, empty: false, sizeBytes: 4096, rows: 3, tables: [{ name: 'notes', rows: 3 }], entries: 2 },
				{ name: 'restored-1', copied: false, empty: false, sizeBytes: 2048, rows: 1, tables: [{ name: 'no\ntes', rows: 1 }], entries: 0 },
			],
			bucket: { name: 'prod-notes-files', location: 'ENAM', files: 2, bytes: 300, missing: 1, missingKeys: ['notes/a\tb'] },
			serving: { object: 'moved-1', bucket: 'prod-notes-files-eu', backupId: STUCK_ID, backupAt: 1_761_307_200, rows: 3 },
		},
		refusal: null,
		erasure: null,
	}
	const erase = (...args: string[]) => captureOutput(() => runEnvCli('erase-originals', ['notes', 'prod', ...args], CONTROL_ENV))

	test('alone is a dry run: what would be deleted, what stays, and the command that deletes it', async () => {
		const control = fakeControl({ result: PLANNED })
		const { out, err } = await erase()
		expect(control.calls.map(({ body }) => body)).toEqual([{ method: 'data.originals.plan', input: { appId: 'notes', env: 'prod' } }])
		expect(out.split('\n')).toEqual([
			'object\tapplication\t3\t1\t2\t4096\tcopied',
			'table\tapplication\tnotes\t3',
			'object\trestored-1\t1\t1\t0\t2048\tnot-copied',
			'table\trestored-1\tno tes\t1',
			'bucket\tprod-notes-files\tENAM\t2\t300\t1',
			'missing\tnotes/a b',
			'kept\tmoved-1\tprod-notes-files-eu\teu',
			`backup\t${STUCK_ID}\t2025-10-24T12:00:00.000Z\t3`,
			`digest\t${DIGEST}`,
		])
		expect(err.split('\n')).toEqual([
			'the move did not copy restored-1: Fabrika knows of no other copy of its rows',
			'1 files of the old bucket are not in the new one: this would delete their last copy',
			`nothing was deleted; to delete this for good: fabrika env erase-originals notes prod --confirm=${DIGEST}`,
		])
	})

	test('a refusal is an answer, and a waiting erasure says why', async () => {
		fakeControl({
			result: {
				...PLANNED,
				plan: null,
				refusal: { code: 'erasure_running', message: 'an erasure is running' },
				erasure: { ...ERASURE, step: 'bucket', filesDeleted: 40, waitingCode: 'files_unavailable' },
			},
		})
		const { out, err } = await erase()
		expect(out.split('\n')).toEqual([
			'refused\terasure_running',
			`erasure\t${ERASURE.id}\trunning\tbucket\t40\t-\tfiles_unavailable\t2025-10-24T12:00:00.000Z\t-`,
		])
		expect(err).toBe('an erasure is running')
	})

	test('--confirm names the plan, --stop ends the running one', async () => {
		const started = fakeControl({ result: ERASURE })
		expect((await erase(`--confirm=${DIGEST}`)).err).toBe('follow it: fabrika env erase-originals notes prod')
		expect(started.calls[0]?.body).toEqual({ method: 'data.originals.erase', input: { appId: 'notes', env: 'prod', digest: DIGEST } })
		const stopped = fakeControl({ result: { ...ERASURE, state: 'failed', errorCode: 'stopped', finishedAt: 1_761_307_260 } })
		expect((await erase('--stop')).out).toBe(
			`erasure\t${ERASURE.id}\tfailed\tobjects\t0\tstopped\t-\t2025-10-24T12:00:00.000Z\t2025-10-24T12:01:00.000Z`,
		)
		expect(stopped.calls[0]?.body).toEqual({ method: 'data.originals.stop', input: { appId: 'notes', env: 'prod' } })
	})

	test('an agent is handed the link, and nothing else reads as done', async () => {
		const url = 'https://console.example.test/approvals/requests/q1'
		fakeControl({ error: { type: 'approval_requested', message: 'waits', data: { id: 'q1', url, state: 'pending' } } }, 409)
		await expect(runEnvCli('erase-originals', ['notes', 'prod', '--confirm', DIGEST], CONTROL_ENV)).rejects.toBeInstanceOf(ApprovalPendingError)
	})

	test('a wrong flag deletes nothing', async () => {
		const control = fakeControl({ result: ERASURE })
		await expect(erase('--confirm')).rejects.toThrow("--confirm takes the plan's digest")
		await expect(erase('--confirm=yes')).rejects.toThrow("--confirm takes the plan's digest")
		await expect(erase('--stop', `--confirm=${DIGEST}`)).rejects.toThrow('exclude each other')
		await expect(erase('--wait')).rejects.toThrow('--wait applies to a write only')
		await expect(runEnvCli('restore', ['notes', 'prod', `--confirm=${DIGEST}`], CONTROL_ENV)).rejects.toThrow('`env erase-originals` only')
		expect(control.calls).toEqual([])
	})
})

describe('a data write that waits for a person', () => {
	const url = 'https://console.example.test/approvals/requests/q1'
	const waiting = {
		error: { type: 'approval_requested', message: `the change was not made: it waits for a person: ${url}`, data: { id: 'q1', url, state: 'pending' } },
	}

	/** A fake Control answering each request with the next envelope; an error envelope is a 409. */
	const sequenceControl = (envelopes: unknown[]): { methods: string[] } => {
		const methods: string[] = []
		globalThis.fetch = asFetch(async (_input, init) => {
			const raw = init?.body
			const body: unknown = typeof raw === 'string' ? JSON.parse(raw) : null
			methods.push(typeof body === 'object' && body !== null ? String(Reflect.get(body, 'method')) : '')
			const next = envelopes.shift()
			if (next === undefined) throw new Error('no answer left')
			const status = typeof next === 'object' && next !== null && 'error' in next ? 409 : 200
			return new Response(JSON.stringify(next), { status, headers: { 'content-type': 'application/json' } })
		})
		return { methods }
	}

	const outcome = async (run: () => Promise<void>): Promise<unknown> => {
		try {
			await run()
			return null
		} catch (error) {
			return error
		}
	}

	test('maintenance, recover, restore and a schedule change print the request and fail as pending', async () => {
		const commands: readonly (readonly [string, readonly string[]])[] = [
			['maintenance', ['notes', 'prod', 'closed']],
			['recover', ['notes', 'prod', STUCK_ID, 'open']],
			['restore', ['notes', 'prod', `--at=${AT}`]],
			['backups', ['schedule', 'notes', 'prod', 'off']],
		]
		for (const [command, argv] of commands) {
			sequenceControl([waiting])
			let failure: unknown = null
			const { out } = await captureOutput(async () => {
				failure = await outcome(() => runEnvCli(command, argv, CONTROL_ENV))
			})
			expect(out).toBe(`q1\tpending\t${url}`)
			expect(failure).toBeInstanceOf(ApprovalPendingError)
			expect(failure instanceof Error ? failure.message : '').toContain(url)
		}
	})

	test('--wait follows the request to its end state', async () => {
		const request = {
			id: 'q1',
			kind: 'data.start',
			category: 'data',
			appId: 'notes',
			env: 'prod',
			state: 'executed',
			url,
			requester: { principal: { id: 'svc', type: 'service', label: 'ci' }, credential: 'key', personId: null },
			description: { summary: [], facts: [] },
			described: true,
			inputDigest: `sha256:${'a'.repeat(64)}`,
			approvers: 1,
			requesterMayApprove: true,
			stepUp: 'none',
			deadline: 2,
			createdAt: 1,
			updatedAt: 1,
		}
		const control = sequenceControl([waiting, { result: request }])
		const { out } = await captureOutput(() => runEnvCli('maintenance', ['notes', 'prod', 'closed', '--wait'], CONTROL_ENV))
		expect(control.methods).toEqual(['data.start', 'approvals.requests.get'])
		expect(out).toBe('q1\tdata.start\tnotes\tprod\texecuted')
		await expect(runEnvCli('inspect', ['notes', 'prod', '--wait'], CONTROL_ENV)).rejects.toThrow('--wait applies to a write')
	})
})

describe('env import', () => {
	const DUMP = '0192c4a0-0000-7000-8000-0000000000d1'
	const SIGNATURE = 'X-Amz-Signature=feedface'
	const linkOf = (name: string): string => `https://bucket.example/__fabrika/backups/import/${DUMP}/${name}?${SIGNATURE}`
	const upload = (overrides: Record<string, unknown> = {}) => ({
		dump: DUMP,
		dataUrl: linkOf('data.ndjson.gz'),
		manifestUrl: linkOf('manifest.json'),
		filesUrl: linkOf('files.txt'),
		expiresAt: Date.now() + 600_000,
		contractDigest: `sha256:${'b'.repeat(64)}`,
		...overrides,
	})
	const url = 'https://console.example.test/approvals/requests/q1'
	const waiting = {
		error: { type: 'approval_requested', message: `the change was not made: it waits for a person: ${url}`, data: { id: 'q1', url, state: 'pending' } },
	}

	interface Seen {
		readonly rpc: { method: string; input: unknown }[]
		readonly puts: { url: string; body: Uint8Array; redirect: RequestRedirect | undefined }[]
	}

	/** Control answers each RPC with the next envelope (an error one is a 409); the bucket answers every PUT with `putStatus`. */
	const fakeImport = (envelopes: unknown[], putStatus = 200): Seen => {
		const seen: Seen = { rpc: [], puts: [] }
		globalThis.fetch = asFetch(async (input, init) => {
			if (init?.method === 'PUT') {
				const body = init.body
				seen.puts.push({
					url: String(input),
					body: body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === 'string' ? body : ''),
					redirect: init.redirect,
				})
				return new Response(null, { status: putStatus })
			}
			const raw = init?.body
			const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : null
			seen.rpc.push({
				method: typeof parsed === 'object' && parsed !== null ? String(Reflect.get(parsed, 'method')) : '',
				input: typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'input') : null,
			})
			const next = envelopes.shift()
			if (next === undefined) throw new Error('no answer left')
			const status = typeof next === 'object' && next !== null && 'error' in next ? 409 : 200
			return new Response(JSON.stringify(next), { status, headers: { 'content-type': 'application/json' } })
		})
		return seen
	}

	/**
	 * A SQLite file of one table and two rows, in a directory of its own; `use` gets its path. With `storedFiles`, it has a
	 * stored files table too, one row per key given, in that order.
	 */
	const withFile = async (use: (path: string) => Promise<void>, storedFiles?: readonly string[]): Promise<void> => {
		const directory = mkdtempSync(join(tmpdir(), 'fabrika-env-import-'))
		try {
			const path = join(directory, 'local.sqlite')
			const database = new Database(path, { create: true })
			database.run('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)')
			database.run("INSERT INTO notes VALUES ('0192c4a0-0000-7000-8000-000000000101', 'one'), ('0192c4a0-0000-7000-8000-000000000102', 'two')")
			if (storedFiles !== undefined) {
				database.run('CREATE TABLE fabrika_files (id INTEGER PRIMARY KEY, object_key TEXT NOT NULL)')
				for (const key of storedFiles) database.run('INSERT INTO fabrika_files (object_key) VALUES (?)', [key])
			}
			database.close()
			await use(path)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}

	const failureOf = async (run: () => Promise<void>): Promise<{ failure: unknown; out: string; err: string }> => {
		let failure: unknown = null
		const output = await captureOutput(async () => {
			try {
				await run()
			} catch (error) {
				failure = error
			}
		})
		return { failure, ...output }
	}

	test("uploads the file's dump under Control's id, then asks for the import by the manifest's digest, which waits for a person", async () => {
		await withFile(async (path) => {
			const seen = fakeImport([{ result: upload() }, waiting])
			const { failure, out, err } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path], CONTROL_ENV))

			expect(seen.rpc.map((call) => call.method)).toEqual(['data.imports.upload', 'data.start'])
			expect(seen.rpc[0]?.input).toEqual({ appId: 'notes', env: 'stage' })
			// Without --files-from no keys file goes up, though Control handed a link for one.
			expect(seen.puts.map((put) => put.url)).toEqual([linkOf('data.ndjson.gz'), linkOf('manifest.json')])
			expect(seen.puts.every((put) => put.redirect === 'manual')).toBe(true)
			const manifest = readOpsDumpManifest(new TextDecoder().decode(seen.puts[1]?.body))
			expect(manifest).toMatchObject({ dump: DUMP, object: 'import', consistent: true, contractDigest: `sha256:${'b'.repeat(64)}` })
			expect(manifest?.tables).toEqual([expect.objectContaining({ name: 'notes', rows: 2 })])
			expect(seen.puts[0]?.body.byteLength).toBe(manifest?.parts.reduce((sum, part) => sum + part.size, 0))
			const digest = manifest === null ? '' : opsImportDigest(manifest)
			expect(seen.rpc[1]?.input).toEqual({ appId: 'notes', env: 'stage', kind: 'import', dump: DUMP, digest })

			expect(failure).toBeInstanceOf(ApprovalPendingError)
			expect(out).toBe(`q1\tpending\t${url}`)
			expect(err).toContain(`uploaded 1 tables, 2 rows, as dump ${DUMP}; its digest is ${digest}`)
			// The links are credentials: nothing printed carries one.
			expect(`${out}\n${err}`).not.toContain(SIGNATURE)
		})
	})

	test('a refused upload stops before the import is asked for, naming neither link', async () => {
		await withFile(async (path) => {
			const seen = fakeImport([{ result: upload() }], 403)
			const { failure, out, err } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path], CONTROL_ENV))
			expect(failure instanceof Error ? failure.message : '').toBe("the upload of the dump's data answered 403")
			expect(seen.rpc.map((call) => call.method)).toEqual(['data.imports.upload'])
			expect(`${out}\n${err}`).not.toContain(SIGNATURE)
		})
	})

	test('refuses expired links and links to a plain-http host before uploading anything', async () => {
		await withFile(async (path) => {
			for (const answer of [upload({ expiresAt: Date.now() - 1 }), upload({ dataUrl: 'http://bucket.example/data?x=1' })]) {
				const seen = fakeImport([{ result: answer }])
				const { failure } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path], CONTROL_ENV))
				expect(failure).toBeInstanceOf(Error)
				expect(failure instanceof Error ? failure.message : '').not.toContain('bucket.example')
				expect(seen.puts).toEqual([])
				expect(seen.rpc.map((call) => call.method)).toEqual(['data.imports.upload'])
			}
		})
	})

	test('--files-from uploads the distinct, sorted keys of the stored files beside the dump and names their digest and count', async () => {
		await withFile(async (path) => {
			const seen = fakeImport([{ result: upload() }, waiting])
			const { failure, err } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path, '--files-from=prod'], CONTROL_ENV))
			expect(failure).toBeInstanceOf(ApprovalPendingError)
			expect(seen.puts.map((put) => put.url)).toEqual([linkOf('data.ndjson.gz'), linkOf('manifest.json'), linkOf('files.txt')])
			const keys = 'avatar/0192c4a0-0000-7000-8000-000000000201\navatar/0192c4a0-0000-7000-8000-000000000202\ndoc/0192c4a0-0000-7000-8000-000000000203'
			expect(new TextDecoder().decode(seen.puts[2]?.body)).toBe(keys)
			const manifest = readOpsDumpManifest(new TextDecoder().decode(seen.puts[1]?.body))
			expect(seen.rpc[1]?.input).toEqual({
				appId: 'notes',
				env: 'stage',
				kind: 'import',
				dump: DUMP,
				digest: manifest === null ? '' : opsImportDigest(manifest),
				filesFrom: { env: 'prod', digest: sha256Hex(keys), count: 3 },
			})
			expect(err).toContain('the import copies 3 stored files from prod first')
			expect(err).not.toContain(SIGNATURE)
		}, [
			'doc/0192c4a0-0000-7000-8000-000000000203',
			'avatar/0192c4a0-0000-7000-8000-000000000202',
			'avatar/0192c4a0-0000-7000-8000-000000000201',
			'avatar/0192c4a0-0000-7000-8000-000000000202',
		])
	})

	test('--files-from uploads the keys of the stored files the dump holds, though the file is written after its first check', async () => {
		const late = 'doc/0192c4a0-0000-7000-8000-000000000204'
		await withFile(async (path) => {
			const seen = fakeImport([{ result: upload() }, waiting])
			const answer = globalThis.fetch
			// Between the check before the links and the dump, a local run records another stored file.
			globalThis.fetch = asFetch((input, init) => {
				if (init?.method !== 'PUT' && seen.rpc.length === 0) {
					const writer = new Database(path)
					writer.run('INSERT INTO fabrika_files (object_key) VALUES (?)', [late])
					writer.close()
				}
				return answer(input, init)
			})
			const { failure } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path, '--files-from=prod'], CONTROL_ENV))
			expect(failure).toBeInstanceOf(ApprovalPendingError)
			const keys = new TextDecoder().decode(seen.puts[2]?.body)
			expect(keys).toBe(`avatar/0192c4a0-0000-7000-8000-000000000201\n${late}`)
			const manifest = readOpsDumpManifest(new TextDecoder().decode(seen.puts[1]?.body))
			expect(manifest?.tables.find((table) => table.name === 'fabrika_files')?.rows).toBe(2)
			expect(seen.rpc[1]?.input).toMatchObject({ filesFrom: { env: 'prod', digest: sha256Hex(keys), count: 2 } })
		}, ['avatar/0192c4a0-0000-7000-8000-000000000201'])
	})

	test('--files-from on a file without stored files is refused before Control is asked for links', async () => {
		for (const storedFiles of [undefined, []]) {
			await withFile(async (path) => {
				const seen = fakeImport([])
				const { failure } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path, '--files-from', 'prod'], CONTROL_ENV))
				expect(failure instanceof Error ? failure.message : '').toContain('--files-from has nothing to copy')
				expect(seen.rpc).toEqual([])
			}, storedFiles)
		}
		await expect(runEnvCli('import', ['notes', 'stage', '/x.sqlite', '--files-from=stage'], CONTROL_ENV)).rejects.toThrow('another environment')
		await expect(runEnvCli('restore', ['notes', 'stage', '--at=2026-01-01T00:00:00Z', '--files-from=prod'], CONTROL_ENV)).rejects.toThrow(
			'--files-from applies to `env import` only',
		)
	})

	test('--files-from against a Control that hands no keys link uploads nothing', async () => {
		await withFile(async (path) => {
			const { filesUrl: _filesUrl, ...older } = upload()
			const seen = fakeImport([{ result: older }])
			const { failure } = await failureOf(() => runEnvCli('import', ['notes', 'stage', path, '--files-from=prod'], CONTROL_ENV))
			expect(failure instanceof Error ? failure.message : '').toContain('copies no stored files')
			expect(seen.puts).toEqual([])
			expect(seen.rpc.map((call) => call.method)).toEqual(['data.imports.upload'])
		}, ['avatar/0192c4a0-0000-7000-8000-000000000201'])
	})

	test('a missing file is refused before Control is asked for links', async () => {
		const seen = fakeImport([])
		await expect(runEnvCli('import', ['notes', 'stage', '/nonexistent/local.sqlite'], CONTROL_ENV)).rejects.toThrow('is not a file')
		await expect(runEnvCli('import', ['notes', 'stage'], CONTROL_ENV)).rejects.toThrow('Usage: fabrika env import <app> <env> <file.sqlite>')
		expect(seen.rpc).toEqual([])
	})
})
