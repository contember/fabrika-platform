// `platform admin` on Azure: the hosts from the record and IAM's provisioning key from IAM's vault, the console and IAM
// registered before the first administrator is admitted, and neither the key nor the enrollment URL in a log. IAM and the
// vaults are in memory.

import { type FirstAdministratorResult, IamUnreachableError, type PlatformAppRegistration } from '@fabrika/installation-init'
import { expect, test } from 'bun:test'
import { AzureSignInError } from '../azure/arm'
import { type AzureAdminRun, parseAzureAdminArgs, registerAzureAppsAfterRun, runAzureAdmin } from '../installation/admin'
import type { AzureCoordinates } from '../installation/coordinates'
import { installationCli } from '../installation/index'
import { AZURE_RECORD_SECRET, encodeAzureRecord } from '../installation/record'

const COORDINATES: AzureCoordinates = {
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
}
const KEY = 'px_provisioning-never-logged'
const ENROLLMENT = 'https://id.apps.example.com/enroll#token-never-logged'
const RECORD_AT = `fabrikaprod-setup/${AZURE_RECORD_SECRET}`
const KEY_AT = 'fabrikaprod-iam/fabrika-iam-provisioning-key'
const NONE = { values: {}, secrets: [] }
const RECORD = encodeAzureRecord({
	environment: 'production',
	hosts: { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' },
	mcp: false,
	bringUp: { iam: NONE, control: NONE, operations: NONE, proxy: NONE },
})
const ARGV = ['--coordinates=outputs.json', '--email=admin@example.com']
const ADMITTED: FirstAdministratorResult = {
	principalId: '0190a000-0000-7000-8000-000000000001',
	email: 'admin@example.com',
	principal: 'invited',
	grant: 'created',
	enrollment: { state: 'issued', url: ENROLLMENT, expiresAt: 1_800_000_000 },
}

function installation(held: Readonly<Record<string, string>> = { [RECORD_AT]: RECORD, [KEY_AT]: KEY }) {
	const calls: string[] = []
	const lines: string[] = []
	const printed: string[] = []
	const keyed = (key: string): string => (key === KEY ? 'with the key' : 'with another key')
	const vault: NonNullable<AzureAdminRun['vault']> = (name) => ({
		readSecret: (secret) => {
			const value = held[`${name}/${secret}`]
			return Promise.resolve(value === undefined ? null : { value, version: '0'.repeat(32) })
		},
	})
	const register = ({ app, url, returnOrigins = [], adminKey }: PlatformAppRegistration): Promise<void> => {
		calls.push(['register', app, 'at', url, ...returnOrigins, keyed(adminKey)].join(' '))
		return Promise.resolve()
	}
	const log = (line: string): void => void lines.push(line)
	const run = (argv: readonly string[] = ARGV, more: Partial<AzureAdminRun> = {}): Promise<void> =>
		runAzureAdmin({
			options: parseAzureAdminArgs(argv, {}),
			coordinates: COORDINATES,
			log,
			print: (line) => void printed.push(line),
			tokensFor: () => ({ token: () => Promise.resolve('a-token') }),
			vault,
			register,
			admit: (origin, key, { email, reissueEnrollment }) => {
				calls.push(`admit ${email} at ${origin} ${keyed(key)}${reissueEnrollment === true ? ', reissuing' : ''}`)
				return Promise.resolve(ADMITTED)
			},
			...more,
		})
	return { run, calls, lines, printed, vault, log }
}

test("registers the console and IAM, then admits the address with IAM's own key; the URL is printed once and never logged", async () => {
	const { run, calls, lines, printed } = installation()
	await run()
	expect(calls).toEqual([
		// The console's app id and IAM's.
		'register vozka at https://id.apps.example.com https://console.apps.example.com with the key',
		'register propustka at https://id.apps.example.com with the key',
		'admit admin@example.com at https://id.apps.example.com with the key',
	])
	expect(printed).toEqual([ENROLLMENT])
	expect(lines.join('\n')).not.toContain(ENROLLMENT)
	expect(lines.join('\n')).not.toContain(KEY)
	await run([...ARGV, '--reissue'])
	expect(calls.at(-1)).toEndWith('with the key, reissuing')
})

test('asks IAM nothing without a sign-in, a record or the key', async () => {
	const signedOut = installation()
	const tokensFor = () => ({ token: () => Promise.reject(new AzureSignInError('sign in')) })
	await expect(signedOut.run(ARGV, { tokensFor })).rejects.toBeInstanceOf(AzureSignInError)
	const none = installation({ [KEY_AT]: KEY })
	await expect(none.run()).rejects.toThrow('fabrikaprod-setup has no installation-record')
	const keyless = installation({ [RECORD_AT]: RECORD })
	await expect(keyless.run()).rejects.toThrow('fabrikaprod-iam has no fabrika-iam-provisioning-key')
	expect([signedOut.calls, none.calls, keyless.calls]).toEqual([[], [], []])
})

test('after an install or an upgrade an IAM that gives no answer is the next step, and one that refuses is a failure', async () => {
	const { vault, log, lines } = installation()
	const after = (error: Error) => registerAzureAppsAfterRun({ coordinates: COORDINATES, vault, log, register: () => Promise.reject(error) })
	await after(new IamUnreachableError('https://id.apps.example.com', 'Unable to connect'))
	expect(lines.at(-1)).toContain('`platform admin --provider=azure` registers them')
	// The failure names `admin`: a whole install or upgrade again would build the images anew.
	await expect(after(new Error('PUT failed (503)'))).rejects.toThrow(/release is applied.*failed \(503\).*`platform admin --provider=azure`/)
})

test('its arguments: the coordinates and the mailbox, `--reissue` bare, and no flag for a key', () => {
	expect(parseAzureAdminArgs(ARGV, {})).toEqual({ coordinatesFile: 'outputs.json', email: 'admin@example.com', reissue: false })
	const fromEnvironment = { FABRIKA_AZURE_COORDINATES: 'outputs.json', FABRIKA_PLATFORM_ADMIN_EMAIL: 'admin@example.com' }
	expect(parseAzureAdminArgs(['--reissue'], fromEnvironment)).toEqual({ coordinatesFile: 'outputs.json', email: 'admin@example.com', reissue: true })
	const refused = (argv: readonly string[]) => expect(() => parseAzureAdminArgs(argv, {}))
	refused([...ARGV, '--key=px_hidden']).toThrow('`--key` is not an argument of this command')
	refused([...ARGV, '--reissue=yes']).toThrow('`--reissue` is not an argument of this command')
	refused([...ARGV, '--yes']).toThrow('`--yes` is not an argument of this command')
	refused(ARGV.slice(0, 1)).toThrow('FABRIKA_PLATFORM_ADMIN_EMAIL')
	for (const flag of ['--email', '--reissue']) expect(installationCli.usage).toContain(flag)
})
