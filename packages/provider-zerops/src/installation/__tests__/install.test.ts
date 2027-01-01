import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// What `fabrika platform install --provider=zerops` must do to a project the operator created empty.
//
// Four properties here cannot be observed any other way, and each is why its test exists: the ORDER of
// a bring-up (nothing may be written before the services exist, and nothing may be deployed before the
// proxy has published its ports), which service each SHARED secret reaches (a mismatch is a 401 at 3am),
// and what never reaches a log line. The SHAPES of the six generated secrets are
// `@fabrika/installation-init`'s `secrets.test.ts`.

import { FABRIKA_SERVICE_TABLE_DIGEST, IAM_PROXY_SECRET_VARIABLE } from '@fabrika/auth-core'
import { IAM_APP_ID, IAM_APP_SCHEMA } from '@fabrika/iam-contract'
import { generateInstallationSecrets, UNATTENDED_FLAG, writeSecretsFile } from '@fabrika/installation-init'
import type { SchemaReconcileInput } from '@fabrika/provider-contract'
import { FABRIKA_PROXY_MANIFEST_JSON, parseProxyManifestJson } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
import { deployPlatform, PLATFORM_DATABASE_BACKUP_PERIOD, PLATFORM_DEPLOY_ORDER, type PlatformDeployService } from '../deploy'
import { GENERATED_SECRET_KEYS, installationServiceEnv, type InstallCollaborators, installPrompts, runInstall } from '../install'
import { parsePlatformInstallArgs as parseArgs, type PlatformInstallInput } from '../install-options'
import { provisioningDocument } from '../install-provisioning'
import { renderInstallationSecretsFile } from '../install-secrets'
import { recordingInitLog } from '../log'
import { generatedArtifacts } from '../topology/artifacts'
import { fakeNamespaceProxySource, fakeSourceCollaborators } from './fake-platform-source'
import { type FakeServiceSpec, type FakeZerops, fakeZerops, importedLightServices } from './fake-zerops'

/** A path outside the checkout that does not exist; `storeSecrets` is faked, so nothing is written there. */
const SECRETS_FILE = join(tmpdir(), `fabrika-install-test-${crypto.randomUUID()}.env`)

const PROJECT = { projectId: 'proj-1', projectName: 'fabrika-fresh' }
const parsePlatformInstallArgs: typeof parseArgs = (argv, env) => parseArgs(['--source-dir=.', `--secrets-file=${SECRETS_FILE}`, ...argv], env)
const CLIENT_ID = 'client-1'

/** The hosts the proxy's six generated subdomains resolve to, keyed by the template's listener ports. */
const IAM_HOST = 'proxy-292c-8080.prg1.zerops.app'
const CONSOLE_HOST = 'proxy-292c-8082.prg1.zerops.app'
const OPERATIONS_HOST = 'proxy-292c-8083.prg1.zerops.app'

const input = (overrides: Partial<PlatformInstallInput> = {}): PlatformInstallInput => ({
	project: { kind: 'existing', projectId: PROJECT.projectId },
	clientId: CLIENT_ID,
	accessToken: 'zerops-personal-access-token-that-must-never-be-printed',
	environment: 'stage',
	scheme: 'https',
	sourceDir: '.',
	secretsFile: SECRETS_FILE,
	tier: 'light',
	email: { kind: 'none' },
	authentication: { passwordEnabled: true },
	unattended: false,
	...overrides,
})

interface Harness {
	readonly zerops: FakeZerops
	readonly reconciled: SchemaReconcileInput[]
	readonly log: ReturnType<typeof recordingInitLog>
	readonly asked: string[]
	/** The text of every secrets file the run stored. */
	readonly stored: string[]
	run(overrides?: Partial<PlatformInstallInput>): Promise<void>
}

/** Every seam faked: no TTY, no network, no clock. An unlisted confirmation answers yes. */
const harness = (options: {
	readonly services?: readonly FakeServiceSpec[]
	readonly projectMode?: 'LIGHT' | 'SERIOUS'
	readonly confirms?: Record<string, boolean>
	readonly identityEmail?: string
} = {}): Harness => {
	const zerops = fakeZerops({
		...PROJECT,
		projectMode: options.projectMode ?? 'LIGHT',
		services: options.services ?? [],
		bootstrap: { clientId: CLIENT_ID, imported: importedLightServices() },
		...(options.identityEmail === undefined ? {} : { identityEmail: options.identityEmail }),
	})
	const reconciled: SchemaReconcileInput[] = []
	const log = recordingInitLog()
	const asked: string[] = []
	const stored: string[] = []
	const collaborators: InstallCollaborators = {
		...fakeSourceCollaborators,
		uploadFetch: zerops.uploadFetch,
		api: zerops.api,
		storeSecrets: async (text) => void stored.push(text),
		reconcileSchema: async (call) => void reconciled.push(call),
		sleep: async () => {},
		log,
		prompts: {
			confirm: async (question) => {
				asked.push(question)
				return options.confirms?.[question] ?? true
			},
		},
		signal: new AbortController().signal,
	}
	return { zerops, reconciled, log, asked, stored, run: (overrides = {}) => runInstall(input(overrides), collaborators) }
}

/** The `NAME='value'` assignments of a stored secrets file. */
const storedCredentials = (text: string): Map<string, string> =>
	new Map(
		text.split('\n').flatMap((line) => {
			const match = /^([A-Z_]+)='([^']*)'$/.exec(line)
			return match?.[1] === undefined || match[2] === undefined ? [] : [[match[1], match[2]]]
		}),
	)

/** Every generated secret value that reached any service, so a test can hunt for it in the transcript. */
/** What `deployPlatform` writes sensitive beside the generated secrets: the secret derived from the IAM admin key. */
const derivedSecretKeys = (
	hostname: PlatformDeployService,
): string[] => (hostname === 'iam' || hostname === 'proxy' ? [IAM_PROXY_SECRET_VARIABLE] : [])

const writtenSecrets = (zerops: FakeZerops): Map<string, string> => {
	const values = new Map<string, string>()
	for (const [hostname, keys] of GENERATED_SECRET_KEYS) {
		for (const key of keys) {
			const value = zerops.env(hostname).get(key)
			if (value !== undefined) {
				values.set(`${hostname}.${key}`, value)
			}
		}
	}
	return values
}

