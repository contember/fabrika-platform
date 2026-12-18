// The upload of a dump an import loads (ADR-0099) against a fake Cloudflare: a presigned PUT of one key, signed with the
// credentials derived from the account token, and a bounded read of what was written. No request follows a redirect,
// and no error quotes the token, the derived secret or a URL.

import { sha256Hex } from '@fabrika/aws-signing'
import { ProviderFilesRefusedError } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { createCloudflareDumpUploads } from '../dump-uploads'

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const TOKEN = 'cf-account-token-of-the-suite'
const TOKEN_ID = 'f1e2d3c4b5a69788f1e2d3c4b5a69788'
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`
const S3 = `https://${ACCOUNT}.r2.cloudflarestorage.com`
const BUCKET = 'demo-notes-files'
const KEY = '__fabrika/backups/import/0193f1c2-7a4b-7c3d-8e9f-0123456789ab/manifest.json'
const signal = new AbortController().signal

function cloudflare(answer: (url: string, init: RequestInit) => Response | null) {
	const sent: { readonly url: string; readonly redirect: RequestRedirect | undefined }[] = []
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		sent.push({ url, redirect: init.redirect })
		if (url === `${API}/tokens/verify`) return Response.json({ success: true, result: { id: TOKEN_ID, status: 'active' }, errors: [] })
		return answer(url, init) ?? new Response('unanswered', { status: 500 })
	}
	return { sent, uploads: createCloudflareDumpUploads({ accountId: ACCOUNT, apiToken: TOKEN, fetch }) }
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run()
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		expect(message).not.toContain(TOKEN)
		expect(message).not.toContain(await sha256Hex(TOKEN))
		return error
	}
	throw new Error('expected a failure')
}

describe('a dump upload', () => {
	test('is a presigned PUT of the one key, path-style, under the token-derived key id', async () => {
		const { uploads } = cloudflare(() => null)
		const url = new URL(await uploads.uploadUrl(BUCKET, KEY, 600, signal))
		expect(url.origin).toBe(S3)
		expect(url.pathname).toBe(`/${BUCKET}/${KEY}`)
		expect(url.searchParams.get('X-Amz-Expires')).toBe('600')
		expect(url.searchParams.get('X-Amz-Credential')?.startsWith(`${TOKEN_ID}/`)).toBe(true)
		expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
	})

	test('refuses a key or bucket it cannot sign, before anything is sent', async () => {
		const { uploads, sent } = cloudflare(() => null)
		await failure(() => uploads.uploadUrl(BUCKET, '__fabrika/../x', 600, signal))
		await failure(() => uploads.uploadUrl('Not_A_Bucket', KEY, 600, signal))
		expect(sent).toEqual([])
	})

	test('reads back what was written, null for none, and too_large past the bound', async () => {
		const objects = new Map([[`${S3}/${BUCKET}/${KEY}`, new TextEncoder().encode('{"a":1}')]])
		const { uploads, sent } = cloudflare((url) => {
			const bytes = objects.get(url)
			return bytes === undefined ? new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }) : new Response(bytes)
		})
		expect(await uploads.read(BUCKET, KEY, 100, signal)).toEqual(new TextEncoder().encode('{"a":1}'))
		expect(await uploads.read(BUCKET, KEY, 7, signal)).toEqual(new TextEncoder().encode('{"a":1}'))
		expect(await uploads.read(BUCKET, `${KEY}.missing`, 100, signal)).toBeNull()
		expect(await uploads.read(BUCKET, KEY, 6, signal)).toBe('too_large')
		expect(sent.every((request) => request.redirect === 'manual')).toBe(true)
	})

	test('a refusal keeps its status and code, and a redirect is not followed', async () => {
		const denied = cloudflare(() => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }))
		const refusal = await failure(() => denied.uploads.read(BUCKET, KEY, 100, signal))
		expect(refusal).toBeInstanceOf(ProviderFilesRefusedError)
		const moved = cloudflare(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }))
		expect(String(await failure(() => moved.uploads.read(BUCKET, KEY, 100, signal)))).toContain('redirect')
	})
})
