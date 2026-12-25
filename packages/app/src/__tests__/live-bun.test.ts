// The hub of live connections in a Bun process (ADR-0105), over real sockets: one process alone, two that hear each
// other, and two that stop to. Between processes it runs over a channel of the test's own, and over Postgres `NOTIFY`
// when `FABRIKA_TEST_POSTGRES_URL` is set.

import { serveContract } from '@fabrika/app/bun'
import { ENDPOINT_HEADER, FABRIKA_LIVE_KEYS, LIVE_RENEW_PATH, LIVE_SOCKET_PATH, PROXY_SECRET_HEADER, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { openPostgresChannel } from '@fabrika/db/postgres'
import { SQL } from 'bun'
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { connect, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { BunLive, type LiveSocketData } from '../live/bun'
import { LiveKeys } from '../live/grant'
import { type Channel, type LineMessage, type LineOptions, LiveLine, type OpenChannel } from '../live/line'
import { LIVE_TELL_MS } from '../live/port'
import { LIVE_CLOSE, LIVE_LIMITS } from '../live/protocol'
import {
	endpointHeaderFor,
	frameworkEnvFor,
	grant,
	keepingProcessEnvironment,
	PROXY_SECRET,
	serveStandInIam,
	token,
} from './fixtures/implement/harness'
import { admitted } from './fixtures/live-admitted'
import { liveApp, removingApp } from './fixtures/live-app'
import {
	address,
	after,
	caller,
	changed,
	cleaned,
	connected,
	decidedSince,
	grantOf,
	hubSuite,
	keys,
	listening,
	liveKey as key,
	Page,
	until,
} from './fixtures/live-pages'
import { freePort } from './workerd-server'

const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''

afterEach(cleaned)

/** A process: a server whose handshakes are admitted as the person their address names. */
function processOf(channel: OpenChannel | null, held = keys, askedAt?: () => number) {
	const live = new BunLive({ keys: held, release: 'v1', channel })
	const server = Bun.serve<LiveSocketData>({
		// Named, or the port may be one that another program holds on this address, which would answer the pages.
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const { caller, protocol } = admitted(request.url)
			const decided = askedAt === undefined ? caller : { ...caller, askedAt: askedAt() }
			const response = await live.open(request, decided, protocol).catch(() => new Response(null, { status: 503 }))
			return live.upgraded(request) ? undefined : response
		},
		websocket: live.websocket,
	})
	live.serve(server)
	after(() => server.stop(true))
	after(() => live.stop())
	return { live, origin: `127.0.0.1:${server.port}` }
}

interface WireEnd {
	readonly receive: (payload: string) => void
	readonly listening: () => void
	/** What this end is yet to hear, while it hears nothing. */
	held: string[] | null
}

/** A medium of one test: what is sent reaches every end that listens, in order. */
class Wire {
	readonly ends = new Set<WireEnd>()
	readonly sent: string[] = []
	/** The clients that were opened and not closed. */
	readonly clients = new Set<Channel>()
	opened = 0
	/** Nothing that is sent arrives. */
	cut = false
	/** Nothing that is asked is answered, until the client is closed. */
	silent = false

	/** The end that began to listen as the `index`th hears nothing until the answer is called. */
	hold(index: number): () => void {
		const end = [...this.ends][index]
		if (end === undefined) throw new Error('nobody listens there')
		const held: string[] = []
		end.held = held
		return () => {
			end.held = null
			for (const payload of held) end.receive(payload)
		}
	}

	readonly open = (): Channel => {
		const [own, closed] = [new Set<WireEnd>(), Promise.withResolvers<never>()]
		closed.promise.catch(() => undefined)
		const channel: Channel = {
			listen: async (receive, listening) => {
				if (this.silent) await closed.promise
				const end: WireEnd = { receive, listening, held: null }
				own.add(end)
				this.ends.add(end)
				listening()
			},
			send: async (payloads) => {
				if (this.silent) await closed.promise
				this.sent.push(...payloads)
				await Promise.resolve()
				if (this.cut) return
				for (const payload of payloads) {
					for (const { held, receive } of this.ends) {
						if (held === null) receive(payload)
						else held.push(payload)
					}
				}
			},
			close: async () => {
				closed.reject(new Error('the client is closed'))
				for (const end of own) this.ends.delete(end)
				this.clients.delete(channel)
			},
		}
		this.opened++
		this.clients.add(channel)
		return channel
	}
}

hubSuite('one process', () => processOf(null))

describe('a process', () => {
	test('that stops sends its pages away, and takes no new one', async () => {
		const { live, origin } = processOf(null)
		const { page } = await listening(origin, 'ada', ['a'])
		await live.stop()
		await until(() => page.closed !== null)
		expect(page.closed).toBe(LIVE_CLOSE.restart)
		const late = new Page(address(origin, 'ada'))
		await until(() => late.closed !== null)
		expect(late.frames).toEqual([])
	})

	test('a page learns that its connection is over, not that nobody answered, also where others might hold it', async () => {
		const { live, origin } = processOf(new Wire().open)
		const { hello } = await listening(origin, 'ada', ['a'])
		setSystemTime(Date.now() + LIVE_LIMITS.admittedMs)
		after(() => setSystemTime())
		expect(await live.renew(hello.connection, caller('ada'))).toBe(false)
	})

	test('vouches for no change of others from before it heard them', async () => {
		const wire = new Wire()
		const gate = Promise.withResolvers<void>()
		const { origin } = processOf(() => {
			const channel = wire.open()
			return {
				...channel,
				listen: async (receive, listening) => {
					await gate.promise
					await channel.listen(receive, listening)
				},
			}
		})
		await Bun.sleep(20)
		// Read here while the channel was opening, when another process may have changed what it read.
		const early = keys.sign({
			principal: 'ada',
			external: false,
			startedAt: Date.now() + LIVE_LIMITS.clocksMs,
			until: Date.now() + 300_000,
			topics: keys.topics(['a']),
		})
		await Bun.sleep(20)
		gate.resolve()
		const page = await connected(() => new Page(address(origin, 'ada')))
		page.send({ type: 'sub', grants: [early] })
		expect(await page.next('stale')).toEqual({ type: 'stale', grants: [early] })
	})

	test('takes no handshake that may have been decided before it could hear who was removed', async () => {
		const wire = new Wire()
		let decided = decidedSince()
		const { origin } = processOf(wire.open, keys, () => decided)
		const status = async (of = origin) => (await fetch(`http://${address(of, 'ada')}`)).status
		await until(async () => await status() === 426)
		await Bun.sleep(20)
		const before = Date.now()
		// The line is lost and found again; what another process ended meanwhile, this one never heard.
		for (const { listening } of wire.ends) listening()
		decided = decidedSince()
		await until(async () => await status() === 426)
		// The clock of the proxy may be ahead.
		for (const ahead of [0, 3_000, LIVE_LIMITS.clocksMs]) {
			decided = before + ahead
			expect(await status()).toBe(503)
		}
		// Nor does a process that has only just started, with or without others.
		const started = Date.now()
		let asked = started + LIVE_LIMITS.clocksMs - 1
		const { origin: fresh } = processOf(null, keys, () => asked)
		expect(await status(fresh)).toBe(503)
		asked = decidedSince()
		expect(await status(fresh)).toBe(426)
	})
})

describe('a removal, where another process holds the page', () => {
	for (const first of ['the one that asks', 'the one that holds it']) {
		test(`is done once that one did it, whoever started first: ${first}`, async () => {
			const wire = new Wire()
			const early = processOf(wire.open)
			await connected(() => new Page(address(early.origin, 'eva')))
			const late = processOf(wire.open)
			const [asking, holding] = first === 'the one that asks' ? [early, late] : [late, early]
			const { page } = await listening(holding.origin, 'ada', ['a'])
			await connected(() => new Page(address(asking.origin, 'eva')))
			const hears = wire.hold(holding === early ? 0 : 1)
			let done = false
			const removed = asking.live.remove([{ principal: 'ada' }], Date.now()).then(() => {
				done = true
			})
			await Bun.sleep(50)
			// It has not heard of it. What it changes itself comes to it after that, as to everybody.
			await holding.live.publish(changed('1', ['a']))
			await page.settled()
			expect([done, page.frames]).toEqual([false, []])
			hears()
			await removed
			await holding.live.publish(changed('2', ['a']))
			await until(() => page.closed !== null)
			expect([page.closed, page.frames]).toEqual([LIVE_CLOSE.removed, []])
		})
	}

	test('one that nobody knew of, because the line brings it everything late, still tells of no change after it', async () => {
		const wire = new Wire()
		const holding = processOf(wire.open)
		const { page: ada } = await listening(holding.origin, 'ada', ['a'])
		const { page: bob } = await listening(holding.origin, 'bob', ['a'])
		const hears = wire.hold(0)
		const [asking, job] = [processOf(wire.open), new BunLive({ keys, release: 'v1', channel: wire.open })]
		after(() => job.stop())
		await connected(() => new Page(address(asking.origin, 'eva')))
		await asking.live.remove([{ principal: 'ada' }], Date.now())
		await job.remove([{ principal: 'ada' }], Date.now())
		await holding.live.publish(changed('1', ['a']))
		hears()
		await bob.next('changed')
		await until(() => ada.closed !== null)
		expect([ada.closed, ada.frames]).toEqual([LIVE_CLOSE.removed, []])
	})

	test('waits two seconds for one that says nothing, and the log says so', async () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		after(() => log.mockRestore())
		const wire = new Wire()
		const [a, b] = [processOf(wire.open), processOf(wire.open)]
		const { page } = await listening(b.origin, 'ada', ['a'])
		await connected(() => new Page(address(a.origin, 'bob')))
		const hears = wire.hold(1)
		const asked = performance.now()
		await a.live.remove([{ principal: 'ada' }], Date.now())
		expect(performance.now() - asked).toBeWithin(1_900, LIVE_TELL_MS)
		expect(log.mock.calls.flat().join()).toContain('live_remove_unheard')
		hears()
		await until(() => page.closed !== null)
		expect(page.closed).toBe(LIVE_CLOSE.removed)
	})
})

