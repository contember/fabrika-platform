// `platform install` and `upgrade` on Azure: what they take, which release they run, and that nothing is asked before the
// operator is signed in, or changed before they agree. Azure and git are in memory; the order of the run itself is
// `apply.test.ts`.

import type { Confirmations } from '@fabrika/installation-init'
import { ARM_TOKEN_RESOURCE } from '@fabrika/platform-node/azure-identity'
import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { AzureSignInError } from '../azure/arm'
import { type AzureCoordinates, readAzureCoordinates } from '../installation/coordinates'
import { installationCli, readAzureCoordinatesFile } from '../installation/index'
import { parseAzurePlatformArgs } from '../installation/options'
import { azureCheckedOutRelease, type GitRunner, runGit } from '../installation/release'
import { type AzurePlatformClients, runAzurePlatform } from '../installation/run'

const DIGEST = `sha256:${'a'.repeat(64)}`
const BASE_IMAGE = `docker.io/oven/bun@${DIGEST}`
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const BOTH = ['--coordinates=outputs.json', `--base-image=${BASE_IMAGE}`]
const INSTALL = [
	...BOTH,
	'--environment=production',
	'--iam-host=ID.apps.example.com',
	'--control-host=console.apps.example.com',
	'--operations-host=ops.apps.example.com',
]
const HOSTS = { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' }
const PASSWORD = `Admin${'0'.repeat(40)}`
const OUTPUTS = {
	fabrika_coordinates: {
		type: 'Object',
		value: {
			provider: 'azure',
			version: 1,
			payload: {
				subscriptionId: '00000000-1111-4222-8333-444444444444',
				resourceGroup: 'fabrika-prod',
				platformResourceGroup: 'fabrika-prod-platform',
				location: 'germanywestcentral',
				registry: 'fabrikaprod',
				virtualNetwork: 'fabrika',
				databaseServer: 'fabrikaprod-platform',
				storageAccount: 'fabrikaprod',
				filesAccount: 'fabrikaprodfiles',
				keyVaultPrefix: 'fabrikaprod',
				control: {
					clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
					identityId:
						'/subscriptions/00000000-1111-4222-8333-444444444444/resourceGroups/fabrika-prod-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control',
				},
			},
		},
	},
}
const COORDINATES: AzureCoordinates = readAzureCoordinates(JSON.stringify(OUTPUTS))

async function failure(call: Promise<unknown>): Promise<Error> {
	try {
		await call
	} catch (error) {
		if (error instanceof Error) return error
		throw error
	}
	throw new Error('the call did not fail')
}

describe('the arguments', () => {
	test('an install names every choice, with the credentials from the environment and password sign-in unless it says otherwise', () => {
		expect(parseAzurePlatformArgs('install', INSTALL, { FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD: PASSWORD })).toEqual({
			coordinatesFile: 'outputs.json',
			baseImage: BASE_IMAGE,
			unattended: false,
			operation: {
				kind: 'install',
				choices: { environment: 'production', hosts: HOSTS, mcp: false },
				bringUp: { authentication: { passwordEnabled: true }, email: { kind: 'none' } },
				databaseAdminPassword: PASSWORD,
			},
		})
		const oidc = ['--auth-methods=oidc', '--oidc-issuer=https://login.example.com', '--oidc-client-id=fabrika']
		const { operation } = parseAzurePlatformArgs('install', [...INSTALL, ...oidc, '--mcp-authoring=on', '--yes'], {
			FABRIKA_IAM_OIDC_CLIENT_SECRET: 'the-oidc-secret',
		})
		expect(operation).toMatchObject({
			choices: { mcp: true },
			bringUp: { authentication: { passwordEnabled: false, oidc: { clientId: 'fabrika', clientSecret: 'the-oidc-secret' } } },
		})
		expect(operation).not.toHaveProperty('databaseAdminPassword')
	})

	test('an upgrade names MCP authoring or nothing, and refuses what it would not change', () => {
		expect(parseAzurePlatformArgs('upgrade', BOTH, {}).operation).toEqual({ kind: 'upgrade' })
		expect(parseAzurePlatformArgs('upgrade', [...BOTH, '--mcp-authoring=off', '--yes'], {})).toMatchObject({
			unattended: true,
			operation: { kind: 'upgrade', mcp: false },
		})
		for (const flag of ['--iam-host=id.other.example.com', '--environment=staging', '--auth-methods=password', '--email-provider=none']) {
			expect(() => parseAzurePlatformArgs('upgrade', [...BOTH, flag], {})).toThrow('is not an argument of this command')
		}
	})

	test('refuses a credential on the command line without repeating it, a blank value, and what is missing', () => {
		const refused = (argv: readonly string[], env: Record<string, string> = {}) => expect(() => parseAzurePlatformArgs('install', argv, env))
		for (const flag of ['--database-admin-password', '--oidc-client-secret']) {
			refused([...INSTALL, `${flag}=the-secret`]).toThrow(`\`${flag}\` is not an argument`)
			refused([...INSTALL, `${flag}=the-secret`]).not.toThrow('the-secret')
		}
		refused([...INSTALL, '--mcp-authoring=']).toThrow('--mcp-authoring takes its value as')
		refused([...INSTALL, '--mcp-authoring']).toThrow('--mcp-authoring takes its value as')
		refused([...INSTALL, '--yes=no']).toThrow('`--yes` is not an argument')
		refused(INSTALL.slice(0, -1)).toThrow('--operations-host')
		refused(INSTALL.slice(1)).toThrow('FABRIKA_AZURE_COORDINATES')
		const changed = (flag: string, value: string) => INSTALL.map((argument) => (argument.startsWith(`${flag}=`) ? `${flag}=${value}` : argument))
		refused(changed('--base-image', 'docker.io/oven/bun:latest')).toThrow('not an image by digest')
		refused(changed('--environment', 'Production')).toThrow('not an environment name')
	})

	test('refuses mail that needs a role of AWS', () => {
		const ses = { FABRIKA_EMAIL_SES_REGION: 'eu-central-1', FABRIKA_EMAIL_SES_CREDENTIALS: 'task-role' }
		expect(() => parseAzurePlatformArgs('install', [...INSTALL, '--email-provider=ses', '--email-from=fabrika@example.com'], ses)).toThrow('use keys')
	})
})

describe('the release', () => {
	const ROOT = realpathSync(import.meta.dir)
	const git = (answers: Partial<Record<'top' | 'head' | 'changed' | 'tracked' | 'tag', string | null>>): GitRunner => (args) => {
		const { top = ROOT, head = COMMIT, changed = '', tracked = 'H package.json\0', tag = null } = answers
		const asked = new Map([['rev-parse', args.includes('--show-toplevel') ? top : head], ['status', changed], ['ls-files', tracked], ['describe', tag]])
		return Promise.resolve(asked.get(args[2] ?? '') ?? null)
	}

	test('is the commit of the clean checkout the command runs from, with its tag when it has one', async () => {
		expect(await azureCheckedOutRelease(git({}), ROOT)).toEqual({ directory: ROOT, commitSha: COMMIT })
		expect(await azureCheckedOutRelease(git({ tag: 'v1.2.3' }), ROOT)).toEqual({ directory: ROOT, commitSha: COMMIT, tag: 'v1.2.3' })
	})

	test("is this repository's own, with the real git", async () => {
		// Only what a developer's edits would change is answered here; the root and the commit are git's.
		const real: GitRunner = (args) => (args.includes('status') ? Promise.resolve('') : runGit(args))
		const release = await azureCheckedOutRelease(real)
		expect(await Bun.file(`${release.directory}/packages/provider-azure/package.json`).exists()).toBe(true)
		expect(release.commitSha).toBe((await runGit(['-C', import.meta.dir, 'rev-parse', 'HEAD'])) ?? '')
	})

	test('refuses a checkout with files git was told not to compare', async () => {
		for (const tracked of ['H package.json\0S bun.lock\0', 'h package.json\0', null]) {
			expect((await failure(azureCheckedOutRelease(git({ tracked }), ROOT))).message).toContain('files git does not compare')
		}
	})

	test('refuses a copy that is no checkout of its own, and one with changes', async () => {
		for (const answers of [{ top: null }, { head: null }, { top: realpathSync(`${ROOT}/..`) }]) {
			expect((await failure(azureCheckedOutRelease(git(answers), ROOT))).message).toContain("a clone of fabrika's repository")
		}
		for (const changed of [' M packages/iam/src/index.ts', null]) {
			expect((await failure(azureCheckedOutRelease(git({ changed }), ROOT))).message).toContain('has changes that no commit holds')
		}
	})
})

test("the coordinates come from the file of the foundation's outputs", async () => {
	expect((await failure(readAzureCoordinatesFile(`${import.meta.dir}/no-such-file.json`))).message).toContain('there is no file')
	expect((await failure(readAzureCoordinatesFile(import.meta.path))).message).toBe('azure: the outputs are not JSON')
})

describe('a run', () => {
	/** An installation whose foundation is there and whose DNS answers. Everything that would change it is counted. */
	function installation(answer: boolean) {
		const events: string[] = []
		const lines: string[] = []
		const records = new Map(
			Object.values(HOSTS).flatMap((host) => [[`CNAME ${host}`, 'proxy.example.azurecontainerapps.io'], [`TXT asuid.${host}`, 'CODE']]),
		)
		const change = (what: string) => {
			events.push(what)
			return Promise.reject(new Error(`stopped at ${what}`))
		}
		const clients: AzurePlatformClients = {
			deployments: { deploy: () => change('deploy') },
			containerApps: {
				getContainerApp: () => Promise.resolve(null),
				startJob: () => change('job'),
				listJobExecutions: () => Promise.resolve([]),
				getJobExecution: () => Promise.resolve(null),
			},
			edge: {
				getEdge: () => Promise.resolve({ defaultDomain: 'example.azurecontainerapps.io', verificationId: 'CODE' }),
				getCertificate: () => Promise.resolve(null),
			},
			vault: () => ({
				readSecret: () => {
					events.push('read')
					return Promise.resolve(null)
				},
				writeSecret: () => change('write'),
			}),
			lookup: (type, name) => Promise.resolve([records.get(`${type} ${name}`) ?? '']),
			images: () => change('images'),
		}
		const confirmations: Confirmations = {
			confirm: (question) => {
				events.push('asked')
				lines.push(question)
				return Promise.resolve(answer)
			},
		}
		const run = (more: Partial<Parameters<typeof runAzurePlatform>[0]> = {}) =>
			runAzurePlatform({
				options: parseAzurePlatformArgs('install', INSTALL, { FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD: PASSWORD }),
				coordinates: COORDINATES,
				release: { directory: '/checkout', commitSha: COMMIT },
				confirmations,
				log: (line) => void lines.push(line),
				tokensFor: (resource) => ({
					token: () => {
						events.push(`token of ${resource}`)
						return Promise.resolve('a-token')
					},
				}),
				clients: () => clients,
				...more,
			})
		return { run, events, lines }
	}
	const SIGNED_IN = [`token of ${ARM_TOKEN_RESOURCE}`, 'token of https://vault.azure.net']

	test('takes both tokens, checks, says what it is about to do and changes nothing on a no', async () => {
		const { run, events, lines } = installation(false)
		expect(await run()).toBe(false)
		expect(events).toEqual([...SIGNED_IN, 'read', 'asked'])
		const text = lines.join('\n')
		for (const part of [COORDINATES.subscriptionId, 'fabrika-prod-platform', COMMIT, ...Object.values(HOSTS), 'MCP authoring off']) {
			expect(text).toContain(part)
		}
		expect(text).not.toContain(PASSWORD)
		expect(text).toContain("which has no release's tag")
		expect(lines.at(-1)).toBe('azure: nothing was changed')
		await run({ release: { directory: '/checkout', commitSha: COMMIT, tag: 'v1.2.3' } })
		expect(lines).toContain(`azure: release v1.2.3 (${COMMIT})`)
	})

	test("asks nothing without the administrator's password, or with one of another form", async () => {
		const { run, events } = installation(true)
		for (const [password, message] of [[undefined, 'takes it from FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD'], ['short', "the administrator's"]] as const) {
			const options = parseAzurePlatformArgs('install', INSTALL, { FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD: password })
			expect((await failure(run({ options }))).message).toContain(message)
		}
		expect(events).not.toContain('asked')
		expect(events).not.toContain('write')
	})

	test('goes on to its first write on a yes', async () => {
		const { run, events } = installation(true)
		expect((await failure(run())).message).toBe('stopped at write')
		expect(events.filter((event) => event !== 'read')).toEqual([...SIGNED_IN, 'asked', 'write'])
	})

	test('stops before any check when a token of either resource is missing', async () => {
		const { run, events } = installation(true)
		const tokensFor = (resource: string) => ({
			token: () => (resource === ARM_TOKEN_RESOURCE ? Promise.resolve('a-token') : Promise.reject(new AzureSignInError('sign in'))),
		})
		expect(await failure(run({ tokensFor }))).toBeInstanceOf(AzureSignInError)
		expect(events).toEqual([])
	})
})

test('the usage names every option of both commands', () => {
	const flags = ['--coordinates', '--base-image', '--mcp-authoring', '--environment', '--iam-host', '--control-host', '--operations-host']
	for (
		const name of [...flags, '--auth-methods', '--oidc-issuer', '--oidc-client-id', '--email-provider', '--email-from', '--email-from-name', '--yes']
	) {
		expect(installationCli.usage).toContain(name)
	}
})