describe('the sequence', () => {
	test('provisions, mints, builds the proxy, writes, and only then deploys', async () => {
		const fixture = harness()

		await fixture.run()

		const spine = fixture.zerops.calls.filter((call) =>
			call.startsWith('import:') || call.startsWith('token:') || call.startsWith('deploy:') || call.startsWith('subdomain:')
		)
		expect(spine.slice(0, 3)).toEqual([
			'import:proj-1',
			'token:client-1',
			// Pass 1: the proxy alone, so it publishes the ports its public hostnames are named after.
			'deploy:proxy',
		])
		// Pass 2, handed to `deployPlatform`: iam and operations deploy concurrently, so their order is not fixed;
		// the proxy after both, then control, is a security property (ADR-0027).
		expect([...spine.slice(3, 5)].sort()).toEqual(['deploy:iam', 'deploy:operations'])
		expect(spine.slice(5)).toEqual(['deploy:proxy', 'deploy:control', 'subdomain:proxy'])
	})

	test("pass 2 leaves the new database's backups hourly", async () => {
		const fixture = harness()

		await fixture.run()

		expect(fixture.zerops.calls.at(-1)).toBe('backup:db')
		expect(fixture.zerops.backup('db').backupPeriod).toBe(PLATFORM_DATABASE_BACKUP_PERIOD)
	})

	test('waits on EVERY process the import returned before it reads or writes any environment', async () => {
		// Measured live (2026-08-10): `importServices` returns at once, and until a service leaves `NEW` it
		// has NO environment at all — not even the platform's generated keys. So the wait gates the reads
		// as much as the writes, and a `zeropsSubdomain` read before it would come back empty.
		const fixture = harness()

		await fixture.run()

		expect(fixture.zerops.importedProcesses).toHaveLength(11)
		for (const processId of fixture.zerops.importedProcesses) {
			expect(fixture.zerops.timeline).toContain(`process:${processId}`)
		}
		const lastProcess = Math.max(...fixture.zerops.timeline.flatMap((call, index) => (call.startsWith('process:') ? [index] : [])))
		const firstRead = fixture.zerops.timeline.findIndex((call) => call.startsWith('readenv:'))
		const firstWrite = fixture.zerops.timeline.findIndex((call) => call.startsWith('env:'))
		expect(lastProcess).toBeGreaterThanOrEqual(0)
		expect(firstRead).toBeGreaterThan(lastProcess)
		expect(firstWrite).toBeGreaterThan(lastProcess)
	})

	test("the import's per-service process count is the platform's, not one it assumed", async () => {
		const fixture = harness()

		await fixture.run()

		// Live: 1 process for each managed service, 2 for each runtime one. The command waits on whatever
		// it is handed rather than on a count it knows, which is why the fake hands it an uneven set.
		expect(fixture.zerops.importedProcesses.filter((id) => id.startsWith('process-import-db-'))).toHaveLength(1)
		expect(fixture.zerops.importedProcesses.filter((id) => id.startsWith('process-import-proxy-'))).toHaveLength(2)
	})

	test('applies the committed services-only provisioning document, byte for byte', async () => {
		const fixture = harness()

		await fixture.run()

		const committed = generatedArtifacts().find((artifact) => artifact.path.endsWith('platform-light.services.provision.zerops-import.yaml'))
		expect(committed).toBeDefined()
		expect(fixture.zerops.imports).toHaveLength(1)
		// The artifact carries a generated header; what is applied is its body, and it must be that body.
		expect(committed?.content).toEndWith(fixture.zerops.imports[0] ?? 'no import')
		expect(fixture.zerops.imports[0]).not.toContain('project:')
	})

	test('mints a token scoped to this ONE project, never the personal one it authenticated with', async () => {
		const fixture = harness()

		await fixture.run()

		expect(fixture.zerops.mintedTokens).toHaveLength(1)
		expect(fixture.zerops.env('control').get('FABRIKA_ZEROPS_ACCESS_TOKEN')).toBe(fixture.zerops.mintedTokens[0])
		expect(fixture.zerops.env('control').get('FABRIKA_ZEROPS_ACCESS_TOKEN')).not.toBe(input().accessToken)
	})
})

describe('pass 1', () => {
	test('writes exactly three variables on the proxy and nothing anywhere else, before the build', async () => {
		const fixture = harness()

		await fixture.run()

		const untilBuild = fixture.zerops.calls.slice(0, fixture.zerops.calls.indexOf('deploy:proxy'))
		expect(untilBuild.filter((call) => call.startsWith('env:'))).toEqual([
			'env:proxy:FABRIKA_IAM_ISSUER',
			'env:proxy:FABRIKA_IAM_KEY',
			'env:proxy:FABRIKA_PROXY_SESSION_OWNER_JSON',
		])
	})

	test('the manifest it builds with is the legal EMPTY one, and the deploy replaces it', async () => {
		const fixture = harness()
		const seen: string[] = []
		const owners: Array<string | undefined> = []
		const api = fixture.zerops.api
		const traced = {
			...api,
			buildAndDeployAppVersion: async (call: Parameters<typeof api.buildAndDeployAppVersion>[0]) => {
				if (call.zeropsYamlSetup === 'proxy') seen.push((await fixture.zerops.uploadedFile(call.appVersionId, 'proxy.manifest.json')) ?? '')
				if (call.zeropsYamlSetup === 'proxy') owners.push(fixture.zerops.env('proxy').get('FABRIKA_PROXY_SESSION_OWNER_JSON'))
				return api.buildAndDeployAppVersion(call)
			},
		}
		await runInstall(input(), {
			...fakeSourceCollaborators,
			uploadFetch: fixture.zerops.uploadFetch,
			api: traced,
			reconcileSchema: async () => {},
			sleep: async () => {},
			log: recordingInitLog(),
			prompts: { confirm: async () => true },
			signal: new AbortController().signal,
			storeSecrets: async () => {},
		})

		expect(seen[0]).toBe('{"apps":[]}')
		expect(owners).toEqual(['null', JSON.stringify({ issuer: `https://${IAM_HOST}`, upstream: 'iam:3000' })])
		const final = parseProxyManifestJson((await fixture.zerops.servedFile('proxy', 'proxy.manifest.json')) ?? '')
		expect(final?.apps.map((app) => app.id)).toEqual(['iam', 'vozka', 'operations'])
		expect(seen.at(-1)).toBe(JSON.stringify(final))
		expect(fixture.zerops.env('proxy').has(FABRIKA_PROXY_MANIFEST_JSON)).toBe(false)
	})

	test('a proxy that published no subdomain stops the install rather than composing a hostname', async () => {
		// The pre-deploy shape WU1 measured: one line, no `-<port>` segment. `derivePlatformHosts` refuses it.
		const zerops = fakeZerops({
			...PROJECT,
			projectMode: 'LIGHT',
			services: [],
			bootstrap: { clientId: CLIENT_ID, imported: importedLightServices() },
		})
		const noPorts = {
			...zerops.api,
			buildAndDeployAppVersion: async (call: Parameters<typeof zerops.api.buildAndDeployAppVersion>[0]) => {
				const process = await zerops.api.buildAndDeployAppVersion(call)
				zerops.env('proxy').set('zeropsSubdomain', 'https://proxy-292c.prg1.zerops.app')
				return process
			},
		}

		await expect(
			runInstall(input(), {
				...fakeSourceCollaborators,
				api: noPorts,
				reconcileSchema: async () => {},
				sleep: async () => {},
				log: recordingInitLog(),
				prompts: { confirm: async () => true },
				signal: new AbortController().signal,
				storeSecrets: async () => {},
			}),
		).rejects.toThrow('publishes no Zerops subdomain')
	})
})

