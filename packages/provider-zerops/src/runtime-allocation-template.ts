import { createHash } from 'node:crypto'
import { compileImport } from './compile'
import { parseImportDocument, ZEROPS_SERVICE_HOSTNAME_PATTERN } from './manifest'
import { nativeRuntimeOrigin, parseZeropsRuntimeAllocationRequest, placementIdentifier, placementObject } from './runtime-placement'
import type { ZeropsRuntimeAllocationRequest } from './runtime-placement'
import { zeropsSharedServiceHostname, zeropsSharedServicePrefix } from './service-names'
import { repository } from './source/validation'
import type { ZeropsServiceSpec } from './types'

export interface ZeropsRuntimeRoleTemplate {
	readonly type: 'alpine/bun@1.3' | 'alpine/nodejs@22' | 'alpine/nodejs@24' | 'postgresql:single@18'
	readonly minContainers: number
	readonly maxContainers: number
	readonly verticalAutoscaling: {
		readonly minCpu: number
		readonly maxCpu: number
		readonly minRam: number
		readonly maxRam: number
		readonly minDisk: number
		readonly maxDisk: number
		readonly cpuMode: 'DEDICATED' | 'SHARED'
	}
}

export interface ZeropsRuntimeAllocationTemplate {
	readonly bindingId: string
	readonly appId: string
	readonly env: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly trustedProjectId: string
	readonly executionProjectId: string
	readonly proxyServiceId: string
	readonly iamServiceId: string
	readonly trustedProjectReference: string
	readonly executionProjectReference: string
	readonly rolePrefix: string
	readonly maxTrustedServices: number
	readonly maxExecutionServices: number
	readonly services: {
		readonly trusted: ZeropsRuntimeRoleTemplate
		readonly generated: ZeropsRuntimeRoleTemplate
		readonly postgres: ZeropsRuntimeRoleTemplate
	}
}

export interface ZeropsRecordedExecutionService {
	readonly allocationId: string
	readonly allocationSha256: string
	readonly revisionId: string
	readonly serviceId: string
	readonly hostname: string
	readonly dataOrigin: string
}

export interface ZeropsRuntimeExecutionInventory {
	readonly bindingId: string
	readonly executionProjectId: string
	readonly services: readonly ZeropsRecordedExecutionService[]
}

export type ZeropsRuntimeAllocationInventoryBinding = Pick<
	ZeropsRuntimeAllocationTemplate,
	'bindingId' | 'appId' | 'env' | 'repository' | 'trustedProjectId' | 'executionProjectId'
>

export function parseZeropsRuntimeAllocationInventoryBindings(value: unknown): readonly ZeropsRuntimeAllocationInventoryBinding[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 128) throw new Error('zerops: missing allocation inventory bindings')
	const bindings = value.map((value: unknown) => {
		const raw = placementObject(value, ['bindingId', 'appId', 'env', 'repository', 'trustedProjectId', 'executionProjectId'])
		const result = {
			bindingId: placementIdentifier(raw['bindingId']),
			appId: placementIdentifier(raw['appId']),
			env: placementIdentifier(raw['env']),
			repository: repository(raw['repository'], 'allocation inventory repository'),
			trustedProjectId: nativeId(raw['trustedProjectId']),
			executionProjectId: nativeId(raw['executionProjectId']),
		}
		if (result.trustedProjectId === result.executionProjectId) throw new Error('zerops: inventory projects must be isolated')
		return result
	})
	if (
		new Set(bindings.map(binding => binding.bindingId)).size !== bindings.length
		|| new Set(bindings.map(binding => `${binding.appId}/${binding.env}`)).size !== bindings.length
		|| bindings.some(binding => bindings.some(other => other.trustedProjectId === binding.executionProjectId))
	) throw new Error('zerops: ambiguous allocation inventory binding')
	return bindings
}

