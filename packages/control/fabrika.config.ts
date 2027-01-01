// fabrika's OWN Cloudflare deploy surface. fabrika is just another app the control
// plane deploys: this single file is the source of truth for fabrika's Cloudflare resource graph, its
// authz vocabulary, and its deploy pipeline. The public proxy decides from the console's service table before
// the application Worker; the application keeps object authorization and a defence-in-depth check.
// The Cloudflare provider CLI and scripts/bootstrap.ts load THIS to self-deploy.
//
// Local dev still uses oblaka directly: `oblaka.ts` is a thin shim that imports `buildControlWorker`
// from here and feeds it to oblaka's `define`, so `bunx oblaka oblaka.ts` (wrangler.jsonc generation)
// and `wrangler d1 migrations apply DB --local` keep working unchanged. The resource graph lives in
// ONE place; the two entry points differ only in what surrounds it.
//
// Secrets are never inlined: the vault key and the platform credentials are declared by NAME in
// `pipeline.secrets` and uploaded with the Worker's version at deploy (`.dev.vars` locally). GitHub App keys
// are not among them: each source connection's key lives in the vault (ADR-0029).

import { readAppAgentSkill } from '@fabrika/app/agent-skill'
import { FABRIKA_SERVICE_TABLE_DIGEST } from '@fabrika/auth-core'
import { CONTROL_APP_ID, CONTROL_CLI_RESOURCES } from '@fabrika/control-contract'
import { EMAIL_PROVIDER_VARIABLE, NO_EMAIL_PROVIDER, pickEmailEnvironment, readEmailTransportConfig } from '@fabrika/email'
import { isHttpOrigin } from '@fabrika/email/platform'
import {
	cloudflareEmailProviders,
	type CloudflareInstallationProxyTable,
	createCloudflareProxyWorker,
	D1Database,
	defineApp,
	FILE_RETENTION_ENV,
	LOCATION_HINT_ENV,
	NAME_PREFIX_ENV,
	NO_IMPORTABLE_ENV_FLAG,
	NO_PROCESS_ENV_FLAG,
	parseFileRetention,
	parseLocationHint,
	parseNamePrefix,
	parseTraceSampling,
	platformNames,
	Queue,
	R2Bucket,
	remoteEnvironment,
	type ResourceContext,
	sendEmailBindings,
	ServiceReference,
	TRACE_SAMPLING_ENV,
	Worker,
	workerTraces,
} from '@fabrika/provider-cloudflare'
import { cloudflareMcpAuthoring, installationDataJurisdiction, MCP_AUTHORING_VARIABLE } from '@fabrika/provider-cloudflare/installation'
import { serviceProxyTable } from '@fabrika/proxy-core/manifest'
import { controlSchema } from './fabrika.schema'
import {
	CONTROL_MCP_SCOPE,
	controlMcpResource,
	controlMcpResourceMetadata,
	controlServiceContract,
	controlServiceDigest,
	type ControlServiceOptions,
} from './fabrika.service'
import { CLOUDFLARE_MAIL_REMEDY, type InstallationMail, readInstallationMail } from './src/mail-transport'
import { APP_AGENT_SKILL_DEFINE, type AppRulesSkill } from './src/mcp/app-rules'

/**
 * IAM's origin — the issuer both this Worker and the proxy in front of it verify tokens against.
 * Locally it falls back to `packages/iam`'s own `bun run dev` port, because there is no environment in
 * which the issuer is optional: `createIam` refuses to build without it.
 */
const LOCAL_IAM_URL = 'http://localhost:18191'

const resolveIamUrl = (isLocal: boolean): string => process.env['FABRIKA_IAM_ISSUER'] ?? (isLocal ? LOCAL_IAM_URL : '')

type EnvironmentSource = Readonly<Record<string, string | undefined>>

/** How the console is composed beyond its resource context. `mcpAuthoring` defaults to the installation's switch; a test names it. */
export interface ControlCompositionOptions {
	readonly mcpAuthoring?: boolean
}

/**
 * The console table a Worker serves: the command-line client's on a deployed installation, whose console has an https
 * domain and IAM for its authorization server, with MCP authoring on top when the installation's switch is on
 * (ADR-0049, ADR-0089 §4); none locally, whatever the switch says.
 */