describe('what reaches which service', () => {
	test('a shared secret is the SAME value everywhere it is needed', async () => {
		const fixture = harness()

		await fixture.run()

		const iam = fixture.zerops.env('iam')
		const operations = fixture.zerops.env('operations')
		const control = fixture.zerops.env('control')
		const proxy = fixture.zerops.env('proxy')

		// The RPC key: IAM serves it, control and Operations present it.
		expect(control.get('FABRIKA_IAM_RPC_KEY')).toBe(iam.get('FABRIKA_IAM_RPC_KEY'))
		expect(operations.get('FABRIKA_IAM_RPC_KEY')).toBe(iam.get('FABRIKA_IAM_RPC_KEY'))
		// The proxy key: IAM calls it `FABRIKA_IAM_PROXY_KEY`, the proxy `FABRIKA_IAM_KEY`, and control
		// hands the same value to every namespace proxy it provisions.
		expect(proxy.get('FABRIKA_IAM_KEY')).toBe(iam.get('FABRIKA_IAM_PROXY_KEY'))
		expect(control.get('FABRIKA_ZEROPS_PROXY_IAM_KEY')).toBe(iam.get('FABRIKA_IAM_PROXY_KEY'))
		// The provisioning key: IAM admits it, control and (later) the sidecar present it.
		expect(control.get('FABRIKA_IAM_PROVISIONING_KEY')).toBe(iam.get('FABRIKA_IAM_PROVISIONING_KEY'))
		// The catalog key: control projects with it, Operations checks it.
		expect(control.get('OPERATIONS_SYNC_KEY')).toBe(operations.get('OPERATIONS_SYNC_KEY'))
		// And the two that belong to exactly one service.
		expect(iam.get('FABRIKA_IAM_SIGNING_KEYS')).toBeDefined()
		expect(control.get('FABRIKA_CONTROL_VAULT_KEY')).toBeDefined()
		expect(operations.has('FABRIKA_CONTROL_VAULT_KEY')).toBe(false)
	})

	test('the platform references, the derived origins and the switches password-only needs', async () => {
		const fixture = harness()

		await fixture.run()

		const dsn = '${db_connectionTlsString}/${db_dbName}?sslmode=require'
		expect(fixture.zerops.env('iam').get('FABRIKA_IAM_DATABASE_URL')).toBe(dsn)
		expect(fixture.zerops.env('operations').get('FABRIKA_OPERATIONS_DATABASE_URL')).toBe(
			'${operationsdb_connectionTlsString}/${operationsdb_dbName}?sslmode=require',
		)
		expect(fixture.zerops.env('control').get('FABRIKA_CONTROL_DATABASE_URL')).toBe(dsn)
		expect(fixture.zerops.env('operations').get('FABRIKA_OPERATIONS_BLOB_BUCKET')).toBe('${storage_bucketName}')
		expect(fixture.zerops.env('operations').get('FABRIKA_OPERATIONS_BLOB_ENDPOINT')).toBe('${storage_apiUrl}')
		expect(fixture.zerops.env('control').get('FABRIKA_CONTROL_RUN_LOGS_ENDPOINT')).toBe('${storage_apiUrl}')

		expect(fixture.zerops.env('iam').get('ISSUER')).toBe(`https://${IAM_HOST}`)
		expect(fixture.zerops.env('iam').get('FABRIKA_IAM_ADMIN_ORIGINS')).toBeUndefined()
		// A bare host, not an origin.
		expect(fixture.zerops.env('control').get('FABRIKA_CONTROL_DOMAIN')).toBe(CONSOLE_HOST)
		expect(fixture.zerops.env('control').get('OPERATIONS_ARTIFACT_ORIGIN')).toBe(`https://${OPERATIONS_HOST}`)
		expect(fixture.zerops.env('operations').get('FABRIKA_OPERATIONS_PUBLIC_HOST')).toBe(OPERATIONS_HOST)

		// Password only, by decision — and IAM's own defaults are the other way round.
		expect(fixture.zerops.env('iam').get('FABRIKA_IAM_OIDC_ENABLED')).toBe('false')
		expect(fixture.zerops.env('iam').get('FABRIKA_IAM_PASSWORD_ENABLED')).toBe('true')
		expect([...fixture.zerops.env('iam').keys()].filter((key) => key.startsWith('OIDC_'))).toEqual([])
		for (const hostname of PLATFORM_DEPLOY_ORDER) {
			expect(fixture.zerops.env(hostname).get('ENVIRONMENT')).toBe('stage')
		}
	})

	test('never a key the service declares in its own zerops.yaml — the env API refuses those', async () => {
		const fixture = harness()

		await fixture.run()

		// `putServiceEnv` answers `userDataDuplicateKey` on these and cannot resolve the conflict to a
		// record id, so writing one is an error rather than an overwrite.
		const declared = [
			'PORT',
			'FABRIKA_IAM_RPC_URL',
			'FABRIKA_OPERATIONS_URL',
			'FABRIKA_CONTROL_ASSETS_DIR',
			'FABRIKA_CONTROL_URL',
			'FABRIKA_PROXY_MANIFEST',
			'FABRIKA_PROXY_PORT',
		]
		const written = fixture.zerops.calls.filter((call) => call.startsWith('env:')).map((call) => call.split(':')[2])
		for (const key of declared) {
			expect(written).not.toContain(key)
		}
	})

	test('`GENERATED_SECRET_KEYS` names exactly the keys whose value is generated', () => {
		const secrets = generateInstallationSecrets()
		const matrix = installationServiceEnv({
			environment: 'stage',
			projectId: 'project-1',
			scheme: 'https',
			hosts: { iam: IAM_HOST, control: CONSOLE_HOST, operations: OPERATIONS_HOST },
			clientId: CLIENT_ID,
			proxySource: fakeNamespaceProxySource(),
			secrets,
			zeropsAccessToken: 'minted',
			email: { kind: 'none' },
			authentication: { passwordEnabled: true },
			tier: 'light',
		})
		const generated = new Set<string>([...Object.values(secrets), 'minted'])
		for (const hostname of PLATFORM_DEPLOY_ORDER) {
			const carrying = [...(matrix.get(hostname) ?? new Map<string, string>())]
				.filter(([, value]) => generated.has(value))
				.map(([key]) => key)
			expect([...carrying].sort()).toEqual([...(GENERATED_SECRET_KEYS.get(hostname) ?? [])].sort())
		}
	})

	test('the region API base reaches control only when the installation names one', () => {
		const withRegion = installationServiceEnv({
			environment: 'stage',
			projectId: 'project-1',
			scheme: 'https',
			hosts: { iam: IAM_HOST, control: CONSOLE_HOST, operations: OPERATIONS_HOST },
			clientId: CLIENT_ID,
			proxySource: fakeNamespaceProxySource(),
			secrets: generateInstallationSecrets(),
			zeropsAccessToken: 'minted',
			email: { kind: 'none' },
			authentication: { passwordEnabled: true },
			tier: 'light',
			apiBaseUrl: 'https://api.app-brn1.zerops.io/api/rest/public',
		})
		expect(withRegion.get('control')?.get('FABRIKA_ZEROPS_API_BASE_URL')).toBe('https://api.app-brn1.zerops.io/api/rest/public')
	})

	test('fresh installs are anonymous and hold no source transport', () => {
		const matrix = installationServiceEnv({
			environment: 'stage',
			projectId: 'project-1',
			scheme: 'https',
			hosts: { iam: IAM_HOST, control: CONSOLE_HOST, operations: OPERATIONS_HOST },
			clientId: CLIENT_ID,
			proxySource: fakeNamespaceProxySource(),
			secrets: generateInstallationSecrets(),
			zeropsAccessToken: 'minted',
			email: { kind: 'none' },
			authentication: { passwordEnabled: true },
			tier: 'light',
		})
		expect([...matrix.keys()].sort()).toEqual(['control', 'iam', 'operations', 'proxy'])
		expect(matrix.get('control')?.has('FABRIKA_ZEROPS_SOURCE_RPC_KEY')).toBe(false)
		expect(matrix.get('control')?.has('FABRIKA_ZEROPS_PROJECT_ID')).toBe(false)
		expect(matrix.get('proxy')?.get('FABRIKA_PROXY_SESSION_OWNER_JSON')).toBe(
			JSON.stringify({ issuer: `https://${IAM_HOST}`, upstream: 'iam:3000' }),
		)
		expect(matrix.get('control')?.has('GITHUB_WEBHOOK_SECRET')).toBe(false)
		expect(matrix.get('control')?.has('GITHUB_APP_PRIVATE_KEY')).toBe(false)
	})

	test.each(
		[
			['light', 'operationsdb', 'storage'],
			['standard', 'operationsdb', 'operationsstorage'],
		] as const,
	)('the %s tier points Operations at %s and %s, and IAM and control at db and storage', (tier, database, storage) => {
		const matrix = installationServiceEnv({
			environment: 'stage',
			projectId: 'project-1',
			scheme: 'https',
			hosts: { iam: IAM_HOST, control: CONSOLE_HOST, operations: OPERATIONS_HOST },
			clientId: CLIENT_ID,
			proxySource: fakeNamespaceProxySource(),
			secrets: generateInstallationSecrets(),
			zeropsAccessToken: 'minted',
			email: { kind: 'none' },
			authentication: { passwordEnabled: true },
			tier,
		})
		const platformDatabase = '${db_connectionTlsString}/${db_dbName}?sslmode=require'
		expect(matrix.get('iam')?.get('FABRIKA_IAM_DATABASE_URL')).toBe(platformDatabase)
		expect(matrix.get('control')?.get('FABRIKA_CONTROL_DATABASE_URL')).toBe(platformDatabase)
		expect(matrix.get('control')?.get('FABRIKA_CONTROL_RUN_LOGS_BUCKET')).toBe('${storage_bucketName}')
		expect(matrix.get('operations')?.get('FABRIKA_OPERATIONS_DATABASE_URL')).toBe(
			`\${${database}_connectionTlsString}/\${${database}_dbName}?sslmode=require`,
		)
		expect(matrix.get('operations')?.get('FABRIKA_OPERATIONS_BLOB_BUCKET')).toBe(`\${${storage}_bucketName}`)
		expect(matrix.get('operations')?.get('FABRIKA_OPERATIONS_BLOB_SECRET_ACCESS_KEY')).toBe(`\${${storage}_secretAccessKey}`)
	})

	test('every service the standard tier references is one its import document declares', () => {
		const declared = provisioningDocument('stage', 'standard').document.services.map((service) => service.hostname)
		expect(declared).toEqual(expect.arrayContaining(['db', 'storage', 'operationsdb', 'operationsstorage', ...PLATFORM_DEPLOY_ORDER]))
	})
})

