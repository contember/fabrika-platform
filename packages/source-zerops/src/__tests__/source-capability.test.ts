import type { GitHubAppIdentity } from '@fabrika/github-app'
import { GitHubAppClient } from '@fabrika/github-app'
import {
	buildZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { GitHubConnection, type SourceGitHubClient } from '../github-connection'

const pem = '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----\n'
const writeIdentity: GitHubAppIdentity = {
	id: 123,
	slug: 'test-app',
	htmlUrl: 'https://github.com/apps/test-app',
	public: false,
	owner: { login: 'example', type: 'Organization' },
	permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
	events: ['push'],
}
function client(identity: GitHubAppIdentity): SourceGitHubClient {
	return {
		getAuthenticatedApp: async () => identity,
		resolveInstallationId: async () => 42,
		mintRepositoryToken: async () => ({ token: 'readonly', expiresAt: Date.now() + 60_000 }),
	}
}
function bundle(write: boolean): string {
	return serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
		connectionId: 'conn',
		githubAppId: '123',
		privateKeyPem: pem,
		...(write ? { capability: 'builder-write' } : {}),
	}))
}

test('legacy bundle remains byte-identical and cannot activate a write App', async () => {
	expect(bundle(false)).toBe(JSON.stringify({ version: 2, connectionId: 'conn', githubAppId: '123', privateKeyPem: pem }))
	const connection = await GitHubConnection.create({ createClient: async () => client(writeIdentity) })
	await expect(connection.activateV2('conn', bundle(false), await sha256ZeropsSourceCredentialBundleV2(bundle(false)), new AbortController().signal))
		.rejects.toThrow()
	expect(connection.snapshotV2('conn')).toBeUndefined()
})

test('explicit write capability is passed to custody client and preserved in activation/status', async () => {
	const capabilities: (string | undefined)[] = []
	const connection = await GitHubConnection.create({
		credentialSlotsV2: [{ name: await zeropsSourceCredentialEnvV2('conn'), credentialBundle: bundle(true) }],
		createClient: async (input) => {
			capabilities.push(input.capability)
			return client(writeIdentity)
		},
	})
	const status = await connection.statusV2('conn', new AbortController().signal)
	expect(status.state).toBe('active')
	if (status.state === 'active') expect(status.githubApp.permissions).toEqual(writeIdentity.permissions)
	expect(connection.snapshotV2('conn')?.capability).toBe('builder-write')
	expect(capabilities).toEqual(['builder-write'])
})

test('write activation validates returned application identity', async () => {
	const identities: readonly GitHubAppIdentity[] = [{ ...writeIdentity, id: 999 }, { ...writeIdentity, owner: { login: 'example', type: 'User' } }]
	for (const invalid of identities) {
		const connection = await GitHubConnection.create({ createClient: async () => client(invalid) })
		await expect(connection.activateV2('conn', bundle(true), await sha256ZeropsSourceCredentialBundleV2(bundle(true)), new AbortController().signal))
			.rejects.toThrow()
		expect(connection.snapshotV2('conn')).toBeUndefined()
	}
})

test('download token issuance is explicitly read-only even for an opted-in write App', async () => {
	const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
	const requests: unknown[] = []
	const github = await GitHubAppClient.create({
		appId: '123',
		privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
		capability: 'builder-write',
		fetch: async (_url, init) => {
			if (typeof init?.body !== 'string') throw new Error('missing token request')
			const body: unknown = JSON.parse(init.body)
			requests.push(body)
			return Response.json({ token: 'download-token', expires_at: new Date(Date.now() + 60_000).toISOString(), permissions: { contents: 'read' } })
		},
	})
	await github.mintRepositoryToken({ installationId: 42, owner: 'example', repository: 'app' })
	expect(requests).toEqual([{ repositories: ['app'], permissions: { contents: 'read' } }])
})