const controlTable = (ctx: ResourceContext, options: ControlCompositionOptions): ControlServiceOptions => {
	if (ctx.env === 'local') return { mcp: false, cli: false }
	const cli = ctx.domain !== undefined && ctx.domain !== ''
	const mcp = options.mcpAuthoring ?? cloudflareMcpAuthoring(process.env)
	if (mcp && !cli) throw new Error(`${MCP_AUTHORING_VARIABLE}=on needs the console's domain, which its resource is on`)
	return { mcp, cli }
}

/** What the console's proxy publishes: the table, and with its `oauth` rows the resources they are bound to. */
const controlProxyTable = (ctx: ResourceContext, iamUrl: string, table: ControlServiceOptions): CloudflareInstallationProxyTable => {
	const published = serviceProxyTable(controlServiceContract(table), { oauth: table.cli })
	if (!table.cli || ctx.domain === undefined) return published
	if (!iamUrl.startsWith('https://') || !isHttpOrigin(iamUrl)) {
		throw new Error('FABRIKA_IAM_ISSUER must be the https origin of IAM, the authorization server, with no path and no trailing slash')
	}
	const origin = `https://${ctx.domain}`
	return {
		...published,
		oauthResources: [
			...CONTROL_CLI_RESOURCES.map(({ path, grants }) => ({
				resource: `${origin}${path}`,
				resourceMetadata: `${origin}/.well-known/oauth-protected-resource${path}`,
				authorizationServers: [iamUrl],
				scopesSupported: grants.map((grant) => grant.scope),
			})),
			// The MCP endpoint: IAM mints its token for this resource with the `authoring` scope (ADR-0049 rule 3).
			...(table.mcp
				? [{
					resource: controlMcpResource(origin),
					resourceMetadata: controlMcpResourceMetadata(origin),
					authorizationServers: [iamUrl],
					scopesSupported: [CONTROL_MCP_SCOPE],
				}]
				: []),
		],
	}
}

/**
 * The `@fabrika/app` skill `get_app_rules` answers, for a Worker that serves MCP: a Worker reads no files, so wrangler
 * replaces `APP_AGENT_SKILL_DEFINE` in the bundle with the skill read here, at deploy. Without MCP the bundle carries none.
 */
const appAgentSkillDefine = (table: ControlServiceOptions): Record<string, string> => {
	if (!table.mcp) return {}
	const { version, body, references } = readAppAgentSkill()
	const skill: AppRulesSkill = { version, body, references: references.map(({ topic, text }) => ({ topic, text })) }
	return { [APP_AGENT_SKILL_DEFINE]: JSON.stringify(JSON.stringify(skill)) }
}

/** The installation's data jurisdiction, exceptions included, for `src/platform-cf.ts`; nothing without the file, or locally. */
const dataJurisdictionDefine = (isLocal: boolean): Record<string, string> => {
	const setting = isLocal ? undefined : installationDataJurisdiction(process.env)
	return setting === undefined ? {} : { __FABRIKA_DATA_JURISDICTION__: JSON.stringify(JSON.stringify(setting)) }
}

/** The installation's mail transport, from the same `FABRIKA_EMAIL_*` the workflow hands IAM. */
const installationMail = (source: EnvironmentSource): InstallationMail =>
	readInstallationMail(pickEmailEnvironment(source), cloudflareEmailProviders, CLOUDFLARE_MAIL_REMEDY)

/** The `send_email` binding of a `cloudflare-binding` transport; locally none, as no transport is handed there. */
export const controlEmailBindings = (isLocal: boolean, source: EnvironmentSource = process.env): ReturnType<typeof sendEmailBindings> => {
	if (isLocal || installationMail(source).kind !== 'transport') return {}
	return sendEmailBindings(readEmailTransportConfig(pickEmailEnvironment(source), cloudflareEmailProviders))
}

/**
 * The transport's plain Worker vars: the provider, the sender and the provider's non-secret variables, or
 * `FABRIKA_EMAIL_PROVIDER=none`. Control hands the set to the deploys whose contract has a `mailer: 'installation'` job.
 * An invalid set refuses this deploy, naming variables only (IAM's stage refuses the same set first). Locally none, and
 * no check: the local Worker hands no transport, and the committed wrangler.jsonc stays the same whatever the shell holds.
 */