const media: [string, () => OpenChannel][] = [['a wire', () => new Wire().open]]
if (url !== '') {
	media.push(['Postgres NOTIFY', () => {
		const channel = `live_test_${Bun.randomUUIDv7().replaceAll('-', '')}`
		return () => openPostgresChannel({ url, channel })
	}])
}

for (const [name, medium] of media) {
	describe(`two processes over ${name}`, () => {
		test('a change told to one reaches the pages of both, once', async () => {
			const open = medium()
			const [a, b] = [processOf(open), processOf(open)]
			const { page: here } = await listening(a.origin, 'ada', ['a'])
			const { page: there } = await listening(b.origin, 'bob', ['a'])
			await a.live.publish(changed('1', ['a']))
			await here.next('changed')
			await there.next('changed')
			// Told again elsewhere, as by a second reader of the same change.
			await b.live.publish(changed('1', ['a']))
			await b.live.publish(changed('2', ['a']))
			await here.next('changed')
			await there.next('changed')
			await Bun.sleep(50)
			expect([here.frames, there.frames]).toEqual([[], []])
		})

		test('a renewal and a removal reach the connection wherever it is', async () => {
			const open = medium()
			const [a, b] = [processOf(open), processOf(open)]
			const { page, hello } = await listening(a.origin, 'ada', ['a'])
			await listening(b.origin, 'bob', ['a'])
			expect(await b.live.renew(hello.connection, caller('ada'))).toBe(true)
			expect(await page.next('cursor')).toBeDefined()
			// Nobody says no: a late yes would be as silent, and the page is asked again either way.
			await expect(b.live.renew(hello.connection, caller('bob'))).rejects.toMatchObject({ reason: 'live_unavailable', status: 503 })
			const { page: other } = await listening(a.origin, 'ada', ['a'])
			await b.live.remove([{ principal: 'ada', connection: hello.connection }], Date.now())
			await until(() => page.closed !== null)
			expect([page.closed, other.closed]).toEqual([LIVE_CLOSE.removed, null])
			await b.live.remove([{ principal: 'ada' }], Date.now())
			await until(() => other.closed !== null)
		}, 15_000)

		test('whoever was removed hears nothing any more of what any process changes afterwards', async () => {
			const open = medium()
			const [a, b] = [processOf(open), processOf(open)]
			await listening(a.origin, 'eva', ['a'])
			for (let round = 0; round < 10; round++) {
				const { page: ada } = await listening(b.origin, 'ada', ['a'])
				const { page: bob } = await listening(b.origin, 'bob', ['a'])
				await a.live.remove([{ principal: 'ada' }], Date.now())
				await b.live.publish(changed(`after ${round}`, ['a']))
				await bob.next('changed')
				await until(() => ada.closed !== null)
				expect([ada.closed, ada.frames]).toEqual([LIVE_CLOSE.removed, []])
				// Her next page is decided after that.
				await Bun.sleep(1)
			}
		}, 30_000)

		test('a process that serves no page, a job, tells those that do, listens to nobody, and leaves nothing open', async () => {
			const shared = medium()
			const [opened, listened, open] = [new Set<Channel>(), new Set<Channel>(), new Set<Channel>()]
			const counted: OpenChannel = () => {
				const channel = shared()
				const client: Channel = {
					listen: async (receive, listening) => {
						listened.add(client)
						await channel.listen(receive, listening)
					},
					send: (payloads) => channel.send(payloads),
					close: async () => {
						await channel.close()
						open.delete(client)
					},
				}
				opened.add(client)
				open.add(client)
				return client
			}
			const { origin } = processOf(shared)
			const { page } = await listening(origin, 'ada', ['a'])
			const { page: other } = await listening(origin, 'bob', ['a'])
			const job = new BunLive({ keys, release: null, channel: counted })
			expect(opened.size).toBe(0)
			await job.publish(changed('1', ['a']))
			await page.next('changed')
			await job.remove([{ principal: 'ada' }, { principal: 'nobody' }], Date.now())
			await until(() => page.closed !== null)
			await job.stop()
			expect([page.closed, other.closed]).toEqual([LIVE_CLOSE.removed, null])
			expect([opened.size, listened.size, open.size]).toEqual([1, 0, 0])
		}, 15_000)

		test('a change of more topics than one message holds arrives whole', async () => {
			const open = medium()
			const [a, b] = [processOf(open), processOf(open)]
			const { page } = await listening(b.origin, 'ada', ['t9999'])
			await listening(a.origin, 'bob', ['a'])
			await a.live.publish(changed('1', Array.from({ length: 10_000 }, (_, i) => `t${i}`)))
			expect(await page.next('changed')).toMatchObject({ topics: keys.topics(['t9999']) })
		})
	})
}