describe('the hand-off', () => {
	test('deploys through `deployPlatform`, which finds every derived variable already correct', async () => {
		const fixture = harness()

		await fixture.run()

		// All pass 2 has left to write is what it derives from the manifest it composes (IAM's OAuth config for the
		// resources the proxy registers, the resource Operations verifies, and the console table digest), and the IAM proxy secret, which no deploy reads
		// back — every origin the deploy derives was written from the same hosts one step earlier, the last of them the
		// platform project id.
		const afterPassOne = fixture.zerops.calls.slice(fixture.zerops.calls.indexOf('deploy:proxy') + 1)
		const passTwoWrites = afterPassOne.slice(afterPassOne.indexOf('env:control:FABRIKA_ZEROPS_PLATFORM_PROJECT_ID'), afterPassOne.indexOf('deploy:iam'))
		expect(passTwoWrites.filter((call) => call.startsWith('env:'))).toEqual([
			'env:control:FABRIKA_ZEROPS_PLATFORM_PROJECT_ID',
			`env:iam:${IAM_PROXY_SECRET_VARIABLE}`,
			'env:iam:FABRIKA_IAM_OAUTH_CONFIG',
			'env:operations:FABRIKA_OPERATIONS_OAUTH_RESOURCE',
			`env:proxy:${IAM_PROXY_SECRET_VARIABLE}`,
			`env:control:${FABRIKA_SERVICE_TABLE_DIGEST}`,
		])

		expect(fixture.reconciled.map((call) => call.app)).toEqual(['vozka', IAM_APP_ID])
		expect(fixture.reconciled[1]?.schema).toEqual(IAM_APP_SCHEMA)
		expect(fixture.reconciled[0]?.url).toBe(`https://${IAM_HOST}`)
		expect(fixture.reconciled[0]?.returnOrigins).toEqual([`https://${CONSOLE_HOST}`])
		// It authenticates with the key this command generated, which is what makes the hand-off work.
		expect(fixture.reconciled[0]?.adminKey).toBe(fixture.zerops.env('iam').get('FABRIKA_IAM_PROVISIONING_KEY'))
	})

	test('stores every credential it created in the secrets file, BEFORE the first one is placed', async () => {
		const fixture = harness()

		await fixture.run()

		expect(fixture.stored).toHaveLength(1)
		const stored = storedCredentials(fixture.stored[0] ?? '')
		for (const [where, value] of writtenSecrets(fixture.zerops)) {
			expect(`${where} stored: ${[...stored.values()].includes(value)}`).toEndWith('true')
		}
		expect(stored.get('FABRIKA_ZEROPS_ACCESS_TOKEN')).toBe(fixture.zerops.mintedTokens[0])
		expect(stored.get('FABRIKA_ZEROPS_PROJECT_ID')).toBe(PROJECT.projectId)
		expect([...stored.values()]).not.toContain(input().accessToken)
		const firstPlaced = fixture.log.lines.findIndex((line) => line.includes('proxy: wrote'))
		const storedAt = fixture.log.lines.findIndex((line) => line.includes(`wrote ${SECRETS_FILE} (mode 0600)`))
		expect(storedAt).toBeGreaterThan(-1)
		expect(storedAt).toBeLessThan(firstPlaced)
	})

	test('writes exactly the generated and derived secrets sensitive, and everything platform deploy compares readable', async () => {
		const fixture = harness()

		await fixture.run()

		for (const [hostname, keys] of GENERATED_SECRET_KEYS) {
			expect([...fixture.zerops.sensitive(hostname)].sort()).toEqual([...keys, ...derivedSecretKeys(hostname)].sort())
		}
		expect(fixture.zerops.env('proxy').has(FABRIKA_PROXY_MANIFEST_JSON)).toBe(false)
	})

	test("writes the operator's mail transport on iam and control only, its credentials sensitive and never in the secrets file", async () => {
		const fixture = harness()
		const apiKey = 're_mail-api-key-that-must-never-be-printed'

		await fixture.run({
			email: {
				kind: 'provider',
				variables: new Map([
					['FABRIKA_EMAIL_PROVIDER', 'resend'],
					['FABRIKA_EMAIL_FROM', 'mail@example.com'],
					['FABRIKA_EMAIL_RESEND_API_KEY', apiKey],
				]),
				secretNames: new Set(['FABRIKA_EMAIL_RESEND_API_KEY']),
			},
		})

		for (const hostname of ['iam', 'control'] as const) {
			const env = fixture.zerops.env(hostname)
			expect([env.get('FABRIKA_EMAIL_PROVIDER'), env.get('FABRIKA_EMAIL_FROM'), env.get('FABRIKA_EMAIL_RESEND_API_KEY')]).toEqual([
				'resend',
				'mail@example.com',
				apiKey,
			])
			expect([...fixture.zerops.sensitive(hostname)].sort()).toEqual(
				[...(GENERATED_SECRET_KEYS.get(hostname) ?? []), ...derivedSecretKeys(hostname), 'FABRIKA_EMAIL_RESEND_API_KEY'].sort(),
			)
		}
		for (const hostname of ['operations', 'proxy'] as const) {
			expect([...fixture.zerops.env(hostname).keys()].filter((key) => key.startsWith('FABRIKA_EMAIL_'))).toEqual([])
		}
		expect(fixture.stored.join('\n')).not.toContain('FABRIKA_EMAIL_')
		expect(fixture.log.lines.join('\n')).not.toContain(apiKey)
	})

	test("writes the operator's OIDC client on iam only, its secret sensitive, never in the secrets file or the transcript", async () => {
		const fixture = harness()
		const clientSecret = 'oidc-client-secret-that-must-never-be-printed'

		await fixture.run({
			authentication: {
				passwordEnabled: false,
				oidc: { issuer: 'https://idp.example.com', clientId: 'fabrika-console', clientSecret, requiredClaims: '{"hd":"example.com"}' },
			},
		})

		const iam = fixture.zerops.env('iam')
		expect([
			iam.get('FABRIKA_IAM_OIDC_ENABLED'),
			iam.get('FABRIKA_IAM_PASSWORD_ENABLED'),
			iam.get('OIDC_ISSUER'),
			iam.get('OIDC_CLIENT_ID'),
			iam.get('OIDC_CLIENT_SECRET'),
			iam.get('OIDC_REQUIRED_CLAIMS'),
		]).toEqual(['true', 'false', 'https://idp.example.com', 'fabrika-console', clientSecret, '{"hd":"example.com"}'])
		expect([...fixture.zerops.sensitive('iam')].sort()).toEqual(
			[...(GENERATED_SECRET_KEYS.get('iam') ?? []), ...derivedSecretKeys('iam'), 'OIDC_CLIENT_SECRET'].sort(),
		)
		for (const hostname of ['operations', 'control', 'proxy'] as const) {
			expect([...fixture.zerops.env(hostname).keys()].filter((key) => key.startsWith('OIDC_'))).toEqual([])
		}
		expect(fixture.stored.join('\n')).not.toContain('OIDC')
		const transcript = fixture.log.lines.join('\n')
		expect(transcript).not.toContain(clientSecret)
		const register = fixture.log.lines.find((line) => line.startsWith('action: REGISTER THE REDIRECT URI')) ?? ''
		expect(register).toContain(`https://${IAM_HOST}/auth/callback`)
		expect(register).toContain('fabrika-console')
		expect(transcript).toContain('issues no enrollment: that person signs in with single sign-on')
	})

	test('password only asks for no redirect URI and keeps the enrollment hand-off', async () => {
		const fixture = harness()

		await fixture.run()

		expect(fixture.log.lines.some((line) => line.includes('/auth/callback'))).toBe(false)
		expect(fixture.log.lines.some((line) => line.includes('single sign-on'))).toBe(false)
		expect(fixture.log.lines.some((line) => line.startsWith('action: ADMIT YOURSELF'))).toBe(true)
	})

	test('points the hand-off at the secrets file, ready to run', async () => {
		const fixture = harness()

		await fixture.run()

		const transcript = fixture.log.lines.join('\n')
		expect(transcript).toContain(`Every credential is in ${SECRETS_FILE}`)
		expect(transcript).not.toContain('CAPTURE THIS NOW')
		const admit = fixture.log.lines.find((line) => line.startsWith('action: ADMIT YOURSELF')) ?? ''
		expect(admit).toContain(
			`( set -a && . '${SECRETS_FILE}' && set +a && fabrika platform admin --provider=zerops --email=<you> --iam-host=${IAM_HOST} )`,
		)
	})

	test('NO secret value reaches the transcript — not one of them', async () => {
		const fixture = harness()

		await fixture.run()

		const transcript = fixture.log.lines.join('\n')
		for (const [where, value] of writtenSecrets(fixture.zerops)) {
			expect(`${where} leaked: ${transcript.includes(value)}`).toEndWith('false')
		}
		expect(transcript).not.toContain(input().accessToken)
		for (const minted of fixture.zerops.mintedTokens) {
			expect(transcript).not.toContain(minted)
		}
	})
})

