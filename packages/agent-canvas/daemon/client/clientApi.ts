/**
 * Client API layer — abstracts over daemon-local vs. shared (CF Worker)
 * modes. Every fetch-adjacent function in the client should go through
 * this module instead of hardcoding URLs, so shared mode works without
 * scattering branches across components.
 *
 * Mode is determined once at module load by checking
 * `window.__CANVAS_SHARE__`, which the CF Worker injects into the HTML
 * shell it serves. Local daemon never sets this, so the app defaults to
 * local mode.
 *
 * End-to-end encryption
 * ---------------------
 * When the share URL carries a `#k=<base64url>` fragment, every secret
 * payload going over the wire is encrypted with that key:
 *   - canvas JS bodies (decrypted before being imported as ES modules),
 *   - origin.sessionId / origin.label in the meta response,
 *   - feedback fields submitted by the reviewer.
 * The key is never sent to the worker — browsers strip URL fragments
 * before issuing requests. Legacy shares with no fragment continue to
 * work in cleartext.
 */

import { browserStorage, type CanvasHost } from '@fabrika/canvas-kernel/client'
import { z } from 'zod'
import { type StoredAsset, storedAssetSchema } from '../src/assets'
import type { SharedResponse } from '../src/share-responses'
import { type SessionMeta, sessionMetaSchema } from './apiSchemas'
import { decryptString, ENCRYPTION_META, type EncryptionMeta, encryptString, importShareKey } from './shareCrypto'
import { createThreadStore, type LocalThreadStore } from './threadStore'

declare global {
	interface Window {
		__CANVAS_SHARE__?: {
			shareId: string
			mode: 'shared'
		}
	}
}

export interface SharedModeInfo {
	isShared: true
	shareId: string
	/** Lazy-imported AES-GCM key parsed from the URL fragment, if any. */
	encryptionKey: Promise<CryptoKey> | null
}

export interface LocalModeInfo {
	isShared: false
	sessionId: string
}

export type ModeInfo = SharedModeInfo | LocalModeInfo

