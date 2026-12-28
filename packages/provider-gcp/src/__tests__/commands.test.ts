// `platform install`, `upgrade` and `admin` on Google Cloud: what they take, whose sign-in they act with, and that nothing
// is asked before the operator is signed in, or changed before they agree. Google and the cluster are in memory; the order
// of the run itself is `apply.test.ts`.

import { type Confirmations, type FirstAdministratorResult, IamUnreachableError, type PlatformAppRegistration } from '@fabrika/installation-init'
import { KubernetesError } from '@fabrika/kubernetes'
import { describe, expect, test } from 'bun:test'
import { gkeDnsEndpoint } from '../google/container'
import type { SecretManagerClient } from '../google/secret-manager'
import { type GcpAdminRun, parseGcpAdminArgs, registerGcpAppsAfterRun, runGcpAdmin } from '../installation/admin'
import { installationCli, readGcpCoordinatesFile, readGcpInstallationGuide } from '../installation/index'
import { type GcloudRunner, gcpClusterCredentials, gcpOperatorTokens } from '../installation/operator-access'
import { parseGcpPlatformArgs } from '../installation/options'
import { encodeGcpCredentials, type GcpInstallationChoices, generateGcpCredentials } from '../installation/platform-credentials'
import { type GcpPlatformClients, runGcpPlatform } from '../installation/run'
import { COORDINATES } from './helpers/coordinates'
import { fakeCertificates } from './helpers/fake-certificates'
import { fakeDatabases } from './helpers/fake-databases'
import { fakeGoogle, googleError } from './helpers/fake-google'

const BASE_IMAGE = `docker.io/oven/bun@sha256:${'a'.repeat(64)}`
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
const CHOICES: GcpInstallationChoices = {
	environment: 'production',
	hosts: HOSTS,
	mcp: false,
	authentication: { passwordEnabled: true },
	email: { kind: 'none' },
}
const SIGNED_IN = { token: () => Promise.resolve('a-token') }
const SIGNED_OUT = { token: () => Promise.reject(new Error('sign in')) }

/** Secret Manager's one secret, with `versions`; a write is told to `wrote`. */
const secretsOf = (versions: readonly string[], wrote: () => void = () => undefined): SecretManagerClient => ({
	readVersion: async (_, version) => {
		const number = version === 'latest' ? versions.length : version
		const text = versions[number - 1]
		return text === undefined ? null : { number, text }
	},
	addVersion: async () => {
		wrote()
		throw new Error('stopped at the write')
	},
})

