// The in-container run engine — pure of HTTP, so it's unit-testable with a fake command runner.
//
// A `Runner` drives one job through verified checkout → build → deploy (ADR-0086), narrating progress and streaming
// child stdout/stderr line-by-line into an in-memory log buffer. Secret values and credentials are redacted from every
// line before it lands in the buffer.
//
// The build (`bun install`, then `fabrika-cloudflare-executor build`) runs every piece of checkout code in the build
// sandbox: its own user, an environment holding nothing of the runner's, no credential, no secret, and no network after
// the install. The runner copies its output file by file into a tree of its own (`copyBuildOutput`), and only then runs
// `fabrika-cloudflare-executor deploy --bundle`, which runs no checkout code. Credentials reach that executor through
// its environment; secrets and vars through a values file beside the checkout. Never argv, never a log.

import { type ArtifactFetch, collectSourceMaps, type SourceMapCollection, uploadSourceMaps } from '@fabrika/check/source-maps'
import type { RunLogLine } from '@fabrika/control-contract'
import {
	APPLICATION_OBJECTS_ENV,
	APPROVED_ACCESS_FILE_ENV,
	BUILD_SOURCE_MAPS_DIR,
	buildValuesOf,
	CHECKOUT_INSTALL_ARGS,
	checkoutRelativeDirectory,
	type CloudflareRunnerJob,
	CROSS_ORIGINS_ENV,
	DEPLOY_VALUES_FILE_ENV,
	FILE_RETENTION_ENV,
	FILES_LOCATION_ENV,
	IAM_SERVICE_ENV,
	INSTALLATION_APPS_ENV,
	LOCATION_HINT_ENV,
	MCP_CLIENTS_ENV,
	OPERATIONS_ORIGIN_ENV,
	provisioningSecretRefusal,
	readBuildManifest,
	RUNNER_OUTCOME_FILE_ENV,
	type RunnerIamReconcile,
	type RunnerOutcomeFile,
	type RunnerState,
	type RunnerStatus,
	STATE_NAMESPACES_ENV,
	TRACE_SAMPLING_ENV,
	VERIFIES_DUMP_ENV,
} from '@fabrika/provider-cloudflare/runner'
import { APPLICATION_CODE_UPDATE_DELAY_S } from '@fabrika/provider-contract'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { BuildOutputRefused, copyBuildOutput } from './output'
import type { BuildSandbox, SandboxCommand } from './sandbox'

/**
 * Upper bound on the in-memory log replay buffer. A pathologically chatty build (verbose installs,
 * huge generated output) must not exhaust the container's memory. The relay continuously flushes every
 * line to R2, so once a line is persisted it's safe to drop from the in-memory buffer — only a NEW
 * subscriber's replay is bounded, never the durable R2 log.
 */
const MAX_BUFFER_LINES = 10_000

const MAX_RESIDUAL_CHARS = 64 * 1024
const MAX_HEAD_BYTES = 128
const COMMIT_SHA = /^[0-9a-f]{40}$/

const MAX_OUTCOME_FILE_BYTES = 1024 * 1024

const OUTCOME_UNREADABLE = 'runner outcome file is unreadable'
const OUTCOME_TOO_LARGE = 'runner outcome file exceeds the size limit'
const OUTCOME_MALFORMED = 'runner outcome file is malformed'
const UNEXPECTED_FAILURE = 'runner execution failed unexpectedly'

/** How long after its start a run's sandboxed steps may still run: below the runner Worker's 18-minute deadline for the run. */
export const BUILD_BUDGET_MS = 15 * 60_000

const outOfBudget = (step: string): string => `the ${step} ran past the build's ${BUILD_BUDGET_MS / 60_000} minutes and was stopped`
const HEAD_FAILED = 'git HEAD verification failed'
const HEAD_TOO_LARGE = 'git HEAD output exceeds the size limit'
const HEAD_MALFORMED = 'git HEAD output is malformed'

/** The image's executor: `build` in the sandbox, `deploy --bundle` as the runner. */
const EXECUTOR = 'fabrika-cloudflare-executor'

/** Where the build user finds `bun`, `wrangler` and the executor in the runner image; never a directory of the checkout. */
export const BUILD_PATH = '/opt/bun/bin:/usr/local/bin:/usr/bin:/bin'

/** A spawned command's outcome plus its (already line-split, redacted) output. */
export interface SpawnResult {
	exitCode: number
	/** The child ran past `SpawnSpec.timeoutMs` and was killed. */
	timedOut?: true
}

/** How the runner observes a child process's output, one decoded chunk at a time. */
export interface SpawnHandlers {
	onStdout: (chunk: string) => void
	onStderr: (chunk: string) => void
}

/** A single command to spawn: argv (never a shell string), cwd, and extra env. */
export interface SpawnSpec {
	command: string
	args: string[]
	cwd: string
	env?: Record<string, string>
	/** The child's environment is exactly `env`; nothing of the runner's is inherited (every step of the build sandbox). */
	replaceEnv?: boolean
	/**
	 * Runs once the child exits, before its output is drained: a process it left behind may hold its pipes open, and the
	 * step would otherwise wait for it forever (the build sandbox reaps here).
	 */
	onExit?: () => Promise<void>
	/** Kills the child after this long; its result says so. */
	timeoutMs?: number
}