export function parseZeropsRuntimeExecutionInventory(value: unknown): ZeropsRuntimeExecutionInventory {
	const raw = placementObject(value, ['bindingId', 'executionProjectId', 'services']), services = raw['services']
	if (!Array.isArray(services) || services.length > 100) throw new Error('zerops: allocation inventory exceeds native ceiling')
	const parsed = services.map((value: unknown) => {
		const raw = placementObject(value, ['allocationId', 'allocationSha256', 'revisionId', 'serviceId', 'hostname', 'dataOrigin'])
		const allocationSha256 = raw['allocationSha256'], hostname = raw['hostname']
		if (
			typeof allocationSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(allocationSha256) || typeof hostname !== 'string'
			|| !ZEROPS_SERVICE_HOSTNAME_PATTERN.test(hostname)
		) throw new Error('zerops: invalid recorded execution evidence')
		return {
			allocationId: placementIdentifier(raw['allocationId']),
			allocationSha256,
			revisionId: placementIdentifier(raw['revisionId']),
			serviceId: placementIdentifier(raw['serviceId']),
			hostname,
			dataOrigin: nativeRuntimeOrigin(raw['dataOrigin']),
		}
	}).sort((left, right) => left.serviceId.localeCompare(right.serviceId))
	if (
		new Set(parsed.map(service => service.serviceId)).size !== parsed.length || new Set(parsed.map(service => service.hostname)).size !== parsed.length
		|| new Set(parsed.map(service => service.allocationId)).size !== parsed.length
	) throw new Error('zerops: recorded execution ownership collision')
	return { bindingId: placementIdentifier(raw['bindingId']), executionProjectId: nativeId(raw['executionProjectId']), services: parsed }
}

export interface ZeropsRuntimeAllocationSelection {
	readonly template: ZeropsRuntimeAllocationTemplate
	readonly templateSha256: string
	readonly inventory: ZeropsRuntimeExecutionInventory
	readonly request: ZeropsRuntimeAllocationRequest
}

export type ZeropsRuntimeAllocationSelectorInput = Pick<ZeropsRuntimeAllocationRequest, 'allocationId' | 'appId' | 'env'> & {
	readonly revisionId: string
}

function positive(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error('zerops: invalid native sizing ceiling')
	return value
}
function count(value: unknown): number {
	const number = positive(value)
	if (!Number.isSafeInteger(number) || number > 100) throw new Error('zerops: invalid runtime service ceiling')
	return number
}
function nativeId(value: unknown): string {
	if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value)) throw new Error('zerops: operator must configure an exact native ID')
	return value
}
function role(value: unknown): ZeropsRuntimeRoleTemplate {
	const raw = placementObject(value, ['type', 'minContainers', 'maxContainers', 'verticalAutoscaling'])
	const type = raw['type']
	if (type !== 'alpine/bun@1.3' && type !== 'alpine/nodejs@22' && type !== 'alpine/nodejs@24' && type !== 'postgresql:single@18') {
		throw new Error('zerops: unsupported template runtime')
	}
	const sizing = placementObject(raw['verticalAutoscaling'], ['minCpu', 'maxCpu', 'minRam', 'maxRam', 'minDisk', 'maxDisk', 'cpuMode'])
	const cpuMode = sizing['cpuMode']
	if (cpuMode !== 'DEDICATED' && cpuMode !== 'SHARED') throw new Error('zerops: invalid native CPU mode')
	const verticalAutoscaling: ZeropsRuntimeRoleTemplate['verticalAutoscaling'] = {
		minCpu: positive(sizing['minCpu']),
		maxCpu: positive(sizing['maxCpu']),
		minRam: positive(sizing['minRam']),
		maxRam: positive(sizing['maxRam']),
		minDisk: positive(sizing['minDisk']),
		maxDisk: positive(sizing['maxDisk']),
		cpuMode,
	}
	const minContainers = count(raw['minContainers']), maxContainers = count(raw['maxContainers'])
	if (
		minContainers > maxContainers || verticalAutoscaling.minCpu > verticalAutoscaling.maxCpu || verticalAutoscaling.minRam > verticalAutoscaling.maxRam
		|| verticalAutoscaling.minDisk > verticalAutoscaling.maxDisk || (type === 'postgresql:single@18' && maxContainers !== 1)
	) throw new Error('zerops: inconsistent sizing ceilings')
	if (
		maxContainers > 10 || !Number.isInteger(verticalAutoscaling.minCpu) || !Number.isInteger(verticalAutoscaling.maxCpu)
		|| verticalAutoscaling.minCpu < 1 || verticalAutoscaling.maxCpu > 8
		|| verticalAutoscaling.minRam < (type === 'postgresql:single@18' ? 0.25 : 0.125) || verticalAutoscaling.maxRam > 48
		|| verticalAutoscaling.minDisk < 1 || verticalAutoscaling.maxDisk > 250
	) throw new Error('zerops: sizing exceeds native runtime limits')
	return { type, minContainers, maxContainers, verticalAutoscaling }
}

