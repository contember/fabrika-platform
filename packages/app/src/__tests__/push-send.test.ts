// One push (ADR-0088 §8): the VAPID token an ES256 signature over `{ aud, exp, sub }` that the pair's public key
// verifies; an empty POST that never follows a redirect, to a push service only; and each answer mapped to what the
// sender does next. No network: a stub stands in for the push service.

import { describe, expect, test } from 'bun:test'
import { PUSH_SEND_LIMITS, type PushOutcome, sendPush, vapidToken } from '../implement/push-send'
import type { VapidKeyPair } from '../implement/push-subscription'

async function pair(): Promise<VapidKeyPair> {
	const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
	const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url')
	const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
	return { publicKey, privateKey: jwk.d ?? '' }
}

const decode = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc'
const never = new AbortController().signal

describe('vapidToken', () => {
	test("is an ES256 JWT over the service's origin, a 12-hour expiry and the subject, which the public key verifies", async () => {
		const keys = await pair()
		const token = await vapidToken(keys, 'https://fcm.googleapis.com', 'https://notes.example', 1_800_000_000)
		const [header = '', claims = '', signature = ''] = token.split('.')
		expect(decode(header)).toEqual({ typ: 'JWT', alg: 'ES256' })
		expect(decode(claims)).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1_800_000_000 + 12 * 3600, sub: 'https://notes.example' })
		const verifier = await crypto.subtle.importKey('raw', Buffer.from(keys.publicKey, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
			'verify',
		])
		const signed = new TextEncoder().encode(`${header}.${claims}`)
		expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, Buffer.from(signature, 'base64url'), signed)).toBe(true)
	})
})

describe('sendPush', () => {
	const answering = (status: number, headers: Record<string, string> = {}) => {
		const sent: Request[] = []
		const fetcher = async (request: Request) => {
			sent.push(request)
			return new Response(null, { status, headers })
		}
		return { sent, fetcher }
	}

	test('posts nothing but the VAPID authorization and its headers, and never follows a redirect', async () => {
		const keys = await pair()
		const { sent, fetcher } = answering(201)
		expect(await sendPush(fetcher, { id: 'sub-1', endpoint: ENDPOINT }, keys, 'https://notes.example', never)).toEqual({ kind: 'sent' })
		const [request] = sent
		expect(request?.method).toBe('POST')
		expect(request?.redirect).toBe('manual')
		expect(await request?.text()).toBe('')
		expect(request?.headers.get('Authorization')).toMatch(new RegExp(`^vapid t=[^ ]+, k=${keys.publicKey}$`))
		expect(request?.headers.get('TTL')).toBe(String(PUSH_SEND_LIMITS.ttlSeconds))
		expect(request?.headers.get('Urgency')).toBe('normal')
		expect(request?.headers.get('Topic')).toMatch(/^[A-Za-z0-9_-]{32}$/)
	})

	test.each<[number, Record<string, string>, PushOutcome]>([
		[404, {}, { kind: 'gone' }],
		[410, {}, { kind: 'gone' }],
		[429, { 'Retry-After': '120' }, { kind: 'retry', afterMs: 120_000 }],
		[503, { 'Retry-After': '5' }, { kind: 'retry', afterMs: PUSH_SEND_LIMITS.minRetryMs }],
		[503, { 'Retry-After': '86400' }, { kind: 'retry', afterMs: PUSH_SEND_LIMITS.maxRetryMs }],
		[403, {}, { kind: 'failed', status: 403 }],
		[301, { Location: 'https://elsewhere.example/' }, { kind: 'failed', status: 301 }],
	])('answers %i as %o', async (status, headers, outcome) => {
		const { fetcher } = answering(status, headers)
		expect(await sendPush(fetcher, { id: 'sub-1', endpoint: ENDPOINT }, await pair(), 'https://notes.example', never)).toEqual(outcome)
	})

	test('sends nothing to an endpoint outside the push services, and calls it gone', async () => {
		const { sent, fetcher } = answering(201)
		const outcome = await sendPush(fetcher, { id: 'sub-1', endpoint: 'https://attacker.example/push' }, await pair(), 'https://notes.example', never)
		expect(outcome).toEqual({ kind: 'gone' })
		expect(sent).toEqual([])
	})
})
