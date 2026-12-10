/**
 * Canvas Share Worker
 *
 * Accepts canvas snapshots pushed by the agent-canvas daemon and serves
 * them to reviewers over capability URLs. Collects feedback from reviewers
 * and exposes it for the daemon to poll back.
 *
 * Storage:
 *   R2 (BLOBS):
 *     shares/{shareId}/payload.json        — full SharePayload (audit/debug)
 *     shares/{shareId}/record.json         — ShareRecord (lightweight metadata)
 *     shares/{shareId}/canvas/{file}.js    — compiled canvas JS
 *     shares/{shareId}/canvas/{file}.jsx   — original JSX (optional)
 *     shares/{shareId}/uploads/{hash}.{ext} — reviewer uploads (content-addressed)
 *
 *   KV (FEEDBACK):
 *     fb:{shareId}:{submittedAt}:{id}       — individual feedback entries (TTL = share TTL)
 *     rl:{bucket}:{identity}:{minute}       — rate limit counters (TTL 120s)
 *
 * Security model: capability URLs (24-char hex shareId) + optional bearer
 * token gating share creation. No reviewer auth — anyone with the link can
 * comment. Owner token (returned to the daemon at create time) can be used
 * to revoke / delete the share. The share page runs in a CSP sandbox with an
 * opaque origin, so one share's script cannot touch another share's storage.
 *
 * For deployment instructions see packages/canvas-share/README.md.
 */

import { parseUploadImage, UPLOAD_IMAGE_REFUSED, uploadServeHeaders } from 'agent-canvas/upload-image'
import { handleCreateReviewProject, matchReviewPath, reviewProjectStub } from './review'
import { RUNTIME_FILE_RE, SHARE_RUNTIME_PREFIX, sharedCanvasHtml, sharePageCsp } from './share-page'
import type { Env, FeedbackEntry, ShareRecord } from './types'
import { LIMITS } from './types'
import {
	json,
	randomHexId,
	rateLimitFeedback,
	rateLimitShareCreate,
	rateLimitUpload,
	readBodyWithLimit,
	timingSafeEqual,
	verifyShareAuth,
	withSharePageCors,
} from './util'
import { validateFeedbackBody, validateShareId, validateSharePayload } from './validation'

// ----- Share creation -------------------------------------------------------

async function handleCreateShare(req: Request, env: Env, origin: string): Promise<Response> {
	const auth = verifyShareAuth(env, req)
	if (auth) return auth

	const rl = await rateLimitShareCreate(env, req)
	if (rl) return rl

	const bodyText = await readBodyWithLimit(req, LIMITS.SHARE_PAYLOAD_BYTES)
	if (typeof bodyText !== 'string') return bodyText

	let parsed: unknown
	try {
		parsed = JSON.parse(bodyText)
	} catch {
		return json({ error: 'Invalid JSON' }, { status: 400 })
	}

	const validation = validateSharePayload(parsed)
	if (typeof validation === 'string') return json({ error: validation }, { status: 400 })
	const payload = validation

	const shareId = randomHexId(12) // 24 hex chars = 96 bits
	const ownerToken = randomHexId(16) // 128 bits — proof of ownership for delete/revoke
	const ttlSeconds = parseInt(env.SHARE_TTL_SECONDS || '', 10) || LIMITS.DEFAULT_SHARE_TTL_SECONDS
	const now = new Date()
	const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString()

	const record: ShareRecord = {
		shareId,
		ownerToken,
		createdAt: now.toISOString(),
		expiresAt,
		componentsVersion: payload.runtime.componentsVersion,
		origin: payload.origin,
		canvasFilenames: payload.canvasFiles.map((cf) => cf.filename),
		...(payload.encryption ? { encryption: payload.encryption } : {}),
	}

	const prefix = `shares/${shareId}`

	// Persist payload, record, and each canvas file separately so the worker
	// can serve compiled JS without parsing the full payload on every hit.
	await env.BLOBS.put(`${prefix}/payload.json`, JSON.stringify(payload), {
		httpMetadata: { contentType: 'application/json' },
	})
	await env.BLOBS.put(`${prefix}/record.json`, JSON.stringify(record), {
		httpMetadata: { contentType: 'application/json' },
	})

	for (const cf of payload.canvasFiles) {
		const jsName = cf.filename.replace(/\.jsx$/, '.js')
		await env.BLOBS.put(`${prefix}/canvas/${jsName}`, cf.compiledJs, {
			httpMetadata: { contentType: 'application/javascript' },
		})
		if (cf.sourceJsx) {
			await env.BLOBS.put(`${prefix}/canvas/${cf.filename}`, cf.sourceJsx, {
				httpMetadata: { contentType: 'text/plain; charset=utf-8' },
			})
		}
	}

	return json({
		shareId,
		url: `${origin}/s/${shareId}`,
		ownerToken,
		expiresAt,
	})
}

