import { createHash } from 'node:crypto'
import { assertZeropsInvariants, renderYaml } from './compile'
import { parseZeropsDescriptor } from './descriptor'
import type { FabrikaImportDocument, FabrikaManifest } from './manifest'
import { parseImportDocument } from './manifest'
import { zeropsSharedServicePrefix } from './service-names'
import { serviceReferenceHosts } from './service-references'
import { repository as parseSourceRepository } from './source/validation'

export interface ZeropsRuntimeRoles {
	readonly trusted: string
	readonly generated: string
	readonly postgres: string
	readonly revisionId: string
	readonly trustedProjectReference: string
	readonly executionProjectReference: string
	readonly dataOrigin: string
	readonly generatedOrigin: string
	readonly allocationSha256: string
}

export type ZeropsRuntimeAllocationRoles = Pick<
	ZeropsRuntimeRoles,
	'trusted' | 'generated' | 'postgres' | 'revisionId' | 'trustedProjectReference' | 'executionProjectReference'
>

/** Trusted composition resolves these coordinates before source commit and descriptor pinning. */
export interface ZeropsRuntimeAllocationRequest {
	readonly allocationId: string
	readonly appId: string
	readonly env: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly roles: ZeropsRuntimeAllocationRoles
	readonly trustedProjectId: string
	readonly executionProjectId: string
	readonly proxyServiceId: string
	readonly iamServiceId: string
	readonly maxTrustedServices: number
	readonly maxExecutionServices: number
	readonly executionServices: readonly { readonly serviceId: string; readonly hostname: string; readonly dataOrigin: string }[]
	readonly document: FabrikaImportDocument
}

export interface ZeropsRuntimeAllocationReceipt {
	readonly kind: 'zerops-runtime-allocation'
	readonly request: ZeropsRuntimeAllocationRequest
	readonly trustedServiceId: string
	readonly postgresServiceId: string
	readonly generatedServiceId: string
	readonly trustedEmptyVersionId: string
	readonly bootstrapVersionId: string
	readonly dataOrigin: string
	readonly generatedOrigin: string
	readonly processIds: readonly string[]
}

export function zeropsRuntimeAllocationSha256(receipt: ZeropsRuntimeAllocationReceipt): string {
	return createHash('sha256').update(JSON.stringify(parseZeropsRuntimeAllocationReceipt(receipt))).digest('hex')
}

export interface ZeropsRuntimePlacementBinding {
	readonly appId: string
	readonly env: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly commitSha: string
	readonly sourceDescriptorSha256: string
	readonly runtimeRoles: ZeropsRuntimeRoles
	readonly trustedProjectId: string
	readonly executionProjectId: string
	readonly proxyServiceId: string
	readonly iamServiceId: string
	readonly maxTrustedServices: number
	readonly maxExecutionServices: number
	readonly executionServices: readonly { readonly serviceId: string; readonly hostname: string; readonly dataOrigin: string }[]
	readonly allocation: ZeropsRuntimeAllocationReceipt
}

export type ZeropsRuntimeRoleSourceIdentity =
	| { readonly kind: 'preview'; readonly revisionId: string; readonly compilationDigest: string; readonly preparedArtifactSha256: string }
	| { readonly kind: 'published'; readonly commitSha: string }

export interface ZeropsRuntimePreviewPlacementBinding extends Omit<ZeropsRuntimePlacementBinding, 'commitSha'> {
	readonly sourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
}

export type ZeropsRuntimeRolePlacementBinding = ZeropsRuntimePlacementBinding | ZeropsRuntimePreviewPlacementBinding

export interface ZeropsRuntimeRecipient {
	readonly role: 'trusted'
	readonly projectId: string
	readonly hostname: string
}

export interface ZeropsRuntimeServiceConfiguration {
	readonly projectId: string
	readonly hostname: string
	readonly type: 'alpine/bun@1.3' | 'alpine/nodejs@22' | 'alpine/nodejs@24' | 'postgresql:single@18'
	readonly envIsolation: 'service'
	readonly httpPort?: 8080
}