test('the Postgres channel lets go of a server that takes its connections and says nothing', async () => {
	const [connected, gone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const server = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: { open: () => connected.resolve(), close: () => gone.resolve(), data: () => undefined },
	})
	after(() => server.stop(true))
	const channel = openPostgresChannel({ url: `postgres://ada:secret@127.0.0.1:${server.port}/notes?sslmode=disable`, channel: 'live_test' })
	const heard = expect(channel.listen(() => undefined, () => undefined)).rejects.toThrow()
	await connected.promise
	const sent = expect(channel.send(['a'])).rejects.toThrow()
	await channel.close()
	await Promise.all([heard, sent, gone.promise])
	await expect(channel.send(['a'])).rejects.toThrow()
})

describe.skipIf(url === '')('the one client of a process on Postgres', () => {
	/** A database that can go away: every connection to it runs through here, and `most` is how many it held at once. */
	const relay = async () => {
		const upstream = new URL(url)
		const open = new Set<Socket>()
		const state = { most: 0, opened: 0 }
		let [frozen, port] = [false, 0]
		const server = createServer((near) => {
			near.on('error', () => undefined)
			const far = connect(Number(upstream.port || 5432), upstream.hostname)
			far.on('error', () => undefined)
			open.add(near)
			state.opened++
			// A connection that ended before this one began may be reported only after it.
			setTimeout(() => {
				state.most = Math.max(state.most, open.size)
			}, 50)
			near.on('close', () => {
				open.delete(near)
				far.destroy()
			})
			far.on('close', () => near.destroy())
			near.on('data', (data) => frozen || far.write(data))
			far.on('data', (data) => frozen || near.write(data))
		})
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const address = server.address()
		if (typeof address === 'object' && address !== null) port = address.port
		after(() => {
			for (const socket of open) socket.destroy()
			server.close()
		})
		const through = new URL(url)
		through.hostname = '127.0.0.1'
		through.port = String(port)
		return {
			url: through.href,
			state,
			open,
			down: () => {
				server.close()
				for (const socket of open) socket.destroy()
			},
			up: () => new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve)),
			/** Takes what is sent and answers nothing, or no longer. */
			freeze: (now: boolean) => {
				frozen = now
			},
		}
	}
	const channelName = () => `live_test_${Bun.randomUUIDv7().replaceAll('-', '')}`
	const quiet = () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		after(() => log.mockRestore())
		return log
	}

	test('listens again after the server ended its connections, and the pages are sent to catch up', async () => {
		quiet()
		const channel = channelName()
		const { origin, live } = processOf(() => openPostgresChannel({ url, channel }))
		const { page, hello } = await listening(origin, 'ada', ['a'])
		const sql = new SQL({ url, adapter: 'postgres', max: 1 })
		after(() => sql.close())
		await sql`select pg_terminate_backend(pid) from pg_stat_activity where query ilike ${`%listen%${channel}%`} and pid <> pg_backend_pid()`
		await until(() => page.closed !== null, 20_000)
		expect(page.closed).toBe(LIVE_CLOSE.restart)
		const { page: back, hello: again } = await listening(origin, 'ada', ['a'])
		expect(again.epoch).not.toBe(hello.epoch)
		// What it missed it asks for: its cursor is of the log before.
		back.send({ type: 'resume', epoch: hello.epoch, cursor: hello.cursor ?? '', grants: [grantOf('ada', ['a'])] })
		await back.next('reset')
		await live.publish(changed('1', ['a']))
		await back.next('changed')
	}, 30_000)

	/** A line over the relay that looks often, and how many clients it opened. A slow machine may lose it for a moment at any time. */
	const lineOver = (server: Awaited<ReturnType<typeof relay>>, more: Partial<LineOptions>) => {
		const channel = channelName()
		const state = { clients: 0, gains: 0, losses: 0 }
		const line = new LiveLine({
			open: () => {
				state.clients++
				return openPostgresChannel({ url: server.url, channel })
			},
			keys,
			receive: () => undefined,
			heard: () => state.gains++,
			lost: () => state.losses++,
			beatMs: 100,
			...more,
		})
		after(() => line.close())
		line.start()
		return { line, state }
	}

	test('waits out a server that is gone, and never holds more than its two connections', async () => {
		quiet()
		const server = await relay()
		const { line, state } = lineOver(server, {})
		await until(() => line.up)
		server.down()
		await until(() => !line.up)
		await expect(line.send({ kind: 'renewed', call: 'x' })).rejects.toThrow()
		const { gains, losses } = state
		await Bun.sleep(1_500)
		expect([line.up, server.open.size, state]).toEqual([false, 0, { clients: 1, gains, losses }])
		await server.up()
		await until(() => state.gains > gains, 20_000)
		await line.send({ kind: 'renewed', call: 'x' })
		expect([state.clients, server.state.most <= 2]).toEqual([1, true])
	}, 30_000)

	test('is given up when its server falls silent, and the next one opens only once nothing is left of it', async () => {
		quiet()
		const server = await relay()
		const { line, state } = lineOver(server, { silentMs: 1_000, tellMs: 300 })
		await until(() => line.up)
		server.freeze(true)
		await until(() => !line.up)
		expect(state.clients).toBe(1)
		await expect(line.send({ kind: 'renewed', call: 'x' })).rejects.toThrow('in time')
		const { gains, losses } = state
		await until(() => state.clients >= 3)
		expect(state).toMatchObject({ gains, losses })
		server.freeze(false)
		await until(() => state.gains > gains)
		expect(server.state.most).toBeLessThanOrEqual(2)
		await line.close()
		await until(() => server.open.size === 0)
	}, 30_000)
})