/** Strip the `#k=...` fragment and parse out the key (base64url). */
function readFragmentKey(): string | null {
	if (typeof window === 'undefined') return null
	const hash = window.location.hash.replace(/^#/, '')
	if (!hash) return null
	for (const part of hash.split('&')) {
		const [k, v] = part.split('=')
		if (k === 'k' && v) return decodeURIComponent(v)
	}
	return null
}

/** One-time detection. In shared mode the daemon-provided sessionId from
 *  the URL path is ignored in favor of the worker-injected shareId. */
export function detectMode(): ModeInfo {
	if (typeof window !== 'undefined' && window.__CANVAS_SHARE__?.shareId) {
		const encoded = readFragmentKey()
		return {
			isShared: true,
			shareId: window.__CANVAS_SHARE__.shareId,
			encryptionKey: encoded ? importShareKey(encoded) : null,
		}
	}
	// Local: session id is the path suffix /s/:sessionId
	const sessionId = typeof window !== 'undefined'
		? window.location.pathname.replace('/s/', '')
		: ''
	return { isShared: false, sessionId }
}

export const MODE: ModeInfo = detectMode()

/** True iff we're in a shared canvas AND have a fragment key. */
export function isEncryptedShare(): boolean {
	return MODE.isShared && MODE.encryptionKey !== null
}

/** Build a canonical id-ish string used as React keys / identifiers. */
export function getIdentifier(): string {
	return MODE.isShared ? MODE.shareId : MODE.sessionId
}

// --- URL builders -----------------------------------------------------------

/** Metadata endpoint (revisions, canvas files, project root). */
export function metaUrl(): string {
	if (MODE.isShared) return `/s/${MODE.shareId}/meta`
	return `/api/session/${MODE.sessionId}/meta`
}

/** Compiled canvas JS module for a given filename (+ optional revision). */
export function canvasJsUrl(filename: string, revision?: number): string {
	const jsName = filename.replace(/\.jsx$/, '.js')
	if (MODE.isShared) {
		return `/s/${MODE.shareId}/canvas/${encodeURIComponent(jsName)}`
	}
	const rev = revision ? `?rev=${revision}&t=${Date.now()}` : `?t=${Date.now()}`
	return `/api/session/${MODE.sessionId}/canvas/${encodeURIComponent(jsName)}${rev}`
}

/** Upload endpoint for annotation images. */
export function uploadUrl(): string {
	if (MODE.isShared) return `/s/${MODE.shareId}/upload`
	return `/api/session/${MODE.sessionId}/upload`
}

function localSecretUrl(fieldId: string, suffix: 'status' | 'value'): string {
	if (MODE.isShared) throw new Error('Secret inputs are available only on the local canvas daemon')
	return `/api/session/${encodeURIComponent(MODE.sessionId)}/secrets/${encodeURIComponent(fieldId)}/${suffix}`
}

async function apiError(response: Response): Promise<Error> {
	const raw: unknown = await response.json().catch(() => null)
	if (typeof raw === 'object' && raw !== null && 'error' in raw && typeof raw.error === 'string') {
		return new Error(raw.error)
	}
	return new Error(`Request failed with status ${response.status}`)
}

function localAssetUrl(fieldId: string, assetId?: string): string {
	if (MODE.isShared) throw new Error('File drops are available only on the local canvas daemon')
	const base = `/api/session/${encodeURIComponent(MODE.sessionId)}/assets/${encodeURIComponent(fieldId)}`
	return assetId === undefined ? base : `${base}/${encodeURIComponent(assetId)}`
}

export type { StoredAsset }

/** The files the user dropped on one `FileDrop` field of this session. */
export async function listLocalAssets(fieldId: string): Promise<StoredAsset[]> {
	const response = await fetch(localAssetUrl(fieldId), { cache: 'no-store' })
	if (!response.ok) throw await apiError(response)
	return z.object({ files: z.array(storedAssetSchema) }).parse(await response.json()).files
}

export async function uploadLocalAsset(fieldId: string, file: File): Promise<StoredAsset> {
	const body = new FormData()
	body.append('file', file)
	const response = await fetch(localAssetUrl(fieldId), { method: 'POST', body })
	if (!response.ok) throw await apiError(response)
	return z.object({ file: storedAssetSchema }).parse(await response.json()).file
}

export async function deleteLocalAsset(fieldId: string, assetId: string): Promise<void> {
	const response = await fetch(localAssetUrl(fieldId, assetId), { method: 'DELETE' })
	if (!response.ok) throw await apiError(response)
}

const PROJECT_THEME_ELEMENT_ID = 'agent-canvas-project-theme'
let projectThemeRequest = 0

/**
 * Applies the project's `.agent-canvas/theme.css`, as the daemon rebuilt it, after the base theme. A theme the daemon
 * refuses leaves the base theme and a console warning that says why.
 */
export async function applyProjectTheme(): Promise<void> {
	if (MODE.isShared) return
	// Two pushes in a row can answer out of order; only the latest request applies.
	const request = ++projectThemeRequest
	const response = await fetch(`/api/session/${encodeURIComponent(MODE.sessionId)}/theme.css`, { cache: 'no-store' })
	const css = response.ok ? await response.text() : ''
	if (!response.ok) console.warn(`Project theme not applied: ${(await apiError(response)).message}`)
	if (request !== projectThemeRequest) return
	let style = document.getElementById(PROJECT_THEME_ELEMENT_ID)
	if (style === null) {
		style = document.createElement('style')
		style.id = PROJECT_THEME_ELEMENT_ID
		document.head.append(style)
	}
	style.textContent = css
}

/** Return only readiness metadata. The secret value is never sent back to the browser. */
export async function getLocalSecretStatus(fieldId: string): Promise<boolean> {
	const response = await fetch(localSecretUrl(fieldId, 'status'), { cache: 'no-store' })
	if (!response.ok) throw await apiError(response)
	const raw: unknown = await response.json()
	return typeof raw === 'object' && raw !== null && 'ready' in raw && raw.ready === true
}

/** Deposit a secret into the daemon's in-memory vault. */
export async function storeLocalSecret(fieldId: string, value: string): Promise<void> {
	const response = await fetch(localSecretUrl(fieldId, 'value'), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		cache: 'no-store',
		body: JSON.stringify({ value }),
	})
	if (!response.ok) throw await apiError(response)
}

