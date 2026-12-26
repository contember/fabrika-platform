// What a browser gets of a stored recording, once for every way to it: the application alone, behind Caddy, and behind
// the proxy Worker in front of the application's Durable Object. `Range`, the refusals, and files nobody verified.

import type { PermissionEntry } from '@fabrika/auth-core'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { sampleFile } from '../../testing/sample-file'
import { grant } from './implement/harness'
import { bytesOf, pattern } from './object-ranges'
import type { ObjectServer } from './object-server'

export interface MediaRequest {
	readonly method?: string
	/** What the person may do; `null`: nobody is signed in. */
	readonly perms: readonly PermissionEntry[] | null
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: string | FormData
	readonly signal?: AbortSignal
}

/** One way to the media application (`media-fixture`). */
export interface MediaTarget {
	fetch(path: string, request: MediaRequest): Promise<Response>
	/** Set where a proxy stands before the application: it answers what no endpoint serves. */
	readonly proxied?: boolean
	/** Takes everything from the session of a request with these `perms`, where the target has sessions. */
	readonly withdraw?: (perms: readonly PermissionEntry[]) => void
	close(): Promise<void>
}

const within = (workspace: string) => ['media.read', 'media.write'].map((action) => grant(action, { type: 'workspace', value: workspace }))
export const OWNER = within('w1')
/** Signed in, and may read recordings, only not these. */
export const STRANGER = within('w2')

const SIZE = 200_000
/** An MP4's first bytes, then bytes that tell their position. */
const RECORDING = (() => {
	const bytes = pattern(SIZE)
	bytes.set(sampleFile('recordings', ['video/mp4']).bytes.subarray(0, 20))
	return bytes
})()
const PAGE = new TextEncoder().encode('<!doctype html><script>alert(document.domain)</script>')
const DRAWING = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')
const tagOf = (bytes: Uint8Array): string => `"${createHash('sha256').update(bytes).digest('hex')}"`

/** Headers that differ from one answer to the next, whatever it says; a login's carry the path asked for and its state. */
const VARYING = new Set(['date', 'x-fabrika-request-id', 'location', 'set-cookie'])

/** All a client can tell of an answer. */
export async function everythingTold(response: Response) {
	return {
		status: response.status,
		headers: [...response.headers].filter(([name]) => !VARYING.has(name)).sort(([left], [right]) => left.localeCompare(right)),
		body: await response.text(),
	}
}

export async function addMedia(
	target: MediaTarget,
	files: Readonly<Record<string, { readonly bytes: Uint8Array<ArrayBuffer>; readonly type: string; readonly name: string }>>,
): Promise<string> {
	const form = new FormData()
	form.append('input', JSON.stringify({ workspaceId: 'w1' }))
	for (const [field, { bytes, type, name }] of Object.entries(files)) form.append(field, new File([bytes], name, { type }))
	const added = await target.fetch('/api/media.add', { method: 'POST', perms: OWNER, body: form })
	const body: unknown = await added.json()
	const result: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'result') : undefined
	const id: unknown = typeof result === 'object' && result !== null ? Reflect.get(result, 'id') : undefined
	if (added.status !== 200 || typeof id !== 'string') throw new Error(`media.add answered ${added.status}: ${JSON.stringify(body)}`)
	return id
}

