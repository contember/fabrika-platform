// How the platform reaches its own database on Google Cloud: each URL names its own user and database and checks the
// instance's certificate and name, no password is outside the setup Job's Secret, and the setup's entry refuses what is
// missing or of another form before it connects. The setup's steps are `@fabrika/platform-node`'s, and tested there.

import { applyObject, kubernetesClient } from '@fabrika/kubernetes'
import { fakeKubernetes } from '@fabrika/kubernetes/testing'
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { GCP_DATABASE_CA_FILE } from '../application-database'
import { gcpClusterObjects } from '../installation/cluster'
import { runGcpDatabaseSetup } from '../installation/database-setup-main'
import { gcpDatabaseSetup, type GcpDatabaseSetupInput, gcpPlatformDatabaseAdminUrl, gcpPlatformDatabaseUrl } from '../installation/platform-database'
import { COORDINATES } from './helpers/coordinates'

const HOST = '0123456789ab.abcdefghijkl.europe-west3.sql.goog'
const password = (whose: string): string => `${whose}0123456789abcdefghijABCDEFGHIJ`
const DIGEST = `sha256:${'a'.repeat(64)}`
const input: GcpDatabaseSetupInput = {
	coordinates: COORDINATES,
	runId: 'run-1',
	servicesDigest: DIGEST,
	host: HOST,
	adminPassword: password('Admin'),
	passwords: { iam: password('Iam'), control: password('Control'), operations: password('Operations') },
}
/** What the setup's process is given, as its pod is. */
const VARIABLES = {
	FABRIKA_GCP_DATABASE_HOST: HOST,
	FABRIKA_GCP_DATABASE_ADMIN_PASSWORD: password('Admin'),
	FABRIKA_GCP_DATABASE_IAM_PASSWORD: password('Iam'),
	FABRIKA_GCP_DATABASE_CONTROL_PASSWORD: password('Control'),
	FABRIKA_GCP_DATABASE_OPERATIONS_PASSWORD: password('Operations'),
}

const jobSchema = z.object({
	spec: z.object({
		template: z.object({
			spec: z.object({
				automountServiceAccountToken: z.boolean(),
				containers: z.array(z.object({
					image: z.string(),
					command: z.array(z.string()),
					env: z.array(z.object({
						name: z.string(),
						value: z.string().optional(),
						valueFrom: z.object({ secretKeyRef: z.object({ name: z.string(), key: z.string() }) }).optional(),
					})),
				})).length(1),
			}),
		}),
	}),
})
const secretSchema = z.object({
	metadata: z.object({ name: z.string(), ownerReferences: z.array(z.object({ kind: z.string(), name: z.string(), uid: z.string() })) }),
	data: z.record(z.string()),
})

describe("the platform's database on Google Cloud", () => {
	test("a service's URL and the setup's: their own user and database, the instance's certificate and name checked", () => {
		const service = new URL(gcpPlatformDatabaseUrl(HOST, 'iam', password('Iam')))
		expect([service.username, service.password, service.host, service.pathname]).toEqual([
			'fabrika_iam',
			password('Iam'),
			`${HOST}:5432`,
			'/fabrika_iam',
		])
		const admin = new URL(gcpPlatformDatabaseAdminUrl(HOST, password('Admin')))
		expect([admin.username, admin.host, admin.pathname]).toEqual(['postgres', `${HOST}:5432`, '/postgres'])
		for (const url of [service, admin]) {
			expect(Object.fromEntries(url.searchParams)).toEqual({ sslmode: 'verify-full', sslrootcert: GCP_DATABASE_CA_FILE })
		}
	})

	test("a host outside Google's zone and a password of another form are refused, the password not repeated", () => {
		for (const host of ['example.com', `${HOST}.example.com`, `a@${HOST}`, `${HOST}:5433`, `${HOST}/x`, '']) {
			expect(() => gcpPlatformDatabaseUrl(host, 'iam', password('Iam'))).toThrow("host is not a Cloud SQL instance's")
			expect(() => gcpDatabaseSetup({ ...input, host })).toThrow("host is not a Cloud SQL instance's")
		}
		const secret = `${password('Iam')}@`
		for (
			const refused of [
				() => gcpPlatformDatabaseUrl(HOST, 'iam', secret),
				() => gcpPlatformDatabaseAdminUrl(HOST, secret),
				() => gcpDatabaseSetup({ ...input, adminPassword: secret }),
				() => gcpDatabaseSetup({ ...input, passwords: { ...input.passwords, control: secret } }),
			]
		) {
			expect(refused).toThrow('database password is not 32 to 128 letters and digits')
			expect(refused).not.toThrow(password('Iam'))
		}
		expect(() => gcpDatabaseSetup({ ...input, servicesDigest: 'latest' })).toThrow("the services' digest")
	})

	test("the setup's Job holds no password: its Secret does, which goes with the Job", async () => {
		const cluster = fakeKubernetes()
		const client = kubernetesClient({ credentials: cluster.credentials, fetch: cluster.fetch })
		const { job, secret } = gcpDatabaseSetup(input)
		const owned = secret('11111111-1111-4111-8111-111111111111')
		for (const { operation, address, object } of [...gcpClusterObjects(COORDINATES), job, owned]) await applyObject(client, operation, address, object)

		const { automountServiceAccountToken, containers: [container] } = jobSchema.parse(job.object).spec.template.spec
		expect(automountServiceAccountToken).toBe(false)
		expect(container?.image).toBe(`europe-west3-docker.pkg.dev/fabrika-prod/fabrika/platform/services@${DIGEST}`)
		expect(existsSync(join(import.meta.dir, '../../../..', container?.command[1] ?? ''))).toBe(true)
		for (const value of [input.adminPassword, ...Object.values(input.passwords)]) expect(JSON.stringify(job.object)).not.toContain(value)

		const { metadata, data } = secretSchema.parse(owned.object)
		expect(metadata.ownerReferences).toEqual([
			expect.objectContaining({ kind: 'Job', name: job.address.name, uid: '11111111-1111-4111-8111-111111111111' }),
		])
		// What the pod's process then reads is what the entry asks for.
		const read = (container?.env ?? []).map(({ name, value, valueFrom }) => {
			expect(valueFrom === undefined || valueFrom.secretKeyRef.name === metadata.name).toBe(true)
			return [name, value ?? Buffer.from(data[valueFrom?.secretKeyRef.key ?? ''] ?? '', 'base64').toString()]
		})
		expect(Object.fromEntries(read)).toEqual(VARIABLES)
	})

	test("the setup's entry names the first variable that is missing or wrong, before it connects", async () => {
		for (const name of Object.keys(VARIABLES)) {
			await expect(runGcpDatabaseSetup({ ...VARIABLES, [name]: ' ' })).rejects.toThrow(`gcp: the database setup's ${name} is not set`)
		}
		await expect(runGcpDatabaseSetup({ ...VARIABLES, FABRIKA_GCP_DATABASE_HOST: 'example.com' })).rejects.toThrow("not a Cloud SQL instance's")
		await expect(runGcpDatabaseSetup({ ...VARIABLES, FABRIKA_GCP_DATABASE_IAM_PASSWORD: 'short' })).rejects.toThrow("gcp: iam's database password")
		// Only the platform's image holds the authorities, so here a whole set of variables stops at them.
		await expect(runGcpDatabaseSetup(VARIABLES)).rejects.toThrow(`gcp: ${GCP_DATABASE_CA_FILE} is not readable in this image`)
	})
})
