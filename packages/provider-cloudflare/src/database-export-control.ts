// Control's side of the database export job (`ProviderDatabaseExports`, ADR-0070 §2): it finds the object's namespace,
// hands the job to the runner Worker and reads what the job left beside the dump.

import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_FILES_BINDING } from '@fabrika/app/build'
import type { ProviderDatabaseExports } from '@fabrika/provider-contract'
import { z } from 'zod'
import { DATA_JURISDICTIONS } from './data-jurisdiction'
import { type DatabaseExportJob, databaseExportPartsKey, type DatabaseExportStatus } from './database-export'
import { boundObjectJurisdiction } from './object-jurisdiction'
import { applicationScript, readSettings, type WorkerSecretsOptions } from './worker-secrets'

/** The runner Worker's half, bound by the composition root; it presents the runner key itself. */
export interface DatabaseExportRunner {
	start(job: DatabaseExportJob): Promise<void>
	status(dump: string): Promise<DatabaseExportStatus | null>
	stop(dump: string): Promise<void>
}

const objectBindingSchema = z.object({
	type: z.literal('durable_object_namespace'),
	name: z.literal(CLOUDFLARE_APPLICATION_BINDING),
	namespace_id: z.string(),
}).passthrough()

const filesBindingSchema = z.object({
	type: z.literal('r2_bucket'),
	name: z.literal(CLOUDFLARE_FILES_BINDING),
	jurisdiction: z.enum(DATA_JURISDICTIONS).optional(),
}).passthrough()

export function createCloudflareDatabaseExports(options: WorkerSecretsOptions, runner: DatabaseExportRunner): ProviderDatabaseExports {
	/** The namespace of the application's objects and where they and the files bucket lie, from the environment's own Worker. */
	const placed = async (target: { readonly appId: string; readonly env: string }, signal: AbortSignal) => {
		const script = await applicationScript(options, target, signal)
		const { bindings } = await readSettings(options, script, signal)
		const ids = bindings.flatMap((binding) => {
			const parsed = objectBindingSchema.safeParse(binding)
			return parsed.success ? [parsed.data.namespace_id] : []
		})
		const id = ids[0]
		if (id === undefined || ids.length > 1) throw new Error(`cloudflare: ${script} binds no single ${CLOUDFLARE_APPLICATION_BINDING}`)
		const objectJurisdiction = boundObjectJurisdiction(bindings)
		const [bucketJurisdiction] = bindings.flatMap((binding) => {
			if (binding.type !== 'r2_bucket' || binding.name !== CLOUDFLARE_FILES_BINDING) return []
			return filesBindingSchema.parse(binding).jurisdiction ?? []
		})
		return {
			namespaceId: id,
			...(objectJurisdiction === null ? {} : { objectJurisdiction }),
			...(bucketJurisdiction === undefined ? {} : { bucketJurisdiction }),
		}
	}
	return {
		async start({ target, ...source }, signal) {
			await runner.start({
				...source,
				accountId: options.accountId,
				apiToken: options.apiToken,
				...(await placed(target, signal)),
			})
		},
		status: (dump) => runner.status(dump),
		stop: (dump) => runner.stop(dump),
		partsKey: (source) => databaseExportPartsKey(source.object, source.dump),
	}
}
