import {
	buildZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '@fabrika/provider-zerops'
import { afterEach, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { createSourceRuntime } from '../config'
import { applySourceMigrations } from '../migrate'
import { SOURCE_OBSERVE_PATH } from '../mutation-codecs'
import { SOURCE_REVISION_ENROLL_PATH } from '../revision-binding-transport'
import { SourceTestDatabase } from './mutation-database'
import { revisionCeiling, revisionInput } from './revision-binding-fixture'

const rpcKey = 'source-rpc-private-key-at-least-32-characters'
const provisioningKey = 'source-enrollment-private-key-at-least-32-characters'
const scope = { sourceBindingId: revisionCeiling.sourceBindingId, appId: revisionCeiling.binding.appId, env: revisionCeiling.binding.env }
const databases: SourceTestDatabase[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})
function database() {
	const db = new SourceTestDatabase()
	databases.push(db)
	return db
}
function environment() {
	return {
		FABRIKA_SOURCE_RPC_KEY: rpcKey,
		FABRIKA_SOURCE_REVISION_PROVISIONING_KEY: provisioningKey,
		FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify([scope]),
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([revisionCeiling.binding]),
	}
}
function request(path: string, body: unknown, key = rpcKey) {
	return new Request(`http://source${path}`, {
		method: 'POST',
		headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
}

test('production Source enrolls only through the separate private key and retains exact evidence across runtime restart', async () => {
	const db = database()
	await applySourceMigrations(db)
	const env = environment()
	const runtime = await createSourceRuntime({
		env,
		mutationDatabase: db,
		githubFetch: async () => {
			throw new Error('No external HTTP permitted')
		},
	})
	try {
		expect((await runtime.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput))).status).toBe(401)
		expect(
			(await runtime.service.fetch(
				request(SOURCE_OBSERVE_PATH, { sourceBinding: revisionInput.source, registration: revisionInput.registration, pullRequestNumber: 1 }),
			)).status,
		).toBe(403)
		expect((await db.prepare('SELECT * FROM source_revision_bindings').all()).results).toEqual([])
		const response = await runtime.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput, provisioningKey))
		expect(response.status).toBe(200)
		const receipt: unknown = await response.json()
		expect(receipt).toMatchObject(revisionInput)
		const restarted = await createSourceRuntime({ env, mutationDatabase: db })
		try {
			const retry = await restarted.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput, provisioningKey))
			expect(retry.status).toBe(200)
			expect(await retry.json()).toEqual(receipt)
			expect((await db.prepare('SELECT * FROM source_revision_bindings').all()).results).toHaveLength(1)
			const changed = { ...revisionInput, modelDigest: '0'.repeat(64) }
			expect((await restarted.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, changed, provisioningKey))).status).toBe(409)
		} finally {
			await restarted.close()
		}
		// Enrollment is rechecked against current operator ceilings, including credential identity and allowed paths.
		env.FABRIKA_SOURCE_BUILDER_BINDINGS = JSON.stringify([{ ...revisionCeiling.binding, credentialSha256: '0'.repeat(64) }])
		expect((await runtime.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput, provisioningKey))).status).toBe(409)
		expect(
			(await runtime.service.fetch(
				request(SOURCE_OBSERVE_PATH, { sourceBinding: revisionInput.source, registration: revisionInput.registration, pullRequestNumber: 1 }),
			)).status,
		).toBe(403)
	} finally {
		await runtime.close()
	}
})

