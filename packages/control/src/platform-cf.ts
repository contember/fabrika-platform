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
import type { BlobStore, HttpService, JobQueue } from '@fabrika/platform'
import { CLOUDFLARE_SOURCE_PROTOCOL, type CloudflareRunnerJob, createCloudflareControlProvider } from '@fabrika/provider-cloudflare/runner'
import type { CloudflareRunOutcome } from '@fabrika/provider-cloudflare/runner'
import type { NativeHTTPTransport } from '@fabrika/provider-cloudflare/runtime-rollout-contract'
import type { ControlProvider, ProviderSource } from '@fabrika/provider-contract'
import type { RelayResult, VozkaRunner } from '@fabrika/runner-cloudflare'
import { type CloudflareDeliveryBindings, cloudflareDeliveryPorts } from './cloudflare-delivery'
import { attachCloudflareNativePublishedProvider } from './cloudflare-native-provider'
import { cloudflareNativePublishedScopes, type CloudflareNativeRuntimeBindings } from './cloudflare-native-runtime'
import { createControlRepositories } from './db'
import type { Env } from './env'
import { controlPublicOrigin } from './iam'
import { GitHubAppRepoSource } from './repo-source'
import type { ControlJobMessage } from './run-lifecycle'
import type { SourceConnectionPort } from './source-connection-port'

/**
 * The control-plane Worker's raw Cloudflare bindings + vars/secrets — what `WorkerEntrypoint` fills
 * `this.env` with. GitHub App credentials stay in this adapter and are never copied into shared `Env`.
 */
export interface WorkerBindings extends
	Omit<
		Env,
		| 'DB'
		| 'REPOSITORIES'
		| 'ASSETS'
		| 'RUN_LOGS'
		| 'DEPLOY_QUEUE'
		| 'WAIT_UNTIL'
		| 'REPO_EVENTS'
		| 'IAM'
		| 'IAM_ADMIN'
		| 'DELIVERY_SOURCE'
		| 'DELIVERY_SOURCE_COMPILER'
		| 'DELIVERY_ACTOR_AUTHORIZER'
	>,
	CloudflareDeliveryBindings,
	CloudflareNativeRuntimeBindings
{
	/** Registry + run history + vault + deploy locks. Migrations in `./migrations` (SQLite dialect). */
	DB: D1Database
	/** Control-plane SPA static assets. */
	ASSETS: Fetcher
	/** R2 bucket run logs + terminal status are written into (by vozka-runner), keyed by run id. */
	RUN_LOGS: R2Bucket
	/** Deploy job queue — producer here, consumer via the Worker's `queue()` handler. */
	DEPLOY_QUEUE: Queue<ControlJobMessage>
	/** The single Cloudflare account selected by this composition root. */
	CLOUDFLARE_ACCOUNT_ID?: string
	/** Account-wide deploy credential. It is passed to the runner only for a live deploy. */
	CLOUDFLARE_API_TOKEN?: string
	/** GitHub App webhook secret — HMAC-verifies inbound deliveries. */
	GITHUB_WEBHOOK_SECRET?: string
	/** GitHub App id used only by the Cloudflare source adapter. */
	GITHUB_APP_ID?: string
	/** GitHub App private key used only by the Cloudflare source adapter. */
	GITHUB_APP_PRIVATE_KEY?: string
	/**
	 * vozka-runner — the deploy EXECUTOR, over a service binding. Split into its own worker so a deploy
	 * of fabrika never resets the container running that deploy. OPTIONAL because it is declared
	 * off-local only (local dev has no runner worker, mirroring the IAM binding).
	 */
	RUNNER_SVC?: Service<VozkaRunner>
	/** IAM RPC and HTTP admin transport share one service binding. */
	IAM?: IamRpc & HttpService
}

/** Provider options must come from the `Env` the shared layer consumes, never the raw Worker bindings. */
export function cloudflareIamControlOptions(
	env: Pick<Env, 'FABRIKA_IAM_ISSUER' | 'FABRIKA_IAM_PROVISIONING_KEY'>,
): { propustkaUrl?: string; propustkaProvisioningKey?: string } {
	return {
		...(env.FABRIKA_IAM_ISSUER === undefined ? {} : { propustkaUrl: env.FABRIKA_IAM_ISSUER }),
		...(env.FABRIKA_IAM_PROVISIONING_KEY === undefined
			? {}
			: { propustkaProvisioningKey: env.FABRIKA_IAM_PROVISIONING_KEY }),
	}
}

