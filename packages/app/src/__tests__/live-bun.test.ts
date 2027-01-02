// The hub of live connections in a Bun process (ADR-0105), over real sockets: one process alone, two that hear each
// other, and two that stop to. Between processes it runs over a channel of the test's own, and over Postgres `NOTIFY`
// when `FABRIKA_TEST_POSTGRES_URL` is set.

import { serveContract } from '@fabrika/app/bun'
import { ENDPOINT_HEADER, FABRIKA_LIVE_KEYS, LIVE_RENEW_PATH, LIVE_SOCKET_PATH, PROXY_SECRET_HEADER, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations'
import { openPostgresChannel } from '@fabrika/db/postgres'
import { applicationRuntimeUrl, definePostgresApplicationMigrations, dropApplicationDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { connect, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { BunLive, type LiveSocketData } from '../live/bun'
import { LiveKeys } from '../live/grant'
import { type Channel, type LineMessage, type LineOptions, LiveLine, type OpenChannel } from '../live/line'
import { LIVE_CLOSE, LIVE_LIMITS } from '../live/protocol'
import type { RoomRules } from '../live/rooms'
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
import { RULES } from './fixtures/live-room-rules'
import { join as enter, present, say, sees, shown } from './fixtures/live-rooms'
import { freePort } from './workerd-server'

const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''

afterEach(cleaned)

/** A process: a server whose handshakes are admitted as the person their address names. */
function processOf(channel: OpenChannel | null, held = keys, askedAt?: () => number, rules?: RoomRules) {
	const live = new BunLive({ keys: held, release: 'v1', channel })
	if (rules !== undefined) live.present(rules)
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

describe('rooms of two processes', () => {
	test('whoever went is gone for the other one also when the line took that only at a later try', async () => {
		const wire = new Wire()
		let refused = 0
		let refuses = false
		const { origin } = processOf(
			() => {
				const channel = wire.open()
				return {
					...channel,
					send: async (payloads) => {
						if (refuses) {
							refused++
							throw new Error('not taken')
						}
						await channel.send(payloads)
					},
				}
			},
			keys,
			undefined,
			RULES,
		)
		const other = processOf(wire.open, keys, undefined, RULES)
		const [ann, bob] = [await present(other.origin, 'ann'), await present(origin, 'bob')]
		await sees(ann, ['bob'])
		refuses = true
		bob.socket.close()
		await until(() => refused >= 2)
		await Bun.sleep(50)
		refuses = false
		await sees(ann, [], 5_000)
	}, 15_000)
})

test('a process that began a moment ago does not end the search for who looks at the application', async () => {
	const wire = new Wire()
	const holding = processOf(wire.open, keys, undefined, RULES)
	await present(holding.origin, 'ann')
	const asking = new BunLive({ keys, release: null, channel: wire.open })
	after(() => asking.stop())
	// The one that knows of nobody answers first, and the one that holds the page later.
	const late = wire.hold(0)
	const fresh = processOf(wire.open, keys, undefined, RULES)
	await connected(() => new Page(address(fresh.origin, 'eva')))
	const looking = asking.visible(['ann'])
	await Bun.sleep(200)
	late()
	expect(await looking).toEqual(['ann'])
})

describe('rooms of one process', () => {
	test('a page that closes is gone within a second, and nobody is asked who looks where nobody else runs', async () => {
		const { live, origin } = processOf(null, keys, undefined, RULES)
		const [ann, bob] = [await present(origin, 'ann'), await present(origin, 'bob')]
		await sees(ann, ['bob'])
		enter(bob, 'bob', '2')
		expect([...await live.visible(['ann', 'bob', 'cyd'])].sort()).toEqual(['ann', 'bob'])
		bob.socket.close()
		await sees(ann, [], 1_000)
		expect(await live.visible(['ann', 'bob'])).toEqual(['ann'])
	}, 20_000)

	test('a job asks a medium that says nothing for a second and no longer', async () => {
		const wire = new Wire()
		wire.silent = true
		const job = new BunLive({ keys, release: null, channel: wire.open })
		after(() => job.stop())
		const asked = Date.now()
		expect(await job.visible(['ann'])).toEqual([])
		expect(Date.now() - asked).toBeLessThan(1_500)
	})
})

describe('an end, where another process holds the page', () => {
	test('a process that the line brings everything late tells of no change after an end, whoever told the two', async () => {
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

		test('people in one room see each other wherever each of them is, and whoever closes the page or loses the process is gone', async () => {
			const open = medium()
			const roomy = () => processOf(open, keys, undefined, RULES)
			const [a, b] = [roomy(), roomy()]
			const [ann, bob] = [await present(a.origin, 'ann'), await present(b.origin, 'bob')]
			await sees(ann, ['bob'])
			await sees(bob, ['ann'])
			// The last word is the one that stays, however close they follow.
			for (let n = 0; n < 2; n++) say(bob, { typing: n === 1, at: `line ${n}` })
			await until(() => JSON.stringify(shown(ann)?.[0]?.state) === JSON.stringify({ typing: true, at: 'line 1' }))
			// One that hears the others only from now on is told who is there already.
			const c = roomy()
			const cyd = await present(c.origin, 'cyd')
			await sees(cyd, ['ann', 'bob'])
			const closed = Date.now()
			bob.socket.close()
			await sees(ann, ['cyd'])
			await sees(cyd, ['ann'])
			expect(Date.now() - closed).toBeLessThan(1_000)
			await c.live.stop()
			await sees(ann, [], 1_000)
		}, 30_000)

		test('who looks at a page is known in every process, and in one that serves none, within a second', async () => {
			const open = medium()
			const roomy = () => processOf(open, keys, undefined, RULES)
			const [a, b] = [roomy(), roomy()]
			await present(a.origin, 'ann')
			const bob = await present(b.origin, 'bob')
			await listening(b.origin, 'cyd', ['a'])
			const job = new BunLive({ keys, release: null, channel: open })
			job.present(RULES)
			after(() => job.stop())
			// A job's process asks as often as it likes, and listens once.
			for (const live of [a.live, job, job]) {
				const many = Array.from({ length: 400 }, (_, index) => `nobody with a long name ${index}`)
				expect([...await live.visible(['ann', 'bob', 'cyd', 'dan', ...many])].sort()).toEqual(['ann', 'bob'])
			}
			bob.send({ type: 'page', visible: false })
			await bob.settled()
			const asked = Date.now()
			expect(await a.live.visible(['bob'])).toEqual([])
			expect(Date.now() - asked).toBeLessThan(1_500)
		}, 30_000)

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
		await expect(line.send({ kind: 'remove', at: 1, ends: [] })).rejects.toThrow()
		const { gains, losses } = state
		await Bun.sleep(1_500)
		expect([line.up, server.open.size, state]).toEqual([false, 0, { clients: 1, gains, losses }])
		await server.up()
		await until(() => state.gains > gains, 20_000)
		await line.send({ kind: 'remove', at: 1, ends: [] })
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
		await expect(line.send({ kind: 'remove', at: 1, ends: [] })).rejects.toThrow('in time')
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

	test('who is in a room of one is in the same room of the other', async () => {
		const channel = `live_test_${Bun.randomUUIDv7().replaceAll('-', '')}`
		const [a, b] = await Promise.all([spawned(channel), spawned(channel)])
		const [ann, bob] = [await present(a.origin, 'ann'), await present(b.origin, 'bob')]
		await sees(ann, ['bob'], 10_000)
		await sees(bob, ['ann'], 10_000)
		say(bob, { typing: true })
		await until(() => shown(ann)?.[0]?.state['typing'] === true)
		expect(await a.post('/remove', 'bob')).toBe(204)
		await sees(ann, [])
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
			// Whom it lets go of is written down, so its database has the tables of the framework as after a deploy.
			const appId = `live-${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
			const framework = { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS }
			await definePostgresApplicationMigrations({ appId, directory: '/unused', framework }).migrate(url, [{
				name: '20261225120000_rooms.sql',
				sql: 'create table rooms (id text primary key)',
			}])
			after(() => dropApplicationDatabase(url, appId))
			const held = {
				[FABRIKA_LIVE_KEYS]: key(10).toString('base64url'),
				FABRIKA_APP_ID: appId,
				FABRIKA_APP_RUNTIME_DATABASE_URL: applicationRuntimeUrl(url, appId),
			}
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
	const remove = (principal: string): LineMessage => ({ kind: 'remove', at: 1, ends: [{ principal }] })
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
		await expect(saying.send(remove('a'))).rejects.toThrow('in time')
		expect(saying.up).toBe(false)
		wire.silent = false
		await until(() => saying.up)
		expect(wire.opened).toBeGreaterThan(opened)
		wire.silent = true
		const unsaid = expect(saying.send(remove('b'))).rejects.toThrow('closed')
		await saying.close()
		await unsaid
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
		await here.send(remove('a'))
		failures = 2
		await expect(here.send(remove('b'))).rejects.toThrow('gone')
		await here.send(remove('c'))
		expect(heard).toEqual([remove('a'), remove('c')])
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
		await expect(here.send(remove('a'))).rejects.toThrow('no client')
		for (const { listening } of old) listening()
		await until(() => there.up)
		await there.send(remove('b'))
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
		await expect(here.send(remove('a'))).rejects.toThrow('no client')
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
		const stranger = line(wire.open, new LiveKeys([key(8)], ''))
		await until(() => here.line.up && there.line.up && stranger.line.up)
		await stranger.line.send(remove('ada'))
		for (const junk of ['', 'x', 'a:0:1:', 'a:0:2:x', 'a:1:2:x', 'a:0:1:AAAA', 'a:-1:1:x', `a:0:1:${'x'.repeat(100)}`]) {
			for (const end of wire.ends) end.receive(junk)
		}
		await here.line.send(remove('ada'))
		expect(there.heard).toEqual([remove('ada')])
		expect([here.heard, stranger.heard]).toEqual([[], []])
		expect(wire.sent.join()).not.toContain(Buffer.from('ada').toString('base64url'))
	})

	test('carries on both ways while a deploy exchanges the key', async () => {
		const wire = new Wire()
		const [before, during, after] = [[key(1)], [key(2), key(1)], [key(2)]].map((held) => line(wire.open, new LiveKeys(held, '')))
		if (before === undefined || during === undefined || after === undefined) throw new Error('no lines')
		await until(() => before.line.up && during.line.up && after.line.up)
		await before.line.send(remove('1'))
		await during.line.send(remove('2'))
		await after.line.send(remove('3'))
		expect([before.heard, during.heard, after.heard]).toEqual([[remove('2')], [remove('1'), remove('3')], [remove('2')]])
	})
})