describe('what it refuses', () => {
	test('a project whose core package does not match the tier', async () => {
		const fixture = harness({ projectMode: 'SERIOUS' })

		await expect(fixture.run()).rejects.toThrow('is SERIOUS and the light tier needs LIGHT')
		expect(fixture.zerops.calls).toEqual([])
	})

	test('a mode Zerops did not state is a warning, not a refusal', async () => {
		const zerops = fakeZerops({
			...PROJECT,
			services: [],
			bootstrap: { clientId: CLIENT_ID, imported: importedLightServices() },
		})
		const log = recordingInitLog()

		await runInstall(input(), {
			api: zerops.api,
			...fakeSourceCollaborators,
			reconcileSchema: async () => {},
			sleep: async () => {},
			log,
			prompts: { confirm: async () => true },
			signal: new AbortController().signal,
			storeSecrets: async () => {},
		})

		expect(log.lines.some((line) => line.startsWith('warn: ') && line.includes('mode'))).toBe(true)
		expect(zerops.calls).toContain('import:proj-1')
	})

	test('an integration token, before it reads the project', async () => {
		const fixture = harness({ identityEmail: 'token-abc123@zerops.io' })

		await expect(fixture.run()).rejects.toThrow('a personal access token')
		expect(fixture.zerops.timeline).toEqual(['user-info'])
	})

	test('a project that already holds an installation, before it writes or imports anything', async () => {
		const fixture = harness({
			services: importedLightServices().map((service) =>
				service.name === 'control' ? { ...service, env: { FABRIKA_CONTROL_VAULT_KEY: 'the-existing-one' } } : service
			),
		})

		await expect(fixture.run()).rejects.toThrow('already holds an installation')
		expect(fixture.zerops.calls).toEqual([])
		expect(fixture.zerops.env('control').get('FABRIKA_CONTROL_VAULT_KEY')).toBe('the-existing-one')
	})

	test('a service the platform is still CREATING, without reading its empty environment first', async () => {
		// Live: a service reads `NEW` with zero environment keys until the platform finishes creating it,
		// ~15 s per runtime service. An earlier run holds the process ids; a later one does not, so this
		// refuses with what to do rather than sleeping on a number nobody promised.
		const fixture = harness({
			services: importedLightServices().map((service) => (service.name === 'proxy' ? { ...service, status: 'NEW' as const } : service)),
		})

		await expect(fixture.run()).rejects.toThrow('still creating proxy')
		expect(fixture.zerops.calls).toEqual([])
		expect(fixture.zerops.timeline.some((entry) => entry.startsWith('readenv:'))).toBe(false)
	})

	test('a PARTIAL set of services, rather than re-applying startWithoutCode over the live ones', async () => {
		const fixture = harness({ services: importedLightServices().filter((service) => service.name !== 'control') })

		await expect(fixture.run()).rejects.toThrow('but not control')
		expect(fixture.zerops.calls).toEqual([])
	})

	test('`local` as the installation name, before anything is contacted', async () => {
		const fixture = harness()

		await expect(fixture.run({ environment: 'local' })).rejects.toThrow('is refused')
		expect(fixture.zerops.calls).toEqual([])
		expect(fixture.asked).toEqual([])
	})

	test('a tier that does not exist, naming the two that do', () => {
		expect(() =>
			parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage', '--tier=premium'], {
				FABRIKA_ZEROPS_ACCESS_TOKEN: 'token',
			})
		).toThrow('pass --tier=light or --tier=standard')
	})

	test('the standard tier in a LIGHT project, before anything is imported', async () => {
		const fixture = harness({ projectMode: 'LIGHT' })

		await expect(fixture.run({ tier: 'standard' })).rejects.toThrow('is LIGHT and the standard tier needs SERIOUS')
		expect(fixture.zerops.calls.filter((call) => call.startsWith('import:'))).toEqual([])
	})
})