export const controlEmailVars = (isLocal: boolean, source: EnvironmentSource = process.env): Record<string, string> => {
	if (isLocal) return {}
	const mail = installationMail(source)
	if (mail.kind === 'invalid') throw new Error(`the installation's mail transport is invalid: ${mail.reason}`)
	if (mail.kind === 'none') return { [EMAIL_PROVIDER_VARIABLE]: NO_EMAIL_PROVIDER }
	const { variables, secretNames } = mail.transport
	return Object.fromEntries(Object.entries(variables).filter(([name]) => !secretNames.has(name)))
}

/**
 * The provider's credentials, which the deploy writes as Worker secrets, never into plain vars. Read when this module
 * loads, before the environment is known, so it never throws: an invalid set names no secret, and `controlEmailVars`
 * refuses that deploy when the resource graph is built, before any secret is written.
 */
export const controlEmailSecrets = (source: EnvironmentSource = process.env): string[] => {
	const mail = installationMail(source)
	return mail.kind === 'transport' ? [...mail.transport.secretNames].sort() : []
}

/**
 * Runtime Worker secrets fabrika needs, uploaded with the Worker's version at deploy. Their VALUES are read from the
 * environment by name at deploy time (never inlined here):
 *   - FABRIKA_CONTROL_VAULT_KEY — the vault master key (KEK) for the encrypted D1 secret vault, which also holds every
 *     GitHub source connection's App key.
 *   - CLOUDFLARE_API_TOKEN — the account-wide CF token fabrika deploys every app with (single account → one token; the
 *     same token that authenticated THIS deploy).
 *   - FABRIKA_IAM_PROVISIONING_KEY — fabrika's seeded IAM provisioning `px_` key, injected into deploys that reconcile
 *     schema. Omit at deploy to run without reconcile.
 *   - FABRIKA_RUNNER_KEY — shared with the runner Worker, which refuses any RPC without it (the service binding alone
 *     authenticates nobody).
 *   - OPERATIONS_SYNC_KEY — the private Control → Operations catalog bearer.
 *   - the installation mail provider's credentials (`FABRIKA_EMAIL_*`), when the installation has a valid transport.
 */
export const controlPipelineSecrets = (source: EnvironmentSource): string[] => [
	'FABRIKA_CONTROL_VAULT_KEY',
	'CLOUDFLARE_API_TOKEN',
	'FABRIKA_IAM_PROVISIONING_KEY',
	'FABRIKA_RUNNER_KEY',
	'OPERATIONS_SYNC_KEY',
	...controlEmailSecrets(source),
]

/**
 * Build fabrika's full Cloudflare resource graph for one environment. This is the SINGLE source of the
 * graph — consolidated out of the old `oblaka.ts`. Both the provider deploy path (via `defineApp`
 * below) and the local-dev `oblaka.ts` shim call this, so the two never drift.
 *
 * `ctx.domain` (from `FABRIKA_CONTROL_DOMAIN` on the provider deploy path) is surfaced as a runtime var so the
 * Worker can build absolute URLs (e.g. webhook callbacks); it's empty locally, where oblaka's
 * `define` has no domain to pass.
 */