test('production exact-revision opt-in requires explicit DDL installation and never creates the revision table', async () => {
	const db = database()
	await expect(createSourceRuntime({ env: environment(), mutationDatabase: db })).rejects.toThrow('database initialization failed')
	expect(db.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'source_revision_bindings'").get()).toBeNull()
	await applySourceMigrations(db)
	const runtime = await createSourceRuntime({ env: environment(), mutationDatabase: db })
	await runtime.close()
})

test('enrolled production observation uses real Source App custody for the exact revision and cannot turn a failed repository read into evidence', async () => {
	const db = database()
	await applySourceMigrations(db)
	const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
	const credentialBundle = serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
		connectionId: 'connection',
		githubAppId: '123',
		capability: 'builder-write',
		privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
	}))
	const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
	const calls: { method: string; path: string }[] = []
	const runtime = await createSourceRuntime({
		mutationDatabase: db,
		env: {
			...environment(),
			FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{
				...revisionCeiling.binding,
				credentialSha256: await sha256ZeropsSourceCredentialBundleV2(credentialBundle),
			}]),
			[await zeropsSourceCredentialEnvV2('connection')]: credentialBundle,
		},
		githubFetch: async (input, init) => {
			const url = new URL(String(input))
			expect(url.origin).toBe('https://api.github.com')
			calls.push({ method: init?.method ?? 'GET', path: url.pathname })
			if (url.pathname === '/app' || url.pathname === '/apps/source') {
				return Response.json({
					id: 123,
					slug: 'source',
					html_url: 'https://github.com/apps/source',
					public: false,
					owner: { login: 'example', type: 'Organization' },
					permissions,
					events: ['push'],
				})
			}
			if (url.pathname === '/repos/example/app/installation') {
				return Response.json({
					id: 42,
					app_id: 123,
					permissions,
					target_type: 'Organization',
					account: { login: 'example', type: 'Organization' },
					repository_selection: 'selected',
				})
			}
			if (url.pathname === '/app/installations/42/access_tokens') {
				expect(init?.body).toBe(JSON.stringify({ repository_ids: [100], permissions }))
				return Response.json({
					token: 'source-only-test-token',
					expires_at: new Date(Date.now() + 3600_000).toISOString(),
					permissions,
					repositories: [{ id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }],
				})
			}
			if (url.pathname === '/repos/example/app/git/ref/heads/main') {
				return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: 'a'.repeat(40) } })
			}
			return new Response(null, { status: 500 })
		},
	})
	try {
		expect((await runtime.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput, provisioningKey))).status).toBe(200)
		const response = await runtime.service.fetch(
			request(SOURCE_OBSERVE_PATH, { sourceBinding: revisionInput.source, registration: revisionInput.registration, pullRequestNumber: 1 }),
		)
		expect(response.status).toBe(503)
		expect(calls).toContainEqual({ method: 'GET', path: `/repos/example/app/git/ref/heads/fabrika%2F${revisionInput.revisionId}` })
		expect(calls.filter(call => call.method !== 'GET')).toEqual([{ method: 'POST', path: '/app/installations/42/access_tokens' }])
		expect((await db.prepare('SELECT * FROM source_mutation_intents').all()).results).toEqual([])
	} finally {
		await runtime.close()
	}
})

test('legacy production runtime without opt-in does not mount the enrollment endpoint', async () => {
	const runtime = await createSourceRuntime({ env: { FABRIKA_SOURCE_RPC_KEY: rpcKey } })
	try {
		expect((await runtime.service.fetch(request(SOURCE_REVISION_ENROLL_PATH, revisionInput))).status).toBe(404)
	} finally {
		await runtime.close()
	}
})

test('production runtime refuses missing, reused and invalid provisioning keys and forged operator scopes', async () => {
	const db = database()
	await applySourceMigrations(db)
	for (const key of [undefined, rpcKey, 'short']) {
		await expect(createSourceRuntime({ env: { ...environment(), FABRIKA_SOURCE_REVISION_PROVISIONING_KEY: key }, mutationDatabase: db })).rejects
			.toThrow()
	}
	for (const scopes of [[], [scope, scope], [{ ...scope, appId: 'foreign' }], [{ ...scope, artifactUrl: 'https://foreign.test' }]]) {
		await expect(createSourceRuntime({ env: { ...environment(), FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify(scopes) }, mutationDatabase: db }))
			.rejects.toThrow()
	}
	await expect(createSourceRuntime({ env: { ...environment(), FABRIKA_SOURCE_REVISION_BINDINGS: undefined }, mutationDatabase: db })).rejects.toThrow()
	await expect(createSourceRuntime({ env: environment() })).rejects.toThrow()
})