/** Remove a deposited secret without retrieving its value. */
export async function clearLocalSecret(fieldId: string): Promise<void> {
	const response = await fetch(localSecretUrl(fieldId, 'value'), {
		method: 'DELETE',
		cache: 'no-store',
	})
	if (!response.ok) throw await apiError(response)
}

// --- Meta fetch (with optional decryption) ---------------------------------

/** Fetch + parse meta, decrypting origin.sessionId/label for encrypted
 *  shares. The shape returned is the same as the worker/daemon emits, so
 *  callers don't have to branch. */
export async function fetchMeta(): Promise<SessionMeta> {
	const res = await fetch(metaUrl())
	if (!res.ok) throw new Error(`meta ${res.status}`)
	const data = sessionMetaSchema.parse(await res.json())

	if (data.encryption && MODE.isShared && MODE.encryptionKey) {
		const key = await MODE.encryptionKey
		if (data.origin) {
			const o = { ...data.origin }
			if (o.sessionId) o.sessionId = await decryptString(key, o.sessionId)
			if (o.label) o.label = await decryptString(key, o.label)
			data.origin = o
		}
		// The worker synthesizes a one-element revisions array from the same
		// ShareRecord.origin, so its `label` is also ciphertext — decrypt it
		// in lockstep with origin.label above.
		for (const r of data.revisions ?? []) {
			if (r.label) {
				try {
					r.label = await decryptString(key, r.label)
				} catch {}
			}
		}
	}
	return data
}

// --- Canvas module loading -------------------------------------------------

/** Dynamically import the compiled canvas JS for a revision. In encrypted
 *  shared mode the body is ciphertext, so we fetch it, decrypt to plain JS
 *  source, then materialize as a Blob URL the browser can `import()`.
 *  Import maps still apply to Blob-URL module imports, so the resulting
 *  module's `#canvas/runtime` / `#canvas/components` imports resolve
 *  exactly as they would for an in-place script. */
export const loadCanvasModule: CanvasHost['loadCanvasModule'] = async (filename, revision) => {
	const url = canvasJsUrl(filename, revision)
	if (!isEncryptedShare()) {
		return import(/* @vite-ignore */ url)
	}
	const res = await fetch(url)
	if (!res.ok) throw new Error(`canvas ${res.status}`)
	const ciphertext = await res.text()
	const key = await (MODE as SharedModeInfo).encryptionKey!
	const js = await decryptString(key, ciphertext)
	const blob = new Blob([js], { type: 'application/javascript' })
	const blobUrl = URL.createObjectURL(blob)
	try {
		return await import(/* @vite-ignore */ blobUrl)
	} finally {
		// Revoke after a tick so the import has fully resolved its source.
		setTimeout(() => URL.revokeObjectURL(blobUrl), 0)
	}
}

// --- Feedback submission ----------------------------------------------------

/**
 * Local-mode author info used when submitting feedback in shared mode.
 * Prompted on first submit and cached in the browser storage.
 */
const REVIEWER_KEY = 'canvas-reviewer-identity'

export function getReviewerIdentity(): { id: string; name: string } | null {
	try {
		const raw = browserStorage().getItem(REVIEWER_KEY)
		if (!raw) return null
		return JSON.parse(raw)
	} catch {
		return null
	}
}

export function setReviewerIdentity(name: string): { id: string; name: string } {
	let existing = getReviewerIdentity()
	if (!existing) {
		existing = { id: crypto.randomUUID?.() || String(Date.now()), name }
	} else {
		existing.name = name
	}
	browserStorage().setItem(REVIEWER_KEY, JSON.stringify(existing))
	return existing
}

