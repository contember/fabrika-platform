// The runner Worker's OWN deploy surface — the deploy EXECUTOR, split out of the fabrika control plane so a
// deploy of fabrika never resets the container running that deploy (see src/worker.ts for the why).
//
// The runner Worker is INFRA, not a registered app: no Cloudflare Access front door (it's reachable only via
// fabrika's `RUNNER_SVC` service binding, never publicly) and no IAM access/schema. Its ONE runtime
// secret is FABRIKA_RUNNER_KEY, which authenticates that caller — the binding alone proves nothing; every
// other credential still arrives per-run in the provider job. It is deployed RARELY and OUT-OF-BAND
// (scripts/bootstrap-runner.ts) — it can't deploy itself through itself (same self-reset), and it only
// changes when the relay / container / runner image changes.
//
// SHARED RESOURCE: RUN_LOGS (R2) is the SAME bucket the control plane owns. oblaka ADOPTS an existing
// resource by its remote name (`<env>-<name>`), so declaring the same name here binds fabrika's existing
// bucket rather than creating a new one. This worker writes run logs/status → R2 only and has no database.
//
// Local dev still uses oblaka directly via the `oblaka.ts` shim, which calls `buildRunnerWorker` below.

import {
	Container,
	defineApp,
	NO_IMPORTABLE_ENV_FLAG,
	NO_PROCESS_ENV_FLAG,
	parseTraceSampling,
	platformNames,
	R2Bucket,
	type ResourceContext,
	RUNNER_ROLLOUT_GRACE_S,
	TRACE_SAMPLING_ENV,
	Worker,
	workerTraces,
} from '@fabrika/provider-cloudflare'

type ContainerOptions = ConstructorParameters<typeof Container>[0]

/** oblaka's own sizes, and the named one it does not know yet (backlog 316). */
type RunnerInstanceType = ContainerOptions['instanceType'] | 'standard-4'

/**
 * Container instance type per stage. Production gets 4 vCPU and 12 GiB: the build step runs the application's own
 * tests, `tsc` and the bundler inside `BUILD_BUDGET_MS`, and an application's suite that takes about 5 minutes on 4 vCPU
 * ran past the 15 minutes on the half vCPU of `standard`. An instance is billed only while a run holds it.
 */
const instanceTypeFor = (env: string): RunnerInstanceType => {
	if (env === 'local') {
		return 'dev'
	}
	if (env === 'prod') {
		return 'standard-4'
	}
	return 'basic'
}

/** oblaka's `Container`, writing a named instance type it does not type yet over its own `containers` entry. */
class RunnerContainerResource extends Container {
	readonly instanceType: RunnerInstanceType

	constructor(options: Omit<ContainerOptions, 'instanceType'> & { readonly instanceType: RunnerInstanceType }) {
		// A placeholder oblaka's type accepts: `configureBinding` writes `this.instanceType` over it, so never read `options.instanceType`.
		super({ ...options, instanceType: 'basic' })
		this.instanceType = options.instanceType
	}

	override configureBinding(args: Parameters<Container['configureBinding']>[0]): ReturnType<Container['configureBinding']> {
		const config = super.configureBinding(args)
		const containers = (config.containers ?? []).map((entry) =>
			entry.class_name === this.options.className ? { ...entry, instance_type: this.instanceType } : entry
		)
		return { ...config, containers }
	}
}

/**
 * Build the runner Worker's Cloudflare resource graph for one environment. The SINGLE source of the graph —
 * both the provider deploy/bootstrap path (via `defineApp` below) and the local-dev `oblaka.ts` shim
 * call this, so the two never drift.
 */
export const buildRunnerWorker = (ctx: ResourceContext): Worker => {
	const { env } = ctx
	const instanceType = instanceTypeFor(env)
	const names = platformNames(process.env)
	const traceSampling = env === 'local' ? undefined : parseTraceSampling(process.env[TRACE_SAMPLING_ENV])

	return new Worker({
		dir: '.',
		name: names.runnerWorker,
		main: './src/worker.ts',
		// `process.env` and the importable `env` of `cloudflare:workers` stay empty: otherwise each holds every secret, the
		// runner key included, for any bundled module to read. The Worker reads its configuration from its `env` only.
		compatibility_flags: ['nodejs_compat', NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG],
		compatibility_date: '2025-05-25',
		// No public route — the runner Worker is reachable ONLY via fabrika's RUNNER_SVC service binding.
		// `routes: []` alone still publishes a workers.dev hostname and version preview URLs, so both are
		// switched off explicitly, exactly as fabrika's own app Worker does.
		routes: [],
		workers_dev: false,
		preview_urls: false,
		// Unset, no `traces`: Cloudflare keeps them off.
		observability: { enabled: true, ...(traceSampling === undefined ? {} : { traces: workerTraces(traceSampling) }) },
		vars: {
			ENVIRONMENT: env,
		},
		bindings: {
			// Per-run deploy-runner container. The RunnerContainer DO class lives in src/RunnerContainer.ts
			// and is re-exported from the worker entry (src/worker.ts) so wrangler can find it. The CF
			// container-application name is DISTINCT from the old `vozka-runner` one the control plane used
			// (CF app names are account-global + tied to a DO namespace): the old `prod-vozka-runner` app
			// stays bound to fabrika until fabrika redeploys without its Container, so this one must not clash.
			RUNNER: new RunnerContainerResource({
				name: names.runnerContainer,
				className: 'RunnerContainer',
				// Every account builds from its pinned fabrika checkout; no cross-account image tag exists.
				image: '../runner-container/Dockerfile',
				imageBuildContext: '../..',
				maxInstances: env === 'prod' ? 10 : 3,
				instanceType,
				// Deploy containers need enough time to finish or persist terminal state before replacement; the runner's deploy
				// defers its objects' code update as long (`deployCloudflareConfig`'s `codeUpdateDelay`).
				rolloutActiveGracePeriod: RUNNER_ROLLOUT_GRACE_S,
			}),
			// Run logs + terminal status, keyed by run id — the control plane's bucket, ADOPTED by name.
			RUN_LOGS: new R2Bucket({ name: names.runLogs }),
		},
	})
}

export default defineApp({
	id: 'vozka-runner',
	resources: buildRunnerWorker,
	pipeline: {
		// The runner Worker's source lives alongside this config. No build step (no assets).
		workerDir: '.',
		// The ONLY runtime secret: the shared key every RPC caller must present (src/runner-key.ts).
		// Uploaded with the runner's version, so no secret write drops its code update delay; same value as Control's.
		secrets: ['FABRIKA_RUNNER_KEY'],
	},
})
