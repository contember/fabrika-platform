// The media application (`fixtures/media-ranges.ts`) over SQLite and an S3 stand-in, as the Bun runtime serves it: on its
// own, behind the proxy Worker, and behind a real Caddy when FABRIKA_TEST_CADDY_BIN names one (how: `caddy.live.test.ts`
// of `packages/proxy`). `cloudflare-runtime.test.ts` runs the same in the Durable Object.

import { bootApp, ORIGIN, token } from './fixtures/implement/harness'
import { behindCaddy, behindWorkerProxy, CADDY } from './fixtures/media-proxies'
import { describeMediaRanges, type MediaTarget } from './fixtures/media-ranges'
import { servedFiles } from './fixtures/object-server'
import { mediaApp, mediaDatabase } from './media-fixture/src/app'

async function application() {
	const { server, store } = servedFiles()
	const app = bootApp(mediaApp(), { database: await mediaDatabase(), files: store })
	return { app, target: { objects: server, close: () => server.stop() } }
}

describeMediaRanges('the application on Bun', async (): Promise<MediaTarget> => {
	const { app, target } = await application()
	return {
		...target,
		fetch: async (path, { method, perms, headers, body = null, signal }) => {
			const sent = new Headers(headers)
			sent.set('Sec-Fetch-Site', 'same-origin')
			if (perms !== null) sent.set('X-Fabrika-Token', await token('user', [...perms]))
			return await app.fetch(new Request(`${ORIGIN}${path}`, { method: method ?? 'GET', headers: sent, body, signal: signal ?? null }))
		},
	}
})

describeMediaRanges('behind the proxy Worker', async (): Promise<MediaTarget> => {
	const { app, target } = await application()
	return { ...target, proxied: true, fetch: await behindWorkerProxy(app.fetch) }
})

if (CADDY === '') {
	console.warn('file-ranges.test.ts: not run behind Caddy; set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary')
} else {
	describeMediaRanges('behind Caddy', async (): Promise<MediaTarget> => {
		const { app, target } = await application()
		const caddy = await behindCaddy((request) => app.fetch(request))
		return {
			...target,
			proxied: true,
			fetch: caddy.send,
			close: async () => {
				await caddy.close()
				await target.close()
			},
		}
	})
}
