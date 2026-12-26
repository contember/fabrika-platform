// `suspension`: Control takes an environment on Postgres through Hyperdrive offline by `FABRIKA_SUSPENDED` on its
// application Worker. One new version of the Worker the platform proxy binds as `APP`, with the switch written or removed
// and every other binding inherited; then that version deployed again with an immediate Durable Object code update, and
// the answer only once Cloudflare reports it at 100% with the switch as asked. The account token goes only to
// Cloudflare's API, and no redirect is followed.

import { contractDigest, FABRIKA_SUSPENDED } from '@fabrika/auth-core'
import type { ProviderApprovedAccess, ProviderEnvironment, ProviderSuspension } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { cloudflareArtifact, cloudflareArtifactCodec, cloudflareStoredTargetCodec, createCloudflareControlProvider } from '..'
import { IMMEDIATE_UPDATE_MESSAGE } from '../code-update'
import { POSTGRES_DATABASE_SINCE } from '../postgres-gate'

const TOKEN = 'cf-account-token-of-the-suite'
const API = 'https://api.cloudflare.com/client/v4/accounts/account-1/workers/scripts'
const APP_SETTINGS = `${API}/prod-notes/settings`
const DEPLOYMENTS = `${API}/prod-notes/deployments`
const ECHOED = 'the message of the provider echoes'

const access = (overrides: Partial<ProviderApprovedAccess> = {}): ProviderApprovedAccess => ({
	contract: notesArtifact,
	contractDigest: contractDigest(notesArtifact),
	schema: schemaFromContract(notesArtifact),
	checker: '0.9.0',
	framework: POSTGRES_DATABASE_SINCE,
	storage: 'postgres',
	provisioningSecret: 'DATABASE_URL',
	...overrides,
})

const environment: ProviderEnvironment = {
	appId: 'notes',
	env: 'prod',
	target: { provider: 'cloudflare', version: cloudflareStoredTargetCodec.version, payload: cloudflareStoredTargetCodec.encode({}) },
	artifact: {
		provider: 'cloudflare',
		version: cloudflareArtifactCodec.version,
		payload: cloudflareArtifactCodec.encode(cloudflareArtifact('fabrika.config.ts')),
	},
	access: access(),
}

interface Sent {
	readonly method: string
	readonly url: string
	readonly authorization: string | null
	readonly redirect: RequestRedirect | undefined
	readonly body: unknown
}

type Binding = { readonly type: string; readonly name: string; readonly [field: string]: unknown }

const settingsSchema = z.object({ bindings: z.array(z.object({ type: z.string(), name: z.string() }).passthrough()) })

/**
 * Cloudflare's API over the proxy and its application Worker. A settings PATCH writes a new version of the Worker and
 * deploys it at 100%, as Cloudflare does; a deployment POST records the code update. `listsText` decides whether the
 * settings list a plain-text binding's text; `ignorePatch` answers a PATCH without changing anything; `split` serves two
 * versions; `missing` names a Worker the account does not hold; `refuse` answers that request, counted from 0, with a 400 whose message echoes what it was sent.
 */
