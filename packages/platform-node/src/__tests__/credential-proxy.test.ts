// A cloud's credential endpoint is read directly, whatever proxy the environment names: Bun sends an `http:` request
// through `HTTP_PROXY` or `ALL_PROXY`, and a proxy there would see the credential, or answer with one of its own. Two
// servers on the loopback: the endpoint and the proxy, each answering with a credential that names it.

import { afterAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

/** A server that answers every request with both endpoints' forms of a credential, each naming `who`. */
function answering(who: string): ReturnType<typeof Bun.serve> {
	const expiresAt = Date.now() + 3_600_000
	return Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) =>
			request.url.endsWith('/plain') ? new Response(who) : Response.json({
				access_token: `${who}.0123456789abcdef`,
				expires_on: String(Math.floor(expiresAt / 1000)),
				token_type: 'Bearer',
				AccessKeyId: `${who}.0123456789abcdef`,
				SecretAccessKey: 'secret',
				Token: 'token',
				Expiration: new Date(expiresAt).toISOString(),
			}),
	})
}

const endpoint = answering('endpoint')
const proxy = answering('proxy')
afterAll(async () => {
	await Promise.all([endpoint.stop(true), proxy.stop(true)])
})

describe('a credential endpoint over http', () => {
	for (const kind of ['aws', 'azure']) {
		for (const variable of ['HTTP_PROXY', 'ALL_PROXY']) {
			test(`${kind}: is read directly with ${variable} set`, async () => {
				const origin = `http://127.0.0.1:${endpoint.port}`
				const child = Bun.spawn([process.execPath, join(import.meta.dir, 'helpers/read-credential.ts'), kind, origin], {
					// The whole environment: a `NO_PROXY` of the machine that runs the test would hide the proxy.
					env: {
						[variable]: `http://127.0.0.1:${proxy.port}`,
						IDENTITY_ENDPOINT: `${origin}/msi/token`,
						IDENTITY_HEADER: 'identity-header-0123456789abcdef',
					},
					stdout: 'pipe',
					stderr: 'pipe',
				})
				const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
				expect({ exit: await child.exited, errors }).toEqual({ exit: 0, errors: '' })
				expect(JSON.parse(output)).toEqual({ plain: 'proxy', credential: 'endpoint.0123456789abcdef' })
			})
		}
	}
})