export interface ZeropsRuntimePlacementPlan {
	readonly appId: string
	readonly env: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly commitSha: string
	readonly sourceIdentity: ZeropsRuntimeRoleSourceIdentity
	readonly sourceDescriptorSha256: string
	readonly runtimeRoles: ZeropsRuntimeRoles
	readonly allocation: ZeropsRuntimeAllocationReceipt
	readonly sourceDescriptor: FabrikaManifest['target']['sourceDescriptor']
	readonly trusted: { readonly projectId: string; readonly document: FabrikaImportDocument; readonly yaml: string }
	readonly execution: { readonly projectId: string; readonly document: FabrikaImportDocument; readonly yaml: string }
	readonly services: {
		readonly trusted: ZeropsRuntimeServiceConfiguration
		readonly generated: ZeropsRuntimeServiceConfiguration
		readonly postgres: ZeropsRuntimeServiceConfiguration
	}
	readonly transport: {
		readonly dataUrl: string
		readonly generatedUrl: string
		readonly dataMethod: 'POST'
		readonly dataPath: '/data'
		readonly authorization: 'invocation-capability'
		readonly generatedProtocol: 'generated-runtime-http'
	}
	readonly credentialRecipients: {
		readonly database: ZeropsRuntimeRecipient
		readonly dataRegistration: ZeropsRuntimeRecipient
		readonly iam: readonly [ZeropsRuntimeRecipient, { readonly role: 'proxy'; readonly projectId: string; readonly serviceId: string }]
		readonly generated: readonly []
	}
}

export interface ZeropsRuntimePreviewPlacementPlan extends Omit<ZeropsRuntimePlacementPlan, 'commitSha'> {
	readonly sourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
}

export type ZeropsRuntimeRolePlacementPlan = ZeropsRuntimePlacementPlan | ZeropsRuntimePreviewPlacementPlan

export function parseZeropsRuntimeRoleSourceIdentity(value: unknown): ZeropsRuntimeRoleSourceIdentity {
	if (typeof value !== 'object' || value === null) throw new Error('zerops: missing runtime role source identity')
	if (Reflect.get(value, 'kind') === 'published') {
		const raw = placementObject(value, ['kind', 'commitSha'])
		const commitSha = raw['commitSha']
		if (typeof commitSha !== 'string' || !/^[a-f0-9]{40}$/.test(commitSha)) throw new Error('zerops: invalid published commit')
		return { kind: 'published', commitSha }
	}
	const raw = placementObject(value, ['kind', 'revisionId', 'compilationDigest', 'preparedArtifactSha256'])
	if (raw['kind'] !== 'preview') throw new Error('zerops: invalid runtime role source kind')
	return {
		kind: 'preview',
		revisionId: placementIdentifier(raw['revisionId']),
		compilationDigest: placementDigest(raw['compilationDigest']),
		preparedArtifactSha256: placementDigest(raw['preparedArtifactSha256']),
	}
}

export function zeropsRuntimePlacementSourceIdentity(binding: ZeropsRuntimeRolePlacementBinding): ZeropsRuntimeRoleSourceIdentity {
	return 'sourceIdentity' in binding ? binding.sourceIdentity : { kind: 'published', commitSha: binding.commitSha }
}

export function finalizeZeropsRuntimePreviewPlacement(raw: ZeropsRuntimeAllocationReceipt, source: {
	readonly sourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
	readonly sourceDescriptorSha256: string
}): ZeropsRuntimePreviewPlacementBinding {
	const allocation = parseZeropsRuntimeAllocationReceipt(raw), request = allocation.request
	return parseZeropsRuntimePreviewPlacementBinding({
		appId: request.appId,
		env: request.env,
		repository: request.repository,
		trustedProjectId: request.trustedProjectId,
		executionProjectId: request.executionProjectId,
		proxyServiceId: request.proxyServiceId,
		iamServiceId: request.iamServiceId,
		maxTrustedServices: request.maxTrustedServices,
		maxExecutionServices: request.maxExecutionServices,
		executionServices: request.executionServices,
		sourceIdentity: source.sourceIdentity,
		sourceDescriptorSha256: source.sourceDescriptorSha256,
		runtimeRoles: zeropsRuntimeRolesFromAllocation(allocation),
		allocation,
	})
}