describe('the arguments', () => {
	test('an install names every choice, with password sign-in and no mail unless it says otherwise', () => {
		expect(parseGcpPlatformArgs('install', INSTALL, {})).toEqual({
			coordinatesFile: 'outputs.json',
			baseImage: BASE_IMAGE,
			unattended: false,
			operation: { kind: 'install', choices: CHOICES },
		})
		const sso = [...INSTALL, '--auth-methods=oidc', '--oidc-issuer=https://sso.example.com', '--oidc-client-id=fabrika', '--mcp-authoring=on', '--yes']
		const parsed = parseGcpPlatformArgs('install', sso, {
			FABRIKA_IAM_OIDC_CLIENT_SECRET: 'oidc-secret',
			FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: '{"hd":"example.com"}',
		})
		expect(parsed.unattended).toBe(true)
		expect(parsed.operation).toMatchObject({
			choices: { mcp: true, authentication: { passwordEnabled: false, oidc: { clientSecret: 'oidc-secret', requiredClaims: '{"hd":"example.com"}' } } },
		})
		const removal = '--remove-oidc-required-claims'
		expect(parseGcpPlatformArgs('install', [...INSTALL, removal], {}).operation).toMatchObject({ kind: 'install', removesRequiredClaims: true })
		expect(() => parseGcpPlatformArgs('install', [...INSTALL, `${removal}=yes`], {})).toThrow(`\`${removal}\` is not an argument`)
		expect(() => parseGcpPlatformArgs('upgrade', [...BOTH, removal], {})).toThrow('is not an argument of this command')
	})

	test('signing in by e-mail is one of the choices an install keeps, and needs mail', () => {
		const email = [...INSTALL, '--auth-methods=password,email']
		expect(() => parseGcpPlatformArgs('install', email, {})).toThrow('needs an email provider')
		const { operation } = parseGcpPlatformArgs('install', [...email, '--email-provider=resend', '--email-from=auth@example.com'], {
			FABRIKA_EMAIL_RESEND_API_KEY: 're_key',
			FABRIKA_IAM_EMAIL_SESSION_DAYS: '30',
		})
		expect(operation).toMatchObject({ choices: { authentication: { passwordEnabled: true, emailSignIn: { sessionDays: 30 } } } })
	})

	test('an upgrade names MCP authoring or nothing, and refuses what it would not change', () => {
		expect(parseGcpPlatformArgs('upgrade', BOTH, {}).operation).toEqual({ kind: 'upgrade' })
		expect(parseGcpPlatformArgs('upgrade', [...BOTH, '--mcp-authoring=off'], {}).operation).toEqual({ kind: 'upgrade', mcp: false })
		for (const flag of ['--iam-host=id.example.com', '--environment=production', '--email-provider=smtp', '--auth-methods=password']) {
			expect(() => parseGcpPlatformArgs('upgrade', [...BOTH, flag], {})).toThrow('is not an argument of this command')
		}
	})

	test('refuses a credential on the command line without repeating it, a blank or a second value, and what is missing', () => {
		const refused = (argv: readonly string[], env = {}) => expect(() => parseGcpPlatformArgs('install', argv, env))
		refused([...INSTALL, '--oidc-client-secret=hidden']).toThrow(/^(?!.*hidden).*is not an argument of this command/)
		refused([...INSTALL, '--environment=']).toThrow('--environment takes its value')
		refused([...INSTALL, '--environment']).toThrow('--environment takes its value')
		refused([...INSTALL, '--iam-host=other.example.com']).toThrow('--iam-host is given twice')
		refused(INSTALL.slice(1)).toThrow('FABRIKA_GCP_COORDINATES')
		refused(['--base-image=docker.io/oven/bun:1', ...INSTALL.filter((flag) => !flag.startsWith('--base-image'))]).toThrow('is not an image by digest')
	})

	test('refuses mail that needs a role of AWS', () => {
		const argv = [...INSTALL, '--email-provider=ses', '--email-from=fabrika@example.com']
		const env = { FABRIKA_EMAIL_SES_CREDENTIALS: 'task-role', FABRIKA_EMAIL_SES_REGION: 'eu-central-1' }
		expect(() => parseGcpPlatformArgs('install', argv, env)).toThrow('nothing on Google Cloud has')
	})

	test('the usage names every option, the guide ships beside it, and the coordinates come from a file', async () => {
		const flags = ['--coordinates', '--base-image', '--mcp-authoring', '--environment', '--iam-host', '--control-host', '--operations-host']
		const more = [
			'--auth-methods',
			'--oidc-issuer',
			'--oidc-client-id',
			'--email-provider',
			'--email-from',
			'--email-from-name',
			'--email',
			'--reissue',
		]
		for (const name of [...flags, ...more, '--yes']) expect(installationCli.usage).toContain(name)
		expect(installationCli.commands).toEqual(['install', 'upgrade', 'admin', 'init', 'guide'])
		expect(await readGcpInstallationGuide()).toContain('# Installing fabrika on Google Cloud')
		await expect(readGcpCoordinatesFile(`${import.meta.dir}/no-such-file.json`)).rejects.toThrow('there is no file')
		await expect(readGcpCoordinatesFile(import.meta.path)).rejects.toThrow('gcp: the outputs are not JSON')
	})
})