/** Present the Worker's bindings as the runtime-neutral `Env` the shared layer consumes. */
export function controlEnv(bindings: WorkerBindings, waitUntil: Env['WAIT_UNTIL']): Env & { DELIVERY_SOURCE: SourceConnectionPort } {
	const {
		GITHUB_APP_ID,
		GITHUB_APP_PRIVATE_KEY,
		GITHUB_WEBHOOK_SECRET,
		SOURCE_MUTATION_DB: _sourceDb,
		FABRIKA_SOURCE_CONNECTION_ID: _sourceId,
		FABRIKA_SOURCE_CAPABILITY: _capability,
		FABRIKA_SOURCE_BUILDER_BINDINGS: _sourceBindings,
		DELIVERY_COMPILER: _compiler,
		FABRIKA_DELIVERY_COMPILER_KEY: _compilerKey,
		FABRIKA_DELIVERY_COMPILER_SEMANTICS: _semantics,
		IAM_DELEGATION_REFRESH: _refresh,
		FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: _registration,
		FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: _refreshSecret,
		RUNTIME_ROLLOUT_DB: _rolloutDatabase,
		EXECUTION_ARTIFACTS: _nativeArtifacts,
		RUNTIME_PROXY_SELECTIONS: _proxySelections,
		RUNTIME_PROBE_ROUTING: _probeRouting,
		RUNTIME_PUBLISHED_ARTIFACTS: _publishedArtifacts,
		FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS: _nativeScopes,
		FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: _nativeSecrets,
		FABRIKA_ROLLOUT_KEY: _rolloutKey,
		FABRIKA_PROBE_KEY: _probeKey,
		...sharedBindings
	} = bindings
	const env: Env = {
		...sharedBindings,
		// The Worker's equivalent of the process's boot check: a Worker has no boot, so the first request
		// is where a `local` claim from a publicly-served console fails. Same shape as IAM's `buildOidc`.
		ENVIRONMENT: readEnvironmentName(bindings.ENVIRONMENT, controlPublicOrigin(bindings)),
		DB: bindings.DB,
		REPOSITORIES: createControlRepositories(bindings.DB),
		ASSETS: bindings.ASSETS,
		RUN_LOGS: r2BlobStore(bindings.RUN_LOGS),
		DEPLOY_QUEUE: cfJobQueue(bindings.DEPLOY_QUEUE),
		WAIT_UNTIL: waitUntil,
		REPO_EVENTS: cloudflareRepoSource({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET }),
		...(bindings.IAM === undefined ? {} : { IAM: bindings.IAM, IAM_ADMIN: bindings.IAM }),
	}
	return { ...env, ...cloudflareDeliveryPorts(bindings, env) }
}

function cloudflareRepoSource(
	bindings: Pick<WorkerBindings, 'GITHUB_APP_ID' | 'GITHUB_APP_PRIVATE_KEY' | 'GITHUB_WEBHOOK_SECRET'>,
): GitHubAppRepoSource {
	return new GitHubAppRepoSource({
		appId: bindings.GITHUB_APP_ID ?? '',
		privateKeyPem: bindings.GITHUB_APP_PRIVATE_KEY ?? '',
		webhookSecret: bindings.GITHUB_WEBHOOK_SECRET ?? '',
	})
}

/** Present an R2 bucket as a `BlobStore` (the control plane reads run logs; vozka-runner writes them). */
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
 * The slice of vozka-runner the control plane calls. A real `Service<VozkaRunner>` satisfies it
 * structurally; naming it keeps the two adapters below reachable without a Workers RPC stub.
 */
export interface CloudflareRunnerService {
	observeRun?(runId: string, runnerKey: string): Promise<'terminal' | 'running' | 'unknown'>
	sourceProtocol(runnerKey: string): Promise<typeof CLOUDFLARE_SOURCE_PROTOCOL>
	startRun(job: CloudflareRunnerJob): Promise<RelayResult>
	cancelRun(runId: string, runnerKey: string): Promise<unknown>
	recoverRun(runId: string, runnerKey: string): Promise<'running' | 'failed'>
}