// ----- Share record loading (with cache) ------------------------------------

async function loadRecord(shareId: string, env: Env): Promise<ShareRecord | null> {
	const obj = await env.BLOBS.get(`shares/${shareId}/record.json`)
	if (!obj) return null
	try {
		const record = (await obj.json()) as ShareRecord
		if (record.expiresAt && new Date(record.expiresAt).getTime() < Date.now()) {
			return null // expired
		}
		return record
	} catch {
		return null
	}
}

// ----- Share metadata + canvas serving --------------------------------------

async function handleGetMeta(shareId: string, env: Env): Promise<Response> {
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Not found or expired' }, { status: 404 })

	// Daemon-compatible meta shape so the same client bundle works unchanged
	// in shared mode. A shared canvas only ever exposes its single baked
	// revision, but we still surface it as a one-element revisions array.
	const rev = record.origin.revision
	return json({
		shareId,
		origin: record.origin,
		projectRoot: undefined,
		currentRevision: rev,
		canvasFiles: record.canvasFilenames,
		revisions: [
			{
				revision: rev,
				...(record.origin.label ? { label: record.origin.label } : {}),
				canvasFiles: record.canvasFilenames.map((filename) => ({ filename })),
				createdAt: record.origin.createdAt,
				hasFeedback: false,
				feedbackConsumed: false,
			},
		],
		shares: [],
		shareEnabled: false,
		runtime: { componentsVersion: record.componentsVersion },
		// Lets the browser know whether origin.sessionId / origin.label and
		// canvas JS bodies need decrypting with the URL-fragment key.
		...(record.encryption ? { encryption: record.encryption } : {}),
	})
}

async function handleGetCanvas(shareId: string, filename: string, env: Env): Promise<Response> {
	if (filename.includes('..') || filename.includes('/')) {
		return json({ error: 'Invalid filename' }, { status: 400 })
	}
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Not found or expired' }, { status: 404 })

	const obj = await env.BLOBS.get(`shares/${shareId}/canvas/${filename}`)
	if (!obj) return json({ error: 'Not found' }, { status: 404 })
	return new Response(obj.body, {
		headers: {
			'Content-Type': obj.httpMetadata?.contentType || 'application/javascript',
			// Compiled canvas JS is immutable per share — cache aggressively.
			'Cache-Control': 'public, max-age=31536000, immutable',
			// Loaded as a module script; opened on its own, it is an inert document, like an upload.
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'; sandbox",
		},
	})
}

// ----- Feedback submit / list ----------------------------------------------