describe("the operator's sign-in", () => {
	const TOKEN = 'ya29.operator-token-never-shown'
	const answer = (expiry: number, token = TOKEN) => ({
		exitCode: 0,
		stdout: JSON.stringify({ credential: { access_token: token, token_expiry: new Date(expiry).toISOString() } }),
	})

	test('is asked of the Google Cloud CLI once until its token is about to expire', async () => {
		let now = Date.parse('2026-01-01T00:00:00Z')
		const asked: (readonly string[])[] = []
		const run: GcloudRunner = async (args) => {
			asked.push(args)
			return answer(now + 60 * 60_000, `${TOKEN}-${asked.length}`)
		}
		const tokens = gcpOperatorTokens({ run, now: () => now })
		expect(await Promise.all([tokens.token(), tokens.token()])).toEqual([`${TOKEN}-1`, `${TOKEN}-1`])
		now += 57 * 60_000
		expect(await tokens.token()).toBe(`${TOKEN}-1`)
		now += 2 * 60_000
		expect(await tokens.token()).toBe(`${TOKEN}-2`)
		expect(asked).toHaveLength(2)
		expect(asked[0]?.slice(0, 2)).toEqual(['config', 'config-helper'])
	})

	test('that is missing or of another form is an error that says what to do and carries nothing of the answer', async () => {
		const now = Date.parse('2026-01-01T00:00:00Z')
		const cases: readonly (readonly [GcloudRunner, string])[] = [
			[() => Promise.reject(new Error(TOKEN)), 'could not be started'],
			[async () => ({ exitCode: 1, stdout: TOKEN }), 'gcloud auth login'],
			[async () => ({ exitCode: 0, stdout: TOKEN }), 'no token with its expiry'],
			[async () => answer(now + 3_600_000, `${TOKEN}\r\nX-Other: 1`), 'no token with its expiry'],
			[async () => answer(now + 60_000), 'about to expire'],
		]
		for (const [run, says] of cases) {
			const failure = await gcpOperatorTokens({ run, now: () => now }).token().then(() => '', String)
			expect(failure).toContain(says)
			expect(failure).not.toContain(TOKEN)
		}
	})

	const CLUSTER =
		`https://container.googleapis.com/v1/projects/${COORDINATES.projectId}/locations/${COORDINATES.region}/clusters/${COORDINATES.cluster}`
	const endpointOf = (answered: Parameters<typeof googleError> | string | undefined) => {
		const { options } = fakeGoogle({
			[`GET ${CLUSTER}`]: () =>
				Array.isArray(answered) ? googleError(...answered) : { controlPlaneEndpointsConfig: { dnsEndpointConfig: { endpoint: answered } } },
		})
		return gkeDnsEndpoint(options, COORDINATES)
	}

	test("reaches the cluster at Google's own name alone, with the public roots", async () => {
		const endpoint = 'gke-0123456789abcdef-123456789012.europe-west3.gke.goog'
		expect(await endpointOf(endpoint)).toBe(endpoint)
		for (const other of [undefined, '10.0.0.1', 'gke-1.europe-west3.gke.goog.example.com', 'example.com/gke-1.europe-west3.gke.goog']) {
			await expect(endpointOf(other)).rejects.toThrow('has no DNS endpoint')
		}
		await expect(endpointOf([404, 'NOT_FOUND'])).rejects.toThrow('apply the OpenTofu module first')
		const credentials = gcpClusterCredentials(endpoint, SIGNED_IN)
		expect(credentials.origin()).toBe(`https://${endpoint}`)
		expect(await credentials.token()).toBe('a-token')
		expect(await credentials.ca()).toStartWith('-----BEGIN CERTIFICATE-----')
	})
})