function cloudflare(
	options: { listsText?: boolean; ignorePatch?: boolean; split?: boolean; holds?: boolean; refuse?: number; missing?: string } = {},
) {
	const sent: Sent[] = []
	let bindings: Binding[] = [
		{ type: 'secret_text', name: 'FABRIKA_PROXY_SECRET' },
		{ type: 'plain_text', name: 'FABRIKA_RELEASE', text: 'r1' },
		{ type: 'hyperdrive', name: 'FABRIKA_DATABASE', id: 'hd-1' },
		{ type: 'durable_object_namespace', name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' },
		...(options.holds === true ? [{ type: 'plain_text', name: FABRIKA_SUSPENDED, text: '1' }] : []),
	]
	let versions = 1
	const listed = (binding: Binding): Binding => {
		if (binding.type !== 'plain_text' || options.listsText !== false) return binding
		return { type: binding.type, name: binding.name }
	}
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const method = init.method ?? 'GET'
		const form = init.body instanceof FormData ? init.body.get('settings') : null
		const body: unknown = typeof form === 'string' ? JSON.parse(form) : typeof init.body === 'string' ? JSON.parse(init.body) : null
		sent.push({ method, url, authorization: new Headers(init.headers).get('authorization'), redirect: init.redirect, body })
		if (sent.length - 1 === options.refuse) {
			return Response.json({ success: false, result: null, errors: [{ code: 10021, message: `${ECHOED} ${TOKEN}` }] }, { status: 400 })
		}
		if (options.missing !== undefined && url.startsWith(`${API}/${options.missing}/`)) {
			return Response.json({ success: false, result: null, errors: [{ code: 10007, message: 'not found' }] }, { status: 404 })
		}
		const ok = (result: unknown) => Response.json({ success: true, result, errors: [] })
		if (url === `${API}/prod-notes-proxy/settings`) return ok({ bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] })
		if (url === APP_SETTINGS && method === 'GET') return ok({ bindings: bindings.map(listed) })
		if (url === APP_SETTINGS && method === 'PATCH') {
			if (options.ignorePatch !== true) {
				const written: Binding[] = settingsSchema.parse(body).bindings
				// Cloudflare keeps an inherited binding as it was; a binding with its value replaces it.
				bindings = written.map((binding) => bindings.find((old) => old.name === binding.name && Object.keys(binding).length === 2) ?? binding)
				versions++
			}
			return ok({})
		}
		if (url === DEPLOYMENTS && method === 'GET') {
			const serving = options.split === true
				? [{ version_id: `v${versions}`, percentage: 50 }, { version_id: 'v0', percentage: 50 }]
				: [{ version_id: `v${versions}`, percentage: 100 }]
			return ok({ deployments: [{ id: `d${versions}`, versions: serving }] })
		}
		if (url === DEPLOYMENTS && method === 'POST') return ok({ id: 'd-immediate' })
		return Response.json({ success: false, result: null, errors: [{ code: 10007, message: 'not found' }] }, { status: 404 })
	}
	const provider = createCloudflareControlProvider({
		accountId: 'account-1',
		apiToken: TOKEN,
		runnerKey: 'runner-key',
		resolveSource: async () => ({ commitSha: 'a'.repeat(40) }),
		prepareClone: async (source) => ({ repoUrl: source.repoUrl }),
		startRun: async () => ({ state: 'succeeded' }),
		cancelRun: async () => {},
		cloudflareFetch: fetch,
	})
	const suspension: ProviderSuspension | undefined = provider.suspension
	if (suspension === undefined) throw new Error('the Cloudflare provider has a suspension switch')
	return { sent, suspension, bindings: () => bindings }
}

const signal = new AbortController().signal
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