/** Streams child output; settles only after the child stops and both output pumps finish, including on rejection. */
export type Spawner = (spec: SpawnSpec, handlers: SpawnHandlers) => Promise<SpawnResult>

export type { ArtifactFetch }

/** The collaborators a `Runner` needs — substituted by tests, defaulted to a real Bun spawn. */
export interface RunnerEnv {
	/** Spawns child processes (git, bun, fabrika). */
	spawn: Spawner
	/** Absolute base directory clones are made under (one sub-dir per run). */
	workspace: string
	/** Wall clock, injectable for deterministic tests. Defaults to `Date.now`. */
	now?: () => number
	/** Source-map discovery seam; production scans the completed checkout. */
	collectSourceMaps?: (cwd: string) => Promise<SourceMapCollection>
	/** Artifact upload transport. */
	fetch?: ArtifactFetch
	/** Runs the build's steps as the build user; a runner without one refuses every run. */
	sandbox: BuildSandbox
	/** Copies the build's output into the runner's own tree; production is `copyBuildOutput`. */
	copyOutput?: (source: string, target: string) => Promise<unknown>
}

interface GitSource {
	url: string
	env: Record<string, string>
	sensitive: string[]
}

const parseGitSource = (repoUrl: string): GitSource | null => {
	try {
		const url = new URL(repoUrl)
		if (url.protocol !== 'https:') return null
		const sensitive: string[] = []
		if (url.username !== '' || url.password !== '') {
			const username = decodeURIComponent(url.username)
			const password = decodeURIComponent(url.password)
			const userinfo = `${username}:${password}`
			const basic = Buffer.from(userinfo).toString('base64')
			const header = `Authorization: Basic ${basic}`
			sensitive.push(
				repoUrl,
				url.href,
				decodeURIComponent(repoUrl),
				url.username,
				url.password,
				username,
				password,
				encodeURIComponent(username),
				encodeURIComponent(password),
				userinfo,
				basic,
				`Basic ${basic}`,
				header,
			)
			url.username = ''
			url.password = ''
			return {
				url: url.href,
				sensitive,
				env: {
					GIT_TERMINAL_PROMPT: '0',
					GIT_CONFIG_COUNT: '1',
					GIT_CONFIG_KEY_0: `http.${url.href}.extraHeader`,
					GIT_CONFIG_VALUE_0: header,
				},
			}
		}
		return { url: url.href, env: { GIT_TERMINAL_PROMPT: '0' }, sensitive }
	} catch {
		return null
	}
}

interface Redactor {
	redact: (text: string) => string
	prefixLength: (text: string) => number
}

const makeRedactor = (job: CloudflareRunnerJob, gitSource: GitSource | null): Redactor => {
	const sensitive = new Set<string>()
	for (const value of Object.values(job.credentials)) {
		if (typeof value === 'string' && value.length >= 4) {
			sensitive.add(value)
		}
	}
	for (const value of Object.values(job.secrets ?? {})) {
		if (value.length >= 4) {
			sensitive.add(value)
		}
	}
	// Public values (the vars and the managed values that carry no credential, as the build sandbox gets them) stay
	// readable: masking a short one such as the environment name `test` garbles every line that contains it.
	const publicManaged = buildValuesOf(job).managed
	for (const [name, value] of Object.entries(job.managedEnvironment ?? {})) {
		if (!Object.hasOwn(publicManaged, name) && value.length >= 4) {
			sensitive.add(value)
		}
	}
	if (job.artifactUpload?.bearer !== undefined) sensitive.add(job.artifactUpload.bearer)
	for (const value of gitSource?.sensitive ?? []) {
		if (value !== '') sensitive.add(value)
	}
	// Longest-first so a value that contains another is masked before its substring.
	const values = [...sensitive].filter((value) => value !== '').sort((a, b) => b.length - a.length)
	const overlap = Math.max(0, (values[0]?.length ?? 1) - 1)
	const matchesIn = (text: string) => {
		const occurrences = values.map((value) => ({ value, index: text.indexOf(value) }))
		return (start: number): { index: number; length: number } | undefined => {
			let match: { index: number; length: number } | undefined
			for (const occurrence of occurrences) {
				if (occurrence.index !== -1 && occurrence.index < start) occurrence.index = text.indexOf(occurrence.value, start)
				if (occurrence.index !== -1 && (match === undefined || occurrence.index < match.index)) {
					match = { index: occurrence.index, length: occurrence.value.length }
				}
				if (occurrence.index === start) break
			}
			return match
		}
	}
	return {
		redact: (text) => {
			const nextMatch = matchesIn(text)
			let out = ''
			let cursor = 0
			for (let match = nextMatch(cursor); match !== undefined; match = nextMatch(cursor)) {
				out += `${text.slice(cursor, match.index)}***`
				cursor = match.index + match.length
			}
			return out + text.slice(cursor)
		},
		prefixLength: (text) => {
			const nextMatch = matchesIn(text)
			let end = Math.max(0, text.length - overlap)
			let cursor = 0
			for (let match = nextMatch(cursor); match !== undefined && match.index < end; match = nextMatch(cursor)) {
				if (match.index + match.length > end) {
					end = match.index
					break
				}
				cursor = match.index + match.length
			}
			return end
		},
	}
}