describe('a run', () => {
	/** A project whose module was applied. Everything a run asks, reads of the cluster and writes is told in order. */
	function installation(answer: boolean, versions: readonly string[] = [], cluster = 404) {
		const events: string[] = []
		const lines: string[] = []
		const databases = fakeDatabases()
		databases.instances.set(COORDINATES.databaseInstance, { state: 'working', region: COORDINATES.region, labels: {}, address: null, host: null })
		databases.settle(COORDINATES.databaseInstance)
		const unexpected = (what: string) => () => Promise.reject(new Error(`no ${what} was expected`))
		const clients: GcpPlatformClients = {
			// The one thing asked of the cluster before the question: whether IAM is there, which it is not.
			kubernetes: { call: (operation) => Promise.reject(new KubernetesError(operation, 'NotFound', cluster, false)) },
			secrets: secretsOf(versions, () => events.push('write')),
			databases: databases.client,
			databaseAdmin: { setAdminPassword: unexpected('password'), readOperation: unexpected('operation') },
			certificates: fakeCertificates().client,
			images: unexpected('image'),
		}
		const confirmations: Confirmations = {
			confirm: (question) => {
				events.push('asked')
				lines.push(question)
				return Promise.resolve(answer)
			},
		}
		const run = (kind: 'install' | 'upgrade', more: Partial<Parameters<typeof runGcpPlatform>[0]> = {}) =>
			runGcpPlatform({
				options: parseGcpPlatformArgs(kind, kind === 'install' ? INSTALL : BOTH, {}),
				coordinates: COORDINATES,
				release: { directory: '/checkout', commitSha: COMMIT },
				confirmations,
				log: (line) => void lines.push(line),
				tokens: SIGNED_IN,
				clients: async () => clients,
				...more,
			})
		return { run, events, lines }
	}
	const HELD = encodeGcpCredentials({ choices: CHOICES, generated: generateGcpCredentials() })

	test('says what it is about to do and changes nothing on a no', async () => {
		const { run, events, lines } = installation(false, [HELD])
		expect(await run('upgrade')).toBe(false)
		expect(events).toEqual(['asked'])
		const text = lines.join('\n')
		for (const part of [COORDINATES.projectId, COMMIT, ...Object.values(HOSTS), 'MCP authoring off', "which has no release's tag"]) {
			expect(text).toContain(part)
		}
		expect(lines.at(-1)).toBe('gcp: nothing was changed')
		expect(text).not.toContain('credentials already')
		await run('install', { release: { directory: '/checkout', commitSha: COMMIT, tag: 'v1.2.3' } })
		expect(lines).toContain(`gcp: release v1.2.3 (${COMMIT})`)
		// An install over an installation says that it changes one.
		expect(lines.join('\n')).toContain('has its credentials already')
		// And by which sign-in and mail, so a flag left out is seen.
		expect(lines).toContain('gcp: sign-in by password; mail: none')
		const sso = [...INSTALL, '--auth-methods=oidc', '--oidc-issuer=https://sso.example.com', '--oidc-client-id=fabrika']
		for (const [claims, shown] of [[undefined, 'no required claims'], ['{"hd":"example.com"}', '{"hd":"example.com"}']] as const) {
			const env = { FABRIKA_IAM_OIDC_CLIENT_SECRET: 'oidc-secret', FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: claims }
			await run('install', { options: parseGcpPlatformArgs('install', sso, env) })
			expect(lines).toContain(`gcp: sign-in by oidc with ${shown}; mail: none`)
		}
		expect(lines.join('\n')).not.toContain('oidc-secret')
	})

	test('says why a sign-in was lost while it ran, once, though the clients say only that they had none', async () => {
		const { run, lines } = installation(true, [HELD])
		let taken = 0
		const tokens = { token: () => (taken++ === 0 ? Promise.resolve('a-token') : Promise.reject(new Error('gcp: sign in again'))) }
		const clients: NonNullable<Parameters<typeof runGcpPlatform>[0]['clients']> = async (_, __, source) => {
			for (let call = 0; call < 2; call += 1) await source.token().catch(() => undefined)
			throw new Error('credentials')
		}
		await expect(run('upgrade', { tokens, clients })).rejects.toThrow('credentials')
		expect(lines).toEqual(['gcp: sign in again'])
	})

	test('goes on to its first write on a yes', async () => {
		const { run, events } = installation(true, [HELD])
		const moved = INSTALL.map((flag) => flag.replace('ops.apps', 'errors.apps'))
		await expect(run('install', { options: parseGcpPlatformArgs('install', moved, {}) })).rejects.toThrow('stopped at the write')
		expect(events).toEqual(['asked', 'write'])
	})

	test('stops before any check without a sign-in, and before the question where the cluster lets nobody in', async () => {
		const shut = installation(true, [HELD], 403)
		await expect(shut.run('upgrade')).rejects.toThrow('HTTP 403')
		expect(shut.events).toEqual([])
		const { run, events } = installation(true)
		const clients = () => Promise.reject(new Error('no client was expected'))
		await expect(run('install', { tokens: SIGNED_OUT, clients })).rejects.toThrow('sign in')
		expect(events).toEqual([])
	})
})

