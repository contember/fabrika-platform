// The hub of live connections in workerd (ADR-0105): the Durable Object the generated entry exports, over real sockets,
// reached as an application's Worker reaches it. What a runtime of its own shows: it sleeps, and nothing is lost.

import {
	ENDPOINT_HEADER,
	FABRIKA_LIVE_KEYS,
	FABRIKA_PROXY_SECRET,
	LIVE_RENEW_PATH,
	LIVE_SOCKET_PATH,
	PROXY_SECRET_HEADER,
	PROXY_TOKEN_HEADER,
} from '@fabrika/auth-core'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { LIVE_PING } from '../live/protocol'
import { endpointHeaderFor, frameworkEnvFor, grant, keySource, PROXY_SECRET, token } from './fixtures/implement/harness'
import { liveApp } from './fixtures/live-app'
import {
	address,
	after,
	caller,
	changed,
	cleaned,
	connected,
	grantOf,
	hubSuite,
	keys,
	listening,
	liveKey,
	Page,
	type Place,
	until,
} from './fixtures/live-pages'
import { join as enter, present, say, sees, shown } from './fixtures/live-rooms'
import { bundleWorker, serveWorkerd, type WorkerdServer } from './workerd-server'

const configOf = (rooms = '') =>
	`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "main", worker = .main), (name = "disk", disk = (path = ".", writable = true))],
	sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
	modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
	compatibilityDate = "2025-10-01",
	compatibilityFlags = ["nodejs_compat_v2"],
	durableObjectNamespaces = [(className = "FabrikaLive", uniqueKey = "live", enableSql = true)],
	durableObjectStorage = (localDisk = "disk"),
	bindings = [
		(name = "FABRIKA_LIVE", durableObjectNamespace = "FabrikaLive"),
		(name = "${FABRIKA_LIVE_KEYS}", text = "${liveKey(7).toString('base64url')}"),
		(name = "${FABRIKA_PROXY_SECRET}", text = "secret"),
		(name = "FABRIKA_RELEASE", text = "v1"),
		(name = "ROOMS", text = "${rooms}"),
	],
);
`

let bundle: string
beforeAll(() => {
	bundle = bundleWorker(join(import.meta.dir, 'fixtures', 'live-worker.ts'))
})

const serve = (rooms?: string) => serveWorkerd({ 'config.capnp': configOf(rooms), 'worker.mjs': bundle })

/** The hub behind a server, called as the application calls it. */
function placeOf({ host, output }: WorkerdServer): Place {
	const call = async (path: string, params: Record<string, string>, body?: object): Promise<boolean> => {
		const response = await fetch(`http://${host}${path}?${new URLSearchParams(params)}`, {
			method: 'POST',
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		})
		if (!response.ok) throw new Error(`${path} answered ${response.status}: ${output()}`)
		return (await response.json()) === true
	}
	return {
		origin: host,
		live: {
			renew: (connection, who) => call('/renew', { connection }, who),
			remove: async (ends, at) => void await call('/remove', { at: String(at) }, ends),
			publish: async (change) => void await call('/publish', {}, change),
		},
	}
}

describe('the object', () => {
	let server: WorkerdServer
	beforeAll(async () => {
		server = await serve()
	})
	afterAll(() => server.stop())

	// One object serves every test, as it serves an environment for good.
	hubSuite('awake', async () => {
		const place = placeOf(server)
		await place.live.remove([{ principal: 'ada' }, { principal: 'bob' }], Date.now())
		return place
	})
})

