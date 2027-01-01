// The CLOUDFLARE side of the platform seam: the raw binding shape `wrangler` hands the Worker, and the
// adapters that present it as the runtime-neutral `Env` (src/env.ts) everything else is written against.
//
// This file is Cloudflare-only and is imported by `src/index.ts` alone. It lives HERE, with the worker
// that uses it, not in @fabrika/platform (which is types only) — the port declares the capability, the
// worker binds it to whatever the runtime actually offers.
//
// D1 and Fetcher satisfy the neutral ports structurally. R2 and Queues need small return-type adapters.
// The runner is not a core port: it is consumed only while composing the Cloudflare provider below.

import type { IamRpc } from '@fabrika/auth'
import { readEnvironmentName } from '@fabrika/auth-core'
import { type EmailProviderRegistry, type EmailSender, emailSenderFromEnv, pickEmailEnvironment } from '@fabrika/email'
import { cloudflareBindingEmailProviders, type SendEmailBinding } from '@fabrika/email/cloudflare-binding'
import { builtinEmailProviders } from '@fabrika/email/providers'
import type { GitHubAppFetch } from '@fabrika/github-app'
import type { BlobStore, HttpService, JobQueue } from '@fabrika/platform'
import {
	CLOUDFLARE_SOURCE,
	type CloudflareControlOptions,
	type CloudflareRunnerJob,
	type CloudflareRunOutcome,
	type CloudflareRunRecovery,
	createCloudflareControlProvider,
	type DatabaseExportJob,
	type DatabaseExportRunner,
	type DatabaseExportStatus,
	databaseExportStatusSchema,
	type InstallationDeployment,
	parseDataJurisdiction,
	parseFileRetention,
	parseLocationHint,
	parseNamePrefix,
	parseTraceSampling,
} from '@fabrika/provider-cloudflare/runner'
import type { ControlProvider, ProviderSourceBinding } from '@fabrika/provider-contract'
import { type RelayResult, type RunnerStatus, runnerStatusSchema, type VozkaRunner } from '@fabrika/runner-cloudflare'
import { z } from 'zod'
import { redactNamespaceErrorText } from './api/namespaces'
import { parseStoredEnvelope } from './api/provider-envelope'
import { workerConsoleAssets } from './console-assets'
import { type ControlRepositories, createControlRepositories, type RunDocumentCache } from './db'
import type { Env } from './env'
import { gitHubAppClientFactory, vaultGitHubCredentials } from './github/connections/credentials'
import { gitHubCommitSource } from './github/source/commit-files'
import { SourceFailure } from './github/source/failure'
import { GitHubMetadataClient, type GitHubMetadataFetch } from './github/source/metadata'
import type { SourceRepository } from './github/source/types'
import { controlPublicOrigin } from './iam'
import { iamMailKeyHash, type MailDispatchMessage, type MailRelay } from './mail-relay/queue'
import { CLOUDFLARE_MAIL_REMEDY, type InstallationMail, readInstallationMail } from './mail-transport'
import { dataCenterDocuments, ISOLATE_DOCUMENT_CHARS, layeredDocuments, MemoryDocuments } from './run-document-cache'
import type { ControlJobMessage } from './run-lifecycle'

