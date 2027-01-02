// The cron command — the process-side equivalent of the Worker's `scheduled` handler.
//
// On Cloudflare `triggers.crons` wakes the Worker and calls `scheduled()`. There is no such trigger for
// a plain container, so the platform cron (on Zerops `zerops.yaml` → `run.crontab`) runs this, which calls
// the same `runMaintenance` the Worker's handler calls. Nothing about the poll or the sweep lives here.
//
// It is a one-shot process, not a timer inside the server: a timer fires once per container (so it
// multiplies with horizontal scale) and its schedule silently resets on every redeploy. `allContainers:
// false` in the crontab entry keeps a horizontally-scaled service polling once.
//
// AWS runs it differently on purpose: a loop in a container beside each Control task starts this one-shot process
// every five minutes (`provider-aws/src/installation/services.ts`), so a rolling deploy runs two passes for a while
// and each new task restarts the schedule. That is safe because each pass holds its own claims and locks; an
// EventBridge schedule starting a task per run was the alternative, at the cost of a scheduler role and a task per
// pass.
//
// An installation's composition root runs it with its provider: `bun src/zerops/cron.ts`.

import { runBackupSchedule } from '../backups'
import { runMaintenance } from '../cron'
import { devSandboxDepsOf, maintainDevSandboxes } from '../dev/service'
import { runOriginalErasures } from '../original-erasure'
import { reconcileProviderRuns } from '../provider-reconcile'
import { operationDeploys } from '../run-lifecycle'
import {
	buildRunDeps,
	iamSchemaDeps,
	locks,
	membershipTransportDeps,
	operationsReleaseDeps,
	opsTransportDeps,
	platformTransportDeps,
	repositories,
	workloadCredentialDeps,
} from '../services'
import type { Runtime } from './runtime'

async function main(createRuntime: () => Runtime): Promise<void> {
	const runtime = createRuntime()
	const { opsTransport } = opsTransportDeps(runtime.env)
	const sandboxes = devSandboxDepsOf(runtime.env, runtime.provider)
	try {
		await runMaintenance(runtime.env, {
			provider: runtime.provider,
			// The same pass as the Worker's, for a provider that serves the data operations and a Control that holds ops keys.
			...(opsTransport === undefined || runtime.provider.dataOperations === undefined ? {} : {
				backups: async () =>
					await runBackupSchedule({
						repositories: repositories(runtime.env),
						lock: locks(runtime.env),
						ops: opsTransport,
						provider: runtime.provider,
						deploys: operationDeploys(await buildRunDeps(runtime.env, runtime.provider)),
						...(runtime.provider.filesRelocation === undefined ? {} : { files: runtime.provider.filesRelocation }),
						...(runtime.provider.dumpUploads === undefined ? {} : { dumpUploads: runtime.provider.dumpUploads }),
						...(runtime.provider.databaseExports === undefined ? {} : { databaseExports: runtime.provider.databaseExports }),
					}),
				erasures: async () =>
					await runOriginalErasures({
						repositories: repositories(runtime.env),
						lock: locks(runtime.env),
						ops: opsTransport,
						...(runtime.provider.filesRelocation === undefined ? {} : { files: runtime.provider.filesRelocation }),
						clock: Date.now,
					}),
			}),
			reconcile: () =>
				reconcileProviderRuns({
					repositories: repositories(runtime.env),
					provider: runtime.provider,
					runLogs: runtime.env.RUN_LOGS,
					lock: locks(runtime.env),
					operations: operationsReleaseDeps(runtime.env),
					...platformTransportDeps(runtime.env),
					...iamSchemaDeps(runtime.env),
					...workloadCredentialDeps(runtime.env),
					...membershipTransportDeps(runtime.env),
				}),
			// A provider with workspace sandboxes parks and removes them.
			...(sandboxes === undefined ? {} : { devIdle: () => maintainDevSandboxes(sandboxes, Math.floor(Date.now() / 1000)) }),
		})
	} finally {
		await runtime.shutdown()
	}
}

/** The process entry of a composition root: one maintenance pass, or exit 1. */
export function runMaintenanceProcess(createRuntime: () => Runtime): void {
	// Never log the error object: it can carry a feed URL or a connection string.
	main(createRuntime).catch((err: unknown) => {
		console.error('maintenance failed:', err instanceof Error ? err.message : 'unknown error')
		process.exit(1)
	})
}
