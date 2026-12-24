// Throwaway: three timed downloads of one database export in the runner's container, one after another, driven by the cron.
import type { WorkerBindings } from './platform-cf'

const NAMESPACE = '287c7ad0749f4ea680650c9d3017f338'
const JOBS: readonly { readonly id: string; readonly bookmark: string }[] = [
	{ id: 'r2-1', bookmark: '00000001-0000011e-0000514b-beae98e2fbe47913e60fbd3776e5d8ec' },
	{ id: 'r2-2', bookmark: '00000001-000002e8-0000514b-bc40d5ee53b842883de0680c09c22f83' },
	{ id: 'r2-3', bookmark: '00000002-000000de-0000514b-4a64bbc669424858147bc74d31a7fde8' },
]

export async function measureExports(bindings: WorkerBindings): Promise<void> {
	const { RUNNER_SVC: runner, CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: apiToken, FABRIKA_RUNNER_KEY: key } = bindings
	if (runner === undefined || key === undefined) return
	const end = Date.now() + 4.5 * 60 * 1000
	for (const { id, bookmark } of JOBS) {
		for (;;) {
			const state: unknown = await runner.measure(id, key, { accountId, namespaceId: NAMESPACE, objectName: 'application', bookmark, apiToken })
			const done = typeof state === 'object' && state !== null && 'phase' in state && state.phase === 'done'
			console.info(`export measure ${id} ${JSON.stringify(state)}`)
			if (done) break
			if (Date.now() > end) return
			await new Promise((resolve) => setTimeout(resolve, 15_000))
		}
	}
}