describe.skipIf(url === '')('two processes of the operating system on one Postgres', () => {
	/** Ends with its input, which ends with this process. */
	const spawned = async (channel: string) => {
		const child = Bun.spawn([
			process.execPath,
			join(import.meta.dir, 'fixtures', 'live-process.ts'),
			JSON.stringify({ url, channel, key: key(7).toString('base64url') }),
		], {
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'inherit',
		})
		after(async () => {
			await child.stdin.end()
			await child.exited
		})
		const { value } = await child.stdout.getReader().read()
		const origin = `127.0.0.1:${Number(new TextDecoder().decode(value))}`
		return {
			pid: child.pid,
			origin,
			post: async (path: string, name: string) => (await fetch(`http://${origin}${path}`, { method: 'POST', body: name })).status,
		}
	}

	test('what one tells reaches the pages of the other', async () => {
		const channel = `live_test_${Bun.randomUUIDv7().replaceAll('-', '')}`
		const [a, b] = await Promise.all([spawned(channel), spawned(channel)])
		expect(new Set([a.pid, b.pid, process.pid]).size).toBe(3)
		const { page } = await listening(b.origin, 'ada', ['a'])
		await listening(a.origin, 'bob', ['a'])
		expect(await a.post('/publish', 'a')).toBe(204)
		expect(await page.next('changed')).toMatchObject({ topics: keys.topics(['a']) })
		expect(await a.post('/remove', 'ada')).toBe(204)
		await until(() => page.closed !== null)
		expect(page.closed).toBe(LIVE_CLOSE.removed)
	}, 30_000)
})