export const buildControlApplicationWorker = (ctx: ResourceContext, options: ControlCompositionOptions = {}): Worker => {
	const { env, domain } = ctx
	const table = controlTable(ctx, options)
	const isLocal = env === 'local'
	const operationsArtifactOrigin = process.env['OPERATIONS_ARTIFACT_ORIGIN']
	const bootstrapAdmins = process.env['FABRIKA_CONTROL_BOOTSTRAP_ADMINS'] ?? '[]'
	const iamUrl = resolveIamUrl(isLocal)
	const names = platformNames(process.env)
	// Parsed here, so a malformed rate, hint or retention fails the deploy instead of every application deploy after it.
	const traceSampling = isLocal ? undefined : parseTraceSampling(process.env[TRACE_SAMPLING_ENV])
	const locationHint = isLocal ? undefined : parseLocationHint(process.env[LOCATION_HINT_ENV])
	const fileRetentionDays = isLocal ? undefined : parseFileRetention(process.env[FILE_RETENTION_ENV])
	const namePrefix = isLocal ? '' : parseNamePrefix(process.env[NAME_PREFIX_ENV])
	const define = { ...appAgentSkillDefine(table), ...dataJurisdictionDefine(isLocal) }

	return new Worker({
		dir: '.',
		name: names.controlWorker,
		main: './src/index.ts',
		...(Object.keys(define).length === 0 ? {} : { define }),
		// `process.env` and the importable `env` of `cloudflare:workers` stay empty: otherwise each holds every secret, the
		// vault key included, for any bundled module to read. Control reads its configuration from the Worker's `env` only.
		compatibility_flags: ['nodejs_compat', NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG],
		compatibility_date: '2025-05-25',
		workers_dev: false,
		// Public routing belongs to the proxy Worker. The application is reached through its APP service binding.
		routes: [],
		// Unset, no `traces`: Cloudflare keeps them off.
		observability: { enabled: true, ...(traceSampling === undefined ? {} : { traces: workerTraces(traceSampling) }) },
		// Cron trigger driving `scheduled` (src/index.ts): poll PUBLIC repos (no GitHub App install)
		// for new commits every 5 minutes — the pull-based deploy trigger alongside the push webhook.
		triggers: { crons: ['*/5 * * * *'] },
		assets: {
			// The dashboard SPA (built by @fabrika/dashboard, M3b) served for non-API paths.
			directory: '../dashboard/dist',
			binding: 'ASSETS',
			// Workers Assets answers only a file that exists, and the Worker every other path: `controlApp` routes it by
			// `fabrika.service.ts`, and its `console` row gives the SPA's document (`workerConsoleAssets`). The SPA fallback of
			// Workers Assets would give that document to every server path a browser opens (the GitHub manifest handoff,
			// `/builder/connect`, `/healthz`), and for a missing file under `/assets/` with the year of caching that
			// `packages/dashboard/public/_headers` sets there: a browser would keep HTML as that script.
			not_found_handling: 'none',
			// The document reaches the Worker at `/` as at every other path. Vite's hashed files skip the Worker.
			run_worker_first: ['/'],
		},
		vars: {
			...controlEmailVars(isLocal),
			ENVIRONMENT: env,
			// The public domain this stage serves on (drives absolute URLs); empty when unknown.
			FABRIKA_CONTROL_DOMAIN: domain ?? '',
			// The table the proxy in front publishes (`buildControlWorker`): the Worker serves the same one (src/index.ts).
			[FABRIKA_SERVICE_TABLE_DIGEST]: controlServiceDigest(table),
			// Bootstrap-admin fallback (src/iam.ts): a JSON array of emails authorized as admin even
			// when IAM denies / the binding isn't wired yet. Empty by default; the bootstrap
			// script (scripts/bootstrap.ts) sets the first operator's email here for initial bring-up.
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: bootstrapAdmins,
			// The selected Cloudflare provider's account id and IAM origin. The composition root
			// injects them into provider jobs without persisting credentials in the registry.
			CLOUDFLARE_ACCOUNT_ID: process.env['CLOUDFLARE_ACCOUNT_ID'] ?? '',
			FABRIKA_IAM_ISSUER: iamUrl,
			// IAM's Worker by its remote name: an application deploy binds it exactly, whatever env the application is in.
			...(isLocal ? {} : { FABRIKA_IAM_SERVICE: `${remoteEnvironment(namePrefix, env)}-${names.iamWorker}` }),
			// The installation's resource-name prefix, which every application deploy and every name Control derives carries.
			...(namePrefix === '' ? {} : { [NAME_PREFIX_ENV]: namePrefix }),
			// The installation's trace sampling rate, which every application deploy writes on its Worker and proxy.
			...(traceSampling === undefined ? {} : { [TRACE_SAMPLING_ENV]: String(traceSampling) }),
			// The installation's R2 location hint, which every application deploy creates its files bucket near.
			...(locationHint === undefined ? {} : { [LOCATION_HINT_ENV]: locationHint }),
			// The installation's file retention, unset read as the default, which every application deploy writes on its object.
			...(fileRetentionDays === undefined ? {} : { [FILE_RETENTION_ENV]: String(fileRetentionDays) }),
			...(operationsArtifactOrigin === undefined || operationsArtifactOrigin === ''
				? {}
				: { OPERATIONS_ARTIFACT_ORIGIN: operationsArtifactOrigin }),
		},
		bindings: {
			// Run logs + terminal status, keyed by run id (runs/<id>/logs.ndjson, runs/<id>/control.ndjson, runs/<id>/status.json).
			RUN_LOGS: new R2Bucket({ name: names.runLogs }),
			// Registry + run history + the per-app-env deploy LOCKS: a `deploy_locks` row per `<app>:<env>`
			// serializes deploys of the same target (it replaced a Durable Object — see src/deploy-locks.ts),
			// so two triggers can't race on cf-state / wrangler / IAM. D1 is region-specific → pinned
			// to EU West. Migrations in ./migrations.
			DB: new D1Database({ name: names.controlDatabase, migrationsDir: './migrations', locationHint: 'weur' }),
			// Deploy job queue: producer (POST /webhooks/github/:connectionId + triggerDeploy) + consumer (queue()).
			// A run is enqueued by id; the consumer loads it from D1, assembles the job, and runs it.
			DEPLOY_QUEUE: new Queue({
				name: names.deployQueue,
				binding: 'both',
				consumer: {
					// One deploy at a time per message; a deploy is long, so a small batch + generous
					// retry budget. The lifecycle consumer is idempotent (status-guarded), so a redeliver
					// is a safe no-op.
					maxBatchSize: 1,
					maxRetries: 3,
					retryDelay: 30,
				},
			}),
			// The mail relay's dispatch queue (src/mail-relay): one relayed message per job, producer (acceptance, release,
			// maintenance) and consumer (queue()). The dispatcher settles or requeues its row on every send failure, so a
			// redelivery is only for an unexpected throw; maintenance re-enqueues a message whose job was lost.
			MAIL_QUEUE: new Queue({
				name: names.mailQueue,
				binding: 'both',
				consumer: { maxBatchSize: 1, maxRetries: 5, retryDelay: 60 },
			}),
			// The relay's message content, one object per message (src/db/mail-messages.ts): a D1 row holds at most
			// 2,000,000 bytes, and the relay accepts more. Only this Worker binds it; the runner never does.
			MAIL_CONTENT: new R2Bucket({ name: names.mailContent }),
			// IAM is bound in EVERY environment, local included: src/iam.ts verifies an IAM-issued token
			// and has no local mode to fall back on, and the proxy Worker in front of this one already
			// binds the same service unconditionally. Local dev therefore wants `packages/iam`'s
			// `bun run dev` running alongside, exactly as `examples/app` does.
			IAM: new ServiceReference(names.iamWorker),
			...controlEmailBindings(isLocal),
			// Off-local only: Operations, and the runner Worker — the deploy executor the queue consumer hands
			// each run to (RUNNER_SVC.startRun). The runner is its OWN Worker so a deploy of fabrika
			// never resets the container running it — deployed out-of-band (packages/runner-cloudflare bootstrap).
			...(isLocal ? {} : {
				OPERATIONS: new ServiceReference(names.operationsWorker),
				RUNNER_SVC: new ServiceReference(names.runnerWorker),
			}),
		},
	})
}

