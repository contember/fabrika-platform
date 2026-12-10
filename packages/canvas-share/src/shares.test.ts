// Shares in the worker: Lopata runs the Worker, its R2 bucket and its KV namespace in process.

import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { createTestEnv, type TestEnv } from 'lopata/testing'
import { runInNewContext } from 'node:vm'
import { z } from 'zod'
import worker, { ReviewProject } from './index'
import { THEME_SCRIPT } from './share-page'
import type { Env } from './types'

const ORIGIN = 'https://share.test'
const createdSchema = z.object({ shareId: z.string(), ownerToken: z.string() })
const uploadedSchema = z.object({ url: z.string(), mime: z.string() })
const feedbackListSchema = z.object({ entries: z.array(z.object({ generalNote: z.string().optional() })) })

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const BMP = new Uint8Array([0x42, 0x4d, 0x3a, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0])
const INERT = { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" }

const deployed: TestEnv<Env>[] = []
afterEach(() => {
	setSystemTime()
	for (const env of deployed.splice(0)) env.dispose()
})

async function setUp(vars: Record<string, string> = {}) {
	const testEnv = await createTestEnv<Env>({
		worker: { default: worker, ReviewProject },
		bindings: { REVIEWS: { type: 'durable-object', className: 'ReviewProject' }, BLOBS: 'r2', FEEDBACK: 'kv' },
		vars,
	})
	deployed.push(testEnv)
	const response = await testEnv.fetch(`${ORIGIN}/shares`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			version: 1,
			origin: { sessionId: 's1', revision: 1, createdAt: '2026-04-09T00:00:00.000Z' },
			canvasFiles: [{ filename: 'plan.jsx', compiledJs: 'export default ()=>null' }],
			runtime: { componentsVersion: '0.1.0' },
		}),
	})
	expect(response.status).toBe(200)
	const { shareId, ownerToken } = createdSchema.parse(await response.json())

	const upload = (bytes: Uint8Array<ArrayBuffer>, name: string, type: string) => {
		const form = new FormData()
		form.set('image', new File([bytes], name, { type }))
		return testEnv.fetch(`${ORIGIN}/s/${shareId}/upload`, { method: 'POST', body: form })
	}
	const revoke = () => testEnv.fetch(`${ORIGIN}/shares/${shareId}/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } })
	return { testEnv, shareId, ownerToken, upload, revoke }
}

/** Static assets that answer `/assets/{file}` and record what they were asked for. */
function stubAssets(testEnv: TestEnv<Env>): string[] {
	const requested: string[] = []
	testEnv.env.ASSETS = {
		fetch: async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input)
			requested.push(url.pathname)
			return url.pathname === '/assets/client.js'
				? new Response('export {}', { headers: { 'Content-Type': 'text/javascript' } })
				: new Response('Not found', { status: 404 })
		},
		connect: () => {
			throw new Error('not a socket')
		},
	}
	return requested
}

/** Runs the theme script against a page whose `localStorage` is the given getter and whose system theme is light. */
function themeAfter(localStorage: () => Pick<Storage, 'getItem'>): string | undefined {
	const dataset: Record<string, string> = {}
	const page = { document: { documentElement: { dataset } }, matchMedia: () => ({ matches: false }) }
	Object.defineProperty(page, 'localStorage', { get: localStorage })
	runInNewContext(THEME_SCRIPT, page)
	return dataset.theme
}

describe('a revoked or expired share', () => {
	test('a revoked share no longer lists its feedback', async () => {
		const { testEnv, shareId, revoke } = await setUp()
		const submitted = await testEnv.fetch(`${ORIGIN}/s/${shareId}/feedback`, {
			method: 'POST',
			body: JSON.stringify({ author: { name: 'Reviewer' }, revision: 1, annotations: [], generalNote: 'Looks good' }),
		})
		expect(submitted.status).toBe(200)
		const listed = await testEnv.fetch(`${ORIGIN}/shares/${shareId}/feedback`)
		expect(feedbackListSchema.parse(await listed.json()).entries.map((e) => e.generalNote)).toEqual(['Looks good'])

		expect((await revoke()).status).toBe(200)
		expect((await testEnv.fetch(`${ORIGIN}/shares/${shareId}/feedback`)).status).toBe(404)
	})

	test('a revoked share no longer serves its uploads', async () => {
		const { testEnv, upload, revoke } = await setUp()
		const { url } = uploadedSchema.parse(await (await upload(PNG, 'shot.png', 'image/png')).json())
		expect((await testEnv.fetch(url)).status).toBe(200)

		expect((await revoke()).status).toBe(200)
		expect((await testEnv.fetch(url)).status).toBe(404)
	})

	test('an expired share no longer serves its uploads or its feedback', async () => {
		const { testEnv, shareId, upload } = await setUp({ SHARE_TTL_SECONDS: '60' })
		const { url } = uploadedSchema.parse(await (await upload(PNG, 'shot.png', 'image/png')).json())
		expect((await testEnv.fetch(url)).status).toBe(200)

		setSystemTime(new Date(Date.now() + 61_000))
		expect((await testEnv.fetch(url)).status).toBe(404)
		expect((await testEnv.fetch(`${ORIGIN}/shares/${shareId}/feedback`)).status).toBe(404)
	})
})

describe('canvas files', () => {
	test('are served inert when opened on their own', async () => {
		const { testEnv, shareId } = await setUp()
		const served = await testEnv.fetch(`${ORIGIN}/s/${shareId}/canvas/plan.js`)
		expect(served.status).toBe(200)
		expect(Object.fromEntries(served.headers)).toMatchObject(INERT)
	})
})

describe('uploads', () => {
	test('accepts a PNG, names it by the type its content carries and serves it inert', async () => {
		const { testEnv, upload } = await setUp()
		const uploaded = await upload(PNG, 'shot.jpg', 'image/jpeg')
		expect(uploaded.status).toBe(200)
		const { url, mime } = uploadedSchema.parse(await uploaded.json())
		expect(url).toEndWith('.png')
		expect(mime).toBe('image/png')

		const served = await testEnv.fetch(url)
		expect(served.status).toBe(200)
		expect(Object.fromEntries(served.headers)).toMatchObject({ ...INERT, 'content-type': 'image/png', 'cache-control': 'private, max-age=300' })
		expect(served.headers.get('content-disposition')).toBeNull()
	})

	test('refuses an SVG', async () => {
		const { upload } = await setUp()
		expect((await upload(SVG, 'drawing.svg', 'image/svg+xml')).status).toBe(400)
	})

	test('refuses content that is not a PNG, JPEG, GIF or WebP, whatever its name and type say', async () => {
		const { upload } = await setUp()
		expect((await upload(SVG, 'shot.png', 'image/png')).status).toBe(400)
		expect((await upload(BMP, 'shot.bmp', 'image/bmp')).status).toBe(400)
	})

	test('serves an upload stored before the allowlist as an inert download', async () => {
		const { testEnv, shareId } = await setUp()
		await testEnv.env.BLOBS.put(`shares/${shareId}/uploads/old.svg`, SVG, { httpMetadata: { contentType: 'image/svg+xml' } })

		const served = await testEnv.fetch(`${ORIGIN}/s/${shareId}/uploads/old.svg`)
		expect(served.status).toBe(200)
		expect(Object.fromEntries(served.headers)).toMatchObject({
			...INERT,
			'content-type': 'application/octet-stream',
			'content-disposition': 'attachment',
		})
	})
})

describe('the share page', () => {
	test('runs in a CSP sandbox without allow-same-origin, and only its own inline scripts run', async () => {
		const { testEnv, shareId } = await setUp()
		const page = await testEnv.fetch(`${ORIGIN}/s/${shareId}`)
		expect(page.status).toBe(200)
		const csp = page.headers.get('content-security-policy') ?? ''
		const directives = csp.split(';').map((directive) => directive.trim())
		const sandbox = directives.find((directive) => directive.startsWith('sandbox ')) ?? ''
		expect(sandbox.split(' ')).toContain('allow-scripts')
		expect(sandbox).not.toContain('allow-same-origin')
		expect(directives).toContain("default-src 'none'")
		expect(directives).toContain("frame-ancestors 'none'")
		// The canvas contract: stylesheets, audio and video may come from any https URL.
		for (const directive of ['style-src', 'media-src']) {
			expect(directives.find((entry) => entry.startsWith(`${directive} `))?.split(' ')).toContain('https:')
		}

		const nonce = csp.match(/'nonce-([0-9a-f]+)'/)?.[1]
		expect(nonce).toBeDefined()
		const html = await page.text()
		const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/g)].map((match) => match[1])
		expect(inlineScripts.length).toBeGreaterThan(0)
		for (const attributes of inlineScripts) expect(attributes).toContain(`nonce="${nonce}"`)
		expect(html).toContain(THEME_SCRIPT)

		const again = await testEnv.fetch(`${ORIGIN}/s/${shareId}`)
		expect(again.headers.get('content-security-policy')).not.toContain(`'nonce-${nonce}'`)
	})

	test('the theme script follows the system theme when reading the storage throws', () => {
		const sandboxed = () => {
			throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError')
		}
		expect(themeAfter(sandboxed)).toBe('light')
		expect(themeAfter(() => ({ getItem: () => 'dark' }))).toBe('dark')
	})

	test('every route the page calls answers its opaque origin', async () => {
		const { testEnv, shareId, upload } = await setUp()
		const requested = stubAssets(testEnv)
		const fromPage = (path: string, init: RequestInit = {}) =>
			testEnv.fetch(`${ORIGIN}${path}`, { ...init, headers: { Origin: 'null', ...init.headers } })

		const preflight = await fromPage(`/s/${shareId}/feedback`, {
			method: 'OPTIONS',
			headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
		})
		expect(preflight.status).toBe(204)
		expect(preflight.headers.get('access-control-allow-headers')).toContain('Content-Type')

		const feedback = await fromPage(`/s/${shareId}/feedback`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ author: { name: 'Reviewer' }, revision: 1, annotations: [] }),
		})
		const { url: uploadUrl } = uploadedSchema.parse(await (await upload(PNG, 'shot.png', 'image/png')).json())
		const responses = [
			preflight,
			await fromPage(`/s/${shareId}`),
			await fromPage(`/s/${shareId}/meta`),
			await fromPage(`/s/${shareId}/canvas/plan.js`),
			feedback,
			await fromPage(new URL(uploadUrl).pathname),
			await fromPage('/runtime/client.js'),
		]
		for (const response of responses) {
			expect(response.status).toBeLessThan(300)
			expect(response.headers.get('access-control-allow-origin')).toBe('*')
		}
		expect(requested).toEqual(['/assets/client.js'])
	})

	test('the runtime route serves only module files from the static assets', async () => {
		const { testEnv } = await setUp()
		const requested = stubAssets(testEnv)
		expect((await testEnv.fetch(`${ORIGIN}/runtime/client.css`)).status).toBe(404)
		expect((await testEnv.fetch(`${ORIGIN}/runtime/sub/client.js`)).status).toBe(404)
		expect(requested).toEqual([])
	})

	test('the routes that hold authority do not answer it', async () => {
		const { testEnv, shareId, ownerToken } = await setUp()
		const fromPage = (path: string, init: RequestInit = {}) =>
			testEnv.fetch(`${ORIGIN}${path}`, { ...init, headers: { Origin: 'null', ...init.headers } })
		const responses = [
			await fromPage('/shares', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } }),
			await fromPage('/shares', { method: 'POST', body: '{}' }),
			await fromPage(`/shares/${shareId}/feedback`),
			await fromPage(`/shares/${shareId}/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } }),
		]
		for (const response of responses) expect(response.headers.get('access-control-allow-origin')).toBeNull()
	})
})
