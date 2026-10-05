import type { AppGates, AppSchema } from '@fabrika/auth'
import { defineApp } from '../../../provider-zerops/src/authoring'
import type { ZeropsAuthoredAppConfig } from '../../../provider-zerops/src/authoring'
import { renderYaml } from '../../../provider-zerops/src/compile'
import { zeropsSharedServiceHostname } from '../../../provider-zerops/src/service-names'
import type { ZeropsServiceSpec, ZeropsYamlSpec } from '../../../provider-zerops/src/types'
import type { CloudflareProviderBinding, RepositoryFile, ZeropsProviderBinding } from './contracts'

export const applicationGates: AppGates = { rules: [{ path: '/healthz', kind: 'public' }, { path: '/*', kind: 'human' }] }
export const applicationSchema: AppSchema = {
	scopes: [{ type: 'organization', label: 'Organization' }],
	actions: [{ action: 'requests.list' }, { action: 'requests.create' }],
	roles: { member: { name: 'Member', permissions: ['requests.list', 'requests.create'] } },
}

const dataFile = (path: string, name: string, value: AppGates | AppSchema): RepositoryFile => ({
	path,
	content: `import type { ${name === 'gates' ? 'AppGates' : 'AppSchema'} } from '@fabrika/auth-core'\nexport const ${name}: ${
		name === 'gates' ? 'AppGates' : 'AppSchema'
	} = ${JSON.stringify(value, null, '\t')}\n`,
})

export const vocabularyFiles = (): RepositoryFile[] => [
	dataFile('.fabrika/gates.ts', 'gates', applicationGates),
	dataFile('.fabrika/schema.ts', 'schema', applicationSchema),
]

export function cloudflareDeclaration(binding: CloudflareProviderBinding): RepositoryFile {
	return {
		path: 'fabrika.config.ts',
		content: `import { createCloudflareProxyWorker, defineApp, D1Database, ServiceReference, Worker } from '@fabrika/provider-cloudflare'
import { gates } from './.fabrika/gates'
import { schema } from './.fabrika/schema'

export default defineApp({
	id: ${JSON.stringify(binding.appId)},
	schema,
	pipeline: { workerDir: '.', build: 'bun .fabrika/build.ts' },
	resources: () => createCloudflareProxyWorker({
		name: ${JSON.stringify(`${binding.appId}-proxy`)},
		appId: ${JSON.stringify(binding.appId)},
		appHost: ${JSON.stringify(binding.publicHost)},
		domain: ${JSON.stringify(binding.publicHost)},
		gates,
		iamUrl: process.env.FABRIKA_IAM_ISSUER ?? '',
		app: new Worker({
			dir: '.', name: ${JSON.stringify(`${binding.appId}-app`)}, main: './dist/server.js',
			compatibility_date: '2026-07-02', workers_dev: false, routes: [],
			bindings: { IAM: new ServiceReference('propustka-worker'), DB: new D1Database({ name: ${
			JSON.stringify(`${binding.appId}-requests`)
		}, migrationsDir: './migrations' }) },
		}),
	}),
})
`,
	}
}

export function zeropsDefinition(binding: ZeropsProviderBinding): ZeropsAuthoredAppConfig {
	const service = zeropsSharedServiceHostname(binding.appId, 'api')
	const database = zeropsSharedServiceHostname(binding.appId, 'db')
	const services: ZeropsServiceSpec[] = [
		{ hostname: database, type: 'postgresql:single@18', profile: 'oltp-hobby', priority: 100 },
		{ hostname: service, type: 'alpine/bun@1.3', priority: 10, enableSubdomainAccess: false, minContainers: 1, maxContainers: 1 },
	]
	return defineApp({
		id: binding.appId,
		schema: applicationSchema,
		target: {
			platform: 'zerops',
			services: () => services,
			deployService: service,
			zeropsSetup: service,
			proxy: { upstream: `${service}:3000`, gates: applicationGates },
		},
	})
}

export function zeropsDeclarationFiles(binding: ZeropsProviderBinding): RepositoryFile[] {
	const config = zeropsDefinition(binding)
	const service = config.target.deployService
	if (service === undefined) throw new Error('Trusted Zerops declaration requires a deploy service')
	const database = zeropsSharedServiceHostname(binding.appId, 'db')
	const descriptor: ZeropsYamlSpec = {
		zerops: [{
			setup: service,
			build: {
				base: ['alpine/bun@1.3'],
				buildCommands: ['bun install --frozen-lockfile', 'bun .fabrika/build.ts'],
				deployFiles: ['dist', 'migrations', '.fabrika/runtime/migrate.ts'],
			},
			deploy: { readinessCheck: { httpGet: { port: 3000, path: '/healthz' }, retryPeriod: '10s', failureTimeout: '180s' } },
			run: {
				base: 'alpine/bun@1.3',
				initCommands: ['bun .fabrika/runtime/migrate.ts'],
				start: 'bun dist/server.js',
				ports: [{ port: 3000, httpSupport: true }],
				healthCheck: {
					httpGet: { port: 3000, path: '/healthz' },
					execPeriod: '10s',
					disconnectTimeout: '30s',
					recoveryTimeout: '10s',
					failureTimeout: '120s',
				},
				envVariables: { FABRIKA_DATABASE_URL: `\${${database}_connectionTlsString}/\${${database}_dbName}?sslmode=require` },
			},
		}],
	}
	return [
		{ path: 'zerops.yaml', content: renderYaml(descriptor) },
		{
			path: 'fabrika.config.ts',
			content: `import { defineApp } from '@fabrika/provider-zerops'
import { gates } from './.fabrika/gates'
import { schema } from './.fabrika/schema'

export default defineApp({
	id: ${JSON.stringify(binding.appId)}, schema,
	target: {
		platform: 'zerops',
		deployService: ${JSON.stringify(service)}, zeropsSetup: ${JSON.stringify(service)},
		services: () => ${JSON.stringify(config.target.services({ env: binding.env }), null, '\t')},
		proxy: { upstream: ${JSON.stringify(`${service}:3000`)}, gates },
	},
})
`,
		},
	]
}
