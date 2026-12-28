// A workerd process over a config a test writes: the runtime of Cloudflare Workers itself, for what a stand-in cannot
// show (an answer that carries a WebSocket, a Durable Object that hibernates).

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WORKERD = join(import.meta.dir, '..', '..', 'node_modules', '.bin', 'workerd')

export interface WorkerdServer {
	/** `127.0.0.1:<port>` of the config's socket `http`. */
	readonly host: string
	/** What the process has written so far: the Workers' `console` and its own errors. */
	output(): string
	stop(): Promise<void>
}

/** Bundle a module for a Worker with `bun build`; inside `bun test` the API resolves no workspace package. */
export function bundleWorker(entry: string, options: { readonly define?: Readonly<Record<string, string>> } = {}): string {
	const defines = Object.entries(options.define ?? {}).flatMap(([name, value]) => ['--define', `${name}=${value}`])
	const target = ['--target', 'browser', '--conditions', 'workerd', '--external', 'node:*', '--external', 'cloudflare:*']
	const run = Bun.spawnSync(['bun', 'build', entry, ...target, ...defines], { stdout: 'pipe', stderr: 'pipe' })
	if (run.exitCode !== 0) throw new Error(`${entry} did not bundle: ${run.stderr.toString()}`)
	return run.stdout.toString()
}

/** Serve `config.capnp` of `files`, whose one socket is named `http`; the caller stops it. */
export async function serveWorkerd(files: Readonly<Record<string, string>>): Promise<WorkerdServer> {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-workerd-'))
	for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
	const host = `127.0.0.1:${await freePort()}`
	const process = Bun.spawn([WORKERD, 'serve', 'config.capnp', `--socket-addr=http=${host}`], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
	let output = ''
	const reads = [process.stdout, process.stderr].map(async (stream) => {
		const decoder = new TextDecoder()
		for await (const chunk of stream) output += decoder.decode(chunk, { stream: true })
	})
	const stop = async () => {
		// It would wait for its open connections otherwise.
		process.kill('SIGKILL')
		await process.exited
		await Promise.all(reads)
		await rm(dir, { recursive: true, force: true })
	}
	for (let attempt = 0; !(await answers(host)); attempt++) {
		if (process.exitCode !== null || attempt === 200) {
			await stop()
			throw new Error(`workerd did not start: ${output}`)
		}
		await Bun.sleep(25)
	}
	return { host, output: () => output, stop }
}

async function answers(host: string): Promise<boolean> {
	try {
		await fetch(`http://${host}/`, { redirect: 'manual' })
		return true
	} catch {
		return false
	}
}

/** A client socket with request headers, which Bun takes and the DOM's constructor does not declare. */
export function openSocket(url: string, headers: Readonly<Record<string, string>>): WebSocket {
	const socket: unknown = Reflect.construct(WebSocket, [url, { headers }])
	if (!(socket instanceof WebSocket)) throw new Error('no WebSocket')
	return socket
}

/** A port nothing listens on at 127.0.0.1; one that a server on every address is given may be taken there. */
export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer()
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const address = server.address()
			server.close(() => typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port')))
		})
	})
}
