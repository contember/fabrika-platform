import { createIamAdminClient } from '@fabrika/installation-init'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adminCommand, type CloudflareAdminCollaborators, parseCloudflareAdminArgs } from '../admin'
import { persistEnvBundleAt } from '../envfile'
import { cloudflareInstallationCli } from '../installation'

const KEY = 'px_cloudflare_provisioning'
const ENROLLMENT_URL = 'https://iam.example.com/auth/password/enroll?token=one-time'

interface Call {
	readonly url: string
	readonly authorization: string | null
	readonly method: string
	readonly input: unknown
}

/** IAM's admin RPC on the wire, holding one principal the bootstrap hatch admitted and that has no grant. */
const fakeIam = (): { collaborators: CloudflareAdminCollaborators; calls: Call[]; printed: string[]; origins: string[] } => {
	const calls: Call[] = []
	const printed: string[] = []
	const origins: string[] = []
	const grants: { roleKey: string; app: string | null }[] = []
	const principal = {
		id: 'principal-1',
		type: 'user',
		label: 'operator@example.com',
		email: 'operator@example.com',
		externalId: null,
		status: 'active',
		affiliation: 'internal',
		createdAt: 1,
	}
	const answer = (method: string, input: unknown): unknown => {
		if (method === 'principals.list') return { items: [principal], nextCursor: null }
		if (method === 'principals.get') {
			return {
				...principal,
				bootstrapMailbox: true,
				grants: grants.map((grant, index) => ({
					id: `grant-${index}`,
					principalId: principal.id,
					roleKey: grant.roleKey,
					permissions: null,
					scopeType: null,
					scopeValue: null,
					scopeValues: null,
					app: grant.app,
					grantedBy: null,
					expiresAt: null,
					createdAt: 1,
					dangling: false,
					roleName: null,
					rolePermissions: [],
					grantedByLabel: null,
					canManage: true,
				})),
				permissions: [],
				access: [],
				management: { account: true, passwordLinks: true, audit: true },
				activatedAt: 1,
				disabledAt: null,
				authentication: { oidc: { state: 'linked' }, password: { state: 'disabled', delivery: 'manual', latestAction: null } },
			}
		}
		if (method === 'grants.create') {
			const roleKey = String(Reflect.get(Object(input), 'roleKey'))
			const app = Reflect.get(Object(input), 'app')
			grants.push({ roleKey, app: typeof app === 'string' ? app : null })
			return { id: 'grant-new', principalId: principal.id, roleKey, app: null }
		}
		if (method === 'passwords.issueEnrollment') return { delivery: 'manual', url: ENROLLMENT_URL, expiresAt: 1_700_000_000 }
		throw new Error(`the fake does not serve ${method}`)
	}
	return {
		calls,
		printed,
		origins,
		collaborators: {
			client: (origin, provisioningKey) => {
				origins.push(origin)
				return createIamAdminClient({
					origin,
					provisioningKey,
					fetch: async (url, init) => {
						const body: unknown = JSON.parse(String(init?.body ?? '{}'))
						const method = String(Reflect.get(Object(body), 'method'))
						const input = Reflect.get(Object(body), 'input')
						calls.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), method, input })
						return Response.json({ result: answer(method, input) })
					},
				})
			},
			print: (line) => void printed.push(line),
		},
	}
}

let configHome = ''
const output: string[] = []
/** Everything the command wrote to the console in this test. */
const logged = (): readonly string[] => output
const previous: Record<string, string | undefined> = {}
const TOUCHED = ['XDG_CONFIG_HOME', 'FABRIKA_IAM_PROVISIONING_KEY', 'FABRIKA_IAM_HOSTNAME', 'FABRIKA_PLATFORM_ADMIN_EMAIL']

beforeEach(async () => {
	for (const name of TOUCHED) {
		previous[name] = process.env[name]
		delete process.env[name]
	}
	configHome = await mkdtemp(join(tmpdir(), 'fabrika-cloudflare-admin-'))
	process.env['XDG_CONFIG_HOME'] = configHome
	output.length = 0
	spyOn(console, 'log').mockImplementation((...values) => void output.push(values.map(String).join(' ')))
	spyOn(console, 'info').mockImplementation((...values) => void output.push(values.map(String).join(' ')))
})

