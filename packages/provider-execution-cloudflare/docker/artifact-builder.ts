import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { workerBuildDigest, workerBuildModules, type WorkerBuildReceipt, workerBuildRequestSchema } from '../src/artifact-protocol'
import { BASE_BUN_VERSION, hash, parse } from '../src/schemas'

export async function buildWorkerArtifacts(body: Uint8Array, brokerSourceDigest: string): Promise<WorkerBuildReceipt> {
	const request = parse(workerBuildRequestSchema, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
	if (Bun.version !== BASE_BUN_VERSION) throw new Error('Unapproved compiler')
	const directory = '/worker-build'
	await mkdir(`${directory}/src`, { recursive: true, mode: 0o700 })
	for (const file of request.checkInput.files.filter(file => ['src/app.ts', 'src/server.ts'].includes(file.path))) {
		await writeFile(`${directory}/${file.path}`, file.content, { flag: 'wx', mode: 0o400 })
	}
	const configuration = Object.entries(request.configuration).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)}\n`).join('')
		+ `export const nativeProbeConfiguration = ${JSON.stringify({ ...request.probe, operationId: request.reference })}\n`
	await writeFile(`${directory}/config.js`, configuration, { flag: 'wx', mode: 0o400 })
	const modules: WorkerBuildReceipt['modules'] = []
	for (const role of workerBuildModules) {
		await writeFile(`${directory}/${role}.js`, await readFile(`/broker/catalog/${role}.js`), { flag: 'wx', mode: 0o400 })
		const result = await Bun.build({
			entrypoints: [`${directory}/${role}.js`],
			target: 'browser',
			external: ['cloudflare:workers'],
			plugins: [{
				name: 'fixed-worker-imports',
				setup(build) {
					build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
						if (importer === '' && path === `${directory}/${role}.js`) return undefined
						if (role === 'generated' && importer === `${directory}/generated.js` && path === '../../src/server') {
							return { path: `${directory}/src/server.ts` }
						}
						if (path === 'cloudflare:workers' && importer === `${directory}/trusted.js`) return { path, external: true }
						if (path === 'cloudflare:workers' && importer === `${directory}/bootstrap.js`) return { path, external: true }
						const generated = role === 'generated'
						const allowed = importer === `${directory}/${role}.js`
							? path === './config'
							: generated && importer === `${directory}/src/server.ts` && (path === './app' || path === './app.ts')
						if (!allowed) throw new Error('Worker import is outside the fixed catalog')
						return undefined
					})
				},
			}],
		})
		if (!result.success || result.outputs.length !== 1) throw new Error('Worker compilation refused')
		const output = result.outputs[0]
		if (!output) throw new Error('Worker output missing')
		const source = await output.text()
		if (new TextEncoder().encode(source).byteLength > 10_000_000) throw new Error('Worker output exceeds limit')
		modules.push({ role, source, digest: await hash(source) })
	}
	await chmod(directory, 0o500)
	return {
		reference: request.reference,
		requestDigest: await workerBuildDigest(request),
		brokerSourceDigest,
		catalogDigest: (await readFile('/broker/catalog/catalog.sha256', 'utf8')).trim(),
		bunVersion: BASE_BUN_VERSION,
		modules,
	}
}