async function handleSubmitFeedback(shareId: string, req: Request, env: Env): Promise<Response> {
	const rl = await rateLimitFeedback(env, req, shareId)
	if (rl) return rl

	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Share not found or expired' }, { status: 404 })

	const bodyText = await readBodyWithLimit(req, LIMITS.FEEDBACK_BODY_BYTES)
	if (typeof bodyText !== 'string') return bodyText

	let parsed: unknown
	try {
		parsed = JSON.parse(bodyText)
	} catch {
		return json({ error: 'Invalid JSON' }, { status: 400 })
	}

	const validation = validateFeedbackBody(parsed)
	if (typeof validation === 'string') return json({ error: validation }, { status: 400 })
	const body = validation

	const entry: FeedbackEntry = {
		id: randomHexId(8),
		shareId,
		revision: body.revision,
		submittedAt: new Date().toISOString(),
		author: {
			id: body.author.id || randomHexId(8),
			// Ciphertext names are opaque — slicing them would corrupt the IV /
			// tag and make the entry undecryptable. The schema already caps the
			// overall length so the abuse-protection still holds.
			name: body.encryption ? body.author.name : body.author.name.trim().slice(0, LIMITS.AUTHOR_NAME_LENGTH),
		},
		annotations: body.annotations || [],
		...(body.generalNote ? { generalNote: body.generalNote } : {}),
		...(body.responses !== undefined ? { responses: body.responses } : {}),
		...(body.encryption ? { encryption: body.encryption } : {}),
	}

	// KV key is sortable so `since` queries can use prefix listing efficiently.
	// The full entry is stored as the value AND mirrored into list metadata
	// so handleListFeedback can avoid an N+1 round-trip.
	const key = `fb:${shareId}:${entry.submittedAt}:${entry.id}`
	const ttlSeconds = Math.max(
		60,
		Math.floor((new Date(record.expiresAt).getTime() - Date.now()) / 1000),
	)
	await env.FEEDBACK.put(key, JSON.stringify(entry), {
		expirationTtl: ttlSeconds,
		metadata: { submittedAt: entry.submittedAt, revision: entry.revision },
	})

	return json({ ok: true, id: entry.id })
}

async function handleListFeedback(shareId: string, req: Request, env: Env): Promise<Response> {
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Share not found or expired' }, { status: 404 })

	const url = new URL(req.url)
	const since = url.searchParams.get('since') || ''

	const prefix = `fb:${shareId}:`
	// Page through KV. List metadata lets us skip filtered entries without
	// fetching values; we only fetch values for keys that pass the `since`
	// filter, and we parallelize the gets.
	const entries: FeedbackEntry[] = []
	let latestAt = since
	let cursor: string | undefined

	do {
		const list = await env.FEEDBACK.list({
			prefix,
			cursor,
			limit: 1000,
		})
		cursor = list.list_complete ? undefined : list.cursor

		const wanted = list.keys.filter((k) => {
			const rest = k.name.slice(prefix.length)
			const submittedAt = rest.slice(0, rest.lastIndexOf(':'))
			return !since || submittedAt > since
		})
		if (wanted.length === 0) {
			if (list.list_complete) break
			continue
		}

		const fetched = await Promise.all(
			wanted.map(async (k) => {
				const value = await env.FEEDBACK.get(k.name)
				if (!value) return null
				try {
					return JSON.parse(value) as FeedbackEntry
				} catch {
					return null
				}
			}),
		)

		for (const entry of fetched) {
			if (!entry) continue
			entries.push(entry)
			if (entry.submittedAt > latestAt) latestAt = entry.submittedAt
		}
	} while (cursor)

	return json({ entries, latestAt })
}

// ----- Share revoke ---------------------------------------------------------

async function handleRevokeShare(shareId: string, req: Request, env: Env): Promise<Response> {
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Not found' }, { status: 404 })

	const header = req.headers.get('Authorization') || ''
	const match = header.match(/^Bearer\s+(.+)$/)
	if (!match || !timingSafeEqual(match[1], record.ownerToken)) {
		return json({ error: 'Unauthorized' }, { status: 401 })
	}

	// Deleting the record revokes the share: every route of a share, feedback list and uploads included, answers
	// 404 without it. Feedback entries stay in KV until their TTL; uploads past the first list page stay in R2.
	await env.BLOBS.delete(`shares/${shareId}/record.json`)
	const prefix = `shares/${shareId}/`
	const list = await env.BLOBS.list({ prefix })
	await Promise.all(list.objects.map((o) => env.BLOBS.delete(o.key)))

	return json({ ok: true })
}