export function placementObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (
		typeof value !== 'object' || value === null || Array.isArray(value)
		|| Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key))
	) {
		throw new Error('zerops: invalid runtime placement fields')
	}
	return Object.fromEntries(Object.entries(value))
}

export function placementIdentifier(value: unknown): string {
	if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw new Error('zerops: invalid runtime placement identity')
	return value
}

function placementDigest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('zerops: invalid placement digest')
	return value
}

function placementBudget(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
		throw new Error('zerops: invalid runtime placement budget')
	}
	return value
}

function executionOwnership(value: unknown): ZeropsRuntimeAllocationRequest['executionServices'] {
	if (!Array.isArray(value) || value.length > 100) throw new Error('zerops: execution service ownership must be configured')
	const services = value.map((entry: unknown) => {
		const service = placementObject(entry, ['serviceId', 'hostname', 'dataOrigin'])
		const hostname = service['hostname']
		if (typeof hostname !== 'string' || !/^[a-z0-9]{1,25}$/.test(hostname)) throw new Error('zerops: invalid execution service ownership')
		return { serviceId: placementIdentifier(service['serviceId']), hostname, dataOrigin: nativeRuntimeOrigin(service['dataOrigin']) }
	})
	if (
		new Set(services.map((service) => service.hostname)).size !== services.length
		|| new Set(services.map((service) => service.serviceId)).size !== services.length
	) throw new Error('zerops: duplicate execution service ownership')
	return services
}

export function parseZeropsRuntimeAllocationRequest(value: unknown): ZeropsRuntimeAllocationRequest {
	const data = placementObject(value, [
		'allocationId',
		'appId',
		'env',
		'repository',
		'roles',
		'trustedProjectId',
		'executionProjectId',
		'proxyServiceId',
		'iamServiceId',
		'maxTrustedServices',
		'maxExecutionServices',
		'executionServices',
		'document',
	])
	const roleData = placementObject(data['roles'], [
		'trusted',
		'generated',
		'postgres',
		'revisionId',
		'trustedProjectReference',
		'executionProjectReference',
	])
	const roles = {
		trusted: placementIdentifier(roleData['trusted']),
		generated: placementIdentifier(roleData['generated']),
		postgres: placementIdentifier(roleData['postgres']),
		revisionId: placementIdentifier(roleData['revisionId']),
		trustedProjectReference: placementIdentifier(roleData['trustedProjectReference']),
		executionProjectReference: placementIdentifier(roleData['executionProjectReference']),
	}
	if (
		new Set([roles.trusted, roles.generated, roles.postgres]).size !== 3
		|| [roles.trusted, roles.generated, roles.postgres].some((host) =>
			!/^[a-z0-9]{1,25}$/.test(host)
			|| ['proxy', 'iam', 'postgres', 'source', 'control'].includes(host)
		)
		|| roles.trustedProjectReference === roles.executionProjectReference
	) throw new Error('zerops: invalid allocation role coordinates')
	const trustedProjectId = placementIdentifier(data['trustedProjectId']), executionProjectId = placementIdentifier(data['executionProjectId'])
	const proxyServiceId = placementIdentifier(data['proxyServiceId']), iamServiceId = placementIdentifier(data['iamServiceId'])
	if (trustedProjectId === executionProjectId || proxyServiceId === iamServiceId) {
		throw new Error('zerops: allocation projects and platform services must be distinct')
	}
	const document = parseImportDocument(data['document']), appId = placementIdentifier(data['appId'])
	if (document.project !== undefined) throw new Error('zerops: allocation cannot create or change projects')
	assertZeropsRuntimeRoleServices(document.services, roles, appId)
	const executionServices = executionOwnership(data['executionServices'])
	if (executionServices.some((service) => service.hostname === roles.generated)) throw new Error('zerops: allocation cannot adopt prior candidates')
	const request = {
		allocationId: placementIdentifier(data['allocationId']),
		appId,
		env: placementIdentifier(data['env']),
		repository: parseSourceRepository(data['repository'], 'runtime allocation repository'),
		roles,
		trustedProjectId,
		executionProjectId,
		proxyServiceId,
		iamServiceId,
		maxTrustedServices: placementBudget(data['maxTrustedServices']),
		maxExecutionServices: placementBudget(data['maxExecutionServices']),
		executionServices,
		document,
	}
	if (new TextEncoder().encode(JSON.stringify(request)).byteLength > 48 * 1024) {
		throw new Error('zerops: runtime allocation exceeds durable receipt budget')
	}
	return request
}

