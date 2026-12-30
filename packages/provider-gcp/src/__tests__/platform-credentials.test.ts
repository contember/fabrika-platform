import type { InstallationEmail } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { secretManagerClient } from '../google/secret-manager'
import {
	encodeGcpCredentials,
	type GcpCredentialsInput,
	type GcpInstallationChoices,
	gcpPlatformVariables,
	generateGcpCredentials,
	readGcpCredentials,
	settleGcpCredentials,
} from '../installation/platform-credentials'
import { gcpDatabaseSetup } from '../installation/platform-database'
import { gcpServiceObjects } from '../installation/platform-services'
import { COORDINATES } from './helpers/coordinates'

const SECRET = COORDINATES.credentialsSecret
const URL = `https://secretmanager.googleapis.com/v1/projects/${COORDINATES.projectId}/secrets/${SECRET}`
const HOST = 'abc123.def456.europe-west3.sql.goog.'.slice(0, -1)
const DIGEST = `sha256:${'a'.repeat(64)}`

const email: InstallationEmail = {
	kind: 'provider',
	variables: new Map([['FABRIKA_EMAIL_PROVIDER', 'smtp'], ['SMTP_PASSWORD', 'mail-secret']]),
	secretNames: new Set(['SMTP_PASSWORD']),
}
const choices: GcpInstallationChoices = {
	environment: 'prod',
	hosts: { iam: 'id.example.com', control: 'fabrika.example.com', operations: 'ops.example.com' },
	mcp: false,
	authentication: {
		passwordEnabled: true,
		oidc: {
			issuer: 'https://sso.example.com',
			clientId: 'fabrika',
			clientSecret: 'oidc-secret',
			requiredClaims: '{"hd":"example.com"}',
			first: true,
			displayName: 'Example',
		},
		emailSignIn: { audience: 'everyone', sessionDays: 30 },
	},
	email,
}

/**
 * Secret Manager with one secret, over the real client. `before` runs ahead of each request, as another run would. The
 * alias `latest` lags: it names the version `latest`, and with 0 answers as if none was made.
 */
function fakeSecrets(versions: string[] = [], before: (request: string) => void = () => undefined, latest = 0) {
	const requests: string[] = []
	const secrets = secretManagerClient({
		tokens: { token: async () => 'token' },
		fetch: async (url, init) => {
			const request = `${init.method} ${url.replace(URL, '')}`
			requests.push(request)
			before(request)
			if (request === 'POST :addVersion') {
				const { payload }: { payload: { data: string } } = JSON.parse(String(init.body))
				versions.push(Buffer.from(payload.data, 'base64').toString())
				return Response.json({ name: `projects/1/secrets/${SECRET}/versions/${versions.length}` })
			}
			const asked = /^GET \/versions\/(latest|\d+):access$/.exec(request)?.[1]
			const number = asked === 'latest' ? latest : Number(asked)
			const text = versions[number - 1]
			if (text === undefined) return Response.json({ error: { status: 'NOT_FOUND', message: 'none' } }, { status: 404 })
			return Response.json({ name: `projects/1/secrets/${SECRET}/versions/${number}`, payload: { data: Buffer.from(text).toString('base64') } })
		},
	}, COORDINATES.projectId)
	return { secrets, versions, requests }
}

const lines: string[] = []
/** An install's with `choices`, and an upgrade's, which reads them first, without. */
const settle = async (secrets: GcpCredentialsInput['secrets'], more: Partial<GcpCredentialsInput> = {}) => {
	const settled = more.choices ?? (await readGcpCredentials({ secrets, secret: SECRET })).choices
	return settleGcpCredentials({ secrets, secret: SECRET, log: (line) => lines.push(line), ...more, choices: settled })
}