/** With `objects`, the target's object store is a stand-in that can answer wrong and counts the reads a client left. */
export function describeMediaRanges(label: string, open: () => Promise<MediaTarget>, objects?: ObjectServer): void {
	describe(`a recording played: ${label}`, () => {
		let opened:
			| { readonly target: MediaTarget; readonly recording: string; readonly page: string; readonly drawing: string; readonly clip: string }
			| null = null
		const at = () => {
			if (opened === null) throw new Error('the target is not open')
			return opened
		}
		let target: MediaTarget | null = null
		beforeAll(async () => {
			target = await open()
			opened = {
				target,
				recording: await addMedia(target, { recording: { bytes: RECORDING, type: 'video/mp4', name: 'talk.mp4' } }),
				// The type is what the client says, over bytes it chose.
				page: await addMedia(target, { original: { bytes: PAGE, type: 'text/html', name: 'page.html' } }),
				drawing: await addMedia(target, { original: { bytes: DRAWING, type: 'image/svg+xml', name: 'drawing.svg' } }),
				clip: await addMedia(target, { clip: { bytes: RECORDING, type: 'video/mp4', name: 'clip.mp4' } }),
			}
		}, 30_000)
		afterAll(async () => {
			// Also when an upload failed before the suite was ready.
			await target?.close()
		})

		const get = async (path: string, headers: Readonly<Record<string, string>> = {}, perms: readonly PermissionEntry[] | null = OWNER) =>
			await at().target.fetch(path, { perms, headers })
		const post = async (procedure: string, input: unknown, headers: Readonly<Record<string, string>> = {}) =>
			await at().target.fetch(`/api/media.${procedure}`, {
				method: 'POST',
				perms: OWNER,
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify(input),
			})
		const recording = () => `/api/media.recording?id=${at().recording}`
		const told = async (response: Response) => ({
			status: response.status,
			range: response.headers.get('Content-Range'),
			bytes: await bytesOf(response.body ?? new Blob([]).stream()),
		})

		test('a range answers those bytes with the treatment every download has', async () => {
			for (
				const [range, offset, end] of [['0-0', 0, 0], ['-500', SIZE - 500, SIZE - 1], ['150000-', 150_000, SIZE - 1]] satisfies [string, number, number][]
			) {
				const answer = await get(recording(), { Range: `bytes=${range}` })
				const headers = Object.fromEntries(
					['Accept-Ranges', 'ETag', 'Content-Type', 'Content-Disposition', 'X-Content-Type-Options', 'Content-Security-Policy', 'Cache-Control'].map(
						(name) => [name, answer.headers.get(name)],
					),
				)
				expect(headers).toEqual({
					'Accept-Ranges': 'bytes',
					ETag: tagOf(RECORDING),
					'Content-Type': 'video/mp4',
					'Content-Disposition': "attachment; filename*=UTF-8''talk.mp4",
					'X-Content-Type-Options': 'nosniff',
					'Content-Security-Policy': "sandbox; default-src 'none'",
					'Cache-Control': 'private, no-store',
				})
				expect(await told(answer)).toEqual({ status: 206, range: `bytes ${offset}-${end}/${SIZE}`, bytes: RECORDING.slice(offset, end + 1) })
			}
		})

		test('no range, two ranges and an If-Range of older bytes answer the whole file', async () => {
			const whole = { status: 200, range: null, bytes: RECORDING }
			expect(await told(await get(recording()))).toEqual(whole)
			expect(await told(await get(recording(), { Range: 'bytes=0-0,5-9' }))).toEqual(whole)
			expect(await told(await get(recording(), { Range: 'bytes=0-9', 'If-Range': tagOf(PAGE) }))).toEqual(whole)
			const held = await told(await get(recording(), { Range: 'bytes=0-9', 'If-Range': tagOf(RECORDING) }))
			expect(held).toEqual({ status: 206, range: `bytes 0-9/${SIZE}`, bytes: RECORDING.slice(0, 10) })
		})

		test('a range past the end answers 416 with the size, to who may read the file', async () => {
			const answer = await get(recording(), { Range: `bytes=${SIZE}-` })
			expect([answer.status, answer.headers.get('Content-Range')]).toEqual([416, `bytes */${SIZE}`])
			expect(answer.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
			expect(await answer.json()).toMatchObject({ error: { type: 'range_not_satisfiable' } })
		})

		test('who may not read the file is told what a file that does not exist answers, whatever the range', async () => {
			const missing = `/api/media.recording?id=${crypto.randomUUID()}`
			const ranges = [undefined, 'bytes=0-0', 'bytes=-1', `bytes=${SIZE}-`, `bytes=${SIZE - 1}-`, 'bytes=0-0,5-9', 'nonsense']
			for (const perms of [STRANGER, null]) {
				for (const range of ranges) {
					const headers: Record<string, string> = range === undefined ? {} : { Range: range, 'If-Range': tagOf(RECORDING) }
					const refused = await everythingTold(await get(recording(), headers, perms))
					expect([range, refused]).toEqual([range, await everythingTold(await get(missing, headers, perms))])
					expect(refused.status).toBe(perms !== null ? 404 : at().target.proxied === true ? 302 : 401)
					expect(refused.headers.map(([name]) => name)).not.toContain('content-range')
					expect(JSON.stringify(refused)).not.toContain(String(SIZE))
					expect(JSON.stringify(refused)).not.toContain(tagOf(RECORDING).slice(1, 20))
				}
			}
		})

		test('each range is decided on its own: once the access or the reference is gone, the next one is refused', async () => {
			expect((await told(await get(recording(), { Range: 'bytes=0-9' }))).status).toBe(206)
			expect((await told(await get(recording(), { Range: 'bytes=10-19' }, STRANGER))).status).toBe(404)
			const { withdraw } = at().target
			if (withdraw !== undefined) {
				const session = [...OWNER, grant('media.read', { type: 'workspace', value: crypto.randomUUID() })]
				const next = async (range: string) => (await told(await get(recording(), { Range: range }, session))).status
				expect([await next('bytes=0-9'), await next('bytes=10-19')]).toEqual([206, 206])
				withdraw(session)
				expect([await next('bytes=20-29'), await next(`bytes=${SIZE}-`)]).toEqual([403, 403])
			}
			const id = await addMedia(at().target, { recording: { bytes: RECORDING, type: 'video/mp4', name: 'gone.mp4' } })
			const path = `/api/media.recording?id=${id}`
			const first = await get(path, { Range: 'bytes=0-9' })
			expect((await told(first)).status).toBe(206)
			const detached = await post('detach', { id })
			expect(detached.status).toBe(200)
			const next = await get(path, { Range: 'bytes=10-19', 'If-Range': first.headers.get('ETag') ?? '' })
			expect([next.status, next.headers.get('Content-Range')]).toEqual([404, null])
		})

		test('a file nobody verified is only ever an unknown attachment, whole, in part and past its end', async () => {
			for (
				const [id, bytes, name] of [[at().page, PAGE, 'page.html'], [at().drawing, DRAWING, 'drawing.svg']] satisfies [string, Uint8Array, string][]
			) {
				for (
					const [range, status] of [[undefined, 200], ['bytes=0-', 206], ['bytes=15-22', 206], ['bytes=9000-', 416]] satisfies [
						string | undefined,
						number,
					][]
				) {
					const answer = await get(`/api/media.original?id=${id}`, range === undefined ? {} : { Range: range })
					expect([range, answer.status]).toEqual([range, status])
					expect(answer.headers.get('X-Content-Type-Options')).toBe('nosniff')
					expect(answer.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
					if (status === 416) {
						expect(answer.headers.get('Content-Type')).toStartWith('application/json')
						continue
					}
					expect(answer.headers.get('Content-Type')).toBe('application/octet-stream')
					expect(answer.headers.get('Content-Disposition')).toBe(`attachment; filename*=UTF-8''${name}`)
					expect(await bytesOf(answer.body ?? new Blob([]).stream())).toEqual(range === 'bytes=15-22' ? bytes.slice(15, 23) : bytes)
				}
				const info = await post('info', { id })
				expect(await info.json()).toMatchObject({ result: { original: { name, type: 'application/octet-stream', opaque: true } } })
			}
		})

		test('a kind without ranges, and a file a mutation answers, are whole and promise no range', async () => {
			const clip = await get(`/api/media.clip?id=${at().clip}`, { Range: 'bytes=0-9' })
			const taken = await post('take', { id: at().recording }, { Range: 'bytes=0-9' })
			for (const answer of [clip, taken]) {
				expect([answer.headers.get('Accept-Ranges'), answer.headers.get('ETag')]).toEqual(['none', null])
				expect(await told(answer)).toEqual({ status: 200, range: null, bytes: RECORDING })
			}
		})

		test('a HEAD selects no endpoint, so it says of a file what it says of any path', async () => {
			for (const perms of [OWNER, STRANGER, null]) {
				const head = async (path: string) => {
					// The body names the path, and no server sends it to a HEAD.
					const { status, headers } = await everythingTold(await at().target.fetch(path, { method: 'HEAD', perms, headers: { Range: 'bytes=0-0' } }))
					return { status, headers }
				}
				const answer = await head(recording())
				expect(answer).toEqual(await head('/api/media.nothing'))
				expect(answer.status).toBe(at().target.proxied === true ? 403 : 404)
				expect(answer.headers.map(([name]) => name)).not.toContain('content-range')
				expect(answer.headers.map(([name]) => name)).not.toContain('etag')
			}
		})

		test('a client that leaves in the middle of a range ends its read, and the next range is served', async () => {
			const { target } = at()
			const id = await addMedia(target, {
				recording: { bytes: Uint8Array.from([...RECORDING.subarray(0, 20), ...pattern(4_000_000)]), type: 'video/mp4', name: 'long.mp4' },
			})
			const before = objects?.left()
			const leaving = new AbortController()
			const answer = await target.fetch(`/api/media.recording?id=${id}`, { perms: OWNER, headers: { Range: 'bytes=20-' }, signal: leaving.signal })
			expect(answer.status).toBe(206)
			const reader = answer.body?.getReader()
			expect((await reader?.read())?.value?.at(1)).toBe(pattern(2)[1])
			await reader?.cancel().catch(() => undefined)
			leaving.abort()
			if (objects !== undefined && before !== undefined) {
				for (let waited = 0; objects.left() === before && waited < 300; waited++) await Bun.sleep(10)
				expect(objects.left()).toBe(before + 1)
			}
			expect(await told(await get(recording(), { Range: 'bytes=0-9' }))).toMatchObject({ status: 206, bytes: RECORDING.slice(0, 10) })
		}, 15_000)

		if (objects === undefined) return

		test('an object store that sends fewer or more bytes than it said breaks the download', async () => {
			try {
				for (const fault of ['short', 'long'] as const) {
					objects.fault = fault
					let received: number | 'broken' = 'broken'
					try {
						received = (await bytesOf((await get(recording(), { Range: 'bytes=0-149999' })).body ?? new Blob([]).stream())).byteLength
					} catch {
						// The client sees that the answer did not end.
					}
					expect([fault, received]).toEqual([fault, 'broken'])
				}
				for (const fault of ['whole', 'other range'] as const) {
					objects.fault = fault
					expect([fault, (await get(recording(), { Range: 'bytes=0-9' })).status]).toEqual([fault, 500])
				}
			} finally {
				objects.fault = null
			}
		})
	})
}
