// IAM and Control together, each over its own database, for approvals IAM carries out: IAM's app runs in process behind
// the transport Control's gateway and its provisioning client use. SQLite always, both on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import { type DeployLocks, type HttpService, type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import { createHarness as createIamHarness, TEST_SIGNING_KEYS } from '../../../../iam/src/__tests__/helpers/harness'
import { ORIGIN as IAM_ORIGIN } from '../../../../iam/src/__tests__/helpers/membership'
import { createPostgres as createIamPostgres, hasPostgres as hasIamPostgres } from '../../../../iam/src/__tests__/helpers/postgres'
import { createIamApp } from '../../../../iam/src/app'
import { createPostgresIamRepositories, type IamRepositories } from '../../../../iam/src/db'
import type { Env } from '../../../../iam/src/env'
import { BUN_PASSWORD_HASHING } from '../../../../iam/src/node/password-hashing'
import { type ControlRepositories, createControlRepositories } from '../../db'
import { createHarness, harnessDatabase } from './harness'
import { createPostgres, hasPostgres } from './postgres'

export const PROVISIONING_KEY = 'px_provisioning-key-of-the-approval-suites'

export interface IamAndControl {
	readonly iam: IamRepositories
	readonly control: ControlRepositories
	readonly controlDb: SqlDatabase
	readonly locks: DeployLocks
	close(): Promise<void>
}

interface Backend {
	readonly name: string
	readonly skip: boolean
	/** `now` is Control's clock; `name` labels the schemas on Postgres. */
	open(now: () => number, name: string): Promise<IamAndControl>
}

export const iamAndControl: readonly Backend[] = [
	{
		name: 'sqlite',
		skip: false,
		open: (now) => {
			const iam = createIamHarness()
			const control = createHarness(now)
			const controlDb = harnessDatabase(control.repositories)
			return Promise.resolve({
				iam: iam.repositories,
				control: control.repositories,
				controlDb,
				locks: new SqlDeployLocks(controlDb),
				close: () => {
					iam.sqlite.close()
					control.sqlite.close()
					return Promise.resolve()
				},
			})
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres || !hasIamPostgres,
		open: async (now, name) => {
			const iam = await createIamPostgres(`iam_${name}`)
			const control = await createPostgres(`control_${name}`)
			return {
				iam: createPostgresIamRepositories(iam.db),
				control: createControlRepositories(control.db, { now }),
				controlDb: control.db,
				locks: new SqlDeployLocks(control.db),
				close: async () => {
					await iam.close()
					await control.close()
				},
			}
		},
	},
]

/** IAM's own app behind the transport Control's IAM gateway and its provisioning client use. */
export function iamTransport(repositories: IamRepositories, bootstrapAdmins: readonly string[] = [], env: Partial<Env> = {}): HttpService {
	return {
		fetch: (request) =>
			createIamApp().fetch(request, {
				DB: unusedDatabase,
				REPOSITORIES: repositories,
				PASSWORD_HASHING: BUN_PASSWORD_HASHING,
				HUMAN_EMAIL_DOMAINS: '[]',
				HUMAN_EMAILS: '[]',
				IAM_BOOTSTRAP_ADMINS: JSON.stringify(bootstrapAdmins),
				ENVIRONMENT: 'stage',
				ISSUER: IAM_ORIGIN,
				FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
				FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
				OIDC_ISSUER: 'https://idp.test',
				OIDC_CLIENT_ID: 'client',
				OIDC_CLIENT_SECRET: 'secret',
				OIDC_SCOPES: '',
				OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
				...env,
			}, { waitUntil() {} }),
	}
}
