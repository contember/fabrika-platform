import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { trustedRuntimeFiles } from '../../builder-hosted-spike/src/templates/trusted-runtime'
import type { DataDefinition } from '../../data-contract/src/index'
import { trustedBootstrapCatalog } from '../docker/trusted-bootstrap-catalog'
import { hash } from '../src/schemas'

const id = '00000000-0000-4000-8000-000000000001'
const definition: DataDefinition = {
	formatVersion: 1,
	schemaRevisionId: id,
	kernelVersion: 1,
	entities: [],
	relations: [],
	actions: [],
	workflows: [],
}
const files = trustedRuntimeFiles({
	mode: 'full',
	binding: {
		projectId: id,
		appId: 'catalog',
		environment: 'preview',
		datasetId: id,
		revisionId: id,
		generation: 'a'.repeat(64),
		executionFence: 1,
		constraintsDigest: 'b'.repeat(64),
	},
	definition,
	operatorPolicy: { owner: 'actor', scopes: null, entityAccess: [] },
	routes: [],
	issuer: 'https://iam.invalid',
	audience: 'catalog',
	allowedOrigins: ['https://app.invalid'],
	dataEndpoint: 'https://app.invalid/data',
	generatedOrigin: 'https://generated.invalid',
	privateCandidateHost: null,
	candidatePlacement: null,
	dataIamRegistrationId: 'catalog',
	integrationPlans: [],
}, 'cloudflare')
const temporary = await mkdtemp(join(tmpdir(), 'fabrika-worker-catalog-'))
const destination = new URL('../docker/dist/catalog/', import.meta.url).pathname
await mkdir(destination, { recursive: true })
try {
	for (const file of files) await writeFile(join(temporary, file.path.split('/').at(-1) ?? ''), file.content)
	await writeFile(join(temporary, 'trusted-bootstrap.ts'), trustedBootstrapCatalog)
	const digests: { role: string; digest: string }[] = []
	for (const role of ['trusted', 'generated', 'proxy', 'bootstrap']) {
		const entry = role === 'proxy' || role === 'bootstrap'
			? new URL(`../../provider-cloudflare/src/${role === 'proxy' ? 'proxy-worker' : 'runtime-rollout-native-bootstrap'}.ts`, import.meta.url).pathname
			: join(temporary, role === 'trusted' ? 'trusted-bootstrap.ts' : `${role}-entry.ts`)
		const result = await Bun.build({
			entrypoints: [entry],
			target: 'browser',
			external: ['cloudflare:workers'],
			plugins: [{
				name: 'fixed-catalog-imports',
				setup(build) {
					build.onResolve({ filter: /^\.\/config$/ }, () => ({ path: './config', external: true }))
					build.onResolve({ filter: /^\.\.\/\.\.\/src\/server$/ }, () => ({ path: './application', external: true }))
					build.onResolve({ filter: /^@fabrika\// }, ({ path, importer }) => {
						return {
							path: Bun.resolveSync(
								path,
								importer.startsWith(temporary) ? new URL('../../builder-hosted-spike/', import.meta.url).pathname : dirname(importer),
							),
						}
					})
				},
			}],
		})
		if (!result.success || result.outputs.length !== 1) {
			throw new Error(`Catalog ${role} compilation failed: ${result.logs.map(log => log.message).join('\n')}`)
		}
		const output = result.outputs[0]
		if (!output) throw new Error('Catalog output missing')
		const source = (await output.text()).replaceAll(temporary, '/fabrika/operator-catalog')
		if (/from ["'](?:node:|bun:)|require\(["'](?:node:|bun:)|oblaka-iac/.test(source)) throw new Error('Catalog contains host-only dependencies')
		await writeFile(join(destination, `${role}.js`), source)
		digests.push({ role, digest: await hash(source) })
	}
	await writeFile(join(destination, 'catalog.sha256'), `${await hash(JSON.stringify(digests))}\n`)
	console.info('Worker catalog', await readFile(join(destination, 'catalog.sha256'), 'utf8'))
} finally {
	await rm(temporary, { recursive: true, force: true })
}