// ----- Annotation uploads ---------------------------------------------------

async function handleUpload(shareId: string, req: Request, env: Env, origin: string): Promise<Response> {
	const rl = await rateLimitUpload(env, req, shareId)
	if (rl) return rl

	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Share not found or expired' }, { status: 404 })

	const cl = req.headers.get('Content-Length')
	if (cl && parseInt(cl, 10) > LIMITS.UPLOAD_BYTES) {
		return json({ error: 'Image too large' }, { status: 413 })
	}

	const formData = await req.formData()
	// workers-types declares `FormData.get` as `string | null`, but the runtime returns a File for file parts.
	const file: unknown = formData.get('image')
	if (!(file instanceof File)) {
		return json({ error: 'No image provided' }, { status: 400 })
	}
	if (file.size > LIMITS.UPLOAD_BYTES) {
		return json({ error: 'Image too large' }, { status: 413 })
	}

	// Content-addressed storage so duplicate uploads dedupe.
	const bytes = new Uint8Array(await file.arrayBuffer())
	const image = parseUploadImage(bytes)
	if (!image) return json({ error: UPLOAD_IMAGE_REFUSED }, { status: 400 })
	const hashBuf = await crypto.subtle.digest('SHA-256', bytes)
	const hashHex = Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0'))
		.join('')
		.slice(0, 32)
	const filename = `${hashHex}.${image.extension}`

	await env.BLOBS.put(`shares/${shareId}/uploads/${filename}`, bytes, {
		httpMetadata: { contentType: image.type },
	})

	return json({
		url: `${origin}/s/${shareId}/uploads/${filename}`,
		mime: image.type,
	})
}

async function handleUploadServe(shareId: string, filename: string, env: Env): Promise<Response> {
	if (filename.includes('/') || filename.includes('..')) {
		return json({ error: 'Invalid filename' }, { status: 400 })
	}
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Not found or expired' }, { status: 404 })

	const obj = await env.BLOBS.get(`shares/${shareId}/uploads/${filename}`)
	if (!obj) return json({ error: 'Not found' }, { status: 404 })
	return new Response(obj.body, {
		headers: {
			...uploadServeHeaders(obj.httpMetadata?.contentType),
			// Private and short, so no shared cache keeps serving an upload after its share is revoked.
			'Cache-Control': 'private, max-age=300',
		},
	})
}

// ----- Share page -----------------------------------------------------------

async function handleShell(shareId: string, env: Env, origin: string): Promise<Response> {
	// Verify the share exists before serving the shell so reviewers see
	// a clear 404 instead of a broken canvas.
	const record = await loadRecord(shareId, env)
	if (!record) return json({ error: 'Share not found or expired' }, { status: 404 })
	const nonce = randomHexId(16)
	return new Response(sharedCanvasHtml(shareId, nonce), {
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-cache',
			'Content-Security-Policy': sharePageCsp(origin, nonce),
		},
	})
}

function handleRuntime(file: string, req: Request, env: Env, url: URL): Promise<Response> | Response {
	if (!RUNTIME_FILE_RE.test(file)) return json({ error: 'Not found' }, { status: 404 })
	return env.ASSETS.fetch(new Request(new URL(`/assets/${file}`, url), req))
}