/** Resolve a job-supplied path under `base`, or `null` if it is absolute, walks up, or escapes. */
const containedPath = (base: string, value: string | undefined): string | null => {
	const root = resolve(base)
	// The one normalization Control reads the snapshot with, so both see the same application root.
	const relative = checkoutRelativeDirectory(value)
	if (relative === null) return null
	const resolved = resolve(root, relative)
	return resolved === root || resolved.startsWith(`${root}/`) ? resolved : null
}

/** Only our own fixed strings describe an outcome failure — a raw system error may quote a path or content. */
const outcomeFailure = (err: unknown): string => {
	const message = err instanceof Error ? err.message : ''
	return message === OUTCOME_TOO_LARGE || message === OUTCOME_MALFORMED ? message : OUTCOME_UNREADABLE
}

const isFileNotFound = (err: unknown): boolean => typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 'ENOENT'

/** Validate the executor's outcome report; every rejection message quotes nothing from the file. */
const outcomeFileSchema = z.object({
	iamReconcile: z.object({ app: z.string().min(1), schemaJson: z.string().max(MAX_OUTCOME_FILE_BYTES) }).optional(),
	untouched: z.boolean().optional(),
})

const parseOutcomeFile = (raw: string): RunnerOutcomeFile => {
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error(OUTCOME_MALFORMED)
	}
	const parsed = outcomeFileSchema.safeParse(value)
	if (!parsed.success) throw new Error(OUTCOME_MALFORMED)
	return parsed.data
}

/**
 * Drives one job to completion. Construct, subscribe to `onLine` (the Worker relays these to R2),
 * then `await run()`. The terminal `status()` carries the provider CLI exit code.
 */
export class Runner {
	private readonly job: CloudflareRunnerJob
	private readonly env: RunnerEnv & {
		now: () => number
		collectSourceMaps: (cwd: string) => Promise<SourceMapCollection>
		fetch: ArtifactFetch
		copyOutput: (source: string, target: string) => Promise<unknown>
	}
	private readonly gitSource: GitSource | null
	private readonly redactor: Redactor
	private readonly buffer: RunLogLine[] = []
	private readonly subscribers = new Set<(line: RunLogLine) => void>()
	private readonly residual: { stdout: string; stderr: string } = { stdout: '', stderr: '' }
	private readonly discarded: { stdout: boolean; stderr: boolean } = { stdout: false, stderr: false }
	private state: RunnerState = 'pending'
	private exitCode: number | undefined
	private error: string | undefined
	private artifactState: RunnerStatus['artifactState']
	private iamReconcile: RunnerIamReconcile | undefined
	/** The run failed before the executor changed anything: the runner's own refusals, or the executor's report. */
	private untouched = false
	/** The deferred code update the executor's deploy pins the application Worker at, once it runs (`deferredCodeUpdateArgs`). */
	private codeUpdateDelaySeconds: number | undefined
	private readonly startedAt: number
	private finishedAt: number | undefined
	private done = false

	constructor(job: CloudflareRunnerJob, env: RunnerEnv) {
		this.job = job
		this.env = {
			now: () => Date.now(),
			collectSourceMaps: collectSourceMaps,
			fetch,
			copyOutput: copyBuildOutput,
			...env,
		}
		this.gitSource = parseGitSource(job.repoUrl)
		this.redactor = makeRedactor(job, this.gitSource)
		this.startedAt = this.env.now()
	}

	/** The directory this run's repo is cloned into. */
	get checkoutDir(): string {
		return `${this.env.workspace}/${this.job.runId}`
	}

	/** Where the executor reports its outcome — beside the checkout, never inside it. */
	get outcomeFilePath(): string {
		return `${this.env.workspace}/${this.job.runId}.outcome.json`
	}

	/** Where the executor reads the access Control approved — beside the checkout, so the checkout cannot supply it. */
	get approvedAccessFilePath(): string {
		return `${this.env.workspace}/${this.job.runId}.access.json`
	}

	/** Where the executor reads the job's secrets, vars and managed values — beside the checkout, never in an environment. */
	get deployValuesFilePath(): string {
		return `${this.env.workspace}/${this.job.runId}.values.json`
	}

	/** The build user's own directory: its home, its temporary files, its output, and the two files it reads. */
	get buildDir(): string {
		return `${this.env.workspace}/${this.job.runId}.build`
	}

	/** Where the build writes its output; the runner reads it only through `copyOutput`. */
	get buildOutDir(): string {
		return `${this.buildDir}/out`
	}