describe("the installation's credentials", () => {
	test('an install writes them whole, and an upgrade reads the same and writes nothing', async () => {
		const { secrets, versions, requests } = fakeSecrets()
		const installed = await settle(secrets, { choices })
		expect(versions).toHaveLength(1)
		expect(await settle(secrets)).toEqual(installed)
		expect(await settle(secrets, { choices })).toEqual(installed)
		expect(requests.filter((request) => request.startsWith('POST'))).toHaveLength(1)
		for (const secret of ['oidc-secret', 'mail-secret', installed.generated.adminPassword]) expect(lines.join('\n')).not.toContain(secret)
	})

	test('a document whose sign-in names no required claims reads as before', async () => {
		const sso = { issuer: 'https://sso.example.com', clientId: 'fabrika', clientSecret: 'oidc-secret' }
		const plain: GcpInstallationChoices = { ...choices, authentication: { passwordEnabled: true, oidc: sso } }
		const text = encodeGcpCredentials({ choices: plain, generated: generateGcpCredentials() })
		expect(text).not.toContain('requiredClaims')
		expect((await settle(fakeSecrets([text]).secrets)).choices).toEqual(plain)
	})

	test('an install over a document changes the choices and makes no credential again', async () => {
		const { secrets, versions } = fakeSecrets()
		const first = await settle(secrets, { choices })
		const fewer: GcpInstallationChoices = { ...choices, mcp: true, email: { kind: 'none' }, authentication: { passwordEnabled: true } }
		// Claims another run required since this one looked are not taken away by accident.
		await expect(settle(secrets, { choices: fewer })).rejects.toThrow('another run named the claims a sign-in must carry meanwhile')
		expect(versions).toHaveLength(1)
		const second = await settle(secrets, { choices: fewer, removesRequiredClaims: true })
		expect(second.generated).toEqual(first.generated)
		expect(versions).toHaveLength(2)
		// The newest choices, however far behind `latest` is.
		for (const latest of [0, 1, 2]) {
			const upgraded = await settle(fakeSecrets(versions, undefined, latest).secrets)
			expect(upgraded).toEqual(second)
		}
	})

	test('the generated part is version 1, whatever a later version says', async () => {
		const generated = generateGcpCredentials()
		const other = encodeGcpCredentials({ choices: { ...choices, mcp: true }, generated: generateGcpCredentials() })
		const { secrets, versions } = fakeSecrets([encodeGcpCredentials({ choices, generated }), other])
		const settled = await settle(secrets)
		expect(settled).toEqual({ choices: { ...choices, mcp: true }, generated })
		expect(versions.at(-1)).toBe(encodeGcpCredentials(settled))
	})

	test('an upgrade without a document makes nothing', async () => {
		const { secrets, versions } = fakeSecrets()
		await expect(settle(secrets)).rejects.toThrow(`the secret ${SECRET} is empty`)
		expect(versions).toEqual([])
	})

	test('a document of another form stops the run, and the error holds nothing of it', async () => {
		const good = encodeGcpCredentials({ choices, generated: generateGcpCredentials() })
		for (const text of ['{"private":1}', 'private', good.replace('"version":1', '"version":2'), good.replace('"mcp"', '"private":"x","mcp"')]) {
			const { secrets, versions } = fakeSecrets([text])
			const error = await settle(secrets, { choices }).then(() => null, (thrown: unknown) => thrown)
			expect(String(error)).toBe(`Error: gcp: the secret ${SECRET} is not an installation's document this release reads`)
			expect(versions).toHaveLength(1)
		}
	})

	test('of two first installs at once one stops, and the credentials of the other stand', async () => {
		const versions: string[] = []
		const winner = { choices, generated: generateGcpCredentials() }
		const { secrets } = fakeSecrets(versions, (request) => {
			if (request.startsWith('POST') && versions.length === 0) versions.push(encodeGcpCredentials(winner))
		})
		await expect(settle(secrets, { choices })).rejects.toThrow('another run wrote')
		expect(await settle(fakeSecrets(versions).secrets)).toEqual(winner)
	})

	test('a refusal of Google stops the run and is no empty secret', async () => {
		const secrets = secretManagerClient({
			tokens: { token: async () => 'token' },
			fetch: async () => Response.json({ error: { status: 'FAILED_PRECONDITION', message: 'disabled' } }, { status: 400 }),
		}, COORDINATES.projectId)
		await expect(settle(secrets, { choices })).rejects.toThrow('FAILED_PRECONDITION')
	})
})

describe('the variables made of them', () => {
	const credentials = { choices, generated: generateGcpCredentials() }
	const variables = gcpPlatformVariables({ credentials, databaseHost: HOST, deployed: { controlTableDigest: 'd'.repeat(64) } })

	test('are what the renderer takes, each credential in a Secret alone', () => {
		const objects = gcpServiceObjects({
			coordinates: COORDINATES,
			servicesDigest: DIGEST,
			baseImage: `docker.io/oven/bun@${DIGEST}`,
			commitSha: 'c'.repeat(40),
			variables,
		})
		const plain = JSON.stringify(objects.filter(({ operation }) => operation !== 'Secrets.Apply'))
		const { secrets, databaseKey, databasePasswords } = credentials.generated
		const hidden = [...Object.values(secrets), ...Object.values(databasePasswords), databaseKey, 'oidc-secret', 'mail-secret']
		for (const secret of hidden) expect(plain).not.toContain(JSON.stringify(secret).slice(1, -1))
	})

	test('hold what each service needs and no more', () => {
		const { secrets, databaseKey, databasePasswords, adminPassword } = credentials.generated
		expect(variables.control.values.get('FABRIKA_GCP_INSTALLATION_HOSTS')).toBe('id.example.com,fabrika.example.com,ops.example.com')
		expect(variables.control.values.get('FABRIKA_GCP_PROXY_IAM_URL')).toBe('https://id.example.com')
		expect(variables.control.secrets.get('FABRIKA_GCP_DATABASE_KEY')).toBe(databaseKey)
		expect(variables.iam.secrets.get('FABRIKA_IAM_DATABASE_URL')).toContain(databasePasswords.iam)
		expect([...variables.iam.mail]).toEqual([...email.variables])
		expect(variables.operations.mail.size).toBe(0)
		expect([...variables.proxy.secrets.values()]).toContain(secrets.proxyKey)
		for (const { values, secrets: held, mail } of Object.values(variables)) {
			expect([...values.values(), ...held.values(), ...mail.values()].join('\n')).not.toContain(adminPassword)
		}
	})

	test('the passwords are ones the database setup takes', () => {
		const { adminPassword, databasePasswords: passwords } = credentials.generated
		expect(() => gcpDatabaseSetup({ coordinates: COORDINATES, runId: 'r1', servicesDigest: DIGEST, host: HOST, adminPassword, passwords })).not
			.toThrow()
	})
})
