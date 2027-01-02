// The media application (`fixtures/media-ranges.ts`) over SQLite, as the Bun runtime serves it: on its own, behind the
// proxy Worker, and behind a real Caddy when FABRIKA_TEST_CADDY_BIN names one (how: `caddy.live.test.ts` of
// `packages/proxy`). Its files are in an S3 stand-in, and behind the proxies also in the real stores `real-stores.ts`
// finds. `cloudflare-runtime.test.ts` runs the same in the Durable Object, from R2.

import type { FileObjectStore } from '@fabrika/platform'
import { bootApp, ORIGIN, token } from './fixtures/implement/harness'
import { behindCaddy, behindWorkerProxy, CADDY, withdraw } from './fixtures/media-proxies'
import { describeMediaRanges, type MediaTarget } from './fixtures/media-ranges'
import { servedFiles } from './fixtures/object-server'
import { REAL_STORES } from './fixtures/real-stores'
import { mediaApp, mediaDatabase } from './media-fixture/src/app'

interface Files {
	readonly store: FileObjectStore
	close(): Promise<void>
}

const application = async ({ store }: Files) => bootApp(mediaApp(), { database: await mediaDatabase(), files: store })

async function alone(files: Files): Promise<MediaTarget> {
	const app = await application(files)
	return {
		close: () => files.close(),
		fetch: async (path, { method, perms, headers, body = null, signal }) => {
			const sent = new Headers(headers)
			sent.set('Sec-Fetch-Site', 'same-origin')
			if (perms !== null) sent.set('X-Fabrika-Token', await token('user', [...perms]))
			return await app.fetch(new Request(`${ORIGIN}${path}`, { method: method ?? 'GET', headers: sent, body, signal: signal ?? null }))
		},
	}
}

async function behindWorker(files: Files): Promise<MediaTarget> {
	return { close: () => files.close(), proxied: true, withdraw, fetch: await behindWorkerProxy((await application(files)).fetch) }
}

async function behindRealCaddy(files: Files): Promise<MediaTarget> {
	const app = await application(files)
	const caddy = await behindCaddy((request) => app.fetch(request))
	return {
		proxied: true,
		withdraw,
		fetch: caddy.send,
		close: async () => {
			await caddy.close()
			await files.close()
		},
	}
}

function fromStandIn(label: string, target: (files: Files) => Promise<MediaTarget>): void {
	const { server, store } = servedFiles()
	describeMediaRanges(label, () => target({ store, close: () => server.stop() }), server)
}

const proxies = [{ label: 'behind the proxy Worker', target: behindWorker }]
if (CADDY === '') {
	console.warn('file-ranges.test.ts: not run behind Caddy; set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary')
} else {
	proxies.push({ label: 'behind Caddy', target: behindRealCaddy })
}

fromStandIn('the application on Bun', alone)
for (const { label, target } of proxies) {
	fromStandIn(label, target)
	for (const store of REAL_STORES) {
		describeMediaRanges(`${label}, from ${store.label}`, async () => target(await store.open()))
	}
}
