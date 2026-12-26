import { describe, expect, test } from 'bun:test'
import { environmentDatabaseRoles } from '../application-postgres-migrations'
import { applicationRuntimeCredential, provisioningConnector } from '../application-postgres-provisioning'
import { postgresRoleUrl } from '../application-postgres-roles'
import { loginSuffix } from '../managed-postgres'

const PASSWORD = 'pr0visioning-pass-word-0123'
const planetscale = (user: string, port = '5432'): string =>
	`postgresql://${encodeURIComponent(user)}:${PASSWORD}@eu-central-1.pg.psdb.cloud:${port}/postgres?sslmode=verify-full&sslrootcert=system`

describe('the login of a derived role', () => {
	test("carries the provisioning user's branch on PlanetScale, whose proxy routes by it", () => {
		const roles = environmentDatabaseRoles('notes', 'prod')
		expect(new URL(postgresRoleUrl(planetscale('postgres.a1b2c3d4e5f6'), roles.migration)).username).toBe(`${roles.migration}.a1b2c3d4e5f6`)
		expect(applicationRuntimeCredential(planetscale('postgres.a1b2c3d4e5f6'), 'notes', 'prod')).toMatchObject({
			host: 'eu-central-1.pg.psdb.cloud',
			port: 5432,
			user: `${roles.runtime}.a1b2c3d4e5f6`,
		})
	})

	test("is the role's bare name on any other host, whatever the provisioning user is called", () => {
		for (const user of ['owner', 'first.last', 'postgres.a1b2c3d4e5f6']) {
			const url = `postgresql://${user}:${PASSWORD}@db.example.invalid:6432/notes?sslmode=require`
			expect(new URL(postgresRoleUrl(url, 'mig_notes_0123456789')).username).toBe('mig_notes_0123456789')
		}
		expect(loginSuffix(new URL(`postgresql://owner:${PASSWORD}@psdb.cloud.example.invalid/notes`))).toBe('')
	})

	test('a PlanetScale credential no derived role could follow is refused before any connection, by its name and never its value', () => {
		const refusal = (url: string): string => {
			try {
				provisioningConnector(url, 'DATABASE_URL')
			} catch (error) {
				return error instanceof Error ? error.message : String(error)
			}
			throw new Error('accepted')
		}
		for (const user of ['postgres', 'postgres.', 'postgres.a1b2c3d4e5f6|replica']) {
			expect(refusal(planetscale(user))).toBe(
				"the user of the provisioning credential in `DATABASE_URL` is not `<role>.<branch id>`, the login PlanetScale takes for a branch's primary",
			)
		}
		expect(refusal(planetscale('postgres.a1b2c3d4e5f6', '6432'))).toContain("names PlanetScale's pooler (port 6432)")
	})
})