	/** The runner's own copy of the build's output, which the deploy reads. */
	get bundleDir(): string {
		return `${this.env.workspace}/${this.job.runId}.bundle`
	}

	/** The deploy executor's working directory and temporary files: empty, the runner's, outside every tree the build wrote. */
	get deployDir(): string {
		return `${this.env.workspace}/${this.job.runId}.deploy`
	}

	/** The whole environment of a sandboxed step: a path to the image's tools, a home and temporary files of its own. */
	private sandboxEnv(): Record<string, string> {
		return { PATH: BUILD_PATH, HOME: `${this.buildDir}/home`, TMPDIR: `${this.buildDir}/tmp`, WRANGLER_SEND_METRICS: 'false' }
	}

	/**
	 * A step of the build sandbox, reaped as soon as its process exits, whatever it left running, and stopped once the run's
	 * build budget is spent.
	 */
	private async sandboxStep(step: string, spec: Omit<SandboxCommand, 'env'>): Promise<SpawnResult> {
		const command = this.env.sandbox.command({ ...spec, env: this.sandboxEnv() })
		const timeoutMs = Math.max(1, this.startedAt + BUILD_BUDGET_MS - this.env.now())
		const result = await this.step({ ...command, onExit: () => this.env.sandbox.reap(), timeoutMs })
		if (result.timedOut === true) this.emit('meta', outOfBudget(step))
		return result
	}

	/** The build user's directory, its two input files, and the checkout handed to it. Neither file holds a secret. */
	private async prepareBuild(): Promise<boolean> {
		try {
			// Exclusive, as the checkout: never admit bytes an earlier execution with this run ID left.
			await mkdir(this.buildDir, { mode: 0o700 })
			for (const sub of ['home', 'tmp', 'out']) await mkdir(`${this.buildDir}/${sub}`, { mode: 0o700 })
			if (this.job.approvedAccess !== undefined) {
				// The exceptions name people and stores, and the checkout's code reads this file; the build needs none of it.
				const { dataJurisdiction: _setting, ...access } = this.job.approvedAccess
				await writeFile(`${this.buildDir}/access.json`, JSON.stringify(access), { encoding: 'utf8', flag: 'wx' })
			}
			await writeFile(`${this.buildDir}/values.json`, JSON.stringify(buildValuesOf(this.job)), { encoding: 'utf8', flag: 'wx' })
			await this.env.sandbox.own([this.checkoutDir, this.buildDir])
			return true
		} catch {
			return false
		}
	}

	/**
	 * The job's secrets, vars and managed values as one object, in the precedence the executor reads them with. A Map
	 * first, so a name such as `__proto__` stays a name; `JSON.stringify` of `Object.fromEntries` keeps it one.
	 */
	private deployValues(): Record<string, string> {
		const values = new Map<string, string>()
		for (const source of [this.job.secrets, this.job.vars, this.job.managedEnvironment]) {
			for (const [name, value] of Object.entries(source ?? {})) values.set(name, value)
		}
		return Object.fromEntries(values)
	}

	/** Append a line (redacted) to the buffer and fan it out to subscribers. */
	private emit(stream: RunLogLine['stream'], rawText: string): void {
		const text = this.redactor.redact(rawText)
		const line: RunLogLine = { ts: this.env.now(), stream, text }
		this.buffer.push(line)
		if (this.buffer.length > MAX_BUFFER_LINES) {
			// Drop the oldest 10% in one splice (amortized O(1) per line) — those lines are already in R2.
			this.buffer.splice(0, Math.floor(MAX_BUFFER_LINES * 0.1))
		}
		let observerFailed = false
		for (const sub of this.subscribers) {
			try {
				sub(line)
			} catch {
				observerFailed = true
			}
		}
		if (observerFailed) throw new Error(UNEXPECTED_FAILURE)
	}

