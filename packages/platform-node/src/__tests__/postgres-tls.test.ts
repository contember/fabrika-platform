// A managed PostgreSQL (RDS, Azure Database for PostgreSQL, Cloud SQL) is reached over TLS, and the platform must check
// the server's certificate and name rather than only encrypt: `sslmode=verify-full` with the cloud's CA bundle named by
// `sslrootcert`. The connection URL is the whole configuration, so these tests hold two things: every URL the platform
// derives from a provisioning credential keeps those parameters, and Bun's client honours them against a real server.
//
// The server half needs FABRIKA_TEST_POSTGRES_TLS_URL (a superuser URL WITHOUT TLS parameters, whose host is `localhost`)
// and FABRIKA_TEST_POSTGRES_TLS_CA (the PEM of the CA that signed the server's certificate, which names `localhost` and
// not `127.0.0.1`); `docs/reference/portability-surface.md` ("PostgreSQL over TLS") shows how to start one. It skips
// cleanly without them.

import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applicationRuntimeUrl, dropApplicationDatabase, environmentDatabaseRoles, environmentRuntimeUrl } from '../application-postgres-migrations'
import { provisionApplicationDatabase, provisioningConnector, provisioningTls, retireApplicationStandby } from '../application-postgres-provisioning'
import { postgresRoleUrl, scramVerifier } from '../application-postgres-roles'
import { PostgresDatabase } from '../sql-postgres'

const TLS_PARAMETERS = 'sslmode=verify-full&sslrootcert=%2Fetc%2Ffabrika%2Fdatabase-ca.pem'

describe("a derived role URL keeps the provisioning URL's TLS parameters", () => {
	const provisioning = `postgresql://fabrika_admin:${encodeURIComponent('pass/word+1')}@db.example.internal:5432/fabrika?${TLS_PARAMETERS}`

	test('postgresRoleUrl', () => {
		const url = new URL(postgresRoleUrl(provisioning, 'run_tasks'))
		expect(url.username).toBe('run_tasks')
		expect(url.host).toBe('db.example.internal:5432')
		expect(url.searchParams.get('sslmode')).toBe('verify-full')
		expect(url.searchParams.get('sslrootcert')).toBe('/etc/fabrika/database-ca.pem')
	})

	test('applicationRuntimeUrl', () => {
		const url = new URL(applicationRuntimeUrl(provisioning, 'tasks'))
		expect(url.username).toBe('run_tasks')
		expect(url.searchParams.get('sslmode')).toBe('verify-full')
		expect(url.searchParams.get('sslrootcert')).toBe('/etc/fabrika/database-ca.pem')
	})
})

describe('a provisioning URL asks for TLS unless its host is loopback (the Cloudflare deployer)', () => {
	const PASSWORD = 'pr0visioning-pass-word-0123'
	const remote = (query: string, host = 'db.example.invalid'): string => `postgres://owner:${PASSWORD}@${host}:5432/notes${query}`
	const refusal = (url: string): string => {
		try {
			provisioningTls(url, 'DATABASE_URL')
		} catch (error) {
			return error instanceof Error ? error.message : String(error)
		}
		throw new Error('accepted')
	}

	test('an absent sslmode, disable, allow or prefer is refused by the secret, never the URL', () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			['', 'names no `sslmode`'],
			['?sslmode=disable', 'has `sslmode=disable`'],
			['?sslmode=allow', 'has `sslmode=allow`'],
			['?sslmode=prefer', 'has `sslmode=prefer`'],
			['?sslmode=Prefer', 'has `sslmode=prefer`'],
			['?ssl=true', 'names no `sslmode`'],
			['?sslmode=bogus', 'has an `sslmode` Postgres does not know'],
			['?sslmode=require&sslmode=disable', 'names `sslmode` more than once'],
		]
		for (const [query, said] of cases) {
			const message = refusal(remote(query))
			expect(message).toContain(`the provisioning URL in \`DATABASE_URL\` ${said}`)
			expect(message).not.toContain(PASSWORD)
			expect(message).not.toContain('db.example.invalid')
			expect(message).not.toContain('owner')
		}
	})

	test('require, verify-ca and verify-full are accepted as the mode every connection uses', () => {
		expect(provisioningTls(remote('?sslmode=require'), 'DATABASE_URL')).toBe('require')
		expect(provisioningTls(remote('?sslmode=REQUIRE'), 'DATABASE_URL')).toBe('require')
		expect(provisioningTls(remote('?sslmode=verify-ca&sslrootcert=%2Fca.pem'), 'DATABASE_URL')).toBe('verify-ca')
		expect(provisioningTls(remote('?sslmode=verify-full&sslrootcert=%2Fca.pem'), 'DATABASE_URL')).toBe('verify-full')
	})

	test('a loopback host may go without, and then connects as its URL says', () => {
		for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '[::1]']) {
			expect(provisioningTls(remote('', host), 'DATABASE_URL')).toBeNull()
			expect(provisioningTls(remote('?sslmode=disable', host), 'DATABASE_URL')).toBeNull()
			expect(provisioningTls(remote('?sslmode=require', host), 'DATABASE_URL')).toBe('require')
		}
		for (const host of ['128.0.0.1', 'localhost.example.com', '10.0.0.1', '[::2]']) expect(refusal(remote('', host))).toContain('names no `sslmode`')
	})

	test('every provisioning entry point refuses before it connects: the provisioning, the retirement, the connector', async () => {
		const migrations = await mkdtemp(join(tmpdir(), 'fabrika-tls-migrations-'))
		try {
			await writeFile(join(migrations, '20260101000000_notes.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY);\n')
			const url = remote('?sslmode=prefer')
			const input = {
				provisioningUrl: url,
				provisioningSecret: 'DATABASE_URL',
				appId: 'notes',
				environment: { app: 'notes', environment: 'stage' },
				roleScope: 'stage',
				migrationsDirectory: migrations,
			}
			for (const runtimePassword of ['keep', 'reset'] as const) {
				await expect(provisionApplicationDatabase({ ...input, firstProvisioning: false, runtimePassword })).rejects.toThrow(
					'the provisioning URL in `DATABASE_URL` has `sslmode=prefer`',
				)
			}
			await expect(
				retireApplicationStandby({
					provisioningUrl: url,
					provisioningSecret: 'DATABASE_URL',
					appId: 'notes',
					roleScope: 'stage',
					runtimeRole: environmentDatabaseRoles('notes', 'stage').runtime,
					moved: false,
				}),
			).rejects.toThrow('the provisioning URL in `DATABASE_URL` has `sslmode=prefer`')
			expect(() => provisioningConnector(url, 'DATABASE_URL')).toThrow('has `sslmode=prefer`')
		} finally {
			await rm(migrations, { recursive: true, force: true })
		}
	})
})

