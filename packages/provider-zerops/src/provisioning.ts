import { waitForProcess, type ZeropsApi, type ZeropsImportResult, type ZeropsProcess, type ZeropsService } from './api'
import type { Sleeper } from './collaborators'

export const assertProvisionedService = (service: ZeropsService, projectId: string, hostname: string): void => {
	if (service.id === '' || service.name !== hostname || service.projectId !== projectId) {
		throw new Error(`Zerops service \`${hostname}\` has incompatible identity`)
	}
	if (service.status !== 'ACTIVE' && service.status !== 'READY_TO_DEPLOY') {
		throw new Error(`Zerops service \`${hostname}\` is not ready: ${service.status ?? 'unknown'}`)
	}
}

export const assertProvisioningReceipt = (result: ZeropsImportResult): void => {
	if (result.projectId === '' || result.services.length === 0) throw new Error('Zerops provisioning import omitted service receipts')
	for (const service of result.services) {
		if (service.id === '' || service.name === '' || service.processes.length === 0) {
			throw new Error('Zerops provisioning import omitted process receipts')
		}
		for (const process of service.processes) {
			if (process.id === '') throw new Error('Zerops import returned an empty process id')
		}
	}
}

export const waitForProvisioning = async (input: {
	api: ZeropsApi
	result: ZeropsImportResult
	sleep: Sleeper
	signal: AbortSignal
}): Promise<ZeropsProcess[]> => {
	assertProvisioningReceipt(input.result)
	const finishedProcesses: ZeropsProcess[] = []
	for (const service of input.result.services) {
		for (const process of service.processes) {
			const finished = await waitForProcess({ ...input, processId: process.id, label: `the ${service.name} import` })
			if (finished.id !== process.id || (finished.serviceStackId !== undefined && finished.serviceStackId !== service.id)) {
				throw new Error('Zerops provisioning process returned incompatible identity')
			}
			finishedProcesses.push(finished)
		}
	}
	for (const service of input.result.services) {
		const observed = await input.api.getService({ serviceId: service.id, signal: input.signal })
		if (observed.id !== service.id) throw new Error('Zerops provisioning service receipt does not match read-back')
		assertProvisionedService(observed, input.result.projectId, service.name)
	}
	return finishedProcesses
}
