// `fabrika app dev` with live connections (ADR-0105): the page the developer opens holds one through the same decision
// as deployed, for the person the picker chose, and stopping the server sends it to the next one. The application is
// `fixtures/dev-app/` with `realtime: true`, on the in-memory database of an application on Cloudflare.

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'

setDefaultTimeout(60_000)

const CLI = join(import.meta.dir, '..', 'index.ts')
const root = mkdtempSync(join(tmpdir(), 'fabrika-app-dev-live-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** The code a page is sent to the next server with (`LIVE_CLOSE.restart`). */
const RESTART = 1012
const Hello = z.object({ type: z.literal('hello'), connection: z.string() })

function copyWithRealtime(): void {
	cpSync(join(import.meta.dir, 'fixtures', 'dev-app'), root, { recursive: true })
	symlinkSync(join(import.meta.dir, '..', '..', 'node_modules'), join(root, 'node_modules'))
	writeFileSync(
		join(root, 'fabrika.config.ts'),
		"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'cards', resources: () => [] })\n",
	)
	const vocabulary = join(root, 'src', 'vocabulary.ts')
	const text = readFileSync(vocabulary, 'utf8')
	const declared = text.replace("\tapp: 'cards',\n", "\tapp: 'cards',\n\trealtime: true,\n")
	expect(declared).not.toBe(text)
	writeFileSync(vocabulary, declared)
}

/** A page's socket: the first text it hears, `null` when it never opened, and the code it ends with. */
function socketOf(server: string, headers: Readonly<Record<string, string>>) {
	const socket: unknown = Reflect.construct(WebSocket, [`${server.replace('http:', 'ws:')}__fabrika/live/socket?v=1`, { headers }])
	if (!(socket instanceof WebSocket)) throw new Error('no socket')
	const first = Promise.withResolvers<string | null>()
	const closed = Promise.withResolvers<number>()
	socket.addEventListener('message', (event) => first.resolve(String(event.data)))
	socket.addEventListener('close', (event) => {
		first.resolve(null)
		closed.resolve(event.code)
	})
	return { first: first.promise, closed: closed.promise }
}

test('a chosen person opens and renews a connection, nobody else does, and stopping the server ends it', async () => {
	copyWithRealtime()
	const child = Bun.spawn(['bun', CLI, 'app', 'dev', '--port=0'], {
		cwd: root,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: { PATH: process.env['PATH'] ?? '' },
	})
	try {
		let stdout = ''
		const reader = child.stdout.getReader()
		while (!stdout.includes('\n')) {
			const { value, done } = await reader.read()
			if (done) throw new Error(`app dev exited: ${await new Response(child.stderr).text()}`)
			stdout += new TextDecoder().decode(value)
		}
		const server = stdout.trim()
		const { origin } = new URL(server)
		const chosen = await fetch(`${server}__fabrika/dev/as?role=lead`, { redirect: 'manual' })
		expect(chosen.status).toBe(303)
		const page = { Cookie: (chosen.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '', Origin: origin }

		const config = await fetch(`${server}__fabrika-config.json`, { headers: page })
		expect(await config.json()).toEqual({ dsn: null, release: null, environment: null, live: 'socket' })

		// A process that has just started takes no handshake for a few seconds: its page comes back.
		let person = socketOf(server, page)
		for (const end = Date.now() + 15_000; await person.first === null && Date.now() < end; person = socketOf(server, page)) await Bun.sleep(200)
		const hello = Hello.parse(JSON.parse(await person.first ?? 'null'))
		expect(await socketOf(server, { Origin: origin }).first).toBeNull()

		const renew = (headers: Record<string, string>, connection: string) =>
			fetch(`${server}__fabrika/live/renew`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify({ connection }),
			})
		expect((await renew(page, hello.connection)).status).toBe(200)
		expect((await renew(page, 'another')).status).toBe(404)
		expect((await renew({ Origin: origin }, hello.connection)).status).toBe(401)

		child.kill('SIGTERM')
		expect(await person.closed).toBe(RESTART)
	} finally {
		child.kill('SIGTERM')
		await child.exited
	}
})
