import { createHash } from 'node:crypto'
import { compileImport, renderYaml } from '../compile'
import { compileFabrikaManifest, parseImportDocument } from '../manifest'
import type { ZeropsArtifactSourceDescriptor } from '../manifest'
import { finalizeZeropsRuntimePlacement, zeropsRuntimeRolesFromAllocation } from '../runtime-placement'
import type { ZeropsRuntimeAllocationReceipt, ZeropsRuntimeAllocationRequest } from '../runtime-placement'
import type { ZeropsAppConfig, ZeropsServiceSpec } from '../types'

const selectors = {
	trusted: 'demotrustedr1',
	generated: 'demogeneratedr1',
	postgres: 'demopostgresr1',
	revisionId: 'revision1',
	trustedProjectReference: 'demo-trusted',
	executionProjectReference: 'demo-execution',
}
export const services: ZeropsServiceSpec[] = [
	{ hostname: selectors.trusted, type: 'alpine/bun@1.3', enableSubdomainAccess: false },
	{ hostname: selectors.generated, type: 'alpine/bun@1.3', enableSubdomainAccess: false },
	{ hostname: selectors.postgres, type: 'postgresql:single@18', profile: 'oltp-hobby', enableSubdomainAccess: false },
]
export const allocationRequest: ZeropsRuntimeAllocationRequest = {
	allocationId: 'allocation1',
	appId: 'demo',
	env: 'preview',
	repository: { owner: 'example', name: 'demo' },
	roles: selectors,
	trustedProjectId: 'trusted-project',
	executionProjectId: 'execution-project',
	proxyServiceId: 'proxy-service',
	iamServiceId: 'iam-service',
	maxTrustedServices: 10,
	maxExecutionServices: 4,
	executionServices: [],
	document: parseImportDocument(compileImport({ target: { platform: 'zerops', services: () => services }, ctx: { env: 'preview' } })),
}
export const allocation: ZeropsRuntimeAllocationReceipt = {
	kind: 'zerops-runtime-allocation',
	request: allocationRequest,
	trustedServiceId: `${selectors.trusted}-id`,
	postgresServiceId: `${selectors.postgres}-id`,
	generatedServiceId: `${selectors.generated}-id`,
	trustedEmptyVersionId: 'empty-trusted',
	bootstrapVersionId: 'bootstrap-version',
	dataOrigin: 'https://proxy-abcd-8080.prg1.zerops.app',
	generatedOrigin: 'https://demo-abcd-8080.prg1.zerops.app',
	processIds: ['import-trusted', 'import-postgres', 'import-generated', 'bootstrap-process'],
}
export const roles = zeropsRuntimeRolesFromAllocation(allocation)
export const config: ZeropsAppConfig = {
	id: 'demo',
	pipeline: { secrets: ['APP_TOKEN'], vars: ['APP_COLOR'] },
	target: {
		platform: 'zerops',
		runtimeRoles: roles,
		services: () => services,
		deployService: roles.generated,
		zeropsSetup: roles.generated,
		proxy: {
			upstream: `${roles.trusted}:8080`,
			gates: { rules: [{ path: '/data', kind: 'public' }, { path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
		},
	},
}
export const setups = [
	{
		setup: roles.trusted,
		build: { base: ['alpine/bun@1.3'], buildCommands: ['bun build trusted.ts'], deployFiles: ['trusted.ts'] },
		run: {
			base: 'alpine/bun@1.3',
			start: 'bun trusted.ts',
			ports: [{ port: 8080, httpSupport: true }],
			envVariables: { FABRIKA_GENERATED_URL: roles.generatedOrigin },
		},
	},
	{
		setup: roles.generated,
		build: { base: ['alpine/bun@1.3'], buildCommands: ['bun build generated.ts'], deployFiles: ['generated.ts'] },
		run: {
			base: 'alpine/bun@1.3',
			start: 'bun generated.ts',
			ports: [{ port: 8080, httpSupport: true }],
			envVariables: { FABRIKA_DATA_URL: `${roles.dataOrigin}/data` },
		},
	},
]
const descriptorContents = renderYaml({ zerops: setups })
export const descriptor: ZeropsArtifactSourceDescriptor = {
	path: 'zerops.yaml',
	contents: descriptorContents,
	sha256: createHash('sha256').update(descriptorContents).digest('hex'),
}
export const binding = finalizeZeropsRuntimePlacement(allocation, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
export const manifest = compileFabrikaManifest(config, 'preview', descriptor, binding)