afterEach(async () => {
	mock.restore()
	for (const name of TOUCHED) {
		const value = previous[name]
		if (value === undefined) delete process.env[name]
		else process.env[name] = value
	}
	await rm(configHome, { recursive: true, force: true })
})

/** What `platform init` leaves behind: the account's installer env file holding the provisioning key. */
const initEnvFile = async (account: string): Promise<void> => {
	const directory = join(configHome, 'fabrika', 'cloudflare', account)
	await mkdir(directory, { recursive: true, mode: 0o700 })
	await persistEnvBundleAt(join(directory, '.env'), { FABRIKA_IAM_PROVISIONING_KEY: KEY })
}

describe('platform admin on a Cloudflare installation', () => {
	test('is a command of the Cloudflare installation', () => {
		expect(cloudflareInstallationCli.commands).toContain('admin')
		expect(cloudflareInstallationCli.usage).toContain('fabrika platform admin --provider=cloudflare <account>')
	})

	test("grants a hatch-admitted operator the cross-app admin role at IAM's https origin, with the key from init's env file", async () => {
		await initEnvFile('acme')
		const iam = fakeIam()

		const result = await adminCommand(['acme', '--email=operator@example.com', '--iam-host=iam.example.com'], iam.collaborators)

		expect(iam.origins).toEqual(['https://iam.example.com'])
		expect(iam.calls.every((call) => call.url === 'https://iam.example.com/admin/rpc' && call.authorization === `Bearer ${KEY}`)).toBe(true)
		const created = iam.calls.filter((call) => call.method === 'grants.create')
		expect(created.map((call) => call.input)).toEqual([{ principalId: 'principal-1', roleKey: 'admin', app: null }])
		expect(result.principal).toBe('existing')
		expect(result.grant).toBe('created')
		const shown = [...logged(), ...iam.printed].join('\n')
		expect(shown).toContain('granted the cross-app `admin` role')
		expect(shown).not.toContain(KEY)
	})

	test('a re-run grants nothing twice', async () => {
		await initEnvFile('acme')
		const iam = fakeIam()
		const argv = ['acme', '--email=operator@example.com', '--iam-host=iam.example.com']

		await adminCommand(argv, iam.collaborators)
		const again = await adminCommand(argv, iam.collaborators)

		expect(again.grant).toBe('present')
		expect(iam.calls.filter((call) => call.method === 'grants.create')).toHaveLength(1)
	})

	test('refuses without a provisioning key, naming where init keeps it, before any request', async () => {
		const iam = fakeIam()

		await expect(adminCommand(['acme', '--email=operator@example.com', '--iam-host=iam.example.com'], iam.collaborators)).rejects.toThrow(
			"FABRIKA_IAM_PROVISIONING_KEY is required and has no flag. `platform init` keeps it in acme's installer env file",
		)
		expect(iam.calls).toEqual([])
	})

	test('takes no credential on the command line and no host that is not bare', () => {
		const env = { FABRIKA_IAM_PROVISIONING_KEY: KEY }
		expect(() => parseCloudflareAdminArgs(['acme', '--email=a@example.com', '--iam-host=iam.example.com', `--key=${KEY}`], env)).toThrow(
			'unexpected argument',
		)
		expect(() => parseCloudflareAdminArgs(['acme', '--email=a@example.com', '--iam-host=https://iam.example.com'], env)).toThrow('bare hostname')
		expect(
			parseCloudflareAdminArgs(['acme', '--reissue'], {
				...env,
				FABRIKA_IAM_HOSTNAME: 'iam.example.com',
				FABRIKA_PLATFORM_ADMIN_EMAIL: 'a@example.com',
			}),
		)
			.toEqual({ account: 'acme', iamHost: 'iam.example.com', email: 'a@example.com', provisioningKey: KEY, reissue: true })
	})
})