/** The control-plane Worker's raw Cloudflare bindings + vars/secrets — what `WorkerEntrypoint` fills `this.env` with. */
export interface WorkerBindings
	extends
		Omit<Env, 'DB' | 'REPOSITORIES' | 'ASSETS' | 'RUN_LOGS' | 'DEPLOY_QUEUE' | 'WAIT_UNTIL' | 'IAM' | 'IAM_ADMIN' | 'MAIL_TRANSPORT' | 'MAIL_RELAY'>
{
	// The installation's mail transport arrives as `FABRIKA_EMAIL_*` Worker vars and secrets, which Control's own deploy
	// writes from the installation's GitHub Environment (`fabrika.config.ts`). The provider's variables belong to an open
	// registry, so no field names them: `controlEnv` reads the family by prefix (`pickEmailEnvironment`).
	/** Registry + run history + vault + deploy locks. Migrations in `./migrations` (SQLite dialect). */
	DB: D1Database
	/** Control-plane SPA static assets. */
	ASSETS: Fetcher
	/** R2 bucket the runner Worker writes run logs + terminal status into, keyed by run id; Control keeps run documents under `access/`. */
	RUN_LOGS: R2Bucket
	/** Deploy job queue — producer here, consumer via the Worker's `queue()` handler. */
	DEPLOY_QUEUE: Queue<ControlJobMessage>
	/**
	 * The mail relay's dispatch queue (`fabrika-mail`), producer and consumer here. Without it, or without `MAIL_CONTENT`,
	 * the Worker runs no relay and a deploy hands applications the installation's `FABRIKA_EMAIL_*`, as before the relay
	 * ran on Cloudflare.
	 */
	MAIL_QUEUE?: Queue<MailDispatchMessage>
	/** The relay's message content (`fabrika-mail-content`), one object per message: a D1 row holds at most 2,000,000 bytes. */
	MAIL_CONTENT?: R2Bucket
	/**
	 * Cloudflare Email Service's `send_email` binding (`SEND_EMAIL_BINDING`), declared only while the installation's
	 * provider is `cloudflare-binding`: the transport then needs no API token.
	 */
	FABRIKA_EMAIL?: SendEmailBinding
	/** The single Cloudflare account selected by this composition root. */
	CLOUDFLARE_ACCOUNT_ID?: string
	/** Account-wide deploy credential. It is passed to the runner only for a live deploy. */
	CLOUDFLARE_API_TOKEN?: string
	/** IAM's Worker by its remote name, which every application deploy binds (`fabrika.config.ts` writes it). */
	FABRIKA_IAM_SERVICE?: string
	/** The installation's resource-name prefix (`fabrika.config.ts` writes it when the installation has one). */
	FABRIKA_CLOUDFLARE_NAME_PREFIX?: string
	/** The installation's trace head sampling rate, sent with every application deploy (`fabrika.config.ts` writes it). */
	FABRIKA_CLOUDFLARE_TRACE_SAMPLING?: string
	/** The installation's R2 location hint, sent with every application deploy (`fabrika.config.ts` writes it). */
	FABRIKA_CLOUDFLARE_LOCATION_HINT?: string
	/** The installation's file retention in days, sent with every application deploy (`fabrika.config.ts` writes it). */
	FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS?: string
	/** The digest of the console table the proxy in front publishes (`fabrika.config.ts` writes it beside the proxy's table). */
	FABRIKA_SERVICE_TABLE_DIGEST?: string
	/**
	 * The runner Worker — the deploy EXECUTOR, over a service binding. Split into its own worker so a deploy
	 * of fabrika never resets the container running that deploy. OPTIONAL because it is declared
	 * off-local only (local dev has no runner worker, mirroring the IAM binding).
	 */
	RUNNER_SVC?: Service<VozkaRunner>
	/** IAM RPC and HTTP admin transport share one service binding. */
	IAM?: IamRpc & HttpService
}

/** The built-in providers, and `cloudflare-binding` while the Worker holds its binding. */
function emailProviders(bindings: WorkerBindings): EmailProviderRegistry {
	return { ...builtinEmailProviders, ...cloudflareBindingEmailProviders(bindings.FABRIKA_EMAIL) }
}

/** The transport each bindings object holds, parsed once: workerd hands every invocation of an isolate the same `env`. */
const mailByBindings = new WeakMap<WorkerBindings, InstallationMail>()

/** The installation's sender, built once per bindings object; `null` without a transport. */
const senderByBindings = new WeakMap<WorkerBindings, EmailSender | null>()

function installationSender(bindings: WorkerBindings): EmailSender | null {
	if (senderByBindings.has(bindings)) return senderByBindings.get(bindings) ?? null
	const sender = installationMail(bindings).kind === 'transport' ? emailSenderFromEnv(pickEmailEnvironment(bindings), emailProviders(bindings)) : null
	senderByBindings.set(bindings, sender)
	return sender
}

/** The relay per bindings object, built once, so IAM's key hash is derived once. */
const relayByBindings = new WeakMap<WorkerBindings, MailRelay | undefined>()

/**
 * The relay, when the Worker has its dispatch queue and content bucket. IAM's Worker sends through it under a key derived
 * from the provisioning key, the secret both Workers hold; without that key no caller authenticates as IAM.
 */