export const buildControlWorker = (ctx: ResourceContext, options: ControlCompositionOptions = {}): Worker => {
	const isLocal = ctx.env === 'local'
	const iamUrl = resolveIamUrl(isLocal)
	const names = platformNames(process.env)
	// Decided once: the Worker serves the table its proxy publishes, so both read this one value.
	const table = controlTable(ctx, options)
	const traceSampling = isLocal ? undefined : parseTraceSampling(process.env[TRACE_SAMPLING_ENV])
	return createCloudflareProxyWorker({
		name: names.controlProxy,
		app: buildControlApplicationWorker(ctx, { mcpAuthoring: table.mcp }),
		appId: CONTROL_APP_ID,
		appHost: ctx.domain ?? 'localhost',
		installation: controlProxyTable(ctx, iamUrl, table),
		domain: ctx.domain,
		iamService: names.iamWorker,
		iamUrl,
		...(traceSampling === undefined ? {} : { traceSampling }),
	})
}

export default defineApp({
	id: CONTROL_APP_ID,
	resources: (ctx) => buildControlWorker(ctx),
	schema: controlSchema,
	pipeline: {
		// fabrika's Worker source lives alongside this config (packages/control).
		workerDir: '.',
		// Build the dashboard SPA into ../dashboard/dist (the ASSETS directory) before deploy.
		build: 'bun run --filter @fabrika/dashboard build',
		secrets: controlPipelineSecrets(process.env),
	},
})
