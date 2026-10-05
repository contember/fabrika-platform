import { expect, test } from 'bun:test'
import { validateYaml } from '../../../installation-zerops/zerops/validate'
import { renderYaml } from '../compile'
import {
	createZeropsRuntimeAllocationTemplateResolver,
	parseZeropsRuntimeAllocationTemplates,
	selectZeropsRuntimeAllocation,
} from '../runtime-allocation-template'
import type { ZeropsRuntimeAllocationTemplate } from '../runtime-allocation-template'

export const template: ZeropsRuntimeAllocationTemplate = {
	bindingId: '019a042c-1122-7000-8000-000000000001',
	appId: 'demo',
	env: 'preview',
	repository: { owner: 'example', name: 'demo' },
	trustedProjectId: 'testtrusted'.padEnd(22, '0'),
	executionProjectId: 'testexecution'.padEnd(22, '0'),
	proxyServiceId: 'testproxy'.padEnd(22, '0'),
	iamServiceId: 'testiam'.padEnd(22, '0'),
	trustedProjectReference: 'demo-trusted',
	executionProjectReference: 'demo-execution',
	rolePrefix: 'revision',
	maxTrustedServices: 12,
	maxExecutionServices: 8,
	services: {
		trusted: {
			type: 'alpine/bun@1.3',
			minContainers: 1,
			maxContainers: 2,
			verticalAutoscaling: { minCpu: 1, maxCpu: 2, minRam: 0.25, maxRam: 1, minDisk: 1, maxDisk: 10, cpuMode: 'SHARED' },
		},
		generated: {
			type: 'alpine/nodejs@22',
			minContainers: 1,
			maxContainers: 1,
			verticalAutoscaling: { minCpu: 1, maxCpu: 1, minRam: 0.25, maxRam: 0.5, minDisk: 1, maxDisk: 5, cpuMode: 'SHARED' },
		},
		postgres: {
			type: 'postgresql:single@18',
			minContainers: 1,
			maxContainers: 1,
			verticalAutoscaling: { minCpu: 1, maxCpu: 1, minRam: 0.25, maxRam: 0.5, minDisk: 1, maxDisk: 5, cpuMode: 'SHARED' },
		},
	},
}
export const selectorInput = {
	allocationId: 'allocation-template-1',
	appId: template.appId,
	env: template.env,
	revisionId: '019a042c-1122-7000-8000-000000000010',
}
export const emptyInventory = { bindingId: template.bindingId, executionProjectId: template.executionProjectId, services: [] }

test('operator template emits actual native sizing and isolated role services deterministically from the complete immutable revision', () => {
	const selected = selectZeropsRuntimeAllocation(template, selectorInput, emptyInventory)
	expect(selectZeropsRuntimeAllocation(template, selectorInput, emptyInventory)).toEqual(selected)
	const other = selectZeropsRuntimeAllocation(template, { ...selectorInput, revisionId: '019a042c-1122-7000-8000-000000000011' }, emptyInventory)
	expect(other.request.roles.trusted).not.toBe(selected.request.roles.trusted)
	for (const name of [selected.request.roles.trusted, selected.request.roles.generated, selected.request.roles.postgres]) {
		expect(name).toMatch(/^[a-z0-9]{1,25}$/)
	}
	expect(validateYaml('import', renderYaml(selected.request.document))).toEqual([])
	expect(selected.request.document.project).toBeUndefined()
	for (const service of selected.request.document.services) {
		expect(service['envIsolation']).toBe('service')
		expect(service['enableSubdomainAccess']).toBe(false)
		expect(service['envVariables']).toBeUndefined()
		expect(service['buildFromGit']).toBeUndefined()
		if (service['type'] === 'postgresql:single@18') {
			expect(service['minContainers']).toBeUndefined()
			expect(service['maxContainers']).toBeUndefined()
		} else expect(service['maxContainers']).toBeGreaterThanOrEqual(1)
		expect(service['verticalAutoscaling']).toBeDefined()
	}
})