function mailRelay(bindings: WorkerBindings): MailRelay | undefined {
	if (relayByBindings.has(bindings)) return relayByBindings.get(bindings)
	const relay = bindings.MAIL_QUEUE === undefined || bindings.MAIL_CONTENT === undefined ? undefined : {
		queue: cfJobQueue(bindings.MAIL_QUEUE),
		// Trimmed, as IAM's Worker trims it before deriving its key.
		iamKeyHash: iamMailKeyHash(bindings.FABRIKA_IAM_PROVISIONING_KEY?.trim()),
		sender: installationSender(bindings),
	}
	relayByBindings.set(bindings, relay)
	return relay
}

const relayOf = (bindings: WorkerBindings): { MAIL_RELAY?: MailRelay } => {
	const relay = mailRelay(bindings)
	return relay === undefined ? {} : { MAIL_RELAY: relay }
}

function installationMail(bindings: WorkerBindings): InstallationMail {
	const known = mailByBindings.get(bindings)
	if (known !== undefined) return known
	const mail = readInstallationMail(pickEmailEnvironment(bindings), emailProviders(bindings), CLOUDFLARE_MAIL_REMEDY)
	mailByBindings.set(bindings, mail)
	return mail
}

/** Present the Worker's bindings as the runtime-neutral `Env` the shared layer consumes. */
export function controlEnv(bindings: WorkerBindings, waitUntil: Env['WAIT_UNTIL']): Env {
	const runLogs = r2BlobStore(bindings.RUN_LOGS)
	const env: Env = {
		...bindings,
		// The Worker's equivalent of the process's boot check: a Worker has no boot, so the first request
		// is where a `local` claim from a publicly-served console fails. Same shape as IAM's `buildOidc`.
		ENVIRONMENT: readEnvironmentName(bindings.ENVIRONMENT, controlPublicOrigin(bindings)),
		DB: bindings.DB,
		REPOSITORIES: createControlRepositories(bindings.DB, {
			// A run's snapshot and classification share the run-log bucket under `access/`, keyed by their SHA-256.
			runDocuments: runLogs,
			runDocumentCache: workerRunDocumentCache(bindings, waitUntil),
			...(bindings.MAIL_CONTENT === undefined ? {} : { mailContent: r2BlobStore(bindings.MAIL_CONTENT) }),
		}),
		ASSETS: workerConsoleAssets(bindings.ASSETS),
		RUN_LOGS: runLogs,
		DEPLOY_QUEUE: cfJobQueue(bindings.DEPLOY_QUEUE),
		WAIT_UNTIL: waitUntil,
		...(bindings.IAM === undefined ? {} : { IAM: bindings.IAM, IAM_ADMIN: bindings.IAM }),
		// A Worker has no boot to log an invalid transport at: the deploys that need it are refused, naming the variables.
		MAIL_TRANSPORT: installationMail(bindings),
		...relayOf(bindings),
	}
	const credentials = vaultGitHubCredentials(env, {
		createClient: gitHubAppClientFactory(),
		...(CLOUDFLARE_SOURCE.anonymous === undefined ? {} : { anonymous: CLOUDFLARE_SOURCE.anonymous }),
	})
	return { ...env, COMMITS: gitHubCommitSource(new GitHubMetadataClient({}), credentials) }
}

/**
 * Copies of run documents for this Worker: its isolate's memory, then the data center's cache. The data center's is left
 * out where the installation states a data jurisdiction, which nothing holds that cache to (ADR-0113), and without the
 * vault key, which its addresses are derived from.
 */
export function workerRunDocumentCache(
	bindings: Pick<WorkerBindings, 'FABRIKA_CONTROL_VAULT_KEY'>,
	waitUntil: Env['WAIT_UNTIL'],
	storage: { open(name: string): Promise<Pick<Cache, 'match' | 'put'>> } | undefined = typeof caches === 'undefined' ? undefined : caches,
	dataJurisdiction: string | undefined = bakedDataJurisdiction(),
): RunDocumentCache {
	const key = bindings.FABRIKA_CONTROL_VAULT_KEY
	const shared = storage === undefined || key === undefined || dataJurisdiction !== undefined
		? null
		: dataCenterDocuments(() => storage.open('fabrika-run-documents'), key, waitUntil)
	return layeredDocuments(isolateDocuments, shared)
}

const isolateDocuments = new MemoryDocuments(ISOLATE_DOCUMENT_CHARS)