/** Every route a share page calls. */
async function sharePageRoute(req: Request, url: URL, env: Env, origin: string): Promise<Response> {
	if (req.method === 'OPTIONS') return new Response(null, { status: 204 })

	if (url.pathname.startsWith(SHARE_RUNTIME_PREFIX) && req.method === 'GET') {
		return handleRuntime(url.pathname.slice(SHARE_RUNTIME_PREFIX.length), req, env, url)
	}

	// GET /s/:shareId — HTML shell
	const shellMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/?$/)
	if (shellMatch && req.method === 'GET') {
		if (!validateShareId(shellMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleShell(shellMatch[1], env, origin)
	}

	// GET /s/:shareId/meta
	const metaMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/meta$/)
	if (metaMatch && req.method === 'GET') {
		if (!validateShareId(metaMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleGetMeta(metaMatch[1], env)
	}

	// GET /s/:shareId/canvas/:filename
	const canvasMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/canvas\/(.+)$/)
	if (canvasMatch && req.method === 'GET') {
		if (!validateShareId(canvasMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleGetCanvas(canvasMatch[1], canvasMatch[2], env)
	}

	// POST /s/:shareId/feedback
	const feedbackPostMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/feedback$/)
	if (feedbackPostMatch && req.method === 'POST') {
		if (!validateShareId(feedbackPostMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleSubmitFeedback(feedbackPostMatch[1], req, env)
	}

	// POST /s/:shareId/upload
	const uploadMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/upload$/)
	if (uploadMatch && req.method === 'POST') {
		if (!validateShareId(uploadMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleUpload(uploadMatch[1], req, env, origin)
	}

	// GET /s/:shareId/uploads/:filename
	const uploadServeMatch = url.pathname.match(/^\/s\/([a-f0-9]+)\/uploads\/(.+)$/)
	if (uploadServeMatch && req.method === 'GET') {
		if (!validateShareId(uploadServeMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
		return handleUploadServe(uploadServeMatch[1], uploadServeMatch[2], env)
	}

	return json({ error: 'Not found' }, { status: 404 })
}

// ----- Router ---------------------------------------------------------------

export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url)
		const origin = `${url.protocol}//${url.host}`

		// Remote review answers its own preflights: only a project's allowed origins may call it.
		const reviewProjectId = matchReviewPath(url.pathname)
		if (reviewProjectId !== null) return reviewProjectStub(env, reviewProjectId).fetch(req)
		if (url.pathname === '/reviews' && req.method === 'POST') return handleCreateReviewProject(req, env)

		// Only the share page's routes answer its opaque origin; the routes below are for the daemon and send no CORS.
		if (url.pathname.startsWith('/s/') || url.pathname.startsWith(SHARE_RUNTIME_PREFIX)) {
			return withSharePageCors(await sharePageRoute(req, url, env, origin))
		}

		// Landing page — served from public/index.html via ASSETS binding
		if (url.pathname === '/' && req.method === 'GET') {
			return env.ASSETS.fetch(req)
		}

		// Health check
		if (url.pathname === '/health' && req.method === 'GET') {
			return json({ ok: true })
		}

		// POST /shares — create
		if (url.pathname === '/shares' && req.method === 'POST') {
			return handleCreateShare(req, env, origin)
		}

		// POST /shares/:shareId/revoke — owner-only delete
		const revokeMatch = url.pathname.match(/^\/shares\/([a-f0-9]+)\/revoke$/)
		if (revokeMatch && req.method === 'POST') {
			if (!validateShareId(revokeMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
			return handleRevokeShare(revokeMatch[1], req, env)
		}

		// GET /shares/:shareId/feedback — list (called by daemon poller)
		const feedbackListMatch = url.pathname.match(/^\/shares\/([a-f0-9]+)\/feedback$/)
		if (feedbackListMatch && req.method === 'GET') {
			if (!validateShareId(feedbackListMatch[1])) return json({ error: 'Invalid shareId' }, { status: 400 })
			return handleListFeedback(feedbackListMatch[1], req, env)
		}

		// Static assets — served by Wrangler's [assets] binding.
		if (url.pathname.startsWith('/assets/')) {
			return env.ASSETS.fetch(req)
		}

		return json({ error: 'Not found' }, { status: 404 })
	},
}

export { ReviewProject } from './review'