export function parseZeropsRuntimeAllocationReceipt(value: unknown): ZeropsRuntimeAllocationReceipt {
	const data = placementObject(value, [
		'kind',
		'request',
		'trustedServiceId',
		'postgresServiceId',
		'generatedServiceId',
		'trustedEmptyVersionId',
		'bootstrapVersionId',
		'dataOrigin',
		'generatedOrigin',
		'processIds',
	])
	if (data['kind'] !== 'zerops-runtime-allocation') throw new Error('zerops: invalid allocation receipt kind')
	const request = parseZeropsRuntimeAllocationRequest(data['request'])
	const trustedServiceId = placementIdentifier(data['trustedServiceId']), postgresServiceId = placementIdentifier(data['postgresServiceId'])
	const generatedServiceId = placementIdentifier(data['generatedServiceId'])
	if (
		new Set([trustedServiceId, postgresServiceId, generatedServiceId, request.proxyServiceId, request.iamServiceId]).size !== 5
		|| request.executionServices.some((service) => service.serviceId === generatedServiceId)
	) throw new Error('zerops: allocation service identities must be distinct')
	const processes = data['processIds']
	if (!Array.isArray(processes) || processes.length < 4 || processes.length > 100) throw new Error('zerops: allocation process evidence is missing')
	const processIds = processes.map((id: unknown) => placementIdentifier(id))
	if (new Set(processIds).size !== processIds.length) throw new Error('zerops: duplicate allocation process evidence')
	const dataOrigin = nativeRuntimeOrigin(data['dataOrigin']), generatedOrigin = nativeRuntimeOrigin(data['generatedOrigin'])
	if (dataOrigin === generatedOrigin) throw new Error('zerops: allocation origins must be distinct')
	return {
		kind: 'zerops-runtime-allocation',
		request,
		trustedServiceId,
		postgresServiceId,
		generatedServiceId,
		trustedEmptyVersionId: placementIdentifier(data['trustedEmptyVersionId']),
		bootstrapVersionId: placementIdentifier(data['bootstrapVersionId']),
		dataOrigin,
		generatedOrigin,
		processIds,
	}
}

export function finalizeZeropsRuntimePlacement(raw: ZeropsRuntimeAllocationReceipt, source: {
	readonly commitSha: string
	readonly sourceDescriptorSha256: string
}): ZeropsRuntimePlacementBinding {
	const allocation = parseZeropsRuntimeAllocationReceipt(raw), request = allocation.request
	return parseZeropsRuntimePlacementBinding({
		appId: request.appId,
		env: request.env,
		repository: request.repository,
		commitSha: source.commitSha,
		sourceDescriptorSha256: source.sourceDescriptorSha256,
		runtimeRoles: zeropsRuntimeRolesFromAllocation(allocation),
		trustedProjectId: request.trustedProjectId,
		executionProjectId: request.executionProjectId,
		proxyServiceId: request.proxyServiceId,
		iamServiceId: request.iamServiceId,
		maxTrustedServices: request.maxTrustedServices,
		maxExecutionServices: request.maxExecutionServices,
		executionServices: request.executionServices,
		allocation,
	})
}

export function zeropsRuntimeRolesFromAllocation(raw: ZeropsRuntimeAllocationReceipt): ZeropsRuntimeRoles {
	const receipt = parseZeropsRuntimeAllocationReceipt(raw)
	return parseZeropsRuntimeRoles({
		...receipt.request.roles,
		dataOrigin: receipt.dataOrigin,
		generatedOrigin: receipt.generatedOrigin,
		allocationSha256: zeropsRuntimeAllocationSha256(receipt),
	})
}

export function nativeRuntimeOrigin(value: unknown): string {
	if (typeof value !== 'string') throw new Error('zerops: invalid native runtime origin')
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error('zerops: invalid native runtime origin')
	}
	if (
		url.protocol !== 'https:' || url.origin !== value || url.username || url.password || url.port
		|| !/^[a-z0-9-]+\.[a-z0-9-]+\.zerops\.app$/.test(url.hostname)
	) throw new Error('zerops: invalid native runtime origin')
	return value
}