/**
 * Shape submitted by the shared-mode client when a reviewer submits
 * feedback. Matches the worker's `FeedbackPostBody`.
 */
export interface SharedFeedbackPayload {
	author: { id: string; name: string }
	revision: number
	annotations: Array<Record<string, unknown>>
	generalNote?: string
	/** Structured answers to the canvas inputs; `generalNote` carries the same answers as markdown. */
	responses?: SharedResponse[]
}

type EncryptedFeedbackBody = Omit<SharedFeedbackPayload, 'responses'> & { responses?: string; encryption: EncryptionMeta }

/** The feedback body for an encrypted share: every text field, and the responses as one blob, as ciphertext. */
export async function encryptFeedback(
	payload: SharedFeedbackPayload,
	key: CryptoKey,
): Promise<EncryptedFeedbackBody> {
	const annotations = await Promise.all(
		payload.annotations.map(async (a) => {
			const out: Record<string, unknown> = {
				id: a.id,
				createdAt: a.createdAt,
				snippet: await encryptString(key, String(a.snippet ?? '')),
				note: await encryptString(key, String(a.note ?? '')),
			}
			if (a.filePath) out.filePath = await encryptString(key, String(a.filePath))
			if (a.canvasFile) out.canvasFile = await encryptString(key, String(a.canvasFile))
			if (a.context !== undefined && a.context !== null) {
				out.context = await encryptString(key, JSON.stringify(a.context))
			}
			// Image attachments are content-addressed worker URLs — already public
			// by virtue of being served by the worker, so leaving them plaintext
			// is fine and avoids breaking client-side rendering of the URL.
			if (a.attachments) out.attachments = a.attachments
			return out
		}),
	)
	return {
		author: {
			id: payload.author.id,
			name: await encryptString(key, payload.author.name),
		},
		revision: payload.revision,
		annotations,
		...(payload.generalNote ? { generalNote: await encryptString(key, payload.generalNote) } : {}),
		...(payload.responses && payload.responses.length > 0 ? { responses: await encryptString(key, JSON.stringify(payload.responses)) } : {}),
		encryption: ENCRYPTION_META,
	}
}

/**
 * Submit feedback in shared mode. Throws on HTTP error. Caller is
 * responsible for collecting + prompting for the reviewer's name before
 * invoking this. Transparently encrypts when the share URL carried a
 * fragment key.
 */
export async function submitSharedFeedback(payload: SharedFeedbackPayload): Promise<void> {
	if (!MODE.isShared) throw new Error('submitSharedFeedback called outside shared mode')
	let body: unknown = payload
	if (MODE.encryptionKey) {
		const key = await MODE.encryptionKey
		body = await encryptFeedback(payload, key)
	}
	const res = await fetch(`/s/${MODE.shareId}/feedback`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})
	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Feedback submission failed: ${res.status} ${text}`)
	}
}

// --- Feature flags ----------------------------------------------------------

/** Are daemon-only filesystem endpoints (file tree, file viewer) available? */
export const FS_AVAILABLE: boolean = !MODE.isShared

/** Is live WebSocket session updates available? */
export const WS_AVAILABLE: boolean = !MODE.isShared

// --- Kernel host binding ----------------------------------------------------

/** The session's threads; a shared canvas has none, its reviewers' feedback goes through the author. */
export const threadStore: LocalThreadStore | null = MODE.isShared ? null : createThreadStore(MODE.sessionId)

/**
 * What the kernel's annotation surface needs from this host. agent-canvas
 * serves canvases in two modes, so these cannot use the kernel's local-only
 * defaults: shared canvases come from the worker (and may be encrypted).
 */
export const canvasHost: CanvasHost = {
	get sessionId() {
		return getIdentifier()
	},
	isShared: MODE.isShared,
	fsAvailable: FS_AVAILABLE,
	uploadUrl,
	loadCanvasModule,
	threads: threadStore,
}
