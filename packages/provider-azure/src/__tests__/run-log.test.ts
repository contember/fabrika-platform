// A registry run's log read while it grows: whole lines once each, an unreadable log that fails nothing, and a signed
// URL that stays in the reader.

import { describe, expect, test } from 'bun:test'
import { RUN_LOG_PAGE_BYTES, runLogReader } from '../azure/run-log'

const URL_OF_LOG = 'https://acrtaskprodweu042.blob.core.windows.net/logs/cf1/rawtext.log?sv=2023-11-03&sig=bG9n'
const live = new AbortController().signal

/** A blob that answers ranges as Blob Storage documents them, over text a test lets grow. */
function blob(change: { readonly answer?: (range: string) => Response | null; readonly url?: string | null } = {}) {
	const state = { text: '', asked: 0, ranges: [] as string[] }
	const reader = runLogReader(
		{
			runLogUrl: async () => {
				state.asked += 1
				return change.url === undefined ? URL_OF_LOG : change.url
			},
		},
		'cf1',
		{
			fetch: async (input, init) => {
				expect(input).toBe(URL_OF_LOG)
				expect(init).toMatchObject({ method: 'GET', redirect: 'manual' })
				const range = new Headers(init.headers).get('range') ?? ''
				state.ranges.push(range)
				const other = change.answer?.(range)
				if (other !== undefined && other !== null) return other
				const [, from = '', to = ''] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? []
				const bytes = new TextEncoder().encode(state.text)
				return Number(from) >= bytes.byteLength
					? new Response(null, { status: 416 })
					: new Response(bytes.slice(Number(from), Number(to) + 1), { status: 206 })
			},
		},
	)
	return { state, reader }
}

describe("a registry run's log", () => {
	test('is answered a whole line at a time, each once, and its last line when the run ended', async () => {
		const { state, reader } = blob()
		expect(await reader.next(false, live)).toEqual({ lines: [], state: 'end' })
		state.text = 'step 1\nstep 2: příliš'
		expect(await reader.next(false, live)).toEqual({ lines: ['step 1'], state: 'end' })
		state.text += ' dlouhý\r\n\nerror: no such file'
		expect(await reader.next(false, live)).toEqual({ lines: ['step 2: příliš dlouhý'], state: 'end' })
		expect(await reader.next(true, live)).toEqual({ lines: ['error: no such file'], state: 'end' })
		expect(await reader.next(true, live)).toEqual({ lines: [], state: 'end' })
		// One URL served all of it: a range past the end is no reason to ask for another.
		expect(state.asked).toBe(1)
	})

	test('goes on past a page, and cuts a line longer than one', async () => {
		const { state, reader } = blob()
		state.text = `${'a'.repeat(RUN_LOG_PAGE_BYTES - 2)}\n${'b'.repeat(RUN_LOG_PAGE_BYTES + 5)}\nend\n`
		const pages = [await reader.next(false, live), await reader.next(false, live), await reader.next(false, live)]
		expect(pages.map((page) => page.state)).toEqual(['more', 'more', 'end'])
		expect(pages.map(({ lines }) => lines.map((line) => line.length))).toEqual([[RUN_LOG_PAGE_BYTES - 2], [RUN_LOG_PAGE_BYTES], [5, 3]])
	})

	test('masks a signature and drops what steers a terminal', async () => {
		const { state, reader } = blob()
		state.text = `\u001b[31mfailed\u001b[0m to fetch https://x.blob.core.windows.net/c/b?sv=1&sig=c2VjcmV0&se=2\u0007\n`
		expect((await reader.next(false, live)).lines).toEqual(['failed to fetch https://x.blob.core.windows.net/c/b?sv=1&sig=…&se=2'])
		// As JSON prints a URL, under another cloud's name, and with the one-character form of an escape sequence's start.
		state.text += '{"url":"https://x/b?sv=1\\u0026sig=c2VjcmV0\\u0026se=2"}\n\u009bhttps://y/b?X-Amz-Signature=c2VjcmV0&a=1\ndesign=flat\n'
		expect((await reader.next(false, live)).lines).toEqual([
			'{"url":"https://x/b?sv=1\\u0026sig=…\\u0026se=2"}',
			'https://y/b?X-Amz-Signature=…&a=1',
			'design=flat',
		])
	})

	test('that cannot be read has no lines, throws nothing and asks for its URL again', async () => {
		const answers: readonly (() => Response)[] = [
			() => new Response(null, { status: 403 }),
			() => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
			() => {
				throw new Error(`unreachable ${URL_OF_LOG}`)
			},
		]
		for (const answer of answers) {
			const { state, reader } = blob({ answer })
			expect(await reader.next(false, live)).toEqual({ lines: [], state: 'unread' })
			await reader.next(true, live)
			expect(state.asked).toBe(2)
		}
		// A server that ignores the range would repeat the log from its start.
		let whole = false
		const { state, reader } = blob({ answer: () => (whole ? new Response('one\ntwo\n', { status: 200 }) : null) })
		state.text = 'one\n'
		await reader.next(false, live)
		whole = true
		expect((await reader.next(false, live)).lines).toEqual([])
	})

	test('is asked for only at a signed blob URL', async () => {
		for (const url of [null, 'https://evil.example/logs/cf1?sig=x', 'http://acrtask.blob.core.windows.net/logs/cf1?sig=x']) {
			const { state, reader } = blob({ url })
			expect(await reader.next(true, live)).toEqual({ lines: [], state: 'unread' })
			expect(state.ranges).toEqual([])
		}
	})
})