test('wrong template identities, project aliases, native fields and ceilings refuse before inventory reads', async () => {
	for (
		const changed of [
			{ ...template, trustedProjectId: template.executionProjectId },
			{ ...template, executionProjectId: 'alias' },
			{ ...template, maxTrustedServices: 3 },
			{ ...template, maxExecutionServices: 101 },
			{ ...template, rolePrefix: 'invalid-prefix' },
			{ ...template, artifactUrl: 'http://caller' },
			{ ...template, services: { ...template.services, trusted: { ...template.services.trusted, envVariables: { SECRET: 'no' } } } },
			{
				...template,
				services: {
					...template.services,
					trusted: { ...template.services.trusted, verticalAutoscaling: { ...template.services.trusted.verticalAutoscaling, minCpu: 3, maxCpu: 1 } },
				},
			},
			{ ...template, services: { ...template.services, trusted: { ...template.services.trusted, maxContainers: 11 } } },
			{
				...template,
				services: {
					...template.services,
					generated: { ...template.services.generated, verticalAutoscaling: { ...template.services.generated.verticalAutoscaling, maxCpu: 1.5 } },
				},
			},
			{
				...template,
				services: {
					...template.services,
					postgres: { ...template.services.postgres, verticalAutoscaling: { ...template.services.postgres.verticalAutoscaling, minRam: 0.125 } },
				},
			},
		]
	) expect(() => parseZeropsRuntimeAllocationTemplates([changed])).toThrow()
	expect(() => parseZeropsRuntimeAllocationTemplates([template, { ...template, bindingId: 'another-binding' }])).toThrow()
	expect(() =>
		parseZeropsRuntimeAllocationTemplates([template, {
			...template,
			bindingId: 'another-binding',
			appId: 'another-app',
			executionProjectReference: 'alias',
		}])
	).toThrow()
	let reads = 0
	const resolve = createZeropsRuntimeAllocationTemplateResolver({
		templates: () => [template],
		resolveExecutionInventory: async () => {
			reads++
			return emptyInventory
		},
	})
	await expect(resolve({ ...selectorInput, appId: 'foreign' })).rejects.toThrow()
	const forged = { ...selectorInput, trustedProjectId: template.trustedProjectId }
	await expect(resolve(forged)).rejects.toThrow()
	expect(reads).toBe(0)
})

test('recorded execution evidence is immutable in the selection and cannot collide with a new revision service', () => {
	const first = selectZeropsRuntimeAllocation(template, selectorInput, emptyInventory)
	const inventory = {
		...emptyInventory,
		services: [{
			allocationId: 'prior-allocation',
			allocationSha256: 'a'.repeat(64),
			revisionId: selectorInput.revisionId,
			serviceId: 'recorded-service',
			hostname: first.request.roles.generated,
			dataOrigin: 'https://proxy-abcd-8080.prg1.zerops.app',
		}],
	}
	expect(() => selectZeropsRuntimeAllocation(template, selectorInput, inventory)).toThrow('cannot adopt prior candidates')
	const second = selectZeropsRuntimeAllocation(template, { ...selectorInput, revisionId: '019a042c-1122-7000-8000-000000000011' }, inventory)
	expect(second.request.executionServices).toEqual([{
		serviceId: 'recorded-service',
		hostname: first.request.roles.generated,
		dataOrigin: 'https://proxy-abcd-8080.prg1.zerops.app',
	}])
	expect(second.inventory.services[0]?.allocationSha256).toBe('a'.repeat(64))
	const foreign = { ...inventory, executionProjectId: template.trustedProjectId }
	expect(() => selectZeropsRuntimeAllocation(template, selectorInput, foreign)).toThrow()
	expect(() => selectZeropsRuntimeAllocation(template, selectorInput, { ...inventory, services: [...inventory.services, ...inventory.services] }))
		.toThrow()
})