describe('a project that already has the services', () => {
	test('skips the import, which would activate an EMPTY app version on each of them', async () => {
		const fixture = harness({ services: importedLightServices() })

		await fixture.run()

		expect(fixture.zerops.calls.filter((call) => call.startsWith('import:'))).toEqual([])
		expect(fixture.zerops.imports).toEqual([])
		// And it still brings the installation up: the services exist, they simply carry no secrets yet.
		expect(fixture.zerops.calls).toContain('deploy:control')
		expect(fixture.zerops.env('iam').get('FABRIKA_IAM_SIGNING_KEYS')).toBeDefined()
		expect(fixture.log.lines.some((line) => line.includes('skipping the import'))).toBe(true)
	})
})

describe('every outward step is confirmed', () => {
	test('declining before pass-one writes still permits a fresh bring-up', async () => {
		const confirms = { [`Write 3 variables on \`proxy\` and build commit ${'a'.repeat(40)}? (about 4 minutes)`]: false }
		const fixture = harness({ confirms })
		await expect(fixture.run()).rejects.toThrow('no variable was written, and re-running the install is safe')
		expect(fixture.zerops.calls.filter((call) => call.startsWith('env:'))).toEqual([])
		confirms[`Write 3 variables on \`proxy\` and build commit ${'a'.repeat(40)}? (about 4 minutes)`] = true
		await fixture.run()
		expect(fixture.zerops.imports).toHaveLength(1)
		expect(fixture.zerops.calls).toContain('deploy:control')
	})

	test('declining after pass one reports unsupported partial bootstrap and refuses to reroll on retry', async () => {
		const fixture = harness({ confirms: { 'Write 43 variables across 4 services?': false } })
		await expect(fixture.run()).rejects.toThrow('Neither `platform deploy` nor `platform init` completes a partial bootstrap')
		const key = fixture.zerops.env('proxy').get('FABRIKA_IAM_KEY')
		expect(key).toBeDefined()
		expect(fixture.zerops.calls.filter((call) => call.startsWith('env:'))).toEqual([
			'env:proxy:FABRIKA_IAM_ISSUER',
			'env:proxy:FABRIKA_IAM_KEY',
			'env:proxy:FABRIKA_PROXY_SESSION_OWNER_JSON',
		])
		fixture.zerops.calls.length = 0
		await expect(fixture.run()).rejects.toThrow('Neither deploy nor init completes a partial bootstrap')
		expect(fixture.zerops.calls).toEqual([])
		expect(fixture.zerops.env('proxy').get('FABRIKA_IAM_KEY')).toBe(key)
	})

	test('a failed remaining-variable write preserves its exact prefix and blocks a new bring-up', async () => {
		const fixture = harness()
		fixture.zerops.failWrite('operations', 'FABRIKA_OPERATIONS_BLOB_ENDPOINT')
		await expect(fixture.run()).rejects.toThrow('create service env failed')
		expect(fixture.zerops.calls.filter((call) => call.startsWith('env:'))).toEqual([
			'env:proxy:FABRIKA_IAM_ISSUER',
			'env:proxy:FABRIKA_IAM_KEY',
			'env:proxy:FABRIKA_PROXY_SESSION_OWNER_JSON',
			'env:iam:FABRIKA_IAM_DATABASE_URL',
			'env:iam:ENVIRONMENT',
			'env:iam:ISSUER',
			'env:iam:FABRIKA_IAM_OIDC_ENABLED',
			'env:iam:FABRIKA_IAM_PASSWORD_ENABLED',
			'env:iam:FABRIKA_IAM_SIGNING_KEYS',
			'env:iam:FABRIKA_IAM_RPC_KEY',
			'env:iam:FABRIKA_IAM_PROXY_KEY',
			'env:iam:FABRIKA_IAM_PROVISIONING_KEY',
			'env:iam:FABRIKA_IAM_DATA_KEY',
			'env:operations:FABRIKA_OPERATIONS_DATABASE_URL',
			'env:operations:FABRIKA_OPERATIONS_BLOB_BUCKET',
			'env:operations:FABRIKA_OPERATIONS_BLOB_ACCESS_KEY_ID',
			'env:operations:FABRIKA_OPERATIONS_BLOB_SECRET_ACCESS_KEY',
		])
		const keys = writtenSecrets(fixture.zerops)
		fixture.zerops.calls.length = 0
		await expect(fixture.run()).rejects.toThrow('For partial bootstrap, preserve the existing keys')
		expect(fixture.zerops.calls).toEqual([])
		expect(writtenSecrets(fixture.zerops)).toEqual(keys)
	})

	test('a fully configured pass-two failure can be repaired by deploy with the credentials from the secrets file', async () => {
		const fixture = harness()
		fixture.zerops.failDeploy('iam')
		await expect(fixture.run()).rejects.toThrow('finished as DEPLOY_FAILED')
		expect(fixture.log.lines.join('\n')).toContain(`finish it with \`platform deploy\`, which takes its credentials from ${SECRETS_FILE}`)
		const stored = storedCredentials(fixture.stored[0] ?? '')
		const iamAdminKey = stored.get('FABRIKA_IAM_PROVISIONING_KEY')
		const accessToken = stored.get('FABRIKA_ZEROPS_ACCESS_TOKEN')
		if (iamAdminKey === undefined || accessToken === undefined) throw new Error('bootstrap credentials were not placed')
		const credentials = writtenSecrets(fixture.zerops)
		fixture.zerops.calls.length = 0
		const api = fixture.zerops.api
		await deployPlatform({
			project: { kind: 'id', projectId: PROJECT.projectId },
			accessToken,
			iamAdminKey,
			environment: 'stage',
			scheme: 'https',
			sourceDir: '.',
			dryRun: false,
		}, {
			...fakeSourceCollaborators,
			api: { ...api, getAppVersion: async (call) => ({ ...await api.getAppVersion(call), status: 'ACTIVE' }) },
			reconcileSchema: async (call) => void fixture.reconciled.push(call),
			sleep: async () => {},
			log: fixture.log,
			signal: new AbortController().signal,
		})
		// Only the derived secret, which no deploy can read back to compare.
		expect(fixture.zerops.calls.filter((call) => call.startsWith('env:') || call.startsWith('import:') || call.startsWith('token:'))).toEqual([
			`env:iam:${IAM_PROXY_SECRET_VARIABLE}`,
			`env:proxy:${IAM_PROXY_SECRET_VARIABLE}`,
		])
		const deploys = fixture.zerops.calls.filter((call) => call.startsWith('deploy:'))
		// iam and operations deploy concurrently, so only the pair is fixed, not its order.
		expect([...deploys.slice(0, 2)].sort()).toEqual(['deploy:iam', 'deploy:operations'])
		expect(deploys.slice(2)).toEqual(['deploy:proxy', 'deploy:control'])
		expect(writtenSecrets(fixture.zerops)).toEqual(credentials)
		expect(fixture.reconciled[0]?.adminKey).toBe(iamAdminKey)
	})

	test('in order, and each one gates what follows it', async () => {
		const fixture = harness()

		await fixture.run()

		expect(fixture.asked).toHaveLength(6)
		expect(fixture.asked[0]).toContain('Read Zerops project proj-1')
		expect(fixture.asked[1]).toContain('Import 7 services')
		expect(fixture.asked[2]).toContain('Mint an integration token')
		expect(fixture.asked[3]).toContain(`build commit ${'a'.repeat(40)}`)
		expect(fixture.asked[4]).toContain('variables across 4 services')
		expect(fixture.asked[5]).toContain('Deploy the installation now')
	})

	test('declining the project read contacts nothing at all', async () => {
		const fixture = harness({
			confirms: { 'Read Zerops project proj-1 and its services? (the token, the id, the core package, what exists)': false },
		})

		await expect(fixture.run()).rejects.toThrow('declined')
		expect(fixture.zerops.calls).toEqual([])
	})

	test('declining the import creates nothing', async () => {
		const fixture = harness({
			confirms: { 'Import 7 services (db, operationsdb, storage, iam, operations, control, proxy) into project proj-1?': false },
		})

		await expect(fixture.run()).rejects.toThrow('nothing has been created')
		expect(fixture.zerops.calls).toEqual([])
	})

	test('declining the deploy leaves every variable placed and says what to run', async () => {
		const fixture = harness({ confirms: { 'Deploy the installation now? (about 15 minutes)': false } })

		await fixture.run()

		expect(fixture.zerops.calls.filter((call) => call.startsWith('deploy:'))).toEqual(['deploy:proxy'])
		expect(fixture.log.lines.join('\n')).toContain(
			`( set -a && . '${SECRETS_FILE}' && set +a && fabrika platform deploy --provider=zerops --source-dir=. --project-id=proj-1 --env=stage )`,
		)
		// The hand-off still happens: the credentials exist whether or not the deploy ran.
		expect(fixture.log.lines.some((line) => line.startsWith('action: ADMIT YOURSELF'))).toBe(true)
	})
})