describe('asleep', () => {
	afterEach(cleaned)

	/** An object of its own, and how often a line of `live-worker.ts` was written for it. */
	const alone = async (rooms?: string) => {
		const server = await serve(rooms)
		after(() => server.stop())
		const count = (line: string) => server.output().split('\n').filter((written) => written.endsWith(line)).length
		return { ...placeOf(server), count }
	}
	/** workerd puts an object to sleep 10 s after its last event. */
	const SLEEPS_MS = 11_500

	const wokenByOthers = async () => {
		const { live, origin, count } = await alone()
		const { page, hello } = await listening(origin, 'ada', ['tasks'])
		const { page: other } = await listening(origin, 'bob', ['notes'])
		await Bun.sleep(SLEEPS_MS)
		await live.publish(changed('1', ['tasks']))
		expect(count('live: constructed')).toBe(2)
		expect(await page.next('changed')).toMatchObject({ topics: keys.topics(['tasks']) })
		expect([other.frames, page.closed, other.closed]).toEqual([[], null, null])
		expect(await live.renew(hello.connection, caller('bob'))).toBe(false)
		expect(await live.renew(hello.connection, caller('ada'))).toBe(true)
		// What it was told before it slept is still there for a page that comes back.
		const back = await connected(() => new Page(address(origin, 'ada')))
		expect((await back.next('hello')).epoch).toBe(hello.epoch)
	}

	const wokenByItself = async () => {
		const { origin, count } = await alone()
		const opened = Date.now()
		const { page } = await listening(origin, 'eva', ['a'])
		page.send({ type: 'sub', grants: [grantOf('eva', ['short'], { until: opened + SLEEPS_MS + 1_500 })] })
		await Bun.sleep(SLEEPS_MS)
		await page.settled()
		expect(count('live: constructed')).toBe(1)
		expect(await page.next('expired')).toMatchObject({ topics: keys.topics(['short']) })
		expect(Date.now() - opened).toBeLessThan(SLEEPS_MS + 2_500)
		expect(count('live: constructed')).toBe(2)
		await page.next('renew', 20_000)
		expect(Date.now() - opened).toBeGreaterThan(19_000)
		// Nobody is left: the alarm that is set fires once more and sets no other.
		page.socket.close()
		await page.ended()
		const set = count('live: alarm set')
		await Bun.sleep(6_000)
		expect(count('live: alarm set')).toBe(set)
	}

	/** A person alone in a room keeps nothing awake, though their page pings, and is still there for whoever comes. */
	const withARoom = async () => {
		const { live, origin, count } = await alone('yes')
		const ann = await present(origin, 'ann')
		say(ann, { typing: true, at: 'line 3' })
		// Until what they said of typing is over.
		await Bun.sleep(5_500)
		const pings = setInterval(() => ann.send(LIVE_PING), 5_000)
		after(() => clearInterval(pings))
		await Bun.sleep(SLEEPS_MS)
		expect(count('live: constructed')).toBe(1)
		const bob = await present(origin, 'bob')
		expect(count('live: constructed')).toBe(2)
		await sees(bob, ['ann'])
		expect(shown(bob)).toMatchObject([{ state: { typing: false, at: 'line 3' } }])
		await sees(ann, ['bob'])
		// Bob's page is looked at and does not ping, as one that lost its network; ann's does.
		await sees(ann, [], 20_000)
		expect([ann.closed, shown(bob)?.length]).toEqual([null, 1])
		bob.socket.close()
		await live.publish(changed('1', ['a']))
	}

	/** Everything a connection may hold at once, of letters that take two bytes: workerd refuses what does not fit beside a socket. */
	const full = async () => {
		const { origin } = await alone('yes')
		const page = await present(origin, 'eva')
		const at = 'ř'.repeat(240)
		for (let room = 1; room <= 8; room++) {
			enter(page, 'eva', String(room))
			say(page, { typing: true, at }, String(room))
			// A person says so much a second at most, and the hub hears no more.
			await Bun.sleep(200)
		}
		for (let grant = 0; grant < 12; grant++) {
			page.send({ type: 'sub', grants: [grantOf('eva', Array.from({ length: 100 }, (_, topic) => `${grant} ${topic}`))] })
		}
		await page.settled()
		expect((await page.next('full')).grants.length).toBeGreaterThan(0)
		const other = await present(origin, 'dan')
		await sees(other, ['eva'])
		for (let room = 1; room <= 8; room++) {
			enter(other, 'dan', String(room))
			await until(() => JSON.stringify(shown(other, String(room))?.[0]?.state) === JSON.stringify({ typing: false, at }), 10_000)
		}
		expect(page.closed).toBeNull()
	}

	test('a room it holds open lets it sleep, and is as it was when it wakes; a page that is silent is gone', async () => {
		await Promise.all([withARoom(), full()])
	}, 90_000)

	test('it answers pings without waking, wakes for a change, a renewal and the end of a grant, and forgets nobody', async () => {
		await Promise.all([wokenByOthers(), wokenByItself()])
	}, 60_000)
})