export function parseZeropsRuntimeRoles(value: unknown): ZeropsRuntimeRoles {
	const data = placementObject(value, [
		'trusted',
		'generated',
		'postgres',
		'revisionId',
		'trustedProjectReference',
		'executionProjectReference',
		'dataOrigin',
		'generatedOrigin',
		'allocationSha256',
	])
	const hosts = ['trusted', 'generated', 'postgres'].map((key) => {
		const host = data[key]
		if (typeof host !== 'string' || !/^[a-z0-9]{1,25}$/.test(host) || ['proxy', 'iam', 'postgres', 'source', 'control'].includes(host)) {
			throw new Error('zerops: invalid runtime role hostname')
		}
		return host
	})
	if (new Set(hosts).size !== 3) throw new Error('zerops: runtime role hostnames must be distinct')
	const trustedProjectReference = placementIdentifier(data['trustedProjectReference'])
	const executionProjectReference = placementIdentifier(data['executionProjectReference'])
	if (trustedProjectReference === executionProjectReference) throw new Error('zerops: project references must be distinct')
	const trusted = hosts[0], generated = hosts[1], postgres = hosts[2]
	if (trusted === undefined || generated === undefined || postgres === undefined) throw new Error('zerops: missing runtime role')
	const dataOrigin = nativeRuntimeOrigin(data['dataOrigin']), generatedOrigin = nativeRuntimeOrigin(data['generatedOrigin'])
	if (dataOrigin === generatedOrigin) throw new Error('zerops: runtime origins must be distinct')
	return Object.freeze({
		trusted,
		generated,
		postgres,
		revisionId: placementIdentifier(data['revisionId']),
		trustedProjectReference,
		executionProjectReference,
		dataOrigin,
		generatedOrigin,
		allocationSha256: placementDigest(data['allocationSha256']),
	})
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('zerops: invalid runtime service configuration')
	return Object.fromEntries(Object.entries(value))
}

