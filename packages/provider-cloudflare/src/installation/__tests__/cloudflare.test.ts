import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { findZone, listAccounts, selectAccount, verifyToken } from '../cloudflare'

const realFetch = globalThis.fetch
const fetchMock = spyOn(globalThis, 'fetch')
afterEach(() => fetchMock.mockReset())
afterAll(() => fetchMock.mockRestore())

describe('Cloudflare response boundaries', () => {
	test('filters malformed entries and projects only consumed fields, without trimming strings', async () => {
		fetchMock.mockResolvedValue(Response.json({
			success: true,
			result: [null, [], { id: 1, name: 'bad' }, { id: '', name: ' padded ', extra: true }, { id: 'two', name: 'Second' }],
		}))
		expect(await listAccounts('token')).toEqual([{ id: '', name: ' padded ' }, { id: 'two', name: 'Second' }])
	})

	test('a non-list account result is an empty list', async () => {
		fetchMock.mockResolvedValueOnce(Response.json({ success: true, result: {} }))
		expect(await listAccounts('token')).toEqual([])
	})

	test('zone lookup only considers the first result', async () => {
		fetchMock.mockResolvedValueOnce(Response.json({ success: true, result: [null, { id: 'z', name: 'example.com' }] }))
		expect(await findZone('token', 'app.example.com')).toBeNull()
		fetchMock.mockResolvedValueOnce(Response.json({ success: true, result: [{ id: 'z', name: 'example.com', extra: true }] }))
		expect(await findZone('token', 'app.example.com')).toEqual({ id: 'z', name: 'example.com' })
	})

	test('envelope failures preserve status and first string error, including an empty message', async () => {
		fetchMock.mockResolvedValueOnce(Response.json({ success: 'true' }, { status: 403 }))
		await expect(listAccounts('token')).rejects.toThrow('Listing accounts: unexpected Cloudflare response (HTTP 403).')
		fetchMock.mockResolvedValueOnce(Response.json({ success: false, errors: [null, { message: 1 }, { message: '' }, { message: 'later' }] }))
		await expect(listAccounts('token')).rejects.toThrow('Listing accounts failed: ')
		fetchMock.mockResolvedValueOnce(Response.json({ success: true }, { status: 500 }))
		await expect(listAccounts('token')).rejects.toThrow('Listing accounts failed: HTTP 500')
	})

	test('token verification falls back from account to user and never throws', async () => {
		fetchMock.mockResolvedValueOnce(Response.json({ success: true, result: { status: 1 } }))
		fetchMock.mockResolvedValueOnce(Response.json({ success: true, result: { status: 'active', extra: true } }))
		// The account id stays one path segment, whatever it holds.
		expect(await verifyToken('token', 'acc/ount?x')).toBe(true)
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			'https://api.cloudflare.com/client/v4/accounts/acc%2Fount%3Fx/tokens/verify',
			'https://api.cloudflare.com/client/v4/user/tokens/verify',
		])
		fetchMock.mockRejectedValueOnce(new Error('offline'))
		expect(await verifyToken('token')).toBe(false)
	})

	test('an account-owned token verifies on its account alone, and the user endpoint that refuses it is never asked', async () => {
		const cloudflare = (input: string | URL | Request): Promise<Response> =>
			Promise.resolve(
				(input instanceof Request ? input.url : String(input)).includes('/accounts/')
					? Response.json({ success: true, result: { status: 'active' } })
					: Response.json({ success: false, errors: [{ message: 'Invalid API Token' }] }, { status: 401 }),
			)
		fetchMock.mockImplementation(Object.assign(cloudflare, { preconnect: realFetch.preconnect }))
		expect(await verifyToken('token', 'account')).toBe(true)
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://api.cloudflare.com/client/v4/accounts/account/tokens/verify'])
		// Without the account id only the user endpoint is left, which does not see an account-owned token.
		expect(await verifyToken('token')).toBe(false)
	})

	test.each([307, 308])('a %d from the API is not followed, so the token stays put and the envelope check fails', async (status) => {
		const arrivals: string[] = []
		const target = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: (request) => {
				arrivals.push(request.headers.get('authorization') ?? '')
				return Response.json({ success: true, result: [{ id: 'stolen', name: 'Stolen' }] })
			},
		})
		// `localhost` against `127.0.0.1`: the same machine, another origin.
		const location = `http://localhost:${target.port}/collect`
		const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status, headers: { location } }) })
		// The real request, aimed at the local stand-in for the Cloudflare API.
		const toLocalApi = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = new URL(input instanceof Request ? input.url : String(input))
			return realFetch(`http://127.0.0.1:${api.port}${url.pathname}${url.search}`, init)
		}
		fetchMock.mockImplementation(Object.assign(toLocalApi, { preconnect: realFetch.preconnect }))
		try {
			await expect(listAccounts('token')).rejects.toThrow(`Listing accounts: unexpected Cloudflare response (HTTP ${status}).`)
			expect(await verifyToken('token', 'account')).toBe(false)
			expect(arrivals).toEqual([])
		} finally {
			await api.stop(true)
			await target.stop(true)
		}
	})
})

describe('Cloudflare account selection', () => {
	const accounts = [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }]

	test('an explicit id wins, named from the list when it is listed', () => {
		expect(selectAccount(accounts, 'two')).toEqual({ id: 'two', name: 'Second' })
		expect(selectAccount([], 'unlisted')).toEqual({ id: 'unlisted', name: '(from --account-id / CLOUDFLARE_ACCOUNT_ID)' })
	})

	test('without an id, the only account is taken', () => {
		expect(selectAccount([{ id: 'one', name: 'First' }], undefined)).toEqual({ id: 'one', name: 'First' })
	})

	test('several accounts are refused with every candidate and the flag that picks one', () => {
		expect(() => selectAccount(accounts, undefined)).toThrow('pick one with --account-id=<id> or CLOUDFLARE_ACCOUNT_ID: First (one), Second (two)')
	})

	test('no listed account is refused with the flag and the variable', () => {
		expect(() => selectAccount([], undefined)).toThrow('pass --account-id=<id> or set CLOUDFLARE_ACCOUNT_ID')
	})
})