/** Present an R2 bucket as a `BlobStore` (the control plane reads run logs; the runner Worker writes them). */
export function r2BlobStore(bucket: R2Bucket): BlobStore {
	return {
		async put(key, value) {
			await bucket.put(key, value)
		},
		get(key) {
			return bucket.get(key)
		},
		async delete(key) {
			await bucket.delete(key)
		},
	}
}

/** Present a Cloudflare Queue producer as a `JobQueue`. `delaySeconds` maps straight onto CF's option. */
export function cfJobQueue<T>(queue: Queue<T>): JobQueue<T> {
	return {
		async send(message, options) {
			await queue.send(message, options)
		},
	}
}

/**
 * The slice of the runner Worker the control plane calls. A real `Service<VozkaRunner>` satisfies it
 * structurally; naming it keeps the two adapters below reachable without a Workers RPC stub.
 */
export interface CloudflareRunnerService {
	startRun(job: CloudflareRunnerJob): Promise<RelayResult>
	cancelRun(runId: string, runnerKey: string): Promise<unknown>
	recoverRun(runId: string, runnerKey: string): Promise<RunnerStatus | null>
	startExport(job: DatabaseExportJob): Promise<unknown>
	exportStatus(dump: string, runnerKey: string): Promise<DatabaseExportStatus | null>
}

const runner = (bindings: WorkerBindings): CloudflareRunnerService => {
	if (bindings.RUNNER_SVC === undefined) {
		throw new Error('Cloudflare provider requires the RUNNER_SVC service binding')
	}
	return bindings.RUNNER_SVC
}

const required = (value: string | undefined, name: string): string => {
	if (value === undefined || value === '') {
		throw new Error(`Cloudflare provider requires ${name}`)
	}
	return value
}

// Checked before external acceptance: a run accepted without a reachable runner could never settle.
const requireRunner = (bindings: WorkerBindings, env: Env): CloudflareRunnerService => {
	required(bindings.CLOUDFLARE_ACCOUNT_ID, 'CLOUDFLARE_ACCOUNT_ID')
	required(bindings.CLOUDFLARE_API_TOKEN, 'CLOUDFLARE_API_TOKEN')
	required(env.FABRIKA_RUNNER_KEY, 'FABRIKA_RUNNER_KEY')
	return runner(bindings)
}

// The runner is a separately deployed Worker: parse what its RPC returns rather than trust the type.
const relayResultSchema = z.object({ status: runnerStatusSchema })
const recoveredStatusSchema = runnerStatusSchema.nullable()

/** The executor's IAM reconcile rides back on the outcome: the container compiles the schema, the control plane applies it. */
const runOutcome = (status: RunnerStatus): CloudflareRunRecovery => {
	if (status.state !== 'succeeded' && status.state !== 'failed') return { state: 'running' }
	return {
		state: status.state,
		...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
		...(status.artifactState === undefined ? {} : { artifactState: status.artifactState }),
		...(status.iamReconcile === undefined ? {} : { iamReconcile: status.iamReconcile }),
		...(status.state === 'failed' && status.untouched === true ? { untouched: true } : {}),
		...(status.state === 'failed' && status.error !== undefined ? { error: redactNamespaceErrorText(status.error) } : {}),
		...(status.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: status.codeUpdateDelaySeconds }),
		...(status.dryRun === true ? { dryRun: true } : {}),
	}
}

export const startRunOnRunner = async (
	svc: CloudflareRunnerService,
	job: CloudflareRunnerJob,
): Promise<CloudflareRunOutcome> => {
	const parsed = relayResultSchema.safeParse(await svc.startRun(job))
	if (!parsed.success) throw new Error('Cloudflare runner returned a malformed run result')
	const outcome = runOutcome(parsed.data.status)
	if (outcome.state === 'running') throw new Error('Cloudflare runner returned a non-terminal run result')
	return outcome
}

/** After a control-plane restart the runner's persisted status is the run's outcome; null means still in flight. */
export const recoverRunOnRunner = async (
	svc: CloudflareRunnerService,
	runId: string,
	runnerKey: string | undefined,
): Promise<CloudflareRunRecovery> => {
	const parsed = recoveredStatusSchema.safeParse(await svc.recoverRun(runId, required(runnerKey, 'FABRIKA_RUNNER_KEY')))
	if (!parsed.success) throw new Error('Cloudflare runner returned a malformed recovery status')
	return parsed.data === null ? { state: 'running' } : runOutcome(parsed.data)
}

