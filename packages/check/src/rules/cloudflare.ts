import { CLOUDFLARE_MAX_JOB_SEGMENT_MS } from '@fabrika/app/contract'
import { type ContractArtifact, type DeclaredEgress, PUBLIC_EGRESS } from '@fabrika/auth-core'
import { type ApplicationDialect, CLOUDFLARE_ACCOUNT_TOKEN } from '../dialect'
import type { Finding } from '../finding'
import { CONFIG_FILE, CONTRACT_FILE } from '../layout'

const at = (rule: 'cloudflare-scan' | 'cloudflare-job-segment', message: string, allowed: string): Finding => ({
	file: CONTRACT_FILE,
	line: 1,
	column: 1,
	severity: 'refusal',
	rule,
	message,
	allowed,
})

/** The outside calls a site declares, as the hint names them: its `egress` origins, `connect` imports and `services`. */
const outsideCalls = (
	reach: { readonly egress?: DeclaredEgress; readonly connect: readonly string[]; readonly services?: readonly string[] },
): string[] => [
	...(reach.egress === PUBLIC_EGRESS ? [`egress '${PUBLIC_EGRESS}'`] : (reach.egress ?? []).map((origin) => `egress ${origin}`)),
	...reach.connect.map((name) => `connect ${name}`),
	...(reach.services ?? []).map((name) => `service ${name}`),
]

const DATABASE_ALLOWED =
	"database: { kind: 'postgres', provisioningSecret: '<SECRET>' } in defineApp's argument (an object literal, directly or through a const, with string literals), or no database (the Durable Object's SQLite)"

/** A `database` in `fabrika.config.ts` that the static read cannot settle: Control could not tell which database the application runs on. */
export const cloudflareDatabaseRefusal = (message: string): Finding => ({
	file: CONFIG_FILE,
	line: 1,
	column: 1,
	severity: 'refusal',
	rule: 'cloudflare-database',
	message,
	allowed: DATABASE_ALLOWED,
})

/**
 * A contract that owns its database (ADR-0098) in an application on Cloudflare: Cloudflare runs no application's own
 * database chain (rule 8), on its Durable Object's SQLite or on Postgres through Hyperdrive.
 */
export const cloudflareOwnedDatabaseRefusal = (dialect: ApplicationDialect): Finding => ({
	file: CONTRACT_FILE,
	line: 1,
	column: 1,
	severity: 'refusal',
	rule: 'cloudflare-database',
	message: `the contract owns its database (database: 'owned'), and an application on Cloudflare runs on ${
		dialect === 'postgres' ? 'the Postgres the platform migrates through Hyperdrive' : "its Durable Object's SQLite"
	}: Cloudflare runs no application's own database chain (ADR-0098 rule 8)`,
	allowed: "no database: 'owned' in the contract of an application on Cloudflare; an application that owns its database deploys to Zerops",
})

/**
 * `CLOUDFLARE_API_TOKEN` in `pipeline.secrets` or `pipeline.vars` of an application on Cloudflare: the name of the
 * account token the platform deploys with. A local deploy reads declared values from the process environment, where
 * that name finds the operator's token, and would upload it into the Worker; every deploy refuses it.
 */
export const cloudflareAccountTokenRefusal = (lists: readonly ('secrets' | 'vars')[]): Finding => ({
	file: CONFIG_FILE,
	line: 1,
	column: 1,
	severity: 'refusal',
	rule: 'cloudflare-account-token',
	message: `${lists.map((list) => `pipeline.${list}`).join(' and ')} of fabrika.config.ts ${
		lists.length === 1 ? 'names' : 'name'
	} ${CLOUDFLARE_ACCOUNT_TOKEN}, the account token the platform deploys with: every Cloudflare deploy refuses it`,
	allowed: `another name for the application's own secret or variable than ${CLOUDFLARE_ACCOUNT_TOKEN}`,
})

/**
 * What an application on Cloudflare cannot declare (ADR-0065): a file kind that scans, because no scanner runs there; a
 * job longer than one segment, because the job's object runs it inside an alarm or a request, on either database. And,
 * on the Durable Object's SQLite only, a hint for a mutation that declares an outside call: the object runs one
 * transaction at a time, and the mutation holds it while the call waits (backlog 216 item 7). On Postgres the Worker
 * serves the request and holds no object's transaction.
 */
export const checkCloudflareContract = (artifact: ContractArtifact, dialect: ApplicationDialect = 'sqlite'): Finding[] => [
	...Object.entries(artifact.fileKinds ?? {}).filter(([, kind]) => kind.scan === true).map(([name]) =>
		at(
			'cloudflare-scan',
			`the file kind ${name} scans its files (scan: true), which an application on Cloudflare cannot: no scanner runs there`,
			`c.files({ types, maxBytes }) without scan for ${name}, and no public procedure that takes its files`,
		)
	),
	...Object.entries(artifact.jobs).filter(([, job]) => job.timeoutMs > CLOUDFLARE_MAX_JOB_SEGMENT_MS).map(([name, job]) =>
		at(
			'cloudflare-job-segment',
			`the job ${name} runs up to ${job.timeoutMs} ms, and a job segment on Cloudflare runs at most ${CLOUDFLARE_MAX_JOB_SEGMENT_MS} ms`,
			`limits.timeoutMs at most ${CLOUDFLARE_MAX_JOB_SEGMENT_MS} for ${name}: claim a bounded batch per run, and the next run takes the rest; a Workflow for one longer run is planned (backlog 230)`,
		)
	),
	...artifact.endpoints.filter((endpoint) => dialect === 'sqlite' && endpoint.kind === 'mutation').flatMap((endpoint): Finding[] => {
		const reach = artifact.declared?.[endpoint.id]
		const calls = reach === undefined ? [] : outsideCalls(reach)
		if (calls.length === 0) return []
		return [{
			file: CONTRACT_FILE,
			line: 1,
			column: 1,
			severity: 'hint',
			rule: 'cloudflare-held-call',
			message: `${endpoint.id} is a mutation that declares ${
				calls.join(', ')
			}: on Cloudflare it waits for that call inside the object's transaction, which holds the whole environment`,
			allowed: "record a row and ctx.kick('<job>'); the job declares the call and makes it outside ctx.transaction",
		}]
	}),
]