function assertNoServiceReferences(value: unknown): void {
	if (typeof value === 'string') {
		if (serviceReferenceHosts(value).length > 0 || /\$\{/.test(value)) {
			throw new Error('zerops: generated runtime may not reference private services or variables')
		}
	} else if (Array.isArray(value)) {
		for (const entry of value) assertNoServiceReferences(entry)
	} else if (typeof value === 'object' && value !== null) {
		for (const [key, entry] of Object.entries(value)) {
			assertNoServiceReferences(key)
			assertNoServiceReferences(entry)
		}
	}
}

function assertGeneratedConfiguration(value: unknown, roles: ZeropsRuntimeRoles): void {
	if (Array.isArray(value)) {
		for (const entry of value) assertGeneratedConfiguration(entry, roles)
		return
	}
	if (typeof value !== 'object' || value === null) return
	for (const [key, entry] of Object.entries(value)) {
		if (['envSecrets', 'dotEnvSecrets', 'mount', 'buildFromGit', 'nginxConfig', 'accessToken', 'adminKey', 'privateKeyPem'].includes(key)) {
			throw new Error('zerops: generated runtime contains a forbidden capability')
		}
		if (key === 'envVariables') {
			const env = record(entry)
			if (Object.keys(env).length !== 1 || env['FABRIKA_DATA_URL'] !== `${roles.dataOrigin}/data`) {
				throw new Error('zerops: generated runtime may declare only its DATA transport URL')
			}
		} else assertGeneratedConfiguration(entry, roles)
	}
	assertNoServiceReferences(value)
}

export function assertZeropsRuntimeRoleServices(
	services: readonly unknown[],
	roles: Pick<ZeropsRuntimeRoles, 'trusted' | 'generated' | 'postgres'>,
	appId: string,
): void {
	const prefix = zeropsSharedServicePrefix(appId)
	if (![roles.trusted, roles.generated, roles.postgres].every((host) => host.startsWith(prefix) && host.length > prefix.length)) {
		throw new Error('zerops: runtime role services must belong to this app')
	}
	if (services.length !== 3) throw new Error('zerops: runtime placement requires exactly trusted, generated and PostgreSQL services')
	const entries = services.map(record)
	const find = (hostname: string): Record<string, unknown> => {
		const matches = entries.filter((service) => service['hostname'] === hostname)
		if (matches.length !== 1) throw new Error('zerops: runtime role does not identify exactly one service')
		const match = matches[0]
		if (match === undefined) throw new Error('zerops: missing runtime role service')
		return match
	}
	const trusted = find(roles.trusted), generated = find(roles.generated), postgres = find(roles.postgres)
	if (
		trusted['type'] !== 'alpine/bun@1.3' || !['alpine/bun@1.3', 'alpine/nodejs@22', 'alpine/nodejs@24'].includes(String(generated['type']))
		|| postgres['type'] !== 'postgresql:single@18' || postgres['profile'] !== 'oltp-hobby'
	) {
		throw new Error('zerops: runtime role service type is not an approved native runtime')
	}
	for (const entry of entries) {
		if (
			Object.keys(entry).some((key) =>
				![
					'hostname',
					'type',
					'enableSubdomainAccess',
					'priority',
					'minContainers',
					'maxContainers',
					'profile',
					'verticalAutoscaling',
					'envIsolation',
					'override',
				].includes(key)
			)
		) {
			throw new Error('zerops: runtime role service contains an unsupported native field')
		}
		if (
			entry['enableSubdomainAccess'] !== false || entry['buildFromGit'] !== undefined || entry['startWithoutCode'] === true
			|| entry['zeropsYaml'] !== undefined || entry['envSecrets'] !== undefined || entry['dotEnvSecrets'] !== undefined
		) throw new Error('zerops: role services may not configure public ingress or automatic deployment')
	}
	assertNoServiceReferences(generated)
}

export function assertZeropsRuntimeRoleManifest(manifest: FabrikaManifest, roles: ZeropsRuntimeRoles): void {
	assertZeropsRuntimeRoleServices(manifest.target.importDocument.services, roles, manifest.app.id)
	if (
		manifest.target.importDocument.project !== undefined || manifest.target.namespaceResources !== undefined
		|| manifest.target.deployService !== roles.generated || manifest.target.zeropsSetup !== roles.generated
	) {
		throw new Error('zerops: runtime roles require separate operator-selected projects and exact deploy setup')
	}
	const proxy = manifest.target.proxy
	if (
		proxy?.upstream !== `${roles.trusted}:8080`
		|| JSON.stringify(proxy.gates.rules)
			!== JSON.stringify([{ path: '/data', kind: 'public' }, { path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }])
	) {
		throw new Error('zerops: runtime placement requires the canonical trusted proxy gates')
	}
	const descriptor = parseZeropsDescriptor(manifest.target.sourceDescriptor.contents)
	const setups = descriptor.document['zerops']
	if (!Array.isArray(setups) || setups.length !== 2) throw new Error('zerops: runtime placement requires exactly two runtime setups')
	for (const name of [roles.trusted, roles.generated]) {
		const setup = setups.map(record).find((entry) => entry['setup'] === name)
		if (setup === undefined) throw new Error('zerops: missing runtime role setup')
		const build = record(setup['build'])
		const run = record(setup['run'])
		const service = manifest.target.importDocument.services.find((entry) => entry['hostname'] === name)
		const type = service?.['type']
		const base = typeof type === 'string' ? type : ''
		if (run['base'] !== base || JSON.stringify(build['base']) !== JSON.stringify([base])) {
			throw new Error('zerops: role setup must use the approved native Bun or Node runtime')
		}
		if (JSON.stringify(run['ports']) !== JSON.stringify([{ port: 8080, httpSupport: true }])) {
			throw new Error('zerops: role runtime must expose only the approved HTTP port')
		}
		if (name === roles.generated) {
			const env = placementObject(run['envVariables'], ['FABRIKA_DATA_URL'])
			if (env['FABRIKA_DATA_URL'] !== `${roles.dataOrigin}/data`) throw new Error('zerops: generated runtime requires the exact DATA endpoint')
			assertGeneratedConfiguration(setup, roles)
		} else {
			const env = record(run['envVariables'])
			if (Object.keys(env).length !== 1 || env['FABRIKA_GENERATED_URL'] !== roles.generatedOrigin) {
				throw new Error('zerops: trusted runtime must use only the pinned generated endpoint; credentials are private runtime configuration')
			}
		}
	}
}

function placementFields(value: unknown, identityField: 'commitSha' | 'sourceIdentity'): Record<string, unknown> {
	const data = placementObject(value, [
		'appId',
		'env',
		'repository',
		identityField,
		'sourceDescriptorSha256',
		'runtimeRoles',
		'trustedProjectId',
		'executionProjectId',
		'proxyServiceId',
		'iamServiceId',
		'maxTrustedServices',
		'maxExecutionServices',
		'executionServices',
		'allocation',
	])
	return data
}

export function parseZeropsRuntimePlacementBinding(value: unknown): ZeropsRuntimePlacementBinding {
	const data = placementFields(value, 'commitSha')
	const source = parseZeropsRuntimeRoleSourceIdentity({ kind: 'published', commitSha: data['commitSha'] })
	if (source.kind !== 'published') throw new Error('zerops: invalid published placement')
	return { ...placementBase(data), commitSha: source.commitSha }
}

export function parseZeropsRuntimePreviewPlacementBinding(value: unknown): ZeropsRuntimePreviewPlacementBinding {
	const data = placementFields(value, 'sourceIdentity')
	const sourceIdentity = parseZeropsRuntimeRoleSourceIdentity(data['sourceIdentity']), base = placementBase(data)
	if (sourceIdentity.kind !== 'preview' || sourceIdentity.revisionId !== base.runtimeRoles.revisionId) {
		throw new Error('zerops: invalid preview placement')
	}
	return { ...base, sourceIdentity }
}

export function parseZeropsRuntimeRolePlacementBinding(value: unknown): ZeropsRuntimeRolePlacementBinding {
	return typeof value === 'object' && value !== null && 'sourceIdentity' in value
		? parseZeropsRuntimePreviewPlacementBinding(value)
		: parseZeropsRuntimePlacementBinding(value)
}

function placementBase(data: Record<string, unknown>): Omit<ZeropsRuntimePlacementBinding, 'commitSha'> {
	const repository = parseSourceRepository(data['repository'], 'runtime placement repository')
	const sourceDescriptorSha256 = data['sourceDescriptorSha256']
	if (typeof sourceDescriptorSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sourceDescriptorSha256)) {
		throw new Error('zerops: placement requires the approved descriptor digest')
	}
	const trustedProjectId = placementIdentifier(data['trustedProjectId']), executionProjectId = placementIdentifier(data['executionProjectId'])
	if (trustedProjectId === executionProjectId) throw new Error('zerops: trusted and execution projects must be different')
	const proxyServiceId = placementIdentifier(data['proxyServiceId']), iamServiceId = placementIdentifier(data['iamServiceId'])
	if (proxyServiceId === iamServiceId) throw new Error('zerops: proxy and IAM services must be distinct')
	const executionServices = executionOwnership(data['executionServices'])
	return {
		appId: placementIdentifier(data['appId']),
		env: placementIdentifier(data['env']),
		repository,
		sourceDescriptorSha256,
		runtimeRoles: parseZeropsRuntimeRoles(data['runtimeRoles']),
		trustedProjectId,
		executionProjectId,
		proxyServiceId,
		iamServiceId,
		maxTrustedServices: placementBudget(data['maxTrustedServices']),
		maxExecutionServices: placementBudget(data['maxExecutionServices']),
		executionServices,
		allocation: parseZeropsRuntimeAllocationReceipt(data['allocation']),
	}
}

