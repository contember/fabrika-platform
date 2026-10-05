// fabrika's OWN Cloudflare deploy surface. fabrika is just another app the control
// plane deploys: this single file is the source of truth for fabrika's Cloudflare resource graph, its
// authz vocabulary, and its deploy pipeline. The public proxy enforces the ordered path gates before
// the application Worker; the application keeps object authorization and a defence-in-depth check.
// The Cloudflare provider CLI and scripts/bootstrap.ts load THIS to self-deploy.
//
// Local dev still uses oblaka directly: `oblaka.ts` is a thin shim that imports `buildControlWorker`
// from here and feeds it to oblaka's `define`, so `bunx oblaka oblaka.ts` (wrangler.jsonc generation)
// and `wrangler d1 migrations apply DB --local` keep working unchanged. The resource graph lives in
// ONE place; the two entry points differ only in what surrounds it.
//
// Secrets are never inlined: the GitHub App key/webhook secret + the M4 vault key are declared by
// NAME in `pipeline.secrets` and provisioned out-of-band (`wrangler secret put` / `.dev.vars`).

import {
	createCloudflareProxyWorker,
	D1Database,
	defineApp,
	Queue,
	R2Bucket,
	type ResourceContext,
	ServiceReference,
	Worker,
} from '@fabrika/provider-cloudflare'
import { CONTROL_PROXY_GATES } from './fabrika.gates'
import { controlSchema } from './fabrika.schema'
import { controlNativeRuntimeResourceBindings, controlNativeRuntimeResources } from './native-runtime-resources'
import { VOZKA_APP_ID } from './src/actions'

/**
 * IAM's origin — the issuer both this Worker and the proxy in front of it verify tokens against.
 * Locally it falls back to `packages/iam`'s own `bun run dev` port, because there is no environment in
 * which the issuer is optional: `createIam` refuses to build without it.
 */
const LOCAL_IAM_URL = 'http://localhost:18191'

const resolveIamUrl = (isLocal: boolean): string => process.env.FABRIKA_IAM_ISSUER ?? (isLocal ? LOCAL_IAM_URL : '')

/**
 * Build fabrika's full Cloudflare resource graph for one environment. This is the SINGLE source of the
 * graph — consolidated out of the old `oblaka.ts`. Both the provider deploy path (via `defineApp`
 * below) and the local-dev `oblaka.ts` shim call this, so the two never drift.
 *
 * `ctx.domain` (from `FABRIKA_CONTROL_DOMAIN` on the provider deploy path) is surfaced as a runtime var so the
 * Worker can build absolute URLs (e.g. webhook callbacks); it's empty locally, where oblaka's
 * `define` has no domain to pass.
 */