/** A cancel destroys a container and fails a run, so it presents the same key a job carries — and refuses without one. */
export const cancelRunOnRunner = async (
	svc: CloudflareRunnerService,
	runId: string,
	runnerKey: string | undefined,
): Promise<void> => {
	await svc.cancelRun(runId, required(runnerKey, 'FABRIKA_RUNNER_KEY'))
}

/** Database exports in the runner Worker's containers. A stop is a run's cancel: it destroys the container of that id. */
export const databaseExportsOnRunner = (svc: () => CloudflareRunnerService, runnerKey: string | undefined): DatabaseExportRunner => ({
	start: async (job) => {
		await svc().startExport({ ...job, runnerKey: required(runnerKey, 'FABRIKA_RUNNER_KEY') })
	},
	status: async (dump) => {
		const parsed = databaseExportStatusSchema.nullable().safeParse(await svc().exportStatus(dump, required(runnerKey, 'FABRIKA_RUNNER_KEY')))
		if (!parsed.success) throw new Error('Cloudflare runner returned a malformed export status')
		return parsed.data
	},
	stop: (dump) => cancelRunOnRunner(svc(), dump, runnerKey),
})

/** Transport seams only tests inject; the GitHub origins stay fixed (ADR-0029). */
export interface CloudflareSourceSeams {
	readonly metadataFetch?: GitHubMetadataFetch
	readonly githubAppFetch?: GitHubAppFetch
}

/**
 * Exact-commit resolution and the runner's clone URL. A private source mints a repository-scoped
 * installation token from its bound connection's vault-held App key; a public one stays anonymous.
 */
export function cloudflareGitHubSource(
	env: Env,
	seams: CloudflareSourceSeams = {},
): Pick<CloudflareControlOptions, 'resolveSource' | 'prepareClone'> {
	const credentials = vaultGitHubCredentials(env, { createClient: gitHubAppClientFactory(seams.githubAppFetch) })
	const metadata = new GitHubMetadataClient(seams.metadataFetch === undefined ? {} : { fetch: seams.metadataFetch })
	const repositoryToken = (repository: SourceRepository, binding: ProviderSourceBinding | undefined, signal: AbortSignal) =>
		binding === undefined
			? credentials.ownerConnectionToken({ repository, signal })
			: credentials.repositoryToken({ connectionId: binding.connectionId, installationId: binding.installationId, repository, signal })
	return {
		resolveSource: async (input) => {
			input.signal.throwIfAborted()
			const repository = canonicalRepository(input.app.source.repoUrl)
			try {
				const pushedBranch = input.expectedCommitSha !== undefined && input.app.source.ref.startsWith('refs/heads/')
					&& (await branchTriggered(env.REPOSITORIES, input.runId))
				const token = await repositoryToken(repository, input.sourceBinding, input.signal)
				if (pushedBranch) {
					// The branch must still point at the pushed commit, as Zerops checks: else a newer push has a run of its own.
					const head = await metadata.commit(repository, input.app.source.ref, token, input.signal, 'resolve')
					if (head !== input.expectedCommitSha) throw new SourceFailure('commit_mismatch', 'resolve')
					return { commitSha: head }
				}
				const commitSha = await metadata.commit(repository, input.expectedCommitSha ?? input.app.source.ref, token, input.signal, 'resolve')
				return { commitSha }
			} catch (error) {
				// The deployment's own abort reason (lease lost, cancel requested) outranks the source's `cancelled`.
				input.signal.throwIfAborted()
				throw error
			}
		},
		prepareClone: async (source, signal, binding) => {
			signal.throwIfAborted()
			const repository = canonicalRepository(source.repoUrl)
			const cloneUrl = new URL(`https://github.com/${repository.owner}/${repository.name}`)
			try {
				const token = await repositoryToken(repository, binding, signal)
				if (token !== undefined) {
					// x-access-token is GitHub's documented installation-token clone scheme.
					cloneUrl.username = 'x-access-token'
					cloneUrl.password = token
				}
			} catch (error) {
				signal.throwIfAborted()
				throw error
			}
			return { repoUrl: cloneUrl.toString() }
		},
	}
}

/** A webhook or poll run recorded the commit a push left on its branch; a manual run pins the commit it names. */
async function branchTriggered(repositories: Pick<ControlRepositories, 'runs'>, runId: string): Promise<boolean> {
	const run = await repositories.runs.getRun(runId)
	return run?.trigger === 'webhook' || run?.trigger === 'poll'
}

