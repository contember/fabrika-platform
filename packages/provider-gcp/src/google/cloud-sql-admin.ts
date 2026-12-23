// The one change of a Cloud SQL instance the installation's run makes: the password of its `postgres` user, which the
// OpenTofu module leaves unset so that it is not in its state. Apart from the client Control calls through
// (`cloud-sql.ts`), because only the operator may do it and Control's role has no such permission.
//
// The change is an operation of Google's, read by its name to its end. Setting the same password again changes nothing.
//
// UNVERIFIED, from Google's published reference and never called: the request, the operation's statuses, and that an
// instance busy with another operation answers 409.

import { z } from 'zod'
import { PASSWORD } from './cloud-sql'
import { PROJECT_ID, SQL_INSTANCE } from './forms'
import { googleClient, type GoogleClientOptions } from './rest'

/** `failed` with Google's own code of the first error, or `unknown`. */
export type DatabaseOperation = { readonly state: 'running' | 'done' } | { readonly state: 'failed'; readonly code: string }

export interface CloudSqlAdminClient {
	/** Asks for the `postgres` user's password: 32 to 128 letters and digits, in no error. Answers the operation's name. */
	setAdminPassword(instance: string, password: string, signal?: AbortSignal): Promise<string>
	readOperation(name: string, signal?: AbortSignal): Promise<DatabaseOperation>
}

const OPERATION_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const startedSchema = z.object({ name: z.string().regex(OPERATION_NAME) })
const operationSchema = z.object({
	status: z.string().max(64),
	error: z.object({ errors: z.array(z.object({ code: z.string().optional() })).optional() }).optional(),
})

/** Refuses a value of another form before anything is sent, naming the argument only. */
function checked(value: string, form: RegExp, what: string): string {
	if (!form.test(value)) throw new Error(`Cloud SQL: ${what} is not one this provider sends`)
	return value
}

export function cloudSqlAdminClient(options: GoogleClientOptions, projectId: string): CloudSqlAdminClient {
	const google = googleClient(options)
	const project = ['projects', checked(projectId, PROJECT_ID, 'the project')] as const
	return {
		async setAdminPassword(instance, password, signal) {
			const path = [...project, 'instances', checked(instance, SQL_INSTANCE, "the instance's name"), 'users']
			// Google's own example names the user in the body as well.
			const body = { name: 'postgres', password: checked(password, PASSWORD, 'the password') }
			const request = { method: 'PUT', service: 'cloudSql', path, query: [['name', 'postgres']], body } as const
			return (await google.call('CloudSql.SetAdminPassword', request, startedSchema, signal)).name
		},

		async readOperation(name, signal) {
			const path = [...project, 'operations', checked(name, OPERATION_NAME, "the operation's name")]
			const { status, error } = await google.call('CloudSql.GetOperation', { method: 'GET', service: 'cloudSql', path }, operationSchema, signal)
			if (status !== 'DONE') return { state: 'running' }
			if (error === undefined) return { state: 'done' }
			const code = error.errors?.[0]?.code ?? ''
			return { state: 'failed', code: ERROR_CODE.test(code) ? code : 'unknown' }
		},
	}
}
