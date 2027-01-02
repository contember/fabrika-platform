import { WorkerEntrypoint } from 'cloudflare:workers'
import { workerControlApp } from './app'
import { runBackupSchedule } from './backups'
import { controlJobLogLine, decodeControlJobMessage, runControlJob } from './consumer'
import { runMaintenance } from './cron'
import type { Env } from './env'
import { gitHubAppClientFactory } from './github/connections/credentials'
import { createSourceConnections } from './github/connections/port'
import { dispatchMail } from './mail-relay/dispatch'
import { decodeMailDispatchMessage, type MailDispatchMessage } from './mail-relay/queue'
import { workerMcpRoute } from './mcp/worker'
import { runOriginalErasures } from './original-erasure'
import { cloudflareControlProvider, controlEnv, type WorkerBindings } from './platform-cf'
import { reconcileProviderRuns } from './provider-reconcile'
import { type ControlJobMessage, operationDeploys } from './run-lifecycle'
import {
	buildRunDeps,
	iamSchemaDeps,
	locks,
	membershipTransportDeps,
	operationsReleaseDeps,
	opsTransportDeps,
	platformTransportDeps,
	repositories,
	vault,
	workloadCredentialDeps,
} from './services'

/**
 * The fabrika control plane — the CLOUDFLARE entrypoint, and nothing more. A single `WorkerEntrypoint`
 * carrying `fetch`, `queue` (the deploy consumer) and `scheduled` (repo poll + stale-run sweep).
 *
 * There is no logic here. Every method delegates to the runtime-neutral `workerControlApp`,
 * `runDeployJob` (src/consumer.ts), and `runMaintenance` (src/cron.ts) — the same
 * functions the Bun entrypoint calls. This composition root selects Cloudflare once.
 * This file's whole job is to bind `cloudflare:workers` to them, and it is the ONLY file in the
 * package that imports it: the Bun process must never load this module, and it must never load
 * `bun:*`/`node:*`. `src/__tests__/entrypoint-isolation.test.ts` walks both graphs and enforces that.
 *
 * `controlEnv` is what makes one `Env` serve both: it presents the raw bindings (`this.env`) as the
 * ports everything downstream is written against. Two of the five need no adapter at all.
 */
/** The mail relay's queue under either resource name scheme (`<env>-fabrika-mail`, `<env>-fabrika-control-mail`). */
const MAIL_QUEUE_SUFFIX = '-mail'

/** Anonymous reads of a GitHub App's public page before GitHub's rate limit is the answer (the client's maximum). */
const SHARED_EGRESS_PUBLIC_APP_ATTEMPTS = 4

/**
 * The `@fabrika/app` skill `get_app_rules` answers, as JSON. A Worker reads no files, so `fabrika.config.ts` has wrangler
 * replace this identifier with the skill when the console serves MCP; otherwise it is never defined.
 */
declare const __FABRIKA_APP_AGENT_SKILL__: string

/** The `/mcp` route, when the deploy embedded the skill for it. */
const MCP_ROUTE = workerMcpRoute(typeof __FABRIKA_APP_AGENT_SKILL__ === 'string' ? __FABRIKA_APP_AGENT_SKILL__ : undefined)

export class Vozka extends WorkerEntrypoint<WorkerBindings> {
	/** The runtime-neutral view of this Worker's bindings. Cheap — three closures and a spread. */
	private get control(): Env {
		return controlEnv(this.env, (promise) => this.ctx.waitUntil(promise))
	}

	override fetch(request: Request): Promise<Response> {
		const env = this.control
		return workerControlApp(this.env, MCP_ROUTE).fetch(request, {
			env,
			provider: cloudflareControlProvider(this.env, env),
			sourceConnection: createSourceConnections({
				provider: 'cloudflare',
				vault: () => vault(env),
				// Verifying the App reads its public page anonymously, from Cloudflare's shared egress: a read another
				// tenant's traffic has limited is tried again, and usually leaves from another address.
				createClient: gitHubAppClientFactory(undefined, SHARED_EGRESS_PUBLIC_APP_ATTEMPTS),
			}),
		}, this.ctx)
	}