export const buildControlApplicationWorker = (ctx: ResourceContext): Worker => {
	const { env, domain } = ctx
	const isLocal = env === 'local'
	const nativeResources = controlNativeRuntimeResources({
		inventory: process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES,
		scopes: process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS,
		accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
		stage: env,
	})
	const operationsArtifactOrigin = process.env.OPERATIONS_ARTIFACT_ORIGIN
	const bootstrapAdmins = process.env.FABRIKA_CONTROL_BOOTSTRAP_ADMINS ?? '[]'
	const iamUrl = resolveIamUrl(isLocal)
	const compilerService = process.env.FABRIKA_DELIVERY_COMPILER_SERVICE
	if (compilerService !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(compilerService)) throw new Error('invalid private compiler service name')
	const revisionBindings = process.env.FABRIKA_CONTROL_REVISION_BINDINGS
	if (revisionBindings !== undefined && compilerService === undefined) {
		throw new Error('private revision provisioning requires its trusted compiler service')
	}
	const database = new D1Database({ name: 'vozka', migrationsDir: './migrations', locationHint: 'weur' })
	const sourceDatabase = new D1Database({ name: 'vozka-source-mutations', locationHint: 'weur' })
	const revisionProvisioning: Record<string, Worker> = revisionBindings === undefined || compilerService === undefined ? {} : {
		CONTROL_REVISION_PROVISIONING: new Worker({
			dir: '.',
			name: 'vozka-revision-provisioning',
			main: './src/revision-provisioning-worker.ts',
			compatibility_flags: ['nodejs_compat'],
			compatibility_date: '2025-05-25',
			workers_dev: false,
			preview_urls: false,
			routes: [],
			observability: { enabled: true },
			vars: {
				FABRIKA_CONTROL_REVISION_BINDINGS: revisionBindings,
				...Object.fromEntries([
					'FABRIKA_CONTROL_HOSTED_BINDINGS',
					'FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION',
					'FABRIKA_DELIVERY_COMPILER_SEMANTICS',
					'FABRIKA_SOURCE_BUILDER_BINDINGS',
					'FABRIKA_SOURCE_REVISION_BINDINGS',
					'FABRIKA_SOURCE_CAPABILITY',
					'FABRIKA_SOURCE_CONNECTION_ID',
					'GITHUB_APP_ID',
				].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
			},
			bindings: {
				DB: database,
				SOURCE_MUTATION_DB: sourceDatabase,
				IAM_DATA_PROVISIONING: new ServiceReference('propustka-worker', 'IamDataAuthorityProvisioning'),
				DELIVERY_COMPILER: new ServiceReference(compilerService),
			},
		}),
	}

	return new Worker({
		dir: '.',
		name: 'vozka',
		main: './src/index.ts',
		// Oblaka's automatic deletion treats removed cross-script bindings as local classes.
		deleteDurableObjectsOnRemoval: false,
		compatibility_flags: ['nodejs_compat'],
		compatibility_date: '2025-05-25',
		workers_dev: false,
		preview_urls: false,
		// Public routing belongs to the proxy Worker. The application is reached through its APP service binding.
		routes: [],
		observability: { enabled: true },
		// Cron trigger driving `scheduled` (src/index.ts): poll PUBLIC repos (no GitHub App install)
		// for new commits every 5 minutes — the pull-based deploy trigger alongside the push webhook.
		triggers: { crons: ['*/5 * * * *'] },
		assets: {
			// The dashboard SPA (built by @fabrika/dashboard, M3b) served for non-API paths.
			directory: '../dashboard/dist',
			binding: 'ASSETS',
			not_found_handling: 'single-page-application',
		},
		vars: {
			ENVIRONMENT: env,
			// The public domain this stage serves on (drives absolute URLs); empty when unknown.
			FABRIKA_CONTROL_DOMAIN: domain ?? '',
			// Bootstrap-admin fallback (src/iam.ts): a JSON array of emails authorized as admin even
			// when IAM denies / the binding isn't wired yet. Empty by default; the bootstrap
			// script (scripts/bootstrap.ts) sets the first operator's email here for initial bring-up.
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: bootstrapAdmins,
			// The selected Cloudflare provider's account id and IAM origin. The composition root
			// injects them into provider jobs without persisting credentials in the registry.
			CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
			FABRIKA_IAM_ISSUER: iamUrl,
			...(operationsArtifactOrigin === undefined || operationsArtifactOrigin === ''
				? {}
				: { OPERATIONS_ARTIFACT_ORIGIN: operationsArtifactOrigin }),
			// The GitHub App's numeric id (public, not a secret) — it's the `iss` of the App JWT that mints
			// installation tokens to clone PRIVATE app repos. The PEM key is a `pipeline.secret`; the id is
			// just config, so it rides as a var. Without it the JWT iss is empty and GitHub answers 401.
			GITHUB_APP_ID: process.env.GITHUB_APP_ID ?? '',
			FABRIKA_SOURCE_CONNECTION_ID: process.env.FABRIKA_SOURCE_CONNECTION_ID ?? 'cloudflare',
			FABRIKA_SOURCE_CAPABILITY: process.env.FABRIKA_SOURCE_CAPABILITY ?? 'source-read',
			...Object.fromEntries([
				'FABRIKA_SOURCE_BUILDER_BINDINGS',
				'FABRIKA_SOURCE_REVISION_BINDINGS',
				'FABRIKA_CONTROL_RESOURCE',
				'FABRIKA_CONTROL_HOSTED_BINDINGS',
				'FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID',
				'FABRIKA_DELIVERY_COMPILER_SEMANTICS',
				'FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS',
			].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
		},
		bindings: {
			// Run logs + terminal status, keyed by run id (runs/<id>/logs.ndjson, runs/<id>/status.json).
			RUN_LOGS: new R2Bucket({ name: 'vozka-run-logs' }),
			// Registry + run history + the per-app-env deploy LOCKS: a `deploy_locks` row per `<app>:<env>`
			// serializes deploys of the same target (it replaced a Durable Object — see src/deploy-locks.ts),
			// so two triggers can't race on cf-state / wrangler / IAM. D1 is region-specific → pinned
			// to EU West. Migrations in ./migrations.
			DB: database,
			// Deploy job queue: producer (POST /webhooks/github + triggerDeploy) + consumer (queue()).
			// A run is enqueued by id; the consumer loads it from D1, assembles the job, and runs it.
			DEPLOY_QUEUE: new Queue({
				name: 'vozka-deploy',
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
			// IAM is bound in EVERY environment, local included: src/iam.ts verifies an IAM-issued token
			// and has no local mode to fall back on, and the proxy Worker in front of this one already
			// binds the same service unconditionally. Local dev therefore wants `packages/iam`'s
			// `bun run dev` running alongside, exactly as `examples/app` does.
			IAM: new ServiceReference('propustka-worker'),
			IAM_DELEGATION_REFRESH: new ServiceReference('propustka-worker', 'IamDelegationRefresh'),
			SOURCE_MUTATION_DB: sourceDatabase,
			...revisionProvisioning,
			...(nativeResources === null ? {} : controlNativeRuntimeResourceBindings(nativeResources)),
			...(compilerService === undefined ? {} : { DELIVERY_COMPILER: new ServiceReference(compilerService) }),
			// Off-local only: Operations, and vozka-runner — the deploy executor the queue consumer hands
			// each run to (RUNNER_SVC.startRun). vozka-runner is its OWN worker so a deploy of fabrika
			// never resets the container running it — deployed out-of-band (packages/runner-cloudflare bootstrap).
			...(isLocal ? {} : {
				OPERATIONS: new ServiceReference('operations'),
				RUNNER_SVC: new ServiceReference('vozka-runner'),
			}),
		},
	})
}

export const buildControlWorker = (ctx: ResourceContext): Worker => {
	const iamUrl = resolveIamUrl(ctx.env === 'local')
	return createCloudflareProxyWorker({
		name: 'vozka-proxy',
		app: buildControlApplicationWorker(ctx),
		appId: VOZKA_APP_ID,
		appHost: ctx.domain ?? 'localhost',
		gates: CONTROL_PROXY_GATES,
		domain: ctx.domain,
		iamUrl,
	})
}

export default defineApp({
	id: VOZKA_APP_ID,
	resources: buildControlWorker,
	schema: controlSchema,
	pipeline: {
		// fabrika's Worker source lives alongside this config (packages/control).
		workerDir: '.',
		// Build the dashboard SPA into ../dashboard/dist (the ASSETS directory) before deploy.
		build: 'bun run --filter @fabrika/dashboard build',
		// Runtime Worker secrets fabrika needs, provisioned via `wrangler secret put` at deploy:
		//   - FABRIKA_CONTROL_VAULT_KEY — the M4 vault master key (KEK) for the encrypted D1 secret vault.
		//   - GITHUB_APP_PRIVATE_KEY  — the GitHub App PEM key (signs the App JWT for install tokens).
		//   - GITHUB_WEBHOOK_SECRET   — HMAC-verifies inbound POST /webhooks/github.
		//   - CLOUDFLARE_API_TOKEN    — the account-wide CF token fabrika deploys every app with (single
		//                               account → one token; same token that authenticated THIS deploy).
		//   - FABRIKA_IAM_PROVISIONING_KEY — fabrika's seeded IAM provisioning `px_` key, injected into
		//                               deploys that reconcile schema. Omit at deploy to run without reconcile.
		//   - FABRIKA_RUNNER_KEY      — shared with vozka-runner, which refuses any RPC without it (the
		//                               service binding alone authenticates nobody).
		// Their VALUES are read from the environment by name at deploy time (never inlined here).
		secrets: [
			'FABRIKA_CONTROL_VAULT_KEY',
			'GITHUB_APP_PRIVATE_KEY',
			'GITHUB_WEBHOOK_SECRET',
			'CLOUDFLARE_API_TOKEN',
			'FABRIKA_IAM_PROVISIONING_KEY',
			'FABRIKA_RUNNER_KEY',
			'OPERATIONS_SYNC_KEY',
			...(process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS === undefined
				? []
				: ['FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS', 'FABRIKA_ROLLOUT_KEY', 'FABRIKA_PROBE_KEY']),
			...(process.env.FABRIKA_DELIVERY_COMPILER_SERVICE === undefined ? [] : ['FABRIKA_DELIVERY_COMPILER_KEY']),
			...(process.env.FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID === undefined ? [] : ['FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET']),
		],
	},
})
