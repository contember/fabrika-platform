import { decodeZeropsSourceCredentialBundleV2, ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX } from '@fabrika/provider-zerops'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { COMPOSE_FILE, prepareLocalSecrets } from '../prepare'
import { generateGitHubAppPrivateKeyPem, localSourceCredentialFixture } from '../source-connection-fixture'

let directory: string

beforeEach(() => {
	directory = mkdtempSync(resolve(tmpdir(), 'fabrika-storage-'))
})

afterEach(() => {
	rmSync(directory, { recursive: true, force: true })
})

const control = 'FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID=existing-key\n'
	+ 'FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY=existing-secret=with-padding\n'
	+ 'FABRIKA_ZEROPS_SOURCE_RPC_KEY=existing-source-key\n'

const operations = 'FABRIKA_OPERATIONS_BLOB_ACCESS_KEY_ID=existing-key\n'
	+ 'FABRIKA_OPERATIONS_BLOB_SECRET_ACCESS_KEY=existing-secret=with-padding\n'

async function seedExistingState(): Promise<void> {
	for (const file of ['platform-db.env', 'apps-db.env', 'iam.env', 'platform-proxy.env', 'apps-proxy.env', 'notes.env', 'emulator.env']) {
		await Bun.write(resolve(directory, file), 'EXISTING_VALUE=must-not-rotate\n')
	}
	await Bun.write(resolve(directory, 'control.env'), control)
	await Bun.write(resolve(directory, 'operations.env'), operations)
	await Bun.write(resolve(directory, 'source.env'), 'FABRIKA_SOURCE_RPC_KEY=existing-source-key\n')
}

async function snapshotEnvironment(): Promise<Record<string, string>> {
	const files = readdirSync(directory).filter((file) => file.endsWith('.env'))
	return Object.fromEntries(await Promise.all(files.map(async (file) => [file, await Bun.file(resolve(directory, file)).text()])))
}