describe.skipIf(url === '')('an application served on Bun', () => {
	const serving = async (origin: string, more: Record<string, string>, app = liveApp()) => {
		const server = await serveContract(() => Promise.resolve({ default: app }), {
			...frameworkEnvFor(app),
			FABRIKA_IAM_ISSUER: origin,
			FABRIKA_APP_ID: 'notes',
			FABRIKA_APP_RUNTIME_DATABASE_URL: url,
			FABRIKA_PROXY_SECRET: PROXY_SECRET,
			PORT: String(await freePort()),
			...more,
		})
		after(() => server.stop())
		return server
	}
	const proxied = async (issuer: string, method: string, path: string, perms = [grant('notes.read')], app = liveApp()) => ({
		[PROXY_SECRET_HEADER]: PROXY_SECRET,
		[PROXY_TOKEN_HEADER]: await token('user', perms, undefined, issuer),
		[ENDPOINT_HEADER]: endpointHeaderFor(app, method, path) ?? '',
	})

	test('opens a connection behind the proxy only, renews it from another container, and lets it go when it stops', async () => {
		await keepingProcessEnvironment(async () => {
			const iam = serveStandInIam(liveApp())
			after(() => iam.stop())
			const held = { [FABRIKA_LIVE_KEYS]: key(9).toString('base64url') }
			const [a, b] = [await serving(iam.origin, held), await serving(iam.origin, held)]
			const socket = `127.0.0.1:${a.port}${LIVE_SOCKET_PATH}?v=1`
			const handshake = await proxied(iam.origin, 'GET', LIVE_SOCKET_PATH)
			const open = (headers: Record<string, string>) => fetch(`http://${socket}`, { headers })
			expect((await open({ ...handshake, [PROXY_SECRET_HEADER]: 'x' })).status).toBe(403)
			expect((await open({ ...handshake, [PROXY_TOKEN_HEADER]: 'x' })).status).toBe(401)
			expect((await open(await proxied(iam.origin, 'GET', LIVE_SOCKET_PATH, []))).status).toBe(403)

			const page = await connected(() => new Page(socket, handshake))
			const hello = await page.next('hello')
			const renewing = await proxied(iam.origin, 'POST', LIVE_RENEW_PATH)
			const renew = (port: number, connection = hello.connection) =>
				fetch(`http://127.0.0.1:${port}${LIVE_RENEW_PATH}`, {
					method: 'POST',
					headers: { ...renewing, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
					body: JSON.stringify({ connection }),
				})
			for (const { port } of [a, b]) expect((await renew(port)).status).toBe(200)
			await a.stop()
			await until(() => page.closed !== null)
			expect(page.closed).toBe(LIVE_CLOSE.restart)
			// The connection is nowhere, which no other container can know; what is no connection's id is refused by each.
			expect((await renew(b.port)).status).toBe(503)
			expect((await renew(b.port, 'none')).status).toBe(404)
		})
	}, 45_000)

	test('tells the other containers whom a request removed, also one that ends while the process stops', async () => {
		await keepingProcessEnvironment(async () => {
			const iam = serveStandInIam(liveApp())
			after(() => iam.stop())
			const held = { [FABRIKA_LIVE_KEYS]: key(10).toString('base64url') }
			const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
			const process = () =>
				removingApp(async () => {
					reached.resolve()
					await gate.promise
				})
			const [a, b] = [await serving(iam.origin, held, process()), await serving(iam.origin, held, process())]
			const app = process()
			const perms = [grant('notes.read'), grant('notes.write')]
			const handshake = await proxied(iam.origin, 'GET', LIVE_SOCKET_PATH, perms, app)
			const page = await connected(() => new Page(`127.0.0.1:${b.port}${LIVE_SOCKET_PATH}?v=1`, handshake))
			const removing = fetch(`http://127.0.0.1:${a.port}/api/people.remove`, {
				method: 'POST',
				headers: {
					...await proxied(iam.origin, 'POST', '/api/people.remove', perms, app),
					'Content-Type': 'application/json',
					'Sec-Fetch-Site': 'same-origin',
				},
				body: JSON.stringify({ person: 'user-1' }),
			})
			await reached.promise
			// Admitted on what the transaction under way takes away.
			const during = await connected(() => new Page(`127.0.0.1:${b.port}${LIVE_SOCKET_PATH}?v=1`, handshake))
			const stopped = a.stop()
			await Bun.sleep(200)
			expect([page.closed, during.closed]).toEqual([null, null])
			gate.resolve()
			expect((await removing).status).toBe(200)
			await stopped
			await until(() => page.closed !== null && during.closed !== null)
			expect([page.closed, during.closed]).toEqual([LIVE_CLOSE.removed, LIVE_CLOSE.removed])
		})
	}, 45_000)

	test('without the keys it has no hub, and neither with fewer connections than a job and the line need', async () => {
		await keepingProcessEnvironment(async () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			after(() => log.mockRestore())
			const iam = serveStandInIam(liveApp())
			after(() => iam.stop())
			const keyed = { [FABRIKA_LIVE_KEYS]: key(9).toString('base64url') }
			const asked = async (path: string, more: Record<string, string>) => {
				const { port } = await serving(iam.origin, more)
				const answer = await fetch(`http://127.0.0.1:${port}${path}`, { headers: await proxied(iam.origin, 'GET', path) })
				return { status: answer.status, body: await answer.text() }
			}
			expect((await asked(LIVE_SOCKET_PATH, {})).status).toBe(503)
			expect(log).not.toHaveBeenCalled()
			expect((await asked(LIVE_SOCKET_PATH, { ...keyed, FABRIKA_APP_DATABASE_CONNECTIONS: '3' })).status).toBe(503)
			expect(log.mock.calls.flat().join()).toContain('live_line_unaffordable')
			// Its pages are not told to wait for one either.
			const learns = async (connections: string) =>
				(await asked('/__fabrika-config.json', { ...keyed, FABRIKA_APP_DATABASE_CONNECTIONS: connections })).body
			expect([await learns('3'), await learns('4')]).toEqual([expect.stringContaining('"live":"poll"'), expect.stringContaining('"live":"socket"')])
		})
	}, 45_000)
})