	/**
	 * The two consumers. The mail relay's queue (`<env>-fabrika-mail`) carries one relayed message per job: every send
	 * failure settles or requeues its row, so only an unexpected throw is retried (maintenance re-enqueues a lost one).
	 * The control queue carries deploy and namespace jobs, one per message (maxBatchSize 1): ack on a handled message,
	 * including a `deferred` one, whose re-enqueue `runControlJob` has already done, and on an undecodable one; retry only
	 * on an unexpected throw (Cloudflare redelivers, bounded by the queue's maxRetries).
	 */
	override async queue(batch: MessageBatch<unknown>): Promise<void> {
		const env = this.control
		if (batch.queue.endsWith(MAIL_QUEUE_SUFFIX)) {
			await this.dispatchMail(env, batch.messages)
			return
		}
		const provider = cloudflareControlProvider(this.env, env)
		for (const message of batch.messages) {
			let job: ControlJobMessage
			try {
				job = decodeControlJobMessage(message.body)
			} catch (err) {
				// A redelivery cannot make it decodable; the Bun consumer abandons the same payload.
				console.error('control job: undecodable payload, dropped', err instanceof Error ? err.message : 'unknown error')
				message.ack()
				continue
			}
			try {
				console.info(controlJobLogLine(await runControlJob(env, provider, job)))
				message.ack()
			} catch (err) {
				console.error('control consumer error', err instanceof Error ? err.message : 'unknown error')
				message.retry()
			}
		}
	}

	private async dispatchMail(env: Env, messages: readonly Message<unknown>[]): Promise<void> {
		const relay = env.MAIL_RELAY
		for (const message of messages) {
			if (relay === undefined) {
				message.retry()
				continue
			}
			let job: MailDispatchMessage
			try {
				job = decodeMailDispatchMessage(message.body)
			} catch {
				console.error('mail job: undecodable payload, dropped')
				message.ack()
				continue
			}
			try {
				await dispatchMail({
					messages: repositories(env).mailMessages,
					queue: relay.queue,
					sender: relay.sender,
					now: () => Math.floor(Date.now() / 1000),
				}, job)
				message.ack()
			} catch (err) {
				console.error('mail job failed', err instanceof Error ? err.message : 'unknown error')
				message.retry()
			}
		}
	}

	/** The cron handler (`triggers.crons`, every 5 min): poll public repos, then sweep orphaned runs. */
	override async scheduled(_controller: ScheduledController): Promise<void> {
		const env = this.control
		const { opsTransport } = opsTransportDeps(env)
		const operations = env.OPERATIONS
		await runMaintenance(env, {
			provider: cloudflareControlProvider(this.env, env),
			...(operations === undefined ? {} : { operationsIngest: (request: Request) => operations.fetch(request) }),
			// Without a vault Control holds no ops key, so it reaches no object and drives no data operation.
			...(opsTransport === undefined ? {} : {
				backups: async () => {
					const provider = cloudflareControlProvider(this.env, env)
					return await runBackupSchedule({
						repositories: env.REPOSITORIES,
						lock: locks(env),
						ops: opsTransport,
						provider,
						// A restore's and a relocation's own deploys run in the pass that owns it.
						deploys: operationDeploys(await buildRunDeps(env, provider)),
						...(provider.filesRelocation === undefined ? {} : { files: provider.filesRelocation }),
						...(provider.dumpUploads === undefined ? {} : { dumpUploads: provider.dumpUploads }),
						...(provider.databaseExports === undefined ? {} : { databaseExports: provider.databaseExports }),
						...(operations === undefined ? {} : { ingest: (request: Request) => operations.fetch(request) }),
					})
				},
				erasures: async () => {
					const files = cloudflareControlProvider(this.env, env).filesRelocation
					await runOriginalErasures({
						repositories: env.REPOSITORIES,
						lock: locks(env),
						ops: opsTransport,
						...(files === undefined ? {} : { files }),
						clock: Date.now,
					})
				},
			}),
			reconcile: () =>
				reconcileProviderRuns({
					repositories: env.REPOSITORIES,
					provider: cloudflareControlProvider(this.env, env),
					runLogs: env.RUN_LOGS,
					lock: locks(env),
					operations: operationsReleaseDeps(env),
					...platformTransportDeps(env),
					...iamSchemaDeps(env),
					...workloadCredentialDeps(env),
					...membershipTransportDeps(env),
				}),
		})
	}
}

export default Vozka