export function parseZeropsRuntimeAllocationTemplate(value: unknown): ZeropsRuntimeAllocationTemplate {
	const raw = placementObject(value, [
		'bindingId',
		'appId',
		'env',
		'repository',
		'trustedProjectId',
		'executionProjectId',
		'proxyServiceId',
		'iamServiceId',
		'trustedProjectReference',
		'executionProjectReference',
		'rolePrefix',
		'maxTrustedServices',
		'maxExecutionServices',
		'services',
	])
	const services = placementObject(raw['services'], ['trusted', 'generated', 'postgres'])
	const rolePrefix = raw['rolePrefix']
	if (typeof rolePrefix !== 'string' || !ZEROPS_SERVICE_HOSTNAME_PATTERN.test(rolePrefix)) throw new Error('zerops: invalid operator role prefix')
	const template = {
		bindingId: placementIdentifier(raw['bindingId']),
		appId: placementIdentifier(raw['appId']),
		env: placementIdentifier(raw['env']),
		repository: repository(raw['repository'], 'runtime allocation template repository'),
		trustedProjectId: nativeId(raw['trustedProjectId']),
		executionProjectId: nativeId(raw['executionProjectId']),
		proxyServiceId: nativeId(raw['proxyServiceId']),
		iamServiceId: nativeId(raw['iamServiceId']),
		trustedProjectReference: placementIdentifier(raw['trustedProjectReference']),
		executionProjectReference: placementIdentifier(raw['executionProjectReference']),
		rolePrefix,
		maxTrustedServices: count(raw['maxTrustedServices']),
		maxExecutionServices: count(raw['maxExecutionServices']),
		services: { trusted: role(services['trusted']), generated: role(services['generated']), postgres: role(services['postgres']) },
	}
	if (
		template.trustedProjectId === template.executionProjectId || template.proxyServiceId === template.iamServiceId
		|| template.trustedProjectReference === template.executionProjectReference || template.maxTrustedServices < 4
		|| template.services.trusted.type !== 'alpine/bun@1.3' || template.services.generated.type === 'postgresql:single@18'
		|| template.services.postgres.type !== 'postgresql:single@18'
	) throw new Error('zerops: invalid isolated operator template')
	return template
}

export function parseZeropsRuntimeAllocationTemplates(value: unknown): readonly ZeropsRuntimeAllocationTemplate[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 128) throw new Error('zerops: missing operator allocation templates')
	const templates = value.map((entry: unknown) => parseZeropsRuntimeAllocationTemplate(entry))
	if (
		new Set(templates.map(template => template.bindingId)).size !== templates.length
		|| new Set(templates.map(template => `${template.appId}/${template.env}`)).size !== templates.length
	) throw new Error('zerops: ambiguous operator allocation template')
	for (const template of templates) {
		for (const other of templates) {
			if (
				template.trustedProjectId === other.executionProjectId || template.executionProjectId === other.trustedProjectId
				|| (template.trustedProjectId === other.trustedProjectId
					&& (template.proxyServiceId !== other.proxyServiceId || template.iamServiceId !== other.iamServiceId
						|| template.maxTrustedServices !== other.maxTrustedServices))
				|| (template.executionProjectId === other.executionProjectId && template.maxExecutionServices !== other.maxExecutionServices)
			) throw new Error('zerops: project isolation or ceilings conflict')
			const projects = [[template.trustedProjectId, template.trustedProjectReference], [template.executionProjectId, template.executionProjectReference]]
			const others = [[other.trustedProjectId, other.trustedProjectReference], [other.executionProjectId, other.executionProjectReference]]
			for (const [id, reference] of projects) {
				for (const [otherId, otherReference] of others) {
					if ((id === otherId) !== (reference === otherReference)) throw new Error('zerops: operator project alias conflict')
				}
			}
		}
	}
	return templates
}

export function zeropsRuntimeAllocationTemplateSha256(template: ZeropsRuntimeAllocationTemplate): string {
	return createHash('sha256').update(JSON.stringify(parseZeropsRuntimeAllocationTemplate(template))).digest('hex')
}