describe('the line', () => {
	const line = (open: OpenChannel, held = keys, more: Partial<LineOptions> = {}) => {
		const heard: unknown[] = []
		let [gains, losses] = [0, 0]
		const made = new LiveLine({
			open,
			keys: held,
			receive: (message) => heard.push(message),
			heard: () => gains++,
			lost: () => losses++,
			beatMs: 30,
			retryMs: 10,
			...more,
		})
		after(() => made.close())
		made.start()
		return { line: made, heard, gains: () => gains, losses: () => losses }
	}
	const said = (principal: string): LineMessage => ({ kind: 'renewed', call: principal })
	const quiet = () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		after(() => log.mockRestore())
		return () => log.mock.calls.flat().join()
	}

	test('is up only while a process hears itself, and tells when it no longer does, all of it with one client', async () => {
		const logged = quiet()
		const wire = new Wire()
		wire.cut = true
		const { line: here, gains, losses } = line(wire.open)
		await Bun.sleep(80)
		expect([here.up, gains(), losses()]).toEqual([false, 0, 0])
		expect(logged()).toContain('live_line_down')
		wire.cut = false
		await until(() => here.up)
		wire.cut = true
		await until(() => !here.up)
		expect([gains(), losses()]).toEqual([1, 1])
		wire.cut = false
		await until(() => here.up)
		// Every beat after the first one says nothing new.
		await Bun.sleep(80)
		expect([gains(), wire.opened]).toEqual([2, 1])
	})

	test('begins anew when its client listens again, because nobody knows what was said meanwhile', async () => {
		const wire = new Wire()
		const { line: here, gains, losses } = line(wire.open)
		await until(() => here.up)
		for (const { listening } of wire.ends) listening()
		await until(() => gains() === 2)
		expect([here.up, losses(), wire.opened]).toEqual([true, 1, 1])
	})

	test('asks the same client to listen until it does', async () => {
		const logged = quiet()
		const wire = new Wire()
		let asked = 0
		const { line: here } = line(() => {
			const channel = wire.open()
			return {
				...channel,
				listen: (receive, listening) => ++asked < 4 ? Promise.reject(new Error('no server')) : channel.listen(receive, listening),
			}
		})
		await until(() => here.up)
		expect([asked, wire.opened]).toEqual([4, 1])
		expect(logged()).toContain('live_line_down')
	})

	test('replaces a client that fell silent, whether it listens or not, and one that takes no message in time', async () => {
		quiet()
		const wire = new Wire()
		const { line: here, losses } = line(wire.open, keys, { silentMs: 100 })
		await until(() => here.up)
		wire.silent = true
		await until(() => !here.up)
		expect([losses(), wire.opened]).toEqual([1, 1])
		await until(() => wire.opened > 2)
		wire.silent = false
		await until(() => here.up)
		expect(wire.clients.size).toBe(1)

		const { line: saying } = line(wire.open, keys, { tellMs: 50, silentMs: 100, beatMs: 60_000 })
		await until(() => saying.up)
		wire.silent = true
		const opened = wire.opened
		await expect(saying.send(said('a'))).rejects.toThrow('in time')
		expect(saying.up).toBe(false)
		wire.silent = false
		await until(() => saying.up)
		expect(wire.opened).toBeGreaterThan(opened)
		await saying.close()

		const { line: leaving } = line(wire.open, keys, { beatMs: 60_000 })
		await until(() => leaving.up)
		wire.silent = true
		const unsaid = expect(leaving.send(said('b'))).rejects.toThrow('closed')
		await leaving.close()
		await unsaid
	})

	test('waits with a removal for whoever is there, not for one that said goodbye or was silent for three beats', async () => {
		const wire = new Wire()
		const options = { beatMs: 200, removedMs: 100 }
		const { line: here } = line(wire.open, keys, options)
		const { line: leaves } = line(wire.open, keys, options)
		let dead = false
		const { line: dies, heard } = line(
			() => {
				const channel = wire.open()
				return { ...channel, send: (payloads) => dead ? Promise.resolve() : channel.send(payloads) }
			},
			keys,
			options,
		)
		await until(() => here.up && leaves.up && dies.up)
		// Whoever was there before it had the time to say so.
		await Bun.sleep(1_100)
		const ended = async () => {
			const asked = performance.now()
			return { done: await here.remove([{ principal: 'ada' }], 1), quick: performance.now() - asked < 90 }
		}
		expect(await ended()).toEqual({ done: true, quick: true })
		expect(heard).toMatchObject([{ kind: 'remove', at: 1, ends: [{ principal: 'ada' }] }])
		await leaves.close()
		expect(await ended()).toEqual({ done: true, quick: true })
		dead = true
		expect(await ended()).toEqual({ done: false, quick: false })
		await Bun.sleep(700)
		expect(await ended()).toEqual({ done: true, quick: true })
	})

	test('is down as soon as a beat cannot be sent, not only when the next one is due', async () => {
		quiet()
		const wire = new Wire()
		let fails = false
		const { line: here } = line(
			() => {
				const channel = wire.open()
				return { ...channel, send: (payloads) => fails ? Promise.reject(new Error('no server')) : channel.send(payloads) }
			},
			keys,
			{ beatMs: 1_000 },
		)
		await until(() => here.up)
		const since = Date.now()
		fails = true
		await until(() => !here.up)
		expect(Date.now() - since).toBeLessThan(1_800)
	})

	test('says again what failed at once, and only once more', async () => {
		const wire = new Wire()
		const { line: there, heard } = line(wire.open)
		let failures = 0
		const { line: here } = line(
			() => {
				const channel = wire.open()
				return { ...channel, send: (payloads) => failures-- > 0 ? Promise.reject(new Error('the connection is gone')) : channel.send(payloads) }
			},
			keys,
			{ beatMs: 60_000 },
		)
		await until(() => here.up && there.up)
		failures = 1
		await here.send(said('a'))
		failures = 2
		await expect(here.send(said('b'))).rejects.toThrow('gone')
		await here.send(said('c'))
		expect(heard).toEqual([said('a'), said('c')])
		expect(here.up).toBe(true)
	})

	test('opens no client beside one that does not end, says so, and hears nothing more of the one it gave up', async () => {
		const logged = quiet()
		const wire = new Wire()
		const closed = Promise.withResolvers<void>()
		const old: WireEnd[] = []
		const { line: here, heard, losses } = line(
			() => {
				const channel = wire.open()
				return {
					listen: async (receive, listening) => {
						old.push({ receive, listening, held: null })
						await channel.listen(receive, listening)
					},
					send: channel.send,
					close: async () => {
						await closed.promise
						await channel.close()
					},
				}
			},
			keys,
			{ silentMs: 100, closeMs: 50 },
		)
		const { line: there } = line(wire.open)
		await until(() => here.up && there.up)
		wire.silent = true
		await until(() => logged().includes('live_line_stuck'))
		// Well past every limit it has.
		await Bun.sleep(400)
		wire.silent = false
		await expect(here.send(said('a'))).rejects.toThrow('no client')
		for (const { listening } of old) listening()
		await until(() => there.up)
		await there.send(said('b'))
		expect([here.up, old.length, losses(), heard]).toEqual([false, 1, 1, []])
		closed.resolve()
		await until(() => here.up)
		old[0]?.listening()
		expect([here.up, losses(), old.length, logged().split('live_line_stuck').length]).toEqual([true, 1, 2, 2])
	})

	test('stands still for good when the end of its client failed', async () => {
		const logged = quiet()
		const wire = new Wire()
		const { line: here } = line(
			() => ({ ...wire.open(), close: () => Promise.reject(new Error('who knows')) }),
			keys,
			{ silentMs: 60, closeMs: 60_000 },
		)
		await until(() => here.up)
		wire.silent = true
		await until(() => logged().includes('live_line_stuck'))
		wire.silent = false
		await Bun.sleep(200)
		expect([here.up, wire.opened]).toEqual([false, 1])
		await expect(here.send(said('a'))).rejects.toThrow('no client')
		// It keeps no process from stopping either.
		await here.close()
	})

	test('so a process that hears nobody takes no page', async () => {
		const wire = new Wire()
		wire.cut = true
		const { origin } = processOf(wire.open)
		expect((await fetch(`http://${address(origin, 'ada')}`)).status).toBe(503)
	})

	test('is private to the environment: others on the medium read nothing and are not heard', async () => {
		const wire = new Wire()
		const [here, there] = [line(wire.open), line(wire.open)]
		const stranger = line(wire.open, new LiveKeys([key(8)]))
		await until(() => here.line.up && there.line.up && stranger.line.up)
		await stranger.line.send(said('ada'))
		for (const junk of ['', 'x', 'a:0:1:', 'a:0:2:x', 'a:1:2:x', 'a:0:1:AAAA', 'a:-1:1:x', `a:0:1:${'x'.repeat(100)}`]) {
			for (const end of wire.ends) end.receive(junk)
		}
		await here.line.send(said('ada'))
		expect(there.heard).toEqual([said('ada')])
		expect([here.heard, stranger.heard]).toEqual([[], []])
		expect(wire.sent.join()).not.toContain(Buffer.from('ada').toString('base64url'))
	})

	test('carries on both ways while a deploy exchanges the key', async () => {
		const wire = new Wire()
		const [before, during, after] = [[key(1)], [key(2), key(1)], [key(2)]].map((held) => line(wire.open, new LiveKeys(held)))
		if (before === undefined || during === undefined || after === undefined) throw new Error('no lines')
		await until(() => before.line.up && during.line.up && after.line.up)
		await before.line.send(said('1'))
		await during.line.send(said('2'))
		await after.line.send(said('3'))
		expect([before.heard, during.heard, after.heard]).toEqual([[said('2')], [said('1'), said('3')], [said('2')]])
	})
})