/** An application behind its proxy, whose hub is an object of its own beside it. */
const applicationConfig = (variables: Readonly<Record<string, string>>) =>
	`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "main", worker = .main), (name = "iam", worker = .iam), (name = "disk", disk = (path = ".", writable = true))],
	sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
	modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
	compatibilityDate = "2025-10-01",
	compatibilityFlags = ["nodejs_compat_v2"],
	durableObjectNamespaces = [
		(className = "FabrikaApplication", uniqueKey = "application", enableSql = true),
		(className = "FabrikaLiveObject", uniqueKey = "live", enableSql = true),
	],
	durableObjectStorage = (localDisk = "disk"),
	bindings = [
		(name = "FABRIKA_APPLICATION", durableObjectNamespace = "FabrikaApplication"),
		(name = "FABRIKA_LIVE", durableObjectNamespace = "FabrikaLiveObject"),
		(name = "IAM", service = (name = "iam", entrypoint = "Iam")),
		(name = "ASSETS", service = "iam"),
${Object.entries(variables).map(([name, value]) => `\t\t(name = "${name}", text = ${JSON.stringify(value)}),`).join('\n')}
	],
);
const iam :Workerd.Worker = (
	modules = [(name = "iam.mjs", esModule = embed "iam.mjs")],
	compatibilityDate = "2025-10-01",
	bindings = [(name = "JWKS", json = embed "jwks.json")],
);
`
const IAM = `import { WorkerEntrypoint } from 'cloudflare:workers'
export class Iam extends WorkerEntrypoint {
	getJwks() { return this.env.JWKS }
}
export default { fetch: () => new Response(null, { status: 404 }) }
`

describe('an application', () => {
	afterEach(cleaned)
	let worker: string
	beforeAll(() => {
		worker = bundleWorker(join(import.meta.dir, 'fixtures', 'live-app-worker.ts'))
	})

	for (const [name, variables] of [["on the object's SQLite", {}], ['on Postgres', { POSTGRES: 'yes' }]] as const) {
		test(`${name} opens a connection for whom its proxy admitted, and renews it`, async () => {
			const app = liveApp()
			const server = await serveWorkerd({
				'config.capnp': applicationConfig({
					...frameworkEnvFor(app),
					[FABRIKA_PROXY_SECRET]: PROXY_SECRET,
					[FABRIKA_LIVE_KEYS]: liveKey(7).toString('base64url'),
					...variables,
				}),
				'worker.mjs': worker,
				'iam.mjs': IAM,
				'jwks.json': JSON.stringify(await keySource.getJwks()),
			})
			after(() => server.stop())
			const proxied = async (method: string, path: string, perms = [grant('notes.read')]) => ({
				[PROXY_SECRET_HEADER]: PROXY_SECRET,
				[PROXY_TOKEN_HEADER]: await token('user', perms),
				[ENDPOINT_HEADER]: endpointHeaderFor(app, method, path) ?? '',
			})
			const socket = `${server.host}${LIVE_SOCKET_PATH}?v=1`
			const handshake = await proxied('GET', LIVE_SOCKET_PATH)
			const refused = async (headers: Record<string, string>) => (await fetch(`http://${socket}`, { headers })).status
			expect(await refused(handshake)).toBe(426)
			expect(await refused({ ...handshake, [PROXY_TOKEN_HEADER]: 'x' })).toBe(401)
			expect(await refused(await proxied('GET', LIVE_SOCKET_PATH, []))).toBe(403)
			// What the application tells its Worker is not for a page to say.
			expect(await refused({ upgrade: 'websocket', 'x-fabrika-live-admitted': 'e30' })).not.toBe(101)

			const page = new Page(socket, handshake)
			const { connection } = await page.next('hello')
			const renewing = await proxied('POST', LIVE_RENEW_PATH)
			const renew = async (id: string) => {
				const response = await fetch(`http://${server.host}${LIVE_RENEW_PATH}`, {
					method: 'POST',
					headers: { ...renewing, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
					body: JSON.stringify({ connection: id }),
				})
				return response.status
			}
			expect([await renew(connection), await renew('another')]).toEqual([200, 404])
		}, 20_000)
	}
})