export function planZeropsRuntimePlacement(manifest: FabrikaManifest, rawBinding: ZeropsRuntimePlacementBinding): ZeropsRuntimePlacementPlan
export function planZeropsRuntimePlacement(
	manifest: FabrikaManifest,
	rawBinding: ZeropsRuntimePreviewPlacementBinding,
): ZeropsRuntimePreviewPlacementPlan
export function planZeropsRuntimePlacement(manifest: FabrikaManifest, rawBinding: ZeropsRuntimeRolePlacementBinding): ZeropsRuntimeRolePlacementPlan
export function planZeropsRuntimePlacement(manifest: FabrikaManifest, rawBinding: ZeropsRuntimeRolePlacementBinding): ZeropsRuntimeRolePlacementPlan {
	const binding = parseZeropsRuntimeRolePlacementBinding(rawBinding)
	const roles = manifest.target.runtimeRoles
	if (
		roles === undefined || manifest.app.id !== binding.appId || manifest.app.env !== binding.env
		|| manifest.target.sourceDescriptor.sha256 !== binding.sourceDescriptorSha256
		|| JSON.stringify(roles) !== JSON.stringify(binding.runtimeRoles)
	) throw new Error('zerops: runtime placement does not match the private operator binding')
	const allocation = binding.allocation, authorized = allocation.request
	if (
		JSON.stringify(roles) !== JSON.stringify(zeropsRuntimeRolesFromAllocation(allocation))
		|| binding.appId !== authorized.appId || binding.env !== authorized.env
		|| JSON.stringify(binding.repository) !== JSON.stringify(authorized.repository)
		|| binding.trustedProjectId !== authorized.trustedProjectId || binding.executionProjectId !== authorized.executionProjectId
		|| binding.proxyServiceId !== authorized.proxyServiceId || binding.iamServiceId !== authorized.iamServiceId
		|| binding.maxTrustedServices !== authorized.maxTrustedServices || binding.maxExecutionServices !== authorized.maxExecutionServices
		|| JSON.stringify(binding.executionServices) !== JSON.stringify(authorized.executionServices)
		|| JSON.stringify(manifest.target.importDocument) !== JSON.stringify(authorized.document)
	) {
		throw new Error('zerops: final placement does not match the authorized allocation receipt')
	}
	assertZeropsRuntimeRoleManifest(manifest, roles)
	const document = (hosts: readonly string[]): FabrikaImportDocument => {
		const result = { services: manifest.target.importDocument.services.filter((service) => hosts.includes(String(service['hostname']))) }
		assertZeropsInvariants(result)
		return result
	}
	const trusted = document([roles.trusted, roles.postgres]), execution = document([roles.generated])
	const generatedType = execution.services[0]?.['type']
	if (generatedType !== 'alpine/bun@1.3' && generatedType !== 'alpine/nodejs@22' && generatedType !== 'alpine/nodejs@24') {
		throw new Error('zerops: invalid generated runtime type')
	}
	const recipient: ZeropsRuntimeRecipient = { role: 'trusted', projectId: binding.trustedProjectId, hostname: roles.trusted }
	return {
		appId: binding.appId,
		env: binding.env,
		repository: binding.repository,
		...('commitSha' in binding
			? { commitSha: binding.commitSha, sourceIdentity: { kind: 'published', commitSha: binding.commitSha } }
			: { sourceIdentity: binding.sourceIdentity }),
		sourceDescriptorSha256: binding.sourceDescriptorSha256,
		runtimeRoles: roles,
		allocation,
		sourceDescriptor: { ...manifest.target.sourceDescriptor },
		trusted: { projectId: binding.trustedProjectId, document: trusted, yaml: renderYaml(trusted) },
		execution: { projectId: binding.executionProjectId, document: execution, yaml: renderYaml(execution) },
		services: {
			trusted: { projectId: binding.trustedProjectId, hostname: roles.trusted, type: 'alpine/bun@1.3', envIsolation: 'service', httpPort: 8080 },
			generated: { projectId: binding.executionProjectId, hostname: roles.generated, type: generatedType, envIsolation: 'service', httpPort: 8080 },
			postgres: { projectId: binding.trustedProjectId, hostname: roles.postgres, type: 'postgresql:single@18', envIsolation: 'service' },
		},
		transport: {
			dataUrl: `${roles.dataOrigin}/data`,
			generatedUrl: roles.generatedOrigin,
			dataMethod: 'POST',
			dataPath: '/data',
			authorization: 'invocation-capability',
			generatedProtocol: 'generated-runtime-http',
		},
		credentialRecipients: {
			database: recipient,
			dataRegistration: recipient,
			iam: [recipient, { role: 'proxy', projectId: binding.trustedProjectId, serviceId: binding.proxyServiceId }],
			generated: [],
		},
	}
}
