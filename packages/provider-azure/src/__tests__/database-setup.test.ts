// How the platform reaches its database on Azure: each URL names its own user and database and checks the server's
// certificate and name, and the setup's entry refuses what is missing or of another form before it connects. The steps
// themselves are `@fabrika/platform-node`'s, and tested there.

import { describe, expect, test } from 'bun:test'
import { runAzureDatabaseSetup } from '../installation/database-setup-main'
import { AZURE_DATABASE_CA_FILE, azureDatabaseAdminUrl, azureDatabaseHost, azureDatabaseUrl } from '../installation/platform-database'

const HOST = azureDatabaseHost('fabrikaprod-platform')
const PASSWORD = 'Iam0123456789abcdefghijABCDEFGHIJ'

describe("the platform's database on Azure", () => {
	test("a service's URL and the administrator's: their own user and database, the server's certificate and name checked", () => {
		const service = new URL(azureDatabaseUrl(HOST, 'iam', PASSWORD))
		expect([service.username, service.password, service.host, service.pathname]).toEqual(['fabrika_iam', PASSWORD, `${HOST}:5432`, '/fabrika_iam'])
		const admin = new URL(azureDatabaseAdminUrl(HOST, PASSWORD))
		expect([admin.username, admin.host, admin.pathname]).toEqual(['fabrika_admin', `${HOST}:5432`, '/postgres'])
		for (const url of [service, admin]) {
			expect(Object.fromEntries(url.searchParams)).toEqual({ sslmode: 'verify-full', sslrootcert: AZURE_DATABASE_CA_FILE })
		}
	})

	test('a host that is no Flexible Server and a password of another form are refused, the password not repeated', () => {
		for (
			const host of ['example.com', 'x.postgres.database.azure.com.example.com', `a@${HOST}`, `${HOST}:5433`, 'Prod.postgres.database.azure.com', '']
		) {
			expect(() => azureDatabaseUrl(host, 'iam', PASSWORD)).toThrow("the database's host is not a Flexible Server's")
		}
		const secret = `${PASSWORD}@`
		for (const url of [() => azureDatabaseUrl(HOST, 'iam', secret), () => azureDatabaseAdminUrl(HOST, secret)]) {
			expect(url).toThrow('database password is not 32 to 128 letters and digits')
			expect(url).not.toThrow(PASSWORD)
		}
	})

	test("the setup's entry names the first variable that is missing or wrong, before it connects", async () => {
		const variables = {
			FABRIKA_AZURE_DATABASE_HOST: HOST,
			FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD: PASSWORD,
			FABRIKA_AZURE_DATABASE_IAM_PASSWORD: PASSWORD,
			FABRIKA_AZURE_DATABASE_CONTROL_PASSWORD: PASSWORD,
			FABRIKA_AZURE_DATABASE_OPERATIONS_PASSWORD: PASSWORD,
		}
		for (const name of Object.keys(variables)) {
			await expect(runAzureDatabaseSetup({ ...variables, [name]: ' ' })).rejects.toThrow(`azure: the database setup's ${name} is not set`)
		}
		await expect(runAzureDatabaseSetup({ ...variables, FABRIKA_AZURE_DATABASE_HOST: 'example.com' })).rejects.toThrow('not a Flexible Server')
		await expect(runAzureDatabaseSetup({ ...variables, FABRIKA_AZURE_DATABASE_IAM_PASSWORD: 'short' })).rejects.toThrow(
			"azure: iam's database password",
		)
		// Only the platform's image holds the certificates, so here a whole set of variables stops at them.
		await expect(runAzureDatabaseSetup(variables)).rejects.toThrow(`azure: ${AZURE_DATABASE_CA_FILE} is not readable in this image`)
	})
})
