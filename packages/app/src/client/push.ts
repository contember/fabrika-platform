// The page's side of Web Push (ADR-0088 §3, §7, §10), browser-safe: whether this browser can notify, whose its
// subscription is, turning notifications on (only from a click: browsers refuse a prompt without one) and off, and on
// load the replacement of a subscription made with an older key or dropped by the browser. It registers the platform's
// fixed worker under `/__fabrika/push/`, where no page lives, and talks only to the subscription row. The worker never
// controls this page, so `navigator.serviceWorker.ready` would never resolve: the code waits on its own registration.

import { BROWSER_CONFIG_FILE, joinPath, PUSH_SUBSCRIPTION_PATH, PUSH_WORKER_PATH, PUSH_WORKER_SCOPE } from '../contract/defaults'

/**
 * Where this browser stands: it cannot notify; it must be added to the Home Screen first (iOS); the person refused the
 * permission; notifications are off; on for the caller; or the browser's subscription wakes for another person.
 */
export type PushState = 'unsupported' | 'install-first' | 'denied' | 'off' | 'on' | 'other'

/** The fixed notice's words, in the person's language: the worker shows them when there is no session to read with. */
export interface PushWords {
	/** The application's name, the notice's title. */
	readonly name: string
	/** "Open to see what is new". */
	readonly notice: string
	/** The summary of the rest, with `{count}`: "{count} more". */
	readonly more: string
}

const DATABASE = 'fabrika-push'

function kept<T>(mode: IDBTransactionMode, work: (state: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const opening = indexedDB.open(DATABASE, 1)
		opening.onupgradeneeded = () => opening.result.createObjectStore('state')
		opening.onerror = () => reject(opening.error)
		opening.onsuccess = () => {
			const database = opening.result
			const transaction = database.transaction('state', mode)
			const request = work(transaction.objectStore('state'))
			transaction.oncomplete = () => {
				database.close()
				resolve(request.result)
			}
			transaction.onerror = () => {
				database.close()
				reject(transaction.error)
			}
		}
	})
}

function supported(): boolean {
	return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined'
}

/** iOS and iPadOS notify only from an application added to the Home Screen. */
function needsInstall(): boolean {
	if (typeof navigator === 'undefined') return false
	const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
	return ios && !matchMedia('(display-mode: standalone)').matches
}

function base64Url(bytes: ArrayBuffer | null): string | null {
	if (bytes === null) return null
	let text = ''
	for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte)
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
	const text = atob(key.replace(/-/g, '+').replace(/_/g, '/'))
	const bytes = new Uint8Array(text.length)
	for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index)
	return bytes
}

async function post(body: unknown): Promise<{ readonly ok: boolean; readonly code: number; readonly status?: string }> {
	const response = await fetch(PUSH_SUBSCRIPTION_PATH, {
		method: 'POST',
		credentials: 'same-origin',
		redirect: 'manual',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})
	if (!response.ok) return { ok: false, code: response.status }
	const answer: unknown = await response.json().catch(() => null)
	const status = typeof answer === 'object' && answer !== null && 'status' in answer && typeof answer.status === 'string' ? answer.status : undefined
	return status === undefined ? { ok: true, code: response.status } : { ok: true, code: response.status, status }
}

/** The platform's worker, registered once; resolves once it is active, so it can be subscribed. */
async function registration(): Promise<ServiceWorkerRegistration> {
	const registered = await navigator.serviceWorker.register(PUSH_WORKER_PATH, { scope: PUSH_WORKER_SCOPE })
	const worker = registered.installing ?? registered.waiting
	if (worker !== null && registered.active === null) {
		await new Promise<void>((resolve, reject) => {
			worker.addEventListener('statechange', () => {
				if (worker.state === 'activated') resolve()
				// Its install failed, or another registration superseded it: it will never activate.
				if (worker.state === 'redundant') reject(new Error('the push worker did not activate'))
			})
		})
	}
	return registered
}

async function current(): Promise<PushSubscription | null> {
	const registered = await navigator.serviceWorker.getRegistration(PUSH_WORKER_SCOPE)
	return (await registered?.pushManager.getSubscription()) ?? null
}

