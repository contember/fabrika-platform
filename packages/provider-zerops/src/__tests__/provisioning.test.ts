import { expect, test } from 'bun:test'
import { createZeropsApi, type ZeropsImportResult } from '../api'
import { waitForProvisioning } from '../provisioning'

const result: ZeropsImportResult = {
	projectId: 'project',
	services: [{ id: 'service', name: 'app', processes: [{ id: 'process' }] }],
}

test('waits for every import process before reading any service', async () => {
	const calls: string[] = []
	let polls = 0
	await waitForProvisioning({
		api: {
			...createZeropsApi({ token: 'unused' }),
			getProcess: async ({ processId }) => {
				calls.push(processId)
				return { id: processId, status: polls++ === 0 ? 'RUNNING' : 'FINISHED' }
			},
			getService: async ({ serviceId }) => {
				calls.push(`read:${serviceId}`)
				return { id: serviceId, name: serviceId, projectId: 'project', status: 'ACTIVE' }
			},
		},
		result: {
			projectId: 'project',
			services: [
				{ id: 'app', name: 'app', processes: [{ id: 'create' }, { id: 'empty-deploy' }] },
				{ id: 'db', name: 'db', processes: [{ id: 'database' }] },
			],
		},
		sleep: async () => {},
		signal: new AbortController().signal,
	})
	expect(calls).toEqual(['create', 'create', 'empty-deploy', 'database', 'read:app', 'read:db'])
})

test('missing process receipts are not successful provisioning, even with an active service', async () => {
	await expect(waitForProvisioning({
		api: {
			...createZeropsApi({ token: 'unused' }),
			getService: async () => ({ id: 'service', name: 'app', projectId: 'project', status: 'ACTIVE' }),
		},
		result: { ...result, services: [{ id: 'service', name: 'app', processes: [] }] },
		sleep: async () => {},
		signal: new AbortController().signal,
	})).rejects.toThrow('omitted process receipts')
})

test('a failed import process prevents service reads and provisioning success', async () => {
	await expect(waitForProvisioning({
		api: {
			...createZeropsApi({ token: 'unused' }),
			getProcess: async ({ processId }) => ({ id: processId, status: 'FAILED' }),
			getService: async () => {
				throw new Error('must not read before process completion')
			},
		},
		result,
		sleep: async () => {},
		signal: new AbortController().signal,
	})).rejects.toThrow('finished as FAILED')
})

test('finished processes do not make an unknown service state ready', async () => {
	await expect(waitForProvisioning({
		api: {
			...createZeropsApi({ token: 'unused' }),
			getProcess: async ({ processId }) => ({ id: processId, status: 'FINISHED' }),
			getService: async () => ({ id: 'service', name: 'app', projectId: 'project' }),
		},
		result,
		sleep: async () => {},
		signal: new AbortController().signal,
	})).rejects.toThrow('not ready: unknown')
})