describe('a stdin nobody is typing at', () => {
	const silent = (): void => {}

	test('refuses the bring-up and names the flag that would allow it', () => {
		// `{}` is a stdin that is not a terminal: a pipe, a closed descriptor, a CI runner.
		expect(() => installPrompts(input(), {}, silent)).toThrow('stdin is not a terminal')
		expect(() => installPrompts(input(), {}, silent)).toThrow(UNATTENDED_FLAG)
		expect(() => installPrompts(input(), { isTTY: false }, silent)).toThrow(UNATTENDED_FLAG)
	})

	test('`--yes` answers every confirmation without reading stdin, and records each one', async () => {
		const announced: string[] = []
		const prompts = installPrompts(input({ unattended: true }), {}, (line) => void announced.push(line))

		// Including one whose default is NO: the flag is the operator's yes, given once for the sequence.
		expect(await prompts.confirm('Import 7 services?', true)).toBe(true)
		expect(await prompts.confirm('Deploy the installation now?', false)).toBe(true)
		// An unattended run still says what it agreed to — otherwise the transcript of the one run that
		// nobody watched is the only one with no record of its own decisions.
		expect(announced).toEqual([
			`Import 7 services? yes (${UNATTENDED_FLAG})`,
			`Deploy the installation now? yes (${UNATTENDED_FLAG})`,
		])
	})

	test('a terminal is prompted, not refused and not assumed', () => {
		expect(() => installPrompts(input(), { isTTY: true }, silent)).not.toThrow()
	})
})

