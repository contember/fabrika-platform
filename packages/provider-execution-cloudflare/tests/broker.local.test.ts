import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { jobSchema, receiptSchema } from '../src/protocol'
import { hash, inputDigest, parse } from '../src/schemas'
import { attempt, checkInput, recipe } from './harness'

const environment = z.object({ FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).parse(process.env)
const image = environment.FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE
const suite = image ? describe : describe.skip
const responseSchema = z.object({ status: z.number().int(), body: z.string() }).strict()

async function docker(args: string[], stdin?: string) {
	const child = Bun.spawn({
		cmd: ['docker', ...args],
		env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
		stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	if (code !== 0) throw new Error(`Local Docker fixture failed (${code}): ${stderr}`)
	return stdout.trim()
}

async function withBroker(operation: (name: string) => Promise<void>) {
	if (!image) throw new Error('Set the fixture image to a prebuilt immutable local image ID')
	const name = `fabrika-cf-broker-test-${crypto.randomUUID()}`
	await docker([
		'run',
		'--detach',
		'--pull=never',
		'--network=none',
		'--cpus=1',
		'--memory=256m',
		'--pids-limit=64',
		'--cap-drop=ALL',
		'--cap-add=SETUID',
		'--cap-add=SETGID',
		'--cap-add=DAC_OVERRIDE',
		'--cap-add=KILL',
		'--name',
		name,
		image,
	])
	try {
		let ready = false
		for (let index = 0; index < 100; index++) {
			try {
				await docker(['exec', name, '/usr/local/bin/bun', '-e', "const r = await fetch('http://127.0.0.1:8080/'); if (r.status !== 404) process.exit(1)"])
				ready = true
				break
			} catch {
				await Bun.sleep(25)
			}
		}
		if (!ready) throw new Error('Local broker did not become ready')
		await operation(name)
	} finally {
		await docker(['rm', '--force', name])
	}
}

async function submit(name: string, testSource: string, timeoutMs = 10_000) {
	const input = await checkInput()
	input.timeoutMs = timeoutMs
	input.files = input.files.map((file) => file.path === 'src/app.test.ts' ? { ...file, content: testSource } : file)
	const job = parse(jobSchema, {
		reference: crypto.randomUUID(),
		attempt: attempt(),
		input,
		inputDigest: await inputDigest(input, JSON.stringify(recipe)),
	})
	const body = JSON.stringify(job)
	const client =
		"const body = await new Response(Bun.stdin.stream()).text(); const r = await fetch('http://127.0.0.1:8080/job', {method:'POST', headers:{'content-type':'application/json'},body}); console.log(JSON.stringify({status:r.status,body:await r.text()}))"
	const response = parse(responseSchema, JSON.parse(await docker(['exec', '-i', name, '/usr/local/bin/bun', '-e', client], body)))
	return { job, body, response }
}

suite('prebuilt local broker on pinned Bun 1.3.14 (not native Cloudflare)', () => {
	test('real child runs as UID/GID 2023 with immutable source/control, isolated env, no external Docker network and one admitted job', async () => {
		await withBroker(async (name) => {
			const submitted = await submit(
				name,
				`
import { test, expect } from 'bun:test'
import { writeFileSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
test('isolated', async () => {
  expect(process.getuid()).toBe(2023)
  expect(process.getgid()).toBe(2023)
  expect(process.getgroups()).not.toContain(0)
  expect(readFileSync('/proc/self/limits', 'utf8')).toMatch(/^Max processes\\s+64\\s+64\\s+processes\\s*$/m)
  const raiseLimit = Bun.spawn({cmd: ['/bin/sh', '-c', 'ulimit -H -u 128'], stdout: 'ignore', stderr: 'ignore'})
  expect(await raiseLimit.exited).not.toBe(0)
  expect(process.env.DATABASE_URL).toBeUndefined()
  expect(process.env.FABRIKA_EXECUTION_KEY).toBeUndefined()
  expect(process.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
  expect(() => writeFileSync('/app/src/app.ts', 'mutated')).toThrow()
  expect(() => writeFileSync('/broker/main.js', 'mutated')).toThrow()
  expect(() => readFileSync('/broker/main.js')).toThrow()
  await expect(readFile('/broker/main.js')).rejects.toThrow()
  expect(() => readFileSync('/proc/1/environ')).toThrow()
  expect(() => process.setuid(0)).toThrow()
  expect(() => process.kill(1, 'SIGTERM')).toThrow()
  const mutation = await fetch('http://127.0.0.1:8080/job', {method:'POST', body:'{}'})
  expect(mutation.status).toBe(409)
  expect((await fetch('http://127.0.0.1:8080/stop', {method:'POST'})).status).toBe(404)
  await expect(fetch('http://192.0.2.1:80', {signal: AbortSignal.timeout(100)})).rejects.toThrow()
})
`,
			)
			expect(submitted.response.status).toBe(200)
			const receipt = parse(receiptSchema, JSON.parse(submitted.response.body))
			expect(receipt).toMatchObject({ exitCode: 0, uid: 2023, bunVersion: '1.3.14', outcome: 'completed', workloadClosed: true })
			expect(receipt.requestDigest).toBe(await hash(submitted.body))
			const artifact = await docker([
				'exec',
				name,
				'/usr/local/bin/bun',
				'-e',
				"const r = await fetch('http://127.0.0.1:8080/artifact'); console.log(JSON.stringify({status:r.status,body:await r.text()}))",
			])
			const returned = parse(responseSchema, JSON.parse(artifact))
			expect(returned.status).toBe(200)
			expect(receipt.artifact?.digest).toBe(await hash(returned.body))
		})
	}, 30_000)

	test('kills a detached descendant that escapes the check process group before reporting closure', async () => {
		await withBroker(async (name) => {
			const submitted = await submit(
				name,
				`
import { test } from 'bun:test'
import { spawn } from 'node:child_process'
test('detached descendant', () => {
  const child = spawn('/usr/local/bin/bun', ['-e', 'setInterval(() => {}, 1000)'], {detached:true, stdio:'ignore'})
  child.unref()
})
`,
			)
			expect(submitted.response.status).toBe(200)
			expect(parse(receiptSchema, JSON.parse(submitted.response.body))).toMatchObject({ exitCode: 0, workloadClosed: true })
			const processes = await docker([
				'exec',
				name,
				'/usr/local/bin/bun',
				'-e',
				"import { readdirSync, readFileSync } from 'node:fs'; let live=0; for(const p of readdirSync('/proc').filter(p=>/^[0-9]+$/.test(p))){try{const s=readFileSync('/proc/'+p+'/status','utf8'); if(/^Uid:\\s+2023\\s/m.test(s)&&!/^State:\\s+[ZX]/m.test(s))live++}catch{}} console.log(live)",
			])
			expect(processes).toBe('0')
		})
	}, 30_000)

	for (const fault of ['failure', 'timeout', 'stdio-overflow', 'invalid-artifact']) {
		test(`real broker handles ${fault} without exposing generated logs`, async () => {
			await withBroker(async (name) => {
				const sources = {
					failure: "import { test, expect } from 'bun:test'; test('failure', () => expect(1).toBe(2))",
					timeout: "import { test } from 'bun:test'; test('timeout', async () => { await Bun.sleep(60000) })",
					'stdio-overflow': "import { test } from 'bun:test'; test('logs', () => { process.stdout.write('DO_NOT_EXPOSE_GENERATED_LOG'.repeat(10000)); })",
					'invalid-artifact':
						"import { test } from 'bun:test'; import { symlinkSync } from 'node:fs'; test('output symlink', () => { symlinkSync('/app/src/app.ts','/out/extra.js'); })",
				}
				const source = Object.entries(sources).find(([key]) => key === fault)?.[1]
				if (!source) throw new Error('Missing fixture')
				const submitted = await submit(name, source, fault === 'timeout' ? 1000 : 10_000)
				expect(submitted.response.body).not.toContain('DO_NOT_EXPOSE_GENERATED_LOG')
				if (fault === 'invalid-artifact') {
					expect(submitted.response.status).toBe(503)
				} else {
					expect(submitted.response.status).toBe(200)
					const receipt = parse(receiptSchema, JSON.parse(submitted.response.body))
					expect(receipt.artifact).toBeNull()
					expect(receipt.workloadClosed).toBe(true)
					if (fault === 'failure') expect(receipt.exitCode).not.toBe(0)
					else if (fault === 'timeout' || fault === 'stdio-overflow') expect(receipt.abortReason).toBe(fault)
				}
			})
		}, 30_000)
	}
})