export function selectZeropsRuntimeAllocation(
	template: ZeropsRuntimeAllocationTemplate,
	input: ZeropsRuntimeAllocationSelectorInput,
	inventory: ZeropsRuntimeExecutionInventory,
): ZeropsRuntimeAllocationSelection {
	const parsed = parseZeropsRuntimeAllocationTemplate(template)
	input = selectorInput(input)
	inventory = parseZeropsRuntimeExecutionInventory(inventory)
	if (
		input.appId !== parsed.appId || input.env !== parsed.env || inventory.bindingId !== parsed.bindingId
		|| inventory.executionProjectId !== parsed.executionProjectId
	) throw new Error('zerops: template authority mismatch')
	const revisionId = placementIdentifier(input.revisionId)
	const hash = createHash('sha256').update(
		JSON.stringify({ bindingId: parsed.bindingId, appId: parsed.appId, env: parsed.env, rolePrefix: parsed.rolePrefix, revisionId }),
	).digest('hex')
	const localPrefix = parsed.rolePrefix.slice(0, 3), digestLength = 25 - zeropsSharedServicePrefix(parsed.appId).length - localPrefix.length - 1
	const hostname = (role: string) => zeropsSharedServiceHostname(parsed.appId, `${localPrefix}${role}${hash.slice(0, digestLength)}`)
	const roles = {
		trusted: hostname('t'),
		generated: hostname('g'),
		postgres: hostname('p'),
		revisionId,
		trustedProjectReference: parsed.trustedProjectReference,
		executionProjectReference: parsed.executionProjectReference,
	}
	const services: ZeropsServiceSpec[] = [
		{ ...parsed.services.trusted, hostname: roles.trusted, enableSubdomainAccess: false },
		{ ...parsed.services.generated, hostname: roles.generated, enableSubdomainAccess: false },
		{
			type: parsed.services.postgres.type,
			verticalAutoscaling: parsed.services.postgres.verticalAutoscaling,
			hostname: roles.postgres,
			profile: 'oltp-hobby',
			enableSubdomainAccess: false,
		},
	]
	const request = parseZeropsRuntimeAllocationRequest({
		allocationId: input.allocationId,
		appId: parsed.appId,
		env: parsed.env,
		repository: parsed.repository,
		roles,
		trustedProjectId: parsed.trustedProjectId,
		executionProjectId: parsed.executionProjectId,
		proxyServiceId: parsed.proxyServiceId,
		iamServiceId: parsed.iamServiceId,
		maxTrustedServices: parsed.maxTrustedServices,
		maxExecutionServices: parsed.maxExecutionServices,
		executionServices: inventory.services.map(service => ({
			serviceId: service.serviceId,
			hostname: service.hostname,
			dataOrigin: service.dataOrigin,
		})),
		document: parseImportDocument(compileImport({ target: { platform: 'zerops', services: () => services }, ctx: { env: parsed.env } })),
	})
	return { template: parsed, templateSha256: zeropsRuntimeAllocationTemplateSha256(parsed), inventory, request }
}

export function createZeropsRuntimeAllocationTemplateResolver(options: {
	readonly templates: () => readonly ZeropsRuntimeAllocationTemplate[]
	readonly resolveExecutionInventory: (template: ZeropsRuntimeAllocationTemplate) => Promise<ZeropsRuntimeExecutionInventory>
}) {
	parseZeropsRuntimeAllocationTemplates(options.templates())
	return async (input: ZeropsRuntimeAllocationSelectorInput): Promise<ZeropsRuntimeAllocationSelection> => {
		input = selectorInput(input)
		const templates = parseZeropsRuntimeAllocationTemplates(options.templates())
		const template = templates.find(template => template.appId === input.appId && template.env === input.env)
		if (!template) throw new Error('zerops: operator allocation binding unavailable')
		return selectZeropsRuntimeAllocation(template, input, await options.resolveExecutionInventory(template))
	}
}

function selectorInput(value: unknown): ZeropsRuntimeAllocationSelectorInput {
	const raw = placementObject(value, ['allocationId', 'appId', 'env', 'revisionId'])
	return {
		allocationId: placementIdentifier(raw['allocationId']),
		appId: placementIdentifier(raw['appId']),
		env: placementIdentifier(raw['env']),
		revisionId: placementIdentifier(raw['revisionId']),
	}
}