describe('the first administrator', () => {
	const ENROLLMENT = 'https://id.apps.example.com/enroll#token-never-logged'
	const ARGV = ['--coordinates=outputs.json', '--email=admin@example.com']
	const ADMITTED: FirstAdministratorResult = {
		principalId: '0190a000-0000-7000-8000-000000000001',
		email: 'admin@example.com',
		principal: 'invited',
		grant: 'created',
		enrollment: { state: 'issued', url: ENROLLMENT, expiresAt: 1_800_000_000 },
	}
	const generated = generateGcpCredentials()
	const KEY = generated.secrets.provisioningKey
	const HELD = [encodeGcpCredentials({ choices: CHOICES, generated })]

	function installation(versions: readonly string[] = HELD) {
		const calls: string[] = []
		const lines: string[] = []
		const printed: string[] = []
		const keyed = (key: string): string => (key === KEY ? 'with the key' : 'with another key')
		const register = ({ app, url, returnOrigins = [], adminKey }: PlatformAppRegistration): Promise<void> => {
			calls.push(['register', app, 'at', url, ...returnOrigins, keyed(adminKey)].join(' '))
			return Promise.resolve()
		}
		const log = (line: string): void => void lines.push(line)
		const secrets = secretsOf(versions)
		const run = (argv: readonly string[] = ARGV, more: Partial<GcpAdminRun> = {}): Promise<void> =>
			runGcpAdmin({
				options: parseGcpAdminArgs(argv, {}),
				coordinates: COORDINATES,
				log,
				print: (line) => void printed.push(line),
				tokens: SIGNED_IN,
				secrets,
				register,
				admit: (origin, key, { email, reissueEnrollment }) => {
					calls.push(`admit ${email} at ${origin} ${keyed(key)}${reissueEnrollment === true ? ', reissuing' : ''}`)
					return Promise.resolve(ADMITTED)
				},
				...more,
			})
		return { run, calls, lines, printed, secrets, log }
	}

	test("is admitted with IAM's own key once the console and IAM are registered; the URL is printed once and never logged", async () => {
		const { run, calls, lines, printed } = installation()
		await run()
		expect(calls).toEqual([
			// The console's app id and IAM's.
			'register vozka at https://id.apps.example.com https://console.apps.example.com with the key',
			'register propustka at https://id.apps.example.com with the key',
			'admit admin@example.com at https://id.apps.example.com with the key',
		])
		expect(printed).toEqual([ENROLLMENT])
		for (const secret of [ENROLLMENT, KEY]) expect(lines.join('\n')).not.toContain(secret)
		await run([...ARGV, '--reissue'])
		expect(calls.at(-1)).toEndWith('with the key, reissuing')
	})

	test('is not asked for without a sign-in or an installation', async () => {
		const signedOut = installation()
		await expect(signedOut.run(ARGV, { tokens: SIGNED_OUT })).rejects.toThrow('sign in')
		const none = installation([])
		await expect(none.run()).rejects.toThrow('is empty')
		expect([signedOut.calls, none.calls]).toEqual([[], []])
	})

	test('after a run an IAM that gives no answer is the next step, and one that refuses is a failure', async () => {
		const { secrets, log, lines } = installation()
		const after = (error: Error) => registerGcpAppsAfterRun({ coordinates: COORDINATES, secrets, log, register: () => Promise.reject(error) })
		await after(new IamUnreachableError('https://id.apps.example.com', 'Unable to connect'))
		expect(lines.at(-1)).toContain('`platform admin --provider=gcp` registers them')
		await expect(after(new Error('PUT failed (503)'))).rejects.toThrow(/release is applied.*failed \(503\).*`platform admin --provider=gcp`/)
	})

	test('takes the coordinates and the mailbox, `--reissue` bare, and no flag for a key', () => {
		expect(parseGcpAdminArgs(ARGV, {})).toEqual({ coordinatesFile: 'outputs.json', email: 'admin@example.com', reissue: false })
		const refused = (argv: readonly string[]) => expect(() => parseGcpAdminArgs(argv, {}))
		refused([...ARGV, '--key=px_hidden']).toThrow('`--key` is not an argument of this command')
		refused([...ARGV, '--yes']).toThrow('`--yes` is not an argument of this command')
		refused(ARGV.slice(0, 1)).toThrow('FABRIKA_PLATFORM_ADMIN_EMAIL')
	})
})