const runner = (bindings: { readonly RUNNER_SVC?: CloudflareRunnerService }): CloudflareRunnerService => {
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

const prepareClone = async (
	bindings: Pick<WorkerBindings, 'GITHUB_APP_ID' | 'GITHUB_APP_PRIVATE_KEY' | 'GITHUB_WEBHOOK_SECRET'>,
	source: ProviderSource,
	signal: AbortSignal,
) => {
	const target = await cloudflareRepoSource(bindings).clone(
		source.repoUrl,
		source.ref,
		source.githubInstallationId,
		signal,
	)
	return { repoUrl: target.cloneUrl }
}

export const assertRunnerSourceProtocol = async (
	svc: CloudflareRunnerService,
	runnerKey: string | undefined,
	signal: AbortSignal,
): Promise<void> => {
	signal.throwIfAborted()
	const key = required(runnerKey, 'FABRIKA_RUNNER_KEY')
	const interrupted = Promise.withResolvers<never>()
	const abort = (): void => interrupted.reject(signal.reason)
	signal.addEventListener('abort', abort, { once: true })
	const timer = setTimeout(() => interrupted.reject(new Error('Cloudflare runner source protocol request timed out')), 15_000)
	try {
		const protocol = await Promise.race([svc.sourceProtocol(key), interrupted.promise])
		signal.throwIfAborted()
		if (protocol !== CLOUDFLARE_SOURCE_PROTOCOL) {
			throw new Error('Cloudflare runner source protocol is not supported')
		}
	} catch {
		signal.throwIfAborted()
		throw new Error('Cloudflare runner source protocol is unavailable or not supported')
	} finally {
		clearTimeout(timer)
		signal.removeEventListener('abort', abort)
	}
}

/** The executor's IAM reconcile rides back on the outcome: the container compiles the schema, the control plane applies it. */
export const startRunOnRunner = async (
	svc: CloudflareRunnerService,
	job: CloudflareRunnerJob,
): Promise<CloudflareRunOutcome> => {
	const result = await svc.startRun(job)
	const state = result.status.state === 'succeeded' ? 'succeeded' : 'failed'
	return {
		state,
		...(result.status.exitCode === undefined ? {} : { exitCode: result.status.exitCode }),
		...(result.status.artifactState === undefined ? {} : { artifactState: result.status.artifactState }),
		...(result.status.iamReconcile === undefined ? {} : { iamReconcile: result.status.iamReconcile }),
	}
}

/** A cancel destroys a container and fails a run, so it presents the same key a job carries — and refuses without one. */
export const cancelRunOnRunner = async (
	svc: CloudflareRunnerService,
	runId: string,
	runnerKey: string | undefined,
): Promise<void> => {
	await svc.cancelRun(runId, required(runnerKey, 'FABRIKA_RUNNER_KEY'))
}

/** Compose the only provider available in the Cloudflare installation. */
export type CloudflareControlProviderBindings =
	& CloudflareNativeRuntimeBindings
	& Pick<WorkerBindings, 'GITHUB_APP_ID' | 'GITHUB_APP_PRIVATE_KEY' | 'GITHUB_WEBHOOK_SECRET'>
	& { readonly RUNNER_SVC?: CloudflareRunnerService }

export function cloudflareControlProvider(
	bindings: CloudflareControlProviderBindings,
	env: Env,
	options: { readonly nativeTransport?: NativeHTTPTransport } = {},
): ControlProvider {
	const scopes = cloudflareNativePublishedScopes(bindings, env, options.nativeTransport)
	const legacy = createCloudflareControlProvider({
		accountId: bindings.CLOUDFLARE_ACCOUNT_ID ?? '',
		apiToken: bindings.CLOUDFLARE_API_TOKEN ?? '',
		...cloudflareIamControlOptions(env),
		runnerKey: env.FABRIKA_RUNNER_KEY ?? '',
		resolveSource: (input) => {
			const source = input.app.source
			return cloudflareRepoSource(bindings).resolveCommit(
				source.repoUrl,
				input.expectedCommitSha ?? source.ref,
				source.githubInstallationId,
				input.signal,
			)
		},
		prepareClone: (source, signal) => prepareClone(bindings, source, signal),
		assertRunnerSourceProtocol: (signal) => assertRunnerSourceProtocol(runner(bindings), env.FABRIKA_RUNNER_KEY, signal),
		startRun: (job) => {
			required(bindings.CLOUDFLARE_ACCOUNT_ID, 'CLOUDFLARE_ACCOUNT_ID')
			required(bindings.CLOUDFLARE_API_TOKEN, 'CLOUDFLARE_API_TOKEN')
			required(env.FABRIKA_RUNNER_KEY, 'FABRIKA_RUNNER_KEY')
			return startRunOnRunner(runner(bindings), job)
		},
		cancelRun: (runId) => cancelRunOnRunner(runner(bindings), runId, env.FABRIKA_RUNNER_KEY),
		observeRun: async (runId) => {
			const svc = runner(bindings)
			if (svc.observeRun === undefined) return 'unknown'
			return svc.observeRun(runId, required(env.FABRIKA_RUNNER_KEY, 'FABRIKA_RUNNER_KEY'))
		},
		recoverRun: (runId) => {
			const svc = runner(bindings)
			return svc.recoverRun(runId, required(env.FABRIKA_RUNNER_KEY, 'FABRIKA_RUNNER_KEY'))
		},
	})
	return attachCloudflareNativePublishedProvider(legacy, { env, scopes })
}
