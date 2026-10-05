import type { SqlDatabase } from '@fabrika/platform'
import { createZeropsRuntimeProvisioningPort } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeProvisioningOptions, ZeropsRuntimeProvisioningPort } from '@fabrika/provider-zerops'
import { SqlSourceMutationStore } from './mutation-store'
import { createZeropsRuntimeBootstrapUpload } from './runtime-bootstrap'
import type { SourceUploadFetch } from './service'

export async function createZeropsSourceAllocationPort(options: {
	readonly database: SqlDatabase
	readonly api: ZeropsRuntimeProvisioningOptions['api']
	readonly resolveAllocation: ZeropsRuntimeProvisioningOptions['resolveAllocation']
	readonly uploadFetch?: SourceUploadFetch
	readonly sleep?: ZeropsRuntimeProvisioningOptions['sleep']
}): Promise<ZeropsRuntimeProvisioningPort> {
	const store = new SqlSourceMutationStore(options.database)
	await options.database.prepare('SELECT operation_id FROM source_mutation_intents WHERE 1 = 0').all()
	return createZeropsRuntimeProvisioningPort({
		api: options.api,
		store,
		resolveAllocation: options.resolveAllocation,
		uploadBootstrap: createZeropsRuntimeBootstrapUpload({ ...(options.uploadFetch === undefined ? {} : { fetchImpl: options.uploadFetch }) }),
		...(options.sleep === undefined ? {} : { sleep: options.sleep }),
	})
}