describe('the argument surface', () => {
	test('reads flags first, then the environment, and refuses anything that could carry a credential', () => {
		expect(
			parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage'], {
				FABRIKA_ZEROPS_ACCESS_TOKEN: 'token',
			}),
		).toEqual({
			project: { kind: 'existing', projectId: 'p1' },
			clientId: 'c1',
			accessToken: 'token',
			environment: 'stage',
			scheme: 'https',
			sourceDir: '.',
			secretsFile: SECRETS_FILE,
			tier: 'light',
			email: { kind: 'none' },
			authentication: { passwordEnabled: true },
			unattended: false,
		})
		expect(() => parsePlatformInstallArgs(['--token=nope'], {})).toThrow('unexpected argument')
		expect(() => parsePlatformInstallArgs([], { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' })).toThrow('FABRIKA_ZEROPS_PROJECT_ID is required')
		expect(() => parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage'], {})).toThrow(
			/^FABRIKA_ZEROPS_ACCESS_TOKEN is required: .+ It has no flag: set it in the environment/,
		)
	})

	test('reads the mail transport: none by default, the provider from a flag, its credentials from the environment only', () => {
		const base = ['--project-id=p1', '--client-id=c1', '--env=stage']
		const env = { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' }
		expect(parsePlatformInstallArgs(base, env).email).toEqual({ kind: 'none' })
		const email = parsePlatformInstallArgs([...base, '--email-provider=resend', '--email-from=mail@example.com', '--email-from-name=Acme'], {
			...env,
			FABRIKA_EMAIL_RESEND_API_KEY: 're_key',
		}).email
		expect(email.kind === 'provider' ? [Object.fromEntries(email.variables), [...email.secretNames]] : email).toEqual([
			{
				FABRIKA_EMAIL_PROVIDER: 'resend',
				FABRIKA_EMAIL_FROM: 'mail@example.com',
				FABRIKA_EMAIL_FROM_NAME: 'Acme',
				FABRIKA_EMAIL_RESEND_API_KEY: 're_key',
			},
			['FABRIKA_EMAIL_RESEND_API_KEY'],
		])
		expect(() => parsePlatformInstallArgs([...base, '--email-from=mail@example.com'], env)).toThrow(
			'--email-from was given, but the email provider is none',
		)
		expect(() => parsePlatformInstallArgs([...base, '--email-provider=resend', '--email-from=mail@example.com'], env)).toThrow(
			'FABRIKA_EMAIL_RESEND_API_KEY is missing',
		)
		expect(() => parsePlatformInstallArgs([...base, '--email-resend-api-key=re_key'], env)).toThrow('unexpected argument')
	})

	test('reads the sign-in methods: password only by default, OIDC with a client whose secret comes from the environment only', () => {
		const base = ['--project-id=p1', '--client-id=c1', '--env=stage']
		const env = { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' }
		const oidc = [...base, '--auth-methods=oidc,password', '--oidc-issuer=https://idp.example.com', '--oidc-client-id=fabrika-console']
		const secret = { ...env, FABRIKA_IAM_OIDC_CLIENT_SECRET: 'client-secret' }

		expect(parsePlatformInstallArgs(base, env).authentication).toEqual({ passwordEnabled: true })
		expect(parsePlatformInstallArgs(oidc, secret).authentication).toEqual({
			passwordEnabled: true,
			oidc: { issuer: 'https://idp.example.com', clientId: 'fabrika-console', clientSecret: 'client-secret' },
		})
		const claims = '{"hd":"example.com"}'
		expect(parsePlatformInstallArgs(oidc, { ...secret, FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: claims }).authentication.oidc?.requiredClaims).toBe(claims)
		expect(() => parsePlatformInstallArgs(oidc, { ...secret, FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: 'example.com' })).toThrow(
			'FABRIKA_IAM_OIDC_REQUIRED_CLAIMS must be a JSON object',
		)
		expect(
			parsePlatformInstallArgs([...base, '--auth-methods=oidc'], {
				...secret,
				FABRIKA_IAM_OIDC_ISSUER: 'https://idp.example.com',
				FABRIKA_IAM_OIDC_CLIENT_ID: 'from-env',
			}).authentication,
		).toEqual({
			passwordEnabled: false,
			oidc: { issuer: 'https://idp.example.com', clientId: 'from-env', clientSecret: 'client-secret' },
		})
		// The pair of switches stands in for the flag, as on the Cloudflare installer.
		expect(
			parsePlatformInstallArgs(base, {
				...secret,
				FABRIKA_IAM_OIDC_ENABLED: 'true',
				FABRIKA_IAM_PASSWORD_ENABLED: 'false',
				FABRIKA_IAM_OIDC_ISSUER: 'https://idp.example.com',
				FABRIKA_IAM_OIDC_CLIENT_ID: 'from-env',
			}).authentication,
		).toEqual({
			passwordEnabled: false,
			oidc: { issuer: 'https://idp.example.com', clientId: 'from-env', clientSecret: 'client-secret' },
		})

		// Signing in by e-mail beside them, which needs the installation's mail.
		const mail = ['--email-provider=resend', '--email-from=auth@example.com']
		expect(
			parsePlatformInstallArgs([...base, '--auth-methods=password,email', ...mail], { ...env, FABRIKA_EMAIL_RESEND_API_KEY: 're_key' }).authentication,
		).toEqual({ passwordEnabled: true, emailSignIn: {} })
		expect(() => parsePlatformInstallArgs([...base, '--auth-methods=password,email'], env)).toThrow('needs an email provider')

		expect(() => parsePlatformInstallArgs(oidc, env)).toThrow('FABRIKA_IAM_OIDC_CLIENT_SECRET is required')
		expect(() => parsePlatformInstallArgs([...base, '--auth-methods=oidc', '--oidc-client-id=c'], secret)).toThrow(
			'--oidc-issuer=<value> or FABRIKA_IAM_OIDC_ISSUER is required',
		)
		expect(() => parsePlatformInstallArgs([...base, '--auth-methods=oidc', '--oidc-issuer=https://idp.example.com'], secret)).toThrow(
			'--oidc-client-id=<value> or FABRIKA_IAM_OIDC_CLIENT_ID is required',
		)
		expect(() => parsePlatformInstallArgs([...base, '--auth-methods=oidc', '--oidc-issuer=idp', '--oidc-client-id=c'], secret)).toThrow(
			'is not a URL',
		)
		expect(() => parsePlatformInstallArgs([...base, '--auth-methods=sso'], env)).toThrow('--auth-methods takes oidc, password, or oidc,password')
		expect(() => parsePlatformInstallArgs([...base, '--oidc-issuer=https://idp.example.com'], env)).toThrow(
			'--oidc-issuer was given, but OIDC is not among the IAM authentication methods',
		)
		expect(() => parsePlatformInstallArgs(base, { ...env, FABRIKA_IAM_OIDC_ENABLED: 'false', FABRIKA_IAM_PASSWORD_ENABLED: 'false' })).toThrow(
			'At least one IAM authentication method must be enabled',
		)
		// A credential has no flag, and the refusal does not echo the value.
		expect(() => parsePlatformInstallArgs([...oidc, '--oidc-client-secret=leaked'], secret)).toThrow('unexpected argument `--oidc-client-secret`')
		expect(() => parsePlatformInstallArgs([...oidc, '--oidc-client-secret=leaked'], secret)).not.toThrow('leaked')
	})

	test('`--yes` is the one flag that carries no value, and it is off unless it is written', () => {
		const parsed = parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage', UNATTENDED_FLAG], {
			FABRIKA_ZEROPS_ACCESS_TOKEN: 'token',
		})
		expect(parsed.unattended).toBe(true)
		// No environment variable beside it: an unattended bring-up is a deliberate act on a command line,
		// not something a `.env` an operator forgot about can turn on.
		expect(
			parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage'], {
				FABRIKA_ZEROPS_ACCESS_TOKEN: 'token',
				FABRIKA_PLATFORM_UNATTENDED: 'true',
			}).unattended,
		).toBe(false)
	})

	test('ignores GitHub credential environment during anonymous fresh install', () => {
		const parsed = parsePlatformInstallArgs(['--project-id=p1', '--client-id=c1', '--env=stage'], {
			FABRIKA_ZEROPS_ACCESS_TOKEN: 'token',
			GITHUB_APP_CREDENTIALS: 'must-not-be-consumed-by-install',
			GITHUB_WEBHOOK_SECRET: 'must-not-be-consumed-by-install',
		})
		expect(Object.keys(parsed)).not.toContain('githubAppCredentials')
	})
})

/** A type-level reminder that the deploy order is not this command's to restate. */
const _order: readonly PlatformDeployService[] = PLATFORM_DEPLOY_ORDER

describe('the secrets file', () => {
	const scratch = () => mkdtempSync(join(tmpdir(), 'fabrika-secrets-'))
	const args = (
		secretsFile: string,
		sourceDir: string,
	) => ['--project-id=p1', '--client-id=c1', '--env=stage', `--source-dir=${sourceDir}`, `--secrets-file=${secretsFile}`]

	test('is required', () => {
		expect(() => parseArgs(['--source-dir=.', '--project-id=p1', '--client-id=c1', '--env=stage'], { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' })).toThrow(
			'--secrets-file=<value> or FABRIKA_PLATFORM_SECRETS_FILE is required',
		)
	})

	test("is refused when it exists: it may be another installation's only copy", () => {
		const dir = scratch()
		const existing = join(dir, 'secrets.env')
		writeFileSync(existing, 'kept')
		expect(() => parseArgs(args(existing, join(dir, 'checkout')), { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' })).toThrow('already exists')
		expect(readFileSync(existing, 'utf8')).toBe('kept')
	})

	test('is refused inside the source checkout, which deploy uploads', () => {
		const dir = scratch()
		expect(() => parseArgs(args(join(dir, 'secrets.env'), dir), { FABRIKA_ZEROPS_ACCESS_TOKEN: 'token' })).toThrow('inside the source checkout')
	})

	test('is created mode 0600, and never replaces a file that appeared since the check', async () => {
		const path = join(scratch(), 'secrets.env')
		await writeSecretsFile(path, "FABRIKA_IAM_RPC_KEY='px_x'\n")
		expect(statSync(path).mode & 0o777).toBe(0o600)
		await expect(writeSecretsFile(path, 'other')).rejects.toThrow()
		expect(readFileSync(path, 'utf8')).toBe("FABRIKA_IAM_RPC_KEY='px_x'\n")
	})

	test('is shell-sourceable, under the names the next commands read', () => {
		const text = renderInstallationSecretsFile({
			environment: 'stage',
			projectId: 'proj-1',
			clientId: CLIENT_ID,
			secrets: generateInstallationSecrets(),
			zeropsAccessToken: 'minted',
		})
		const names = [...storedCredentials(text).keys()]
		expect(names).toEqual(
			expect.arrayContaining(['FABRIKA_IAM_PROVISIONING_KEY', 'FABRIKA_ZEROPS_ACCESS_TOKEN', 'FABRIKA_IAM_RPC_KEY', 'FABRIKA_CONTROL_VAULT_KEY']),
		)
		expect(text.split('\n').filter((line) => line !== '' && !line.startsWith('#')).length).toBe(names.length)
	})
})
