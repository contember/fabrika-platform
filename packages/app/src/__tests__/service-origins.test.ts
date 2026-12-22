// `ctx.services` on Bun (ADR-0097): `FABRIKA_SERVICE_ORIGINS` as the server reads it, and a call to a real listener.

import { isFrameworkVariableName, isManagedCredential } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { BootError } from '../implement/boot'
import { originServices } from '../implement/service-origins'

const signal = AbortSignal.timeout(10_000)

describe('FABRIKA_SERVICE_ORIGINS', () => {
	test('is a name only the platform writes, and no credential', () => {
		expect(isFrameworkVariableName('FABRIKA_SERVICE_ORIGINS')).toBe(true)
		expect(isManagedCredential('FABRIKA_SERVICE_ORIGINS')).toBe(false)
	})

	test('unset there is no binding, and one that is not a map of http origins stops the boot', () => {
		expect(originServices({})).toEqual({})
		for (
			const text of ['solver', '[]', '{"solver":1}', '{"solver":"https://solver"}', '{"solver":"http://solver/path"}', '{"solver":"http://u:p@solver"}']
		) {
			expect(() => originServices({ FABRIKA_SERVICE_ORIGINS: text })).toThrow(BootError)
		}
	})

	test('a call keeps its method, path, body and own headers, and carries nothing of the hop', async () => {
		const seen: { method: string; url: string; body: string; headers: Headers }[] = []
		await using server = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: async (request) => {
				seen.push({ method: request.method, url: request.url, body: await request.text(), headers: request.headers })
				return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } })
			},
		})
		const { services } = originServices({ FABRIKA_SERVICE_ORIGINS: JSON.stringify({ solver: `http://127.0.0.1:${server.port}` }) })
		if (services === undefined) throw new Error('no binding')
		const request = () =>
			new Request('https://anything.example/solve?fast=1', {
				method: 'POST',
				body: 'problem',
				headers: { 'x-own': 'kept', 'x-fabrika-token': 'a-token', 'x-fabrika-proxy-secret': 'a-secret' },
			})
		// A redirect is the service's answer, never followed.
		expect((await services('solver', 1, request(), signal)).status).toBe(307)
		expect(seen).toHaveLength(1)
		expect(seen[0]).toMatchObject({ method: 'POST', body: 'problem', url: `http://127.0.0.1:${server.port}/solve?fast=1` })
		expect(seen[0]?.headers.get('x-own')).toBe('kept')
		expect([...(seen[0]?.headers.keys() ?? [])].filter((name) => name.startsWith('x-fabrika-'))).toEqual([])
		await expect(services('other', 1, request(), signal)).rejects.toThrow('no such service')
		await expect(services('solver', 1, request(), AbortSignal.abort())).rejects.toThrow()
	})
})
