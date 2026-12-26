// What only Fabrika's own components are held to beyond the shared checks of `application-jurisdiction.ts` (ADR-0113): the
// mark that keeps the setting from disappearing silently, and the installation's mail transport.

import { EMAIL_PROVIDER_VARIABLE, NO_EMAIL_PROVIDER } from '@fabrika/email'
import { Worker } from 'oblaka-iac'
import { DATA_JURISDICTION_FILE, DATA_JURISDICTION_VARIABLE } from './data-jurisdiction'
import { judged, type JurisdictionGuard, type JurisdictionReport } from './jurisdiction-guard'
import { readWorker } from './worker-ownership'
import type { WorkerSecretsOptions } from './worker-secrets'

/** The Worker with the jurisdiction as a plain variable, for `assertSettingKept` of its next deploy. */
export const markedWorker = (worker: Worker, { setting }: JurisdictionGuard): Worker =>
	new Worker({ ...worker.options, vars: { ...worker.options.vars, [DATA_JURISDICTION_VARIABLE]: setting.jurisdiction } })

/** Refuse to replace a Worker that carries the mark on a stage that found no file: only an explicit null ends the setting. */
export async function assertSettingKept(options: WorkerSecretsOptions, scripts: readonly string[], signal: AbortSignal): Promise<void> {
	for (const script of scripts) {
		const worker = await readWorker(options, '', script, signal)
		if (worker?.bindings.some((binding) => binding.name === DATA_JURISDICTION_VARIABLE) !== true) continue
		throw new Error(
			`cloudflare: the Worker ${script} was deployed under a data jurisdiction, and this stage found no ${DATA_JURISDICTION_FILE}. `
				+ 'Restore the file in the root of the installation\'s repository; to end the jurisdiction, state `"jurisdiction": null` in it',
		)
	}
}

/** The provider the component hands mail to keeps it where Fabrika cannot tell, so a configured one needs an exception. */
export const assertHeldMail = (vars: Readonly<Record<string, unknown>>, guard: JurisdictionGuard): JurisdictionReport => {
	const provider = vars[EMAIL_PROVIDER_VARIABLE]
	return typeof provider !== 'string' || provider === '' || provider === NO_EMAIL_PROVIDER
		? { lines: [], notices: [] }
		: judged(guard, [[`email:${provider}`, null]])
}