const serverUrl = process.env['FABRIKA_TEST_POSTGRES_TLS_URL'] ?? ''
const caFile = process.env['FABRIKA_TEST_POSTGRES_TLS_CA'] ?? ''
const hasServer = serverUrl !== '' && caFile !== ''
if (!hasServer) {
	console.warn('postgres-tls.test.ts: the server half skipped: set FABRIKA_TEST_POSTGRES_TLS_URL and FABRIKA_TEST_POSTGRES_TLS_CA to run it')
}

/** The server URL with `parameters` as its query, and `host` in place of its own. */
const withTls = (parameters: Record<string, string>, host?: string): string => {
	const url = new URL(serverUrl)
	if (host !== undefined) url.hostname = host
	url.search = new URLSearchParams(parameters).toString()
	return url.toString()
}

/**
 * A CA that signed nothing the test server holds: a fixed self-signed certificate, its public part only. A bundle of the
 * wrong cloud, or a stale one, looks like this to the client.
 */
const UNRELATED_CA = [
	'-----BEGIN CERTIFICATE-----',
	'MIIBnzCCAUWgAwIBAgIUf9VV+UiZv4Da8GWXxXTSihNYO14wCgYIKoZIzj0EAwIw',
	'JDEiMCAGA1UEAwwZZmFicmlrYS11bnJlbGF0ZWQtdGVzdC1jYTAgFw0yNjExMjQw',
	'MDQ4MzhaGA8yMTI2MTAzMTAwNDgzOFowJDEiMCAGA1UEAwwZZmFicmlrYS11bnJl',
	'bGF0ZWQtdGVzdC1jYTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABAsWXDKZhR9k',
	'MGJxtL/5KDrJRNMjsheDQotu0NZT4KxRIRpnKKELCHvW6wOu/U+qAjN+qydMaRnN',
	'0FdkYuPDEOCjUzBRMB0GA1UdDgQWBBTJ95TAoEDvUVYBptqA4OooqLvh9TAfBgNV',
	'HSMEGDAWgBTJ95TAoEDvUVYBptqA4OooqLvh9TAPBgNVHRMBAf8EBTADAQH/MAoG',
	'CCqGSM49BAMCA0gAMEUCIQCYYnBh3ZMdAqoXXKcK/5BJ2slaURwhESB0iksNhCFh',
	'vQIgMZ2UuH4XMgJ2O3rgPCOj9LPxvpVCXz1c4tlBjC0EP6s=',
	'-----END CERTIFICATE-----',
	'',
].join('\n')

/** The session `url` opens: encrypted or not, or the refusal's code and message (Bun is pinned, so the codes hold). */
type Session = { readonly ssl: boolean } | { readonly code: string; readonly message: string }

const session = async (url: string): Promise<Session> => {
	const database = PostgresDatabase.connect(url, { max: 1 })
	try {
		const row = await database.prepare('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()').first<{ ssl: boolean }>()
		if (row === null) throw new Error('no pg_stat_ssl row for the session')
		return { ssl: row.ssl }
	} catch (error) {
		if (!(error instanceof Error)) throw error
		return { code: 'code' in error && typeof error.code === 'string' ? error.code : '', message: error.message }
	} finally {
		await database.close()
	}
}