/** The current VAPID public key from the mount's config (`<prefix>/__fabrika-config.json`), or `null` without one. */
export async function pushKeyOf(prefix: string): Promise<string | null> {
	const response = await fetch(joinPath(prefix, BROWSER_CONFIG_FILE), { credentials: 'same-origin', redirect: 'manual' })
	if (!response.ok) return null
	const config: unknown = await response.json().catch(() => null)
	return typeof config === 'object' && config !== null && 'push' in config && typeof config.push === 'string' ? config.push : null
}

/** Where this browser stands for the signed-in caller; it asks for no permission. */
export async function pushState(): Promise<PushState> {
	if (!supported()) return needsInstall() ? 'install-first' : 'unsupported'
	if (Notification.permission === 'denied') return 'denied'
	const subscription = await current()
	if (subscription === null || Notification.permission !== 'granted') return 'off'
	const answer = await post({ op: 'status', endpoint: subscription.endpoint })
	return answer.status === 'mine' ? 'on' : answer.status === 'other' ? 'other' : 'off'
}

/**
 * Turns notifications on, from a click: asks for the permission, subscribes with `key` and records the subscription for
 * the caller, after keeping `words` for the worker's fixed notice. A subscription of another key is replaced.
 */
export async function enablePush(key: string, words: PushWords): Promise<PushState> {
	if (!supported()) return needsInstall() ? 'install-first' : 'unsupported'
	const permission = await Notification.requestPermission()
	if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off'
	const registered = await registration()
	await kept('readwrite', (state) => state.put({ name: words.name, notice: words.notice, more: words.more }, 'presentation'))
	let subscription = await registered.pushManager.getSubscription()
	let replaced: string | null = null
	if (subscription !== null) {
		const mine = (await post({ op: 'status', endpoint: subscription.endpoint })).status === 'mine'
		// Another person's subscription (a shared browser) is dropped, and this person gets a fresh one: recording it
		// again would be refused as taken. The caller's own of an older key is replaced, which the row accepts.
		if (!mine || base64Url(subscription.options.applicationServerKey) !== key) {
			replaced = mine ? subscription.endpoint : null
			await subscription.unsubscribe()
			subscription = null
		}
	}
	subscription ??= await registered.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
	const recorded = await post({ op: 'record', subscription: subscription.toJSON(), key, ...(replaced === null ? {} : { replace: replaced }) })
	if (!recorded.ok) {
		await subscription.unsubscribe()
		return 'off'
	}
	return 'on'
}

/** Turns notifications off in this browser: the row forgets the subscription, and the browser drops it. */
export async function disablePush(): Promise<PushState> {
	if (!supported()) return needsInstall() ? 'install-first' : 'unsupported'
	const subscription = await current()
	if (subscription !== null) {
		await post({ op: 'remove', endpoint: subscription.endpoint })
		await subscription.unsubscribe()
	}
	return 'off'
}

/**
 * On load, where the permission is granted (§10): a subscription made with an older key is replaced without asking,
 * and a replacement the worker kept from a `pushsubscriptionchange` is posted. The row accepts either only for the
 * person the old subscription was bound to. It never asks for a permission and never throws.
 */
export async function refreshPush(key: string): Promise<void> {
	try {
		if (!supported() || Notification.permission !== 'granted') return
		const pending: unknown = await kept('readonly', (state) => state.get('replacement'))
		if (typeof pending === 'object' && pending !== null) {
			// The worker stores `key: null` when the browser did not say which key it subscribed with: the page adds it.
			const held = 'key' in pending && typeof pending.key === 'string' ? pending.key : key
			const answer = await post({ ...pending, key: held })
			// Done, or refused for good (a 4xx: taken, not replaceable, an older key): either way it is not tried again.
			// A network failure, a 5xx, an expired session (401) or a full bucket (429) keeps it for the next load.
			const final = answer.code >= 400 && answer.code < 500 && answer.code !== 401 && answer.code !== 429
			if (answer.ok || final) {
				await kept('readwrite', (state) => state.delete('replacement'))
			}
		}
		const subscription = await current()
		const made = subscription === null ? null : base64Url(subscription.options.applicationServerKey)
		// A browser that does not say which key it subscribed with is left alone: replacing it at every load would churn.
		if (subscription === null || made === null || made === key) return
		const registered = await registration()
		const old = subscription.endpoint
		await subscription.unsubscribe()
		const renewed = await registered.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
		if (!(await post({ op: 'record', subscription: renewed.toJSON(), key, replace: old })).ok) {
			await renewed.unsubscribe()
		}
	} catch {
		// A refresh is best effort: the next load tries again, and the inbox still holds every notification.
	}
}
