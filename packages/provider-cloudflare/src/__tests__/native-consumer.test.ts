import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

test('installation and native declaration consumer compile without Cloudflare ambient globals', async () => {
	for (const project of ['../../../installation-cloudflare/tsconfig.json', './native-consumer/tsconfig.json']) {
		const process = Bun.spawn([
			'bun',
			fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
			'--noEmit',
			'--project',
			fileURLToPath(new URL(project, import.meta.url)),
		], {
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
		expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: '', stderr: '' })
	}
}, 60_000)

test('strict native exports have no Node, Bun, coordinator or Oblaka dependency in their type graph', async () => {
	for (const project of ['./native-strict/tsconfig.json', './native-strict/tsconfig.worker.json']) {
		const process = Bun.spawn([
			'bun',
			fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
			'--noEmit',
			'--listFiles',
			'--project',
			fileURLToPath(new URL(project, import.meta.url)),
		], { stdout: 'pipe', stderr: 'pipe' })
		const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
		if (code !== 0) throw new Error(`${stdout}${stderr}`)
		expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
		const files = stdout.trim().split('\n')
		expect(files.filter(file =>
			/\/(?:@types\/(?:node|bun)|bun-types[^/]*|oblaka-iac)\//.test(file)
			|| /\/provider-cloudflare\/src\/(?:runtime-rollout|plan|authoring)\.ts$/.test(file)
		)).toEqual([])
	}
}, 60_000)
