import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
	beginRequest,
	binding,
	brokerCommand,
	type BrokerReceipt,
	type BrokerRequest,
	checkSchema,
	hash,
	parse,
	parseJson,
	sourceChunks,
	strictText,
	swarmVmConfigSchema,
	validateReceipt,
} from '../src/broker-protocol'
import { approvedRecipe, checkInput, providerConfig, witnessImage } from './fixtures'

async function command(args: string[], acceptFailure = false) {
	const executable = args[0]
	if (!executable) throw new Error('Missing executable')
	const child = spawn(executable, args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
	const output: Uint8Array[] = []
	const errors: Uint8Array[] = []
	child.stdout.on('data', (chunk: Buffer) => output.push(new Uint8Array(chunk)))
	child.stderr.on('data', (chunk: Buffer) => errors.push(new Uint8Array(chunk)))
	const code = await new Promise<number>((resolve, reject) => {
		child.once('error', reject)
		child.once('close', (code) => resolve(code ?? 255))
	})
	const stdout = Buffer.concat(output).toString('utf8')
	if (code !== 0 && !acceptFailure) throw new Error(`Local fixture command failed (${code}): ${Buffer.concat(errors).toString('utf8').slice(0, 2000)}`)
	return { code, stdout }
}
const docker = (...args: string[]) => command(['/usr/bin/docker', ...args])
const id = crypto.randomUUID()
const volume = `fabrika-swarmvm-witness-${id}`
const holder = `fabrika-swarmvm-witness-holder-${id}`
const image = `fabrika-swarmvm-broker-witness:${id}`
const context = join(import.meta.dir, '.work', id)
const nested: string[] = []
try {
	await docker('image', 'inspect', witnessImage)
	await mkdir(context, { recursive: true })
	await command([process.execPath, 'build', '--compile', join(import.meta.dir, 'main.ts'), '--outfile', join(context, 'swarmvm-broker')])
	await copyFile('/usr/bin/docker', join(context, 'docker'))
	await copyFile(join(import.meta.dir, 'Dockerfile.witness'), join(context, 'Dockerfile'))
	await docker(
		'volume',
		'create',
		'--driver',
		'local',
		'--opt',
		'type=tmpfs',
		'--opt',
		'device=tmpfs',
		'--opt',
		'o=size=16m,uid=2023,gid=2023,mode=0700',
		volume,
	)
	await docker(
		'run',
		'--detach',
		'--name',
		holder,
		'--network=none',
		'--read-only',
		'--pull=never',
		'--user=2023:2023',
		'--mount',
		`type=volume,src=${volume},dst=/work`,
		'--entrypoint',
		'/bin/sleep',
		witnessImage,
		'600',
	)
	const inspect = await docker('volume', 'inspect', volume)
	const volumes = parse(z.array(z.object({ Mountpoint: z.string() })).length(1), parseJson(inspect.stdout))
	const mountpoint = volumes[0]?.Mountpoint
	if (!mountpoint) throw new Error('Missing volume mountpoint')
	await writeFile(
		join(context, 'config.json'),
		JSON.stringify({
			workRoot: '/work',
			hostWorkRoot: mountpoint,
			dockerHost: 'unix:///var/run/docker.sock',
			recipe: approvedRecipe,
			recipeDigest: providerConfig.recipeDigest,
		}),
	)
	await docker('build', '--network=none', '--pull=false', '-t', image, context)
	const config = parse(swarmVmConfigSchema, { ...providerConfig, brokerSha256: hash(await readFile(join(context, 'swarmvm-broker'))) })
	const gid = (await stat('/var/run/docker.sock')).gid
	await command([
		'/usr/bin/docker',
		'run',
		'--rm',
		'--network=none',
		'--read-only',
		'--user=2023:2023',
		'--group-add',
		String(gid),
		'--mount',
		'type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock',
		'--entrypoint',
		'/usr/bin/docker',
		image,
		'--host',
		'unix:///var/run/docker.sock',
		'image',
		'inspect',
		witnessImage,
	])
	const call = async (request: BrokerRequest, environment: string[] = []): Promise<{ code: number; value: unknown }> => {
		const encoded = brokerCommand(config.brokerPath, request)[1]
		if (!encoded) throw new Error('Missing protocol argument')
		const result = await command([
			'/usr/bin/docker',
			'run',
			'--rm',
			'--network=none',
			'--read-only',
			'--user=2023:2023',
			'--group-add',
			String(gid),
			'--mount',
			`type=volume,src=${volume},dst=/work`,
			'--mount',
			'type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock',
			...environment,
			image,
			encoded,
		], true)
		return { code: result.code, value: parseJson(result.stdout.trim()) }
	}
	const checked = async (request: BrokerRequest): Promise<BrokerReceipt> => {
		const result = await call(request)
		if (result.code !== 0) throw new Error(`Broker refused ${request.action}: ${JSON.stringify(result.value)}`)
		return validateReceipt(result.value, request, config)
	}
	const input = parse(checkSchema, checkInput())
	const securityTest = `
import { test, expect } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
test('offline boundary', async () => {
  expect(process.getuid()).toBe(2023)
  expect(process.getgid()).toBe(2023)
  expect(existsSync('/var/run/docker.sock')).toBe(false)
  expect(existsSync('/etc/fabrika/swarmvm-broker.json')).toBe(false)
  expect(existsSync('/work')).toBe(false)
  expect(Object.keys(process.env).some(key => /TOKEN|SECRET|PASSWORD|OAUTH|JWT|AWS|S3|DATABASE|FABRIKA|IAM/.test(key))).toBe(false)
  expect(readFileSync('/proc/self/status', 'utf8')).toMatch(/NoNewPrivs:\\s+1/)
  expect(readFileSync('/proc/self/status', 'utf8')).toMatch(/CapEff:\\s+0000000000000000/)
  expect(() => Bun.write('/app/escape', 'x')).toThrow()
  let connected = false
  try { await fetch('http://1.1.1.1', { signal: AbortSignal.timeout(100) }); connected = true } catch {}
  expect(connected).toBe(false)
  console.log('untrusted-output-must-not-appear-in-receipt')
})`
	input.files[2] = { path: 'src/app.test.ts', content: securityTest }
	const begin = beginRequest(crypto.randomUUID(), 'a'.repeat(64), input)
	nested.push(`fabrika-swarmvm-${begin.jobId}`)
	await checked(begin)
	await checked(begin)
	for (const fragment of sourceChunks(begin, input)) {
		await checked(fragment)
		await checked(fragment)
	}
	const firstChunk = sourceChunks(begin, input)[0]
	if (firstChunk?.action !== 'putchunk') throw new Error('Missing fixture chunk')
	if ((await call({ ...firstChunk, chunkDigest: 'c'.repeat(64) })).code !== 78) throw new Error('Broker accepted changed chunk digest')
	if ((await call({ ...binding(begin), action: 'status', sourceId: crypto.randomUUID() })).code !== 78) {
		throw new Error('Broker accepted foreign source identity')
	}
	const bad = await call({ ...binding(begin), action: 'begin', files: begin.files, timeoutMs: begin.timeoutMs }, [
		'--env',
		'API_TOKEN=local-test-secret',
	])
	if (bad.code !== 78) throw new Error('Broker accepted inherited API credentials')
	const completed = await checked({ ...binding(begin), action: 'run' })
	if (completed.state !== 'completed' || !completed.workloadClosed || completed.exitCode !== 0 || !completed.artifact) {
		throw new Error(`Offline check failed: ${JSON.stringify(completed)}`)
	}
	if (JSON.stringify(completed).includes('untrusted-output')) throw new Error('Workload output contaminated receipt')
	const repeated = await checked({ ...binding(begin), action: 'run' })
	if (repeated.artifact?.digest !== completed.artifact.digest) throw new Error('Idempotent run receipt drifted')
	const artifact = await checked({ ...binding(begin), action: 'artifact', offset: 0 })
	if (artifact.artifact?.digest !== completed.artifact.digest || artifact.data === null) throw new Error('Artifact receipt drifted')
	const inspected = await docker('container', 'inspect', `fabrika-swarmvm-${begin.jobId}`)
	const result = parse(
		z.array(z.object({
			HostConfig: z.object({
				NetworkMode: z.literal('none'),
				ReadonlyRootfs: z.literal(true),
				CapDrop: z.array(z.string()),
				SecurityOpt: z.array(z.string()),
				PidsLimit: z.number(),
				Memory: z.number(),
				NanoCpus: z.number(),
			}),
			Config: z.object({ User: z.literal('2023:2023') }),
			Mounts: z.array(z.object({ Destination: z.string(), RW: z.boolean() })),
		})).length(1),
		parseJson(inspected.stdout),
	)[0]
	if (
		!result?.HostConfig.CapDrop.includes('ALL') || !result.HostConfig.SecurityOpt.includes('no-new-privileges')
		|| result.HostConfig.PidsLimit !== 64 || result.HostConfig.Memory !== 268435456 || result.HostConfig.NanoCpus !== 1000000000
		|| result.Mounts.some((mount) => !['/app', '/out'].includes(mount.Destination)) || result.Mounts.find((mount) =>
				mount.Destination === '/app'
			)?.RW !== false
	) throw new Error('Nested isolation flags drifted')
	if ((await checked({ ...binding(begin), action: 'terminate' })).state !== 'terminated') throw new Error('Nested termination failed')
	const absent = await docker('container', 'ls', '--all', '--filter', `name=^/fabrika-swarmvm-${begin.jobId}$`, '--format', '{{.Names}}')
	if (absent.stdout.trim() !== '') throw new Error('Nested workload remains')
	for (
		const scenario of [
			{
				name: 'failed-check',
				test: "import {test, expect} from 'bun:test'; test('fails', () => expect(false).toBe(true))",
				expected: 1,
				timeoutMs: 10000,
			},
			{
				name: 'output-bound',
				test: "import {test} from 'bun:test'; test('flood', () => { for (;;) console.log('x'.repeat(1000)) })",
				expected: 125,
				timeoutMs: 10000,
			},
			{ name: 'timeout', test: "import {test} from 'bun:test'; test('wait', async () => { await Bun.sleep(60000) })", expected: 124, timeoutMs: 1000 },
		]
	) {
		const source = checkInput()
		source.timeoutMs = scenario.timeoutMs
		source.files[0] = { path: 'src/app.ts', content: `export const answer = 42\n${'// source fragment\n'.repeat(6000)}` }
		source.files[2] = { path: 'src/app.test.ts', content: scenario.test }
		const job = beginRequest(crypto.randomUUID(), 'a'.repeat(64), source)
		nested.push(`fabrika-swarmvm-${job.jobId}`)
		await checked(job)
		for (const fragment of sourceChunks(job, source)) await checked(fragment)
		const failed = await checked({ ...binding(job), action: 'run' })
		if (failed.state !== 'completed' || !failed.workloadClosed || failed.exitCode !== scenario.expected || failed.artifact !== null) {
			throw new Error(`Unexpected ${scenario.name} completion`)
		}
		if ((await checked({ ...binding(job), action: 'terminate' })).state !== 'terminated') throw new Error(`Failed ${scenario.name} cleanup`)
	}
	const incomplete = beginRequest(crypto.randomUUID(), 'a'.repeat(64), checkInput())
	nested.push(`fabrika-swarmvm-${incomplete.jobId}`)
	await checked(incomplete)
	for (let index = 0; index < 2; index++) {
		if ((await call({ ...binding(incomplete), action: 'run' })).code !== 78) throw new Error('Broker redispatched incomplete run')
	}
	if ((await checked({ ...binding(incomplete), action: 'terminate' })).state !== 'unknown') {
		throw new Error('Broker inferred termination from resource absence')
	}
	console.info(
		JSON.stringify({
			witness: 'local-docker-offline-broker',
			state: 'passed',
			protocol: 1,
			image: witnessImage,
			brokerSha256: config.brokerSha256,
			checks: [
				'uid-gid',
				'network-none',
				'credentials-absent',
				'no-socket',
				'source-readonly',
				'cap-drop',
				'no-new-privileges',
				'resource-bounds',
				'chunk-idempotency',
				'run-idempotency',
				'artifact',
				'termination',
				'large-source',
				'failed-check',
				'output-bound',
				'timeout',
				'unknown-run-retention',
			],
		}),
	)
} finally {
	for (const name of nested) await command(['/usr/bin/docker', 'container', 'rm', '--force', name], true)
	await command(['/usr/bin/docker', 'container', 'rm', '--force', holder], true)
	await command(['/usr/bin/docker', 'volume', 'rm', volume], true)
	await command(['/usr/bin/docker', 'image', 'rm', image], true)
}