	/**
	 * Assemble lines across chunk boundaries before emitting: a pipe read may cut a credential in
	 * half, and the redactor only recognises a value it sees whole.
	 */
	private emitChunk(stream: 'stdout' | 'stderr', chunk: string): void {
		if (this.discarded[stream]) {
			const newline = chunk.indexOf('\n')
			if (newline === -1) return
			this.discarded[stream] = false
			chunk = chunk.slice(newline + 1)
		}
		let pending = this.residual[stream] + chunk
		for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
			const line = pending.slice(0, newline)
			if (line.length > 0) {
				this.emit(stream, line)
			}
			pending = pending.slice(newline + 1)
		}
		if (pending.length > MAX_RESIDUAL_CHARS) {
			// Keep enough original suffix to recognize a credential completed by the next pipe read.
			const end = this.redactor.prefixLength(pending)
			if (end > 0) this.emit(stream, pending.slice(0, end))
			pending = pending.slice(end)
			if (pending.length > MAX_RESIDUAL_CHARS) {
				this.emit(stream, '*** [unfinished log line exceeds the size limit]')
				pending = ''
				this.discarded[stream] = true
			}
		}
		this.residual[stream] = pending
	}

	/** Emit whatever a child left without a trailing newline; residuals never cross processes. */
	private flushResiduals(): void {
		this.flushResidual('stdout')
		this.flushResidual('stderr')
	}

	private flushResidual(stream: 'stdout' | 'stderr'): void {
		const pending = this.residual[stream]
		this.residual[stream] = ''
		this.discarded[stream] = false
		if (pending.length > 0) {
			this.emit(stream, pending)
		}
	}

	/** Subscribe to new log lines. Returns an unsubscribe fn. Replay of the buffer is via `lines()`. */
	subscribe(fn: (line: RunLogLine) => void): () => void {
		this.subscribers.add(fn)
		return () => {
			this.subscribers.delete(fn)
		}
	}

	/** Every line emitted so far (already redacted). */
	lines(): readonly RunLogLine[] {
		return this.buffer
	}

	/** Whether the run has reached a terminal state. */
	isDone(): boolean {
		return this.done
	}

	/** The current (or terminal) status. */
	status(): RunnerStatus {
		return {
			runId: this.job.runId,
			state: this.state,
			...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
			...(this.error !== undefined ? { error: this.error } : {}),
			...(this.artifactState === undefined ? {} : { artifactState: this.artifactState }),
			...(this.iamReconcile === undefined ? {} : { iamReconcile: this.iamReconcile }),
			...(this.state === 'failed' && this.untouched ? { untouched: true } : {}),
			...(this.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: this.codeUpdateDelaySeconds }),
			...(this.job.dryRun === true ? { dryRun: true } : {}),
			startedAt: this.startedAt,
			...(this.finishedAt !== undefined ? { finishedAt: this.finishedAt } : {}),
		}
	}

	/** Spawn a step, wiring its output into the log buffer. */
	private async step(spec: SpawnSpec, handlers: SpawnHandlers = {
		onStdout: (chunk) => this.emitChunk('stdout', chunk),
		onStderr: (chunk) => this.emitChunk('stderr', chunk),
	}): Promise<SpawnResult> {
		try {
			return await this.env.spawn(spec, handlers)
		} finally {
			this.flushResiduals()
		}
	}

	private async verifyCheckout(git: GitSource, expected: string): Promise<RunnerStatus | undefined> {
		let head = ''
		let bytes = 0
		let overflowed = false
		let result: SpawnResult
		try {
			result = await this.step({ command: 'git', args: ['log', '-1', '--format=%H', '--'], cwd: this.checkoutDir, env: git.env }, {
				onStdout: (chunk) => {
					bytes += Buffer.byteLength(chunk)
					if (bytes > MAX_HEAD_BYTES) {
						overflowed = true
						throw new Error(HEAD_TOO_LARGE)
					}
					head += chunk
				},
				onStderr: () => {},
			})
		} catch {
			return this.refuse(overflowed ? HEAD_TOO_LARGE : HEAD_FAILED)
		}
		if (result.exitCode !== 0) return this.refuse(HEAD_FAILED)
		if (!/^[0-9a-f]{40}\r?\n$/.test(head)) return this.refuse(HEAD_MALFORMED)
		const actual = head.slice(0, 40)
		if (actual !== expected) return this.refuse('git checkout HEAD does not match the expected commit')
		this.emit('meta', `Git checkout verified: expected=${expected} actual=${actual}`)
		return undefined
	}

	/** Build the provider CLI environment without putting sensitive values on argv. */
	private deployEnv(): Record<string, string> {
		const env: Record<string, string> = {}
		for (const [key, value] of Object.entries(this.job.credentials)) {
			if (typeof value === 'string' && value.length > 0) {
				env[key] = value
			}
		}
		if (this.job.domain !== undefined) {
			env['FABRIKA_CONTROL_DOMAIN'] = this.job.domain
		}
		if (this.job.stateNamespace !== undefined) {
			env['CLOUDFLARE_STATE_NAMESPACE'] = this.job.stateNamespace
		}
		// Secrets, vars and managed values travel in the values file, never here: their names are the application's, and
		// in this environment a name such as a runtime's options variable would steer the process that holds the credential.
		env[DEPLOY_VALUES_FILE_ENV] = this.deployValuesFilePath
		// Never the shared `/tmp`, where the build user could have left a name for the deploy to write through.
		env['TMPDIR'] = `${this.deployDir}/tmp`
		env[RUNNER_OUTCOME_FILE_ENV] = this.outcomeFilePath
		if (this.job.installationApps === undefined) delete env[INSTALLATION_APPS_ENV]
		else env[INSTALLATION_APPS_ENV] = JSON.stringify(this.job.installationApps)
		if (this.job.stateNamespaces === undefined) delete env[STATE_NAMESPACES_ENV]
		else env[STATE_NAMESPACES_ENV] = JSON.stringify(this.job.stateNamespaces)
		if (this.job.iamService === undefined) delete env[IAM_SERVICE_ENV]
		else env[IAM_SERVICE_ENV] = this.job.iamService
		if (this.job.traceSampling === undefined) delete env[TRACE_SAMPLING_ENV]
		else env[TRACE_SAMPLING_ENV] = String(this.job.traceSampling)
		if (this.job.locationHint === undefined) delete env[LOCATION_HINT_ENV]
		else env[LOCATION_HINT_ENV] = this.job.locationHint
		if (this.job.fileRetentionDays === undefined) delete env[FILE_RETENTION_ENV]
		else env[FILE_RETENTION_ENV] = String(this.job.fileRetentionDays)
		if (this.job.crossOrigins === undefined) delete env[CROSS_ORIGINS_ENV]
		else env[CROSS_ORIGINS_ENV] = JSON.stringify(this.job.crossOrigins)
		if (this.job.mcp === undefined) delete env[MCP_CLIENTS_ENV]
		else env[MCP_CLIENTS_ENV] = this.job.mcp
		if (this.job.applicationObjects === undefined) delete env[APPLICATION_OBJECTS_ENV]
		else env[APPLICATION_OBJECTS_ENV] = JSON.stringify(this.job.applicationObjects)
		if (this.job.verifiesDump === undefined) delete env[VERIFIES_DUMP_ENV]
		else env[VERIFIES_DUMP_ENV] = 'true'
		if (this.job.filesLocation === undefined) delete env[FILES_LOCATION_ENV]
		else env[FILES_LOCATION_ENV] = this.job.filesLocation
		if (this.job.operationsOrigin === undefined) delete env[OPERATIONS_ORIGIN_ENV]
		else env[OPERATIONS_ORIGIN_ENV] = this.job.operationsOrigin
		if (this.job.approvedAccess === undefined) delete env[APPROVED_ACCESS_FILE_ENV]
		else env[APPROVED_ACCESS_FILE_ENV] = this.approvedAccessFilePath
		return env
	}

	/** Mark the run finished and capture the terminal info. */
	private finish(state: 'succeeded' | 'failed', detail: { exitCode?: number; error?: string } = {}): void {
		this.state = state
		this.exitCode = detail.exitCode
		this.error = detail.error
		this.finishedAt = this.env.now()
		this.done = true
	}

	/**
	 * Run clone → install → provider deploy. Resolves once terminal; failures land in `status()`.
	 */
	async run(): Promise<RunnerStatus> {
		try {
			return await this.execute()
		} catch {
			this.finish('failed', { error: UNEXPECTED_FAILURE })
			try {
				this.emit('meta', UNEXPECTED_FAILURE)
			} catch {
				// A failed observer must not prevent terminal status or log-stream completion.
			}
			return this.status()
		}
	}

	private async execute(): Promise<RunnerStatus> {
		// Both the checkout and the outcome file are named after the runId; keep them one path segment.
		if (!/^[A-Za-z0-9-]+$/.test(this.job.runId)) {
			return this.refuse('runId must contain only letters, digits and dashes')
		}
		const dir = containedPath(this.checkoutDir, this.job.workerDir)
		if (dir === null) {
			return this.refuse('workerDir must be a relative path inside the checkout')
		}
		if (containedPath(dir, this.job.configPath) === null) {
			return this.refuse('configPath must be a relative path inside the checkout')
		}
		// Before the clone: a variable reaches the build sandbox, so none may carry the provisioning URL's name or value.
		const database = provisioningSecretRefusal(this.job)
		if (database !== null) return this.refuse(database)

		if (!COMMIT_SHA.test(this.job.ref) && this.job.dryRun !== true) return this.refuse('non-dry ref must be a complete lowercase 40-hex commit SHA')
		const expected = this.job.ref.toLowerCase()
		const exact = COMMIT_SHA.test(expected)
		if (/^[0-9a-f]{64}$/i.test(this.job.ref)) return this.refuse('unsupported commit SHA format')
		const git = this.gitSource
		if (git === null) return this.refuse('repository URL is invalid')
		const unavailable = this.env.sandbox.unavailable
		if (unavailable !== null) return this.refuse(`the runner cannot isolate the build: ${unavailable}`)
		this.state = 'cloning'
		if (exact) {
			try {
				// mkdir is exclusive: never admit bytes left by an earlier execution with this run ID.
				await mkdir(this.checkoutDir)
			} catch (error) {
				const exists = typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'EEXIST'
				return this.refuse(exists ? 'checkout directory already exists' : 'could not create a fresh checkout directory')
			}
			this.emit('meta', `Checking out ${git.url} @ ${expected}`)
			const steps: SpawnSpec[] = [
				{ command: 'git', args: ['init', '--', this.checkoutDir], cwd: this.env.workspace, env: git.env },
				{ command: 'git', args: ['fetch', '--depth=1', '--no-tags', '--', git.url, expected], cwd: this.checkoutDir, env: git.env },
				{ command: 'git', args: ['switch', '--detach', '--', expected], cwd: this.checkoutDir, env: git.env },
			]
			for (const spec of steps) {
				const result = await this.step(spec)
				if (result.exitCode !== 0) return this.refuse(`git ${spec.args[0]} failed (exit ${result.exitCode})`)
			}
			const failure = await this.verifyCheckout(git, expected)
			if (failure !== undefined) return failure
		} else {
			this.emit('meta', `Cloning ${git.url} @ ${this.job.ref}`)
			const branch = this.job.ref.replace(/^refs\/(heads|tags)\//, '')
			const clone = await this.step({
				command: 'git',
				args: ['clone', '--depth', '1', '--branch', branch, '--', git.url, this.checkoutDir],
				cwd: this.env.workspace,
				env: git.env,
			})
			if (clone.exitCode !== 0) return this.refuse(`git clone failed (exit ${clone.exitCode})`)
		}

		// ── build, in the sandbox ──
		this.state = 'installing'
		if (!(await this.prepareBuild())) return this.refuse('could not prepare the build directory')
		this.emit('meta', `Installing dependencies in ${dir}`)
		// Frozen, as the Zerops build installs: a `bun.lock` that disagrees with package.json fails it. Without a `bun.lock`
		// bun installs unpinned versions; Control refuses to approve a contract application's commit without one. Lifecycle
		// scripts run here, with network and as the build user, holding nothing of the runner's.
		const install = await this.sandboxStep('install', { command: 'bun', args: [...CHECKOUT_INSTALL_ARGS], cwd: dir, network: true })
		if (install.exitCode !== 0) {
			this.untouched = true
			this.finish('failed', {
				error: install.timedOut === true
					? outOfBudget('install')
					: `bun ${CHECKOUT_INSTALL_ARGS.join(' ')} failed (exit ${install.exitCode}); a bun.lock that does not match package.json fails it`,
			})
			this.emit('meta', `Install failed (exit ${install.exitCode})`)
			return this.status()
		}
		const access = this.job.approvedAccess === undefined ? [] : [`--access=${this.buildDir}/access.json`]
		if (this.job.approvedAccess?.checker !== undefined && this.job.dryRun !== true) {
			// Still with network, and outside the checkout, so no code of it runs: the tools the checks run at pinned releases.
			const fetched = await this.sandboxStep('tool fetch', {
				command: EXECUTOR,
				args: ['build', '--fetch-tools', ...access],
				cwd: `${this.buildDir}/tmp`,
				network: true,
			})
			if (fetched.exitCode !== 0) {
				return this.refuse(fetched.timedOut === true ? outOfBudget('tool fetch') : `fetching the check tools failed (exit ${fetched.exitCode})`)
			}
		}
		this.emit(
			'meta',
			this.env.sandbox.isolatesNetwork
				? 'Build network: none (the build runs in a network namespace of its own)'
				: 'Build network: open (the container refuses a network namespace; the build holds no credential)',
		)
		const buildArgs = ['build', `--env=${this.job.env}`, `--out=${this.buildOutDir}`, `--values=${this.buildDir}/values.json`, ...access]
		if (this.job.configPath !== undefined) buildArgs.push(`--config=${this.job.configPath}`)
		if (this.job.domain !== undefined) buildArgs.push(`--domain=${this.job.domain}`)
		if (this.job.namePrefix !== undefined) buildArgs.push(`--name-prefix=${this.job.namePrefix}`)
		if (this.job.dryRun === true) buildArgs.push('--dry-run')
		this.emit('meta', `Running in the build sandbox: ${EXECUTOR} ${buildArgs.join(' ')}`)
		const built = await this.sandboxStep('build', { command: EXECUTOR, args: buildArgs, cwd: dir, network: false })
		if (built.exitCode !== 0) {
			// The build holds no credential, so a failed one changed nothing.
			this.untouched = true
			this.finish('failed', {
				exitCode: built.exitCode,
				error: built.timedOut === true ? outOfBudget('build') : `the build failed (exit ${built.exitCode})`,
			})
			this.emit('meta', `Build failed (exit ${built.exitCode})`)
			return this.status()
		}
		try {
			await this.env.copyOutput(this.buildOutDir, this.bundleDir)
			await mkdir(this.deployDir, { mode: 0o700 })
			await mkdir(`${this.deployDir}/tmp`, { mode: 0o700 })
		} catch (error) {
			return this.refuse(error instanceof BuildOutputRefused ? error.message : "could not copy the build's output")
		}

		// ── deploy: no checkout code from here on ──
		this.state = 'deploying'
		const deployArgs = ['deploy', `--env=${this.job.env}`, `--bundle=${this.bundleDir}`]
		if (this.job.namePrefix !== undefined) deployArgs.push(`--name-prefix=${this.job.namePrefix}`)
		if (this.job.dryRun === true) {
			deployArgs.push('--dry-run')
		}
		for (const name of Object.keys(this.job.managedEnvironment ?? {}).sort()) {
			deployArgs.push(`--managed-var=${name}`)
		}
		this.emit('meta', `Running: ${EXECUTOR} ${deployArgs.join(' ')}`)
		if (!(await this.clearOutcomeFile())) {
			return this.refuse('could not clear the runner outcome file')
		}
		if (!(await this.writeApprovedAccessFile())) {
			return this.refuse('could not write the approved access file')
		}
		if (!(await this.writeDeployValuesFile())) {
			await rm(this.approvedAccessFilePath, { force: true }).catch(() => {})
			return this.refuse('could not write the deploy values file')
		}
		let deploy: SpawnResult
		let outcome: RunnerOutcomeFile | undefined
		try {
			// The executor of this image deploys the application Worker at this delay; a failed deploy may have uploaded it too.
			if (this.job.dryRun !== true) this.codeUpdateDelaySeconds = APPLICATION_CODE_UPDATE_DELAY_S
			// Its working directory is empty and the runner's: Bun reads `bunfig.toml` and `.env` from there, wrangler its config.
			deploy = await this.step({ command: EXECUTOR, args: deployArgs, cwd: this.deployDir, env: this.deployEnv() })
			this.emit('meta', `${EXECUTOR} deploy exited with code ${deploy.exitCode}`)
			try {
				// A dry run reports nothing to apply; Control may read this status back without knowing it was dry.
				if (deploy.exitCode === 0 && this.job.dryRun !== true) outcome = await this.readOutcomeFile()
				// A failed deploy keeps its failure whatever the file holds; an unusable file only leaves it not untouched.
				if (deploy.exitCode !== 0 && this.job.dryRun !== true) {
					this.untouched = (await this.readOutcomeFile().catch(() => undefined))?.untouched === true
				}
			} catch (err) {
				const message = outcomeFailure(err)
				this.finish('failed', { exitCode: deploy.exitCode, error: message })
				this.emit('meta', message)
				return this.status()
			}
		} finally {
			await this.clearOutcomeFile()
			await rm(this.approvedAccessFilePath, { force: true }).catch(() => {})
			await rm(this.deployValuesFilePath, { force: true }).catch(() => {})
		}
		if (deploy.exitCode === 0) {
			this.iamReconcile = outcome?.iamReconcile
			await this.uploadArtifacts()
		}
		this.finish(deploy.exitCode === 0 ? 'succeeded' : 'failed', { exitCode: deploy.exitCode })
		return this.status()
	}

	/** Refuse the job before the executor runs; nothing has been recorded but the reason, and nothing was changed. */
	private refuse(reason: string): RunnerStatus {
		this.untouched = true
		this.finish('failed', { error: reason })
		this.emit('meta', reason)
		return this.status()
	}

	private async writeApprovedAccessFile(): Promise<boolean> {
		try {
			await rm(this.approvedAccessFilePath, { force: true })
			if (this.job.approvedAccess !== undefined) await writeFile(this.approvedAccessFilePath, JSON.stringify(this.job.approvedAccess), 'utf8')
			return true
		} catch {
			return false
		}
	}

	/** Owner-only: the file holds the application's secrets for the length of the deploy step, and is removed after it. */
	private async writeDeployValuesFile(): Promise<boolean> {
		try {
			await rm(this.deployValuesFilePath, { force: true })
			await writeFile(this.deployValuesFilePath, JSON.stringify(this.deployValues()), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
			return true
		} catch {
			return false
		}
	}

	private async clearOutcomeFile(): Promise<boolean> {
		try {
			await rm(this.outcomeFilePath, { force: true })
			return true
		} catch {
			return false
		}
	}

	/** Read what the executor reported; absent means no reconcile, anything else unusable throws a fixed message. */
	private async readOutcomeFile(): Promise<RunnerOutcomeFile | undefined> {
		try {
			const info = await stat(this.outcomeFilePath)
			// A fifo the build left at this path would report size 0 and then block or read unbounded.
			if (!info.isFile()) throw new Error(OUTCOME_UNREADABLE)
			if (info.size > MAX_OUTCOME_FILE_BYTES) throw new Error(OUTCOME_TOO_LARGE)
			return parseOutcomeFile(await readFile(this.outcomeFilePath, 'utf8'))
		} catch (err) {
			if (isFileNotFound(err)) return undefined
			throw new Error(outcomeFailure(err))
		}
	}

	/** The source maps the build copied, from the runner's copy of its output, never from the tree the build wrote. */
	private async uploadArtifacts(): Promise<void> {
		const destination = this.job.artifactUpload
		if (destination === undefined) return
		if (this.job.dryRun === true) {
			this.artifactState = 'not_applicable'
			return
		}
		let uploaded = 0
		try {
			const maps = `${this.bundleDir}/${BUILD_SOURCE_MAPS_DIR}`
			const present = await stat(maps).then((info) => info.isDirectory(), () => false)
			const collected = present ? await this.env.collectSourceMaps(maps) : { artifacts: [], incomplete: false }
			// The build left out a map over Operations' limits.
			const skipped = (await readBuildManifest(this.bundleDir).catch(() => null))?.sourceMapsIncomplete === true
			const result = await uploadSourceMaps(destination, { ...collected, incomplete: collected.incomplete || skipped }, this.env.fetch)
			uploaded = result.uploaded
			this.artifactState = result.state
		} catch {
			this.artifactState = 'incomplete'
			this.emit('meta', 'Operations source maps: upload incomplete')
			return
		}
		this.emit('meta', `Operations source maps: ${uploaded} uploaded, state=${this.artifactState}`)
	}
}