describe.skipIf(!hasServer)('sslmode=verify-full against a server signed by a private CA', () => {
	test('the server is reached over TLS when the URL names its CA', async () => {
		expect(await session(withTls({ sslmode: 'verify-full', sslrootcert: caFile }))).toEqual({ ssl: true })
	})

	test('a server whose CA is not named is refused for its chain', async () => {
		expect(await session(withTls({ sslmode: 'verify-full' }))).toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
	})

	test('a server signed by another CA than the one named is refused for its chain', async () => {
		const scratch = await mkdtemp(join(tmpdir(), 'fabrika-tls-'))
		try {
			const unrelated = join(scratch, 'unrelated-ca.pem')
			await writeFile(unrelated, UNRELATED_CA)
			expect(await session(withTls({ sslmode: 'verify-full', sslrootcert: unrelated }))).toMatchObject({
				code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
			})
		} finally {
			await rm(scratch, { recursive: true, force: true })
		}
	})

	test('a host the certificate does not name is refused for its name, though the CA signed it', async () => {
		expect(await session(withTls({ sslmode: 'verify-full', sslrootcert: caFile }, '127.0.0.1'))).toMatchObject({
			code: 'ERR_TLS_CERT_ALTNAME_INVALID',
		})
	})

	test('a missing CA file is refused as a file, not ignored', async () => {
		expect(await session(withTls({ sslmode: 'verify-full', sslrootcert: '/nonexistent/fabrika-ca.pem' }))).toMatchObject({
			code: 'ERR_INVALID_ARG_TYPE',
			message: expect.stringContaining('caFile'),
		})
	})

	test("the provisioning connector applies the URL's mode to every connection, a derived role's included", async () => {
		const provisioning = withTls({ sslmode: 'require' })
		const connect = provisioningConnector(provisioning, 'DATABASE_URL')
		for (const url of [provisioning, withTls({}), withTls({ sslmode: 'disable' })]) {
			const database = connect(url)
			try {
				expect(await database.prepare('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()').first()).toEqual({ ssl: true })
			} finally {
				await database.close()
			}
		}
		// verify-full holds the URL's `sslrootcert` and checks the name.
		const verified = withTls({ sslmode: 'verify-full', sslrootcert: caFile })
		const strict = provisioningConnector(verified, 'DATABASE_URL')(verified)
		try {
			expect(await strict.prepare('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()').first()).toEqual({ ssl: true })
		} finally {
			await strict.close()
		}
		const wrongName = withTls({ sslmode: 'verify-full', sslrootcert: caFile }, '127.0.0.1')
		const refused = provisioningConnector(wrongName, 'DATABASE_URL')(wrongName)
		try {
			await expect(refused.prepare('SELECT 1').first()).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
		} finally {
			await refused.close()
		}
	})

	test('an application database provisioned over verify-full: every role connects, and the runtime role logs in over TLS', async () => {
		const provisioning = withTls({ sslmode: 'verify-full', sslrootcert: caFile })
		const appId = `tls${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`
		const migrations = await mkdtemp(join(tmpdir(), 'fabrika-tls-migrations-'))
		try {
			await writeFile(join(migrations, '20260101000000_notes.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY);\n')
			const input = {
				provisioningUrl: provisioning,
				provisioningSecret: 'DATABASE_URL',
				appId,
				environment: { app: appId, environment: 'stage' },
				roleScope: 'stage',
				migrationsDirectory: migrations,
			}
			expect(await provisionApplicationDatabase({ ...input, firstProvisioning: true, runtimePassword: 'reset' })).toMatchObject({
				applied: ['app/20260101000000_notes.sql'],
			})
			// `keep` also checks the runtime slots' logins, each on a connection of its own.
			expect(await provisionApplicationDatabase({ ...input, firstProvisioning: false, runtimePassword: 'keep' })).toMatchObject({
				state: 'provisioned',
				rotated: false,
			})
			expect(await session(environmentRuntimeUrl(provisioning, appId, 'stage'))).toEqual({ ssl: true })
		} finally {
			await dropApplicationDatabase(provisioning, appId, 'stage')
			await rm(migrations, { recursive: true, force: true })
		}
	})

	test('a role URL derived from a verify-full provisioning URL connects over TLS', async () => {
		const provisioning = withTls({ sslmode: 'verify-full', sslrootcert: caFile })
		const admin = new SQL({ url: provisioning, adapter: 'postgres', max: 1 })
		const role = `run_tls_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
		try {
			// As the runner does: the derived password reaches the server only as its SCRAM verifier.
			const password = decodeURIComponent(new URL(postgresRoleUrl(provisioning, role)).password)
			await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${scramVerifier(password)}'`)
			expect(await session(postgresRoleUrl(provisioning, role))).toEqual({ ssl: true })
		} finally {
			await admin.unsafe(`DROP ROLE IF EXISTS ${role}`)
			await admin.close()
		}
	})
})