describe('local storage preparation', () => {
	test('migrates existing credentials without rotating any environment or requiring minio.env', async () => {
		await seedExistingState()
		const before = await snapshotEnvironment()
		await prepareLocalSecrets(directory)
		expect(await snapshotEnvironment()).toEqual(before)
		expect(await Bun.file(resolve(directory, 'object-storage-identities.json')).json()).toEqual({
			identities: [{
				name: 'fabrika-local',
				credentials: [{ accessKey: 'existing-key', secretKey: 'existing-secret=with-padding' }],
				actions: [
					'Read:run-logs',
					'Write:run-logs',
					'List:run-logs',
					'Read:operations-payloads',
					'Write:operations-payloads',
					'List:operations-payloads',
				],
			}],
		})
		rmSync(resolve(directory, 'object-storage-identities.json'))
		await prepareLocalSecrets(directory)
		expect(await snapshotEnvironment()).toEqual(before)
	})

	test('retains a legacy minio.env unchanged and takes credentials from the services', async () => {
		await seedExistingState()
		const legacy = 'MINIO_ROOT_USER=unused-legacy-key\nMINIO_ROOT_PASSWORD=unused-legacy-secret\n'
		await Bun.write(resolve(directory, 'minio.env'), legacy)
		await prepareLocalSecrets(directory)
		expect(await Bun.file(resolve(directory, 'minio.env')).text()).toBe(legacy)
		expect(await Bun.file(resolve(directory, 'object-storage-identities.json')).text()).not.toContain('unused-legacy')
	})

	test('creates a fresh authenticated store and reuses its generated keys on subsequent preparation', async () => {
		await prepareLocalSecrets(directory)
		const before = await snapshotEnvironment()
		const controlEnv = before['control.env'] ?? ''
		const operationsEnv = before['operations.env'] ?? ''
		const secret = controlEnv.match(/^FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY=(.+)$/m)?.[1]
		expect(secret).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{42}$/)
		expect(operationsEnv).toContain(`FABRIKA_OPERATIONS_BLOB_SECRET_ACCESS_KEY=${secret}\n`)
		expect(await Bun.file(resolve(directory, 'object-storage-identities.json')).json()).toMatchObject({
			identities: [{ credentials: [{ accessKey: 'fabrika-local', secretKey: secret }] }],
		})
		expect(existsSync(resolve(directory, 'minio.env'))).toBe(false)
		await prepareLocalSecrets(directory)
		expect(await snapshotEnvironment()).toEqual(before)
	})

	test.each([
		['missing', 'FABRIKA_OPERATIONS_BLOB_ACCESS_KEY_ID=existing-key\n'],
		['mismatched', operations.replace('existing-secret', 'different-secret')],
		['duplicate', `${operations}FABRIKA_OPERATIONS_BLOB_ACCESS_KEY_ID=another-key\n`],
		['malformed', `${operations}not-an-environment-entry\n`],
	])('rejects %s storage credentials without changing existing files', async (_name, contents) => {
		await seedExistingState()
		await Bun.write(resolve(directory, 'operations.env'), contents)
		const before = await snapshotEnvironment()
		await expect(prepareLocalSecrets(directory)).rejects.toThrow()
		expect(await snapshotEnvironment()).toEqual(before)
		expect(existsSync(resolve(directory, 'object-storage-identities.json'))).toBe(false)
	})

	test('gives an old shared-key source fixture one key per connection, and keeps its RPC key and every other file', async () => {
		await seedExistingState()
		const shared = generateGitHubAppPrivateKeyPem()
		const serialize = (values: Record<string, string>): string => Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('')
		await Bun.write(resolve(directory, 'source.env'), serialize(await localSourceCredentialFixture('existing-source-key', () => shared)))
		const before = await snapshotEnvironment()
		await prepareLocalSecrets(directory)
		const after = await snapshotEnvironment()
		expect({ ...after, 'source.env': '' }).toEqual({ ...before, 'source.env': '' })
		const source = after['source.env'] ?? ''
		expect(source).toContain('FABRIKA_SOURCE_RPC_KEY=existing-source-key\n')
		const keys = source.split('\n')
			.filter((line) => line.startsWith(ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX))
			.map((line) => decodeZeropsSourceCredentialBundleV2(line.slice(line.indexOf('=') + 1)).privateKeyPem)
		expect(keys).toHaveLength(2)
		expect(new Set(keys).size).toBe(2)
		expect(keys).not.toContain(shared)
		const apps: unknown = await Bun.file(resolve(directory, 'github-double-apps.json')).json()
		expect(Array.isArray(apps) ? new Set(apps.map((app) => Reflect.get(Object(app), 'publicKey'))).size : 0).toBe(2)

		await prepareLocalSecrets(directory)
		expect(await snapshotEnvironment()).toEqual(after)
	})

	test('refuses incomplete state rather than rotating IAM and database credentials', async () => {
		await seedExistingState()
		rmSync(resolve(directory, 'apps-db.env'))
		const before = await snapshotEnvironment()
		await expect(prepareLocalSecrets(directory)).rejects.toThrow('local credentials are incomplete')
		expect(await snapshotEnvironment()).toEqual(before)
	})

	test('waits for both native startup buckets before starting storage consumers', async () => {
		const compose = Bun.YAML.parse(await Bun.file(COMPOSE_FILE).text())
		expect(compose).toMatchObject({
			services: {
				'object-storage': {
					image: 'chrislusf/seaweedfs:4.42',
					environment: { S3_BUCKET: 'run-logs,operations-payloads' },
					volumes: ['object-storage:/data', './.state/object-storage-identities.json:/etc/seaweedfs/identities.json:ro'],
					healthcheck: {
						test: ['CMD-SHELL', expect.stringMatching(/buckets\/run-logs\/.*&&.*buckets\/operations-payloads\//)],
					},
				},
				control: { depends_on: { 'object-storage': { condition: 'service_healthy' } } },
				operations: { depends_on: { 'object-storage': { condition: 'service_healthy' } } },
			},
		})
	})
})