/** The registry stores `github.com/<owner>/<repo>`; anything else never becomes a clone destination. */
function canonicalRepository(repoUrl: string): SourceRepository {
	const match = /^github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/.exec(repoUrl)
	const owner = match?.[1]
	const name = match?.[2]
	if (owner === undefined || name === undefined || owner === '.' || owner === '..' || name === '.' || name === '..') {
		throw new Error('invalid canonical GitHub repository')
	}
	return { owner, name }
}

/**
 * Every Cloudflare deployment in the registry, with its stored target. A deploy refuses the names of every other application
 * among them (ADR-0048), and the custom state namespace any of them records.
 */
export async function cloudflareDeployments(repositories: Pick<ControlRepositories, 'registry'>): Promise<InstallationDeployment[]> {
	const rows = await repositories.registry.listAppEnvsByProvider('cloudflare')
	return rows.map((row) => ({
		app: row.app_id,
		env: row.env,
		target: parseStoredEnvelope(row.provider_target_json, `target for ${row.app_id}/${row.env}`),
	}))
}

/**
 * What the installation's `data-jurisdiction.json` states, as JSON (ADR-0113): a variable holds 5 KB, so `fabrika.config.ts`
 * has wrangler replace this identifier. Never defined without the file.
 */
declare const __FABRIKA_DATA_JURISDICTION__: string

const bakedDataJurisdiction = (): string | undefined => typeof __FABRIKA_DATA_JURISDICTION__ === 'string' ? __FABRIKA_DATA_JURISDICTION__ : undefined

/** The installation's settings every application deploy carries, read from the Worker's vars and from what its deploy baked in. */
export function installationDeploySettings(
	bindings: WorkerBindings,
	dataJurisdiction: string | undefined = bakedDataJurisdiction(),
): Pick<CloudflareControlOptions, 'dataJurisdiction' | 'iamService' | 'traceSampling' | 'locationHint' | 'fileRetentionDays' | 'namePrefix'> {
	const traceSampling = parseTraceSampling(bindings.FABRIKA_CLOUDFLARE_TRACE_SAMPLING)
	const locationHint = parseLocationHint(bindings.FABRIKA_CLOUDFLARE_LOCATION_HINT)
	const fileRetentionDays = parseFileRetention(bindings.FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS)
	const namePrefix = parseNamePrefix(bindings.FABRIKA_CLOUDFLARE_NAME_PREFIX)
	return {
		...(namePrefix === '' ? {} : { namePrefix }),
		...(bindings.FABRIKA_IAM_SERVICE === undefined ? {} : { iamService: bindings.FABRIKA_IAM_SERVICE }),
		...(traceSampling === undefined ? {} : { traceSampling }),
		...(locationHint === undefined ? {} : { locationHint }),
		fileRetentionDays,
		...(dataJurisdiction === undefined ? {} : { dataJurisdiction: parseDataJurisdiction(dataJurisdiction) }),
	}
}

/** Compose the only provider available in the Cloudflare installation. */
export function cloudflareControlProvider(bindings: WorkerBindings, env: Env, seams: CloudflareSourceSeams = {}): ControlProvider {
	const source = cloudflareGitHubSource(env, seams)
	return createCloudflareControlProvider({
		accountId: bindings.CLOUDFLARE_ACCOUNT_ID ?? '',
		apiToken: bindings.CLOUDFLARE_API_TOKEN ?? '',
		runnerKey: env.FABRIKA_RUNNER_KEY ?? '',
		...installationDeploySettings(bindings),
		installationApps: () => cloudflareDeployments(env.REPOSITORIES),
		resolveSource: source.resolveSource,
		prepareClone: async (selected, signal, sourceBinding) => {
			const clone = await source.prepareClone(selected, signal, sourceBinding)
			requireRunner(bindings, env)
			return clone
		},
		startRun: (job) => startRunOnRunner(requireRunner(bindings, env), job),
		cancelRun: (runId) => cancelRunOnRunner(runner(bindings), runId, env.FABRIKA_RUNNER_KEY),
		recoverRun: (runId) => recoverRunOnRunner(runner(bindings), runId, env.FABRIKA_RUNNER_KEY),
		databaseExports: databaseExportsOnRunner(() => runner(bindings), env.FABRIKA_RUNNER_KEY),
	})
}