describe('the switch of an environment on Postgres', () => {
	test('covers an environment on Postgres only, and refuses an application release below the Postgres gate', () => {
		const { suspension } = cloudflare()
		expect(suspension.covers(access())).toBe(true)
		const { storage: _storage, provisioningSecret: _secret, ...sqlite } = access()
		expect(suspension.covers(sqlite)).toBe(false)
		expect(suspension.refusal(access())).toBeNull()
		expect(suspension.refusal(access({ framework: '0.9.0-dev.90' }))).toContain(`raise its pin to ${POSTGRES_DATABASE_SINCE}`)
	})

	test('suspend writes the switch beside every inherited binding, resets the objects onto that version and confirms it', async () => {
		const { sent, suspension, bindings } = cloudflare()
		expect(await suspension.set({ environment, suspended: true, signal })).toEqual({ version: 'v2' })
		expect(bindings()).toContainEqual({ type: 'plain_text', name: FABRIKA_SUSPENDED, text: '1' })
		expect(bindings()).toContainEqual({ type: 'hyperdrive', name: 'FABRIKA_DATABASE', id: 'hd-1' })

		const patch = sent.find((request) => request.method === 'PATCH')
		expect(patch?.body).toEqual({
			bindings: [
				{ type: 'secret_text', name: 'FABRIKA_PROXY_SECRET' },
				{ type: 'plain_text', name: 'FABRIKA_RELEASE' },
				{ type: 'hyperdrive', name: 'FABRIKA_DATABASE' },
				{ type: 'durable_object_namespace', name: 'FABRIKA_APPLICATION' },
				{ type: 'plain_text', name: FABRIKA_SUSPENDED, text: '1' },
			],
		})
		const deployed = sent.filter((request) => request.method === 'POST')
		expect(deployed.map((request) => [request.url, request.body])).toEqual([[DEPLOYMENTS, {
			strategy: 'percentage',
			versions: [{ version_id: 'v2', percentage: 100 }],
			annotations: { 'workers/message': IMMEDIATE_UPDATE_MESSAGE },
			code_update_strategy: { mode: 'immediate' },
		}]])
		// The PATCH comes before the code update, and the confirmation reads after it.
		expect(sent.map((request) => `${request.method} ${request.url.slice(API.length)}`)).toEqual([
			'GET /prod-notes-proxy/settings',
			'GET /prod-notes/settings',
			'PATCH /prod-notes/settings',
			'GET /prod-notes/deployments',
			'POST /prod-notes/deployments',
			'GET /prod-notes/deployments',
			'GET /prod-notes/settings',
		])
		expect(sent.every((request) => request.authorization === `Bearer ${TOKEN}` && request.redirect === 'manual')).toBe(true)
		expect(await suspension.read({ environment, signal })).toBe(true)
	})

	test('resume removes the switch and keeps the rest; a switch already as asked writes no version but is confirmed again', async () => {
		const { sent, suspension, bindings } = cloudflare({ holds: true })
		expect(await suspension.set({ environment, suspended: true, signal })).toEqual({ version: 'v1' })
		expect(sent.filter((request) => request.method === 'PATCH')).toEqual([])
		expect(sent.filter((request) => request.method === 'POST')).toHaveLength(1)

		expect(await suspension.set({ environment, suspended: false, signal })).toEqual({ version: 'v2' })
		expect(bindings().map((binding) => binding.name)).toEqual(['FABRIKA_PROXY_SECRET', 'FABRIKA_RELEASE', 'FABRIKA_DATABASE', 'FABRIKA_APPLICATION'])
		expect(await suspension.read({ environment, signal })).toBe(false)
	})

	test('reads the switch by its name and type where Cloudflare lists no text of a plain-text binding', async () => {
		const { suspension } = cloudflare({ listsText: false, holds: true })
		expect(await suspension.read({ environment, signal })).toBe(true)
		expect(await suspension.set({ environment, suspended: false, signal })).toEqual({ version: 'v2' })
		expect(await suspension.read({ environment, signal })).toBe(false)
	})

	test('an environment without its proxy or its application Worker holds no switch, and none can be set on it', async () => {
		for (const missing of ['prod-notes-proxy', 'prod-notes']) {
			const { suspension } = cloudflare({ missing, holds: true })
			expect(await suspension.read({ environment, signal })).toBe(false)
			await expect(suspension.set({ environment, suspended: true, signal })).rejects.toThrow('(HTTP 404, Cloudflare error 10007)')
		}
	})

	test("a refusal of any of its calls names the status and Cloudflare's code, never the message, which Control would log", async () => {
		// The proxy's settings, the Worker's, the PATCH, the serving version, the code update, and the two confirming reads.
		for (let refuse = 0; refuse < 7; refuse++) {
			const { sent, suspension } = cloudflare({ refuse })
			const refused = await suspension.set({ environment, suspended: true, signal }).then(() => '', messageOf)
			expect(sent).toHaveLength(refuse + 1)
			expect(refused).toMatch(/^cloudflare: .* failed \(HTTP 400, Cloudflare error 10021\)$/)
		}
		for (let refuse = 0; refuse < 3; refuse++) {
			const refused = await cloudflare({ refuse }).suspension.read({ environment, signal }).then(() => '', messageOf)
			expect(refused).toMatch(/^cloudflare: .* failed \(HTTP 400, Cloudflare error 10021\)$/)
		}
	})

	test('a version that does not hold the switch after the write, or a split deployment, is no confirmation', async () => {
		const ignored = cloudflare({ ignorePatch: true })
		await expect(ignored.suspension.set({ environment, suspended: true, signal })).rejects.toThrow('does not hold FABRIKA_SUSPENDED as asked')

		const split = cloudflare({ split: true })
		await expect(split.suspension.set({ environment, suspended: true, signal })).rejects.toThrow('serves no single version at 100%')
		// The split is found before any code update is deployed.
		expect(split.sent.filter((request) => request.method === 'POST')).toEqual([])
		await expect(split.suspension.read({ environment, signal })).rejects.toThrow('serves no single version at 100%')
	})
})
